// Squeeze — a lossless PNG recompressor for make.fun's png-squeeze-01 bounty.
//
// One program answers 8 screenshots (1280x720 RGBA) in a single run: it reads
// /input/<id>/image.png and writes /output/<id>/image.png, the same pixels in
// as few bytes as possible, losslessly.
//
// How it wins bytes over a plain RGBA + fixed-filter + zlib-9 writer:
//   1. Colour-type reduction: a palette (type 3) when the image holds at most
//      256 colours, grey (type 0) / grey+alpha (type 4) when every pixel is
//      grey, RGB (type 2) when opaque, RGBA (type 6) otherwise; a single
//      fully-transparent colour can be keyed with tRNS instead of an alpha
//      channel. Palette entries are ordered by count, by luminance, or by
//      first appearance, transparent entries first so tRNS stays short.
//   2. Per-row filter choice: every row tries all five PNG filters plus the
//      minimum-sum and fewest-pairs heuristics, and a brute-force choice that
//      weighs each filter by actually deflating the row (level 4, with the
//      32 KiB written before it as dictionary). The smallest screened form
//      wins; ties go to the first.
//   3. Deflate: the winner is re-compressed with zlib level 9 (several
//      strategies tried, smallest kept), and — the big one — with this file's
//      own optimal-parsing DEFLATE encoder (see deflateOptimal below), a
//      zopfli-style shortest-path parse under the greedy parse's Huffman
//      cost model, with length-limited (15-bit) dynamic Huffman codes.
//      The smallest stream of all is kept.
//
// Everything is deterministic: the same input bytes always produce the same
// output bytes. No network, no files outside the repository, no dependencies
// beyond Node's built-ins. Node 22 runs this file as it is (erasable
// TypeScript only).

import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC32 ---

/** CRC-32 (IEEE) table, built once. */
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array, start = 0, end = buf.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)];
  for (const [type, data] of chunks) parts.push(chunk(type, data));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const b = new Uint8Array(13);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  b[8] = 8; // bit depth
  b[9] = colourType;
  b[10] = 0; // compression
  b[11] = 0; // filter
  b[12] = 0; // interlace
  return b;
}

// ------------------------------------------------------------ PNG decode ---

interface Decoded {
  ok: true;
  rgba: Uint8Array;
  width: number;
  height: number;
}
interface DecodeFail {
  ok: false;
  why: string;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Unfilter one row (PNG spec section 12). `bpp` is bytes per pixel. */
function unfilterRow(type: number, row: Uint8Array, prev: Uint8Array | null, bpp: number): void {
  const n = row.length;
  if (type === 0) return;
  if (type === 1) {
    for (let i = bpp; i < n; i++) row[i] = (row[i] + row[i - bpp]) & 0xff;
  } else if (type === 2) {
    if (prev) for (let i = 0; i < n; i++) row[i] = (row[i] + prev[i]) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      row[i] = (row[i] + ((left + up) >> 1)) & 0xff;
    }
  } else if (type === 4) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = i >= bpp && prev ? prev[i - bpp] : 0;
      row[i] = (row[i] + paeth(a, b, c)) & 0xff;
    }
  }
}

/** Decode a bit-depth-8, non-interlaced PNG into RGBA. */
function decodePng(buf: Uint8Array): Decoded | DecodeFail {
  if (buf.length < 8 || buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) {
    return { ok: false, why: 'not a PNG' };
  }
  let width = 0;
  let height = 0;
  let colourType = -1;
  let bitDepth = 0;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let at = 8;
  let sawIhdr = false;
  let sawIend = false;
  while (at + 8 <= buf.length) {
    const dv = new DataView(buf.buffer, buf.byteOffset + at, 8);
    const len = dv.getUint32(0);
    const type = String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
    if (at + 12 + len > buf.length) return { ok: false, why: 'truncated chunk ' + type };
    const data = buf.subarray(at + 8, at + 8 + len);
    const crc = new DataView(buf.buffer, buf.byteOffset + at + 8 + len, 4).getUint32(0);
    if (crc32(buf, at + 4, at + 8 + len) !== crc) return { ok: false, why: 'bad CRC in ' + type };
    if (type === 'IHDR') {
      const d = new DataView(data.buffer, data.byteOffset, data.length);
      width = d.getUint32(0);
      height = d.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
      sawIhdr = true;
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    at += 12 + len;
  }
  if (!sawIhdr || !sawIend) return { ok: false, why: 'missing IHDR/IEND' };
  if (bitDepth !== 8) return { ok: false, why: 'bit depth ' + bitDepth };
  if (interlace !== 0) return { ok: false, why: 'interlaced' };
  if (!(colourType in CHANNELS)) return { ok: false, why: 'colour type ' + colourType };
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const total = idat.reduce((a, p) => a + p.length, 0);
  const z = new Uint8Array(total);
  let o = 0;
  for (const p of idat) {
    z.set(p, o);
    o += p.length;
  }
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(inflateSync(z));
  } catch {
    return { ok: false, why: 'bad zlib stream' };
  }
  if (raw.length !== height * (stride + 1)) return { ok: false, why: 'wrong IDAT size' };
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const ftype = raw[y * (stride + 1)];
    if (ftype > 4) return { ok: false, why: 'bad filter ' + ftype };
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    unfilterRow(ftype, row, y === 0 ? null : prev, bpp);
    prev.set(row);
    const out = y * width * 4;
    if (colourType === 6) {
      rgba.set(row, out);
    } else if (colourType === 2) {
      for (let x = 0, s = 0, d = out; x < width; x++, s += 3, d += 4) {
        rgba[d] = row[s];
        rgba[d + 1] = row[s + 1];
        rgba[d + 2] = row[s + 2];
        rgba[d + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0, d = out; x < width; x++, d += 4) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = row[x];
        rgba[d + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0, d = out; x < width; x++, s += 2, d += 4) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = row[s];
        rgba[d + 3] = row[s + 1];
      }
    } else {
      // palette
      if (plte === null) return { ok: false, why: 'palette image without PLTE' };
      for (let x = 0, d = out; x < width; x++, d += 4) {
        const idx = row[x] * 3;
        rgba[d] = plte[idx] ?? 0;
        rgba[d + 1] = plte[idx + 1] ?? 0;
        rgba[d + 2] = plte[idx + 2] ?? 0;
        rgba[d + 3] = trns && row[x] < trns.length ? trns[row[x]] : 255;
      }
    }
  }
  return { ok: true, rgba, width, height };
}

// ------------------------------------------------------------- analysis ---

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

/** Words are little-endian RGBA packed into one uint32 (byte order safe: we only compare them). */
function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      r: word & 0xff,
      g: (word >>> 8) & 0xff,
      b: (word >>> 16) & 0xff,
      a: (word >>> 24) & 0xff,
      word,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The one fully-transparent value (grey or RGB) the image may key by tRNS
 * instead of an alpha channel: every non-opaque pixel is exactly that value
 * at alpha 0, and no opaque pixel shares the value. Null when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// -------------------------------------------------------------- palette ---

type PaletteOrder = 'count' | 'luminance' | 'first';

/** Palette entries in write order: transparent ones first (by alpha), then by `order`. */
function paletteOrder(colours: Colour[], order: PaletteOrder): Colour[] {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return 0; // stable sort keeps first-appearance order
    return y.count - x.count || x.word - y.word;
  });
}

interface PaletteForm {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: PaletteOrder): PaletteForm {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { plte, trns, indices };
}

// -------------------------------------------------------------- filters ---

/** Filter one row (PNG spec section 12). Writes into `out`. */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    if (prev) for (let i = 0; i < n; i++) out[i] = (cur[i] - prev[i]) & 0xff;
    else out.set(cur);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      out[i] = (cur[i] - ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = i >= bpp && prev ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
    }
  }
}

/** Sum of absolute values of the row's bytes read as signed (the PNG spec's minimum-sum heuristic). */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Fewest-distinct-byte-pairs heuristic cost for a filtered row. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/** How many bytes written before a row brute force compresses its trials after. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at. */
const BRUTE_LEVEL = 4;

const ZLIB_SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples),
 * each row behind its filter byte, by `choice`: a fixed filter (0-4) for every
 * row, or 'minsum', 'pairs' or 'brute' (per-row choice, lowest type on a tie).
 */
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- forms ---

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

const FILTERS_CHANNELS: FilterChoice[] = [0, 4, 'minsum', 'pairs', 'brute'];
const FILTERS_PALETTE_COUNT: FilterChoice[] = [0];
const FILTERS_PALETTE_LUM: FilterChoice[] = [0, 'minsum'];

/** The forms an image can be written in exactly. */
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS_PALETTE_COUNT],
      ['luminance', FILTERS_PALETTE_LUM],
      ['first', FILTERS_PALETTE_LUM],
    ] as Array<[PaletteOrder, FilterChoice[]]>) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}

const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

interface Screened {
  form: Form;
  choice: FilterChoice;
  data: Uint8Array;
  bytes: number; // data's zlib stream at level 6 + PLTE/tRNS chunk bytes
}

/** The screen's winner for an image: smallest at zlib level 6, first on a tie. */
function screen(rgba: Uint8Array, width: number, height: number): Screened {
  let best: Screened | null = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, ZLIB_SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, bytes };
      }
    }
  }
  return best as Screened;
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ------------------------------------------------- optimal DEFLATE -----
// A zopfli-style optimal-parsing DEFLATE encoder, written from the DEFLATE
// spec (RFC 1951) and the published zopfli approach: shortest-path parse
// over the data with a cost model from the current Huffman code lengths,
// iterated until the parse stops improving, with length-limited (15-bit)
// dynamic Huffman codes. Only the filtered bytes go through it; the PNG
// writer wraps the result in a zlib stream. Every block is verified by
// re-inflating before it is trusted, and any failure falls back to zlib.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM: Uint8Array = (() => {
  const t = new Uint8Array(259);
  for (let s = 0; s < 29; s++) {
    const max = s === 28 ? 258 : LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1;
    for (let l = LEN_BASE[s]; l <= max; l++) t[l] = s;
  }
  return t;
})();

const DIST_SYM: Uint8Array = (() => {
  const t = new Uint8Array(32769);
  for (let s = 0; s < 30; s++) {
    const max = Math.min(32768, DIST_BASE[s] + (1 << DIST_EXTRA[s]) - 1);
    for (let d = DIST_BASE[s]; d <= max; d++) t[d] = s;
  }
  return t;
})();

/** Length-limited Huffman code lengths from symbol frequencies (zlib's overflow fix). */
function huffmanLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  // Symbols with nonzero frequency, most frequent first.
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  syms.sort((a, b) => freq[b] - freq[a] || a - b);
  // Build a Huffman tree with a small binary heap; leaves are symbol ids,
  // internal nodes are indices >= n. Depth of each leaf is its code length.
  type Node = { f: number; id: number };
  const heap: Node[] = [];
  const children = new Map<number, [number, number]>();
  let nextId = n;
  const heapPush = (x: Node): void => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f <= heap[i].f) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  // Push through heapPush so the array is a real min-heap (a plain map() of
  // the frequency-sorted symbols would leave the largest on top).
  for (const s of syms) heapPush({ f: freq[s], id: s });
  const heapPop = (): Node => {
    const top = heap[0];
    const last = heap.pop() as Node;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    children.set(nextId, [a.id, b.id]);
    heapPush({ f: a.f + b.f, id: nextId });
    nextId++;
  }
  const root = heap[0].id;
  const depth = new Int16Array(n);
  const walk = (id: number, d: number): void => {
    if (id < n) {
      depth[id] = d;
      return;
    }
    const [l, r] = children.get(id) as [number, number];
    walk(l, d + 1);
    walk(r, d + 1);
  };
  walk(root, 0);
  // Count codes per length; fix any overflow past maxBits (zlib's method:
  // overflow items are first counted at maxBits, then moved down in pairs).
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  for (const s of syms) {
    if (depth[s] > maxBits) {
      overflow++;
      blCount[maxBits]++;
    } else {
      blCount[depth[s]]++;
    }
  }
  if (overflow > 0) {
    while (overflow > 0) {
      let m = maxBits - 1;
      while (blCount[m] === 0) m--;
      blCount[m]--;
      blCount[m + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    }
    // Reassign: shortest lengths to the most frequent symbols.
    let at = 0;
    for (let d = 1; d <= maxBits; d++) {
      for (let k = 0; k < blCount[d]; k++) lengths[syms[at++]] = d;
    }
    return lengths;
  }
  for (const s of syms) lengths[s] = depth[s];
  return lengths;
}

/** Canonical Huffman codes from code lengths: returns [codes, lengths]. */
function canonicalCodes(lengths: Uint8Array): { codes: Uint16Array; lengths: Uint8Array } {
  const maxBits = Math.max(1, ...lengths);
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return { codes, lengths };
}

/** Reverse the low `len` bits of `code` (DEFLATE writes Huffman codes MSB-first). */
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | ((code >> i) & 1);
  }
  return r;
}

class BitWriter {
  out: number[] = [];
  bitBuf = 0;
  bitCnt = 0;
  writeBits(code: number, len: number): void {
    this.bitBuf |= (code & ((1 << len) - 1)) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.out.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeCode(code: number, len: number): void {
    this.writeBits(reverseBits(code, len), len);
  }
  alignByte(): void {
    if (this.bitCnt > 0) {
      this.out.push(this.bitBuf & 0xff);
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

function adler32(data: Uint8Array): number {
  const MOD = 65521;
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

interface Token {
  lit: number; // literal byte, or -1 for a match
  len: number; // match length
  dist: number; // match distance
}

/** Hash-chain match finder over the whole image's filtered data. */
class Matcher {
  data: Uint8Array;
  end: number;
  head: Int32Array;
  prev: Int32Array;
  inserted = -1; // greatest position inserted so far (inserts run in order)
  constructor(data: Uint8Array) {
    this.data = data;
    this.end = data.length;
    this.head = new Int32Array(32768).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
  }
  reset(): void {
    this.head.fill(-1);
    this.prev.fill(-1);
    this.inserted = -1;
  }
  hash(pos: number): number {
    const d = this.data;
    return ((d[pos] << 10) ^ (d[pos + 1] << 5) ^ d[pos + 2]) & 32767;
  }
  insert(pos: number): void {
    if (pos <= this.inserted || pos + 2 >= this.end) return;
    this.inserted = pos;
    const h = this.hash(pos);
    this.prev[pos] = this.head[h];
    this.head[h] = pos;
  }
  /**
   * Longest match at `pos` (length at most `maxLen`), plus the best match at
   * a short distance (<= 1024) when it differs. Chain walk capped. Writes
   * into the shared `out` object (no allocation per call) and returns it.
   */
  out = { len: 0, dist: 0, len2: 0, dist2: 0 };
  longest(pos: number, maxLen: number, maxChain: number): { len: number; dist: number; len2: number; dist2: number } {
    const d = this.data;
    const limit = pos > 32768 ? pos - 32768 : 0;
    const maxPossible = Math.min(maxLen, this.end - pos);
    let best = 0;
    let bestDist = 0;
    let bestShort = 0;
    let bestShortDist = 0;
    if (maxPossible < 3 || pos + 2 >= this.end) {
      this.out.len = 0;
      this.out.dist = 0;
      this.out.len2 = 0;
      this.out.dist2 = 0;
      return this.out;
    }
    let cand = this.head[this.hash(pos)];
    if (cand === pos) cand = this.prev[pos]; // the position itself may already be inserted: skip it
    let chain = maxChain;
    while (cand >= limit && cand < pos && chain-- > 0) {
      // Quick reject on the bytes just past the current best length.
      if (best > 0 && d[cand + best] !== d[pos + best]) {
        cand = this.prev[cand];
        continue;
      }
      let len = 0;
      while (len < maxPossible && d[cand + len] === d[pos + len]) len++;
      if (len > best) {
        best = len;
        bestDist = pos - cand;
        if (best >= 128) break; // nice length: good enough
      }
      const dist = pos - cand;
      if (dist <= 1024 && len > bestShort) {
        bestShort = len;
        bestShortDist = dist;
      }
      cand = this.prev[cand];
    }
    this.out.len = best;
    this.out.dist = bestDist;
    this.out.len2 = bestShort;
    this.out.dist2 = bestShortDist;
    return this.out;
  }
}

/**
 * Greedy lazy parse: at each position, take the longest match unless the
 * next position has a longer one (then emit a literal). Used for the first
 * cost model and as the fallback parse when the optimal parse runs out of time.
 */
function greedyParse(m: Matcher, start: number, end: number): Token[] {
  const tokens: Token[] = [];
  const d = m.data;
  let pos = start;
  while (pos < end) {
    m.insert(pos);
    const maxLen = Math.min(258, end - pos);
    // Destructure at once: longest() reuses one shared result object.
    const { len: curLen, dist: curDist } = pos + 2 < end ? m.longest(pos, maxLen, 256) : { len: 0, dist: 0 };
    if (curLen >= 3 && pos + 1 < end) {
      // Lazy: peek at the next position; a longer match there wins a literal.
      m.insert(pos + 1);
      const { len: nextLen } = pos + 3 < end ? m.longest(pos + 1, Math.min(258, end - pos - 1), 256) : { len: 0, dist: 0 };
      if (nextLen > curLen) {
        tokens.push({ lit: d[pos], len: 0, dist: 0 });
        pos++;
        continue;
      }
    }
    if (curLen >= 3) {
      tokens.push({ lit: -1, len: curLen, dist: curDist });
      for (let k = 1; k < curLen; k++) m.insert(pos + k);
      pos += curLen;
    } else {
      tokens.push({ lit: d[pos], len: 0, dist: 0 });
      pos++;
    }
  }
  return tokens;
}

/** Cost of a length in bits under the current code lengths. */
function lengthCost(len: number, litCosts: Float64Array): number {
  const s = LEN_SYM[len];
  return litCosts[257 + s] + LEN_EXTRA[s];
}

interface ParseCosts {
  lit: Float64Array; // bit cost per literal/length symbol (286)
  len: Float64Array; // bit cost per match length 3..258
  dist: Float64Array; // bit cost per distance 1..32768
}

function costsOf(litLengths: Uint8Array, distLengths: Uint8Array): ParseCosts {
  const lit = new Float64Array(286);
  for (let i = 0; i < 286; i++) lit[i] = litLengths[i] === 0 ? 30 : litLengths[i];
  const len = new Float64Array(259);
  for (let l = 3; l <= 258; l++) len[l] = lengthCost(l, lit);
  const dist = new Float64Array(32769);
  for (let dd = 1; dd <= 32768; dd++) {
    const s = DIST_SYM[dd];
    dist[dd] = (distLengths[s] === 0 ? 30 : distLengths[s]) + DIST_EXTRA[s];
  }
  return { lit, len, dist };
}

/**
 * Shortest-path (optimal) parse of data[start..end) under `costs`.
 * Deterministic: no clock is read anywhere in this program (the rules
 * require two executions to write the same bytes, so the wall is budgeted
 * by work, never by time).
 */
function optimalParse(m: Matcher, start: number, end: number, costs: ParseCosts): Token[] {
  const n = end - start;
  const d = m.data;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prevLen = new Int16Array(n + 1); // 0 = literal, else match length
  const prevDist = new Int32Array(n + 1);
  cost[0] = 0;
  const litC = costs.lit;
  const lenC = costs.len;
  const distC = costs.dist;
  // Try one candidate (length, distance) pair from position i: every length
  // that is the longest in its length-symbol range up to L (within a range
  // the bit cost is identical, so the longest dominates the shorter ones).
  // Lengths are generated in ascending order, so a duplicate is just a
  // repeat of the previous value.
  const tryCandidate = (i: number, ci: number, L: number, D: number): void => {
    const dc = distC[D];
    let prev = -1;
    for (let s = 0; s < 29; s++) {
      if (LEN_BASE[s] > L) break;
      const top = s === 28 ? 258 : LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1;
      const candLen = Math.min(L, top);
      if (candLen < 3 || candLen === prev) continue;
      prev = candLen;
      const c = ci + lenC[candLen] + dc;
      if (c < cost[i + candLen]) {
        cost[i + candLen] = c;
        prevLen[i + candLen] = candLen;
        prevDist[i + candLen] = D;
      }
    }
  };
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const pos = start + i;
    m.insert(pos);
    // Literal.
    const nc = ci + litC[d[pos]];
    if (nc < cost[i + 1]) {
      cost[i + 1] = nc;
      prevLen[i + 1] = 0;
    }
    // Matches.
    if (pos + 2 < end) {
      const maxLen = Math.min(258, end - pos);
      const mo = m.longest(pos, maxLen, 256);
      if (mo.len >= 3) tryCandidate(i, ci, mo.len, mo.dist);
      if (mo.len2 >= 3 && (mo.len2 !== mo.len || mo.dist2 !== mo.dist)) tryCandidate(i, ci, mo.len2, mo.dist2);
    }
  }
  // Backtrack.
  const tokens: Token[] = [];
  let i = n;
  while (i > 0) {
    const l = prevLen[i];
    if (l === 0) {
      tokens.push({ lit: d[start + i - 1], len: 0, dist: 0 });
      i--;
    } else {
      tokens.push({ lit: -1, len: l, dist: prevDist[i] });
      i -= l;
    }
  }
  tokens.reverse();
  return tokens;
}

function countFrequencies(tokens: Token[]): { litFreq: Uint32Array; distFreq: Uint32Array } {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (const t of tokens) {
    if (t.lit >= 0) litFreq[t.lit]++;
    else {
      litFreq[257 + LEN_SYM[t.len]]++;
      distFreq[DIST_SYM[t.dist]]++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

// Fixed-Huffman code lengths (RFC 1951 section 3.2.6).
const FIXED_LIT: Uint8Array = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 288; i++) l[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return l;
})();
const FIXED_DIST: Uint8Array = new Uint8Array(30).fill(5);

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * Write one DEFLATE block into the shared writer, dynamic Huffman when that
 * is smaller than fixed Huffman. Sizes are counted arithmetically first;
 * blocks are not byte-aligned, so the chosen form is written straight into `w`.
 */
function writeBlock(w: BitWriter, tokens: Token[], isLast: boolean): void {
  const { litFreq, distFreq } = countFrequencies(tokens);
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  // Trim trailing zero lengths (keep at least 257 litlen / 1 dist codes).
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  if (distFreq.every((f) => f === 0)) {
    // No matches at all: the decoder still needs one distance code.
    distLengths[0] = 1;
    hdist = 1;
  }
  // RLE-encode the litlen+dist code lengths into code-length symbols.
  const allLengths: number[] = [];
  for (let i = 0; i < hlit; i++) allLengths.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) allLengths.push(distLengths[i]);
  const clSyms: number[] = [];
  const clExtra: number[] = [];
  {
    let i = 0;
    while (i < allLengths.length) {
      const v = allLengths[i];
      let run = 1;
      while (i + run < allLengths.length && allLengths[i + run] === v) run++;
      const start = i;
      if (v === 0) {
        let r = run;
        while (r >= 11) {
          const take = Math.min(r, 138);
          clSyms.push(18);
          clExtra.push(take - 11);
          r -= take;
        }
        if (r >= 3) {
          clSyms.push(17);
          clExtra.push(r - 3);
          r = 0;
        }
        while (r > 0) {
          clSyms.push(0);
          clExtra.push(0);
          r--;
        }
      } else {
        clSyms.push(v);
        clExtra.push(0);
        let r = run - 1;
        while (r >= 3) {
          const take = Math.min(r, 6);
          clSyms.push(16);
          clExtra.push(take - 3);
          r -= take;
        }
        while (r > 0) {
          clSyms.push(v);
          clExtra.push(0);
          r--;
        }
      }
      i = start + run;
    }
  }
  const clFreq = new Uint32Array(19);
  for (const s of clSyms) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  const cl = canonicalCodes(clLengths);
  const lit = canonicalCodes(litLengths);
  const dist = canonicalCodes(distLengths);

  // Bit counts of both encodings (header + tokens + end-of-block).
  const tokenBits = (lens: Uint8Array, dlens: Uint8Array): number => {
    let bits = 0;
    for (const t of tokens) {
      if (t.lit >= 0) {
        bits += lens[t.lit];
      } else {
        const s = LEN_SYM[t.len];
        bits += lens[257 + s] + LEN_EXTRA[s];
        const ds = DIST_SYM[t.dist];
        bits += dlens[ds] + DIST_EXTRA[ds];
      }
    }
    return bits + lens[256];
  };
  let dynBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (let i = 0; i < clSyms.length; i++) {
    const s = clSyms[i];
    dynBits += clLengths[s];
    if (s === 16) dynBits += 2;
    else if (s === 17) dynBits += 3;
    else if (s === 18) dynBits += 7;
  }
  dynBits += tokenBits(litLengths, distLengths);
  const fixBits = 3 + tokenBits(FIXED_LIT, FIXED_DIST);

  const useDyn = dynBits <= fixBits;
  w.writeBits(isLast ? 1 : 0, 1);
  if (useDyn) {
    w.writeBits(2, 2); // dynamic Huffman
    w.writeBits(hlit - 257, 5);
    w.writeBits(hdist - 1, 5);
    w.writeBits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) w.writeBits(clLengths[CL_ORDER[i]], 3);
    for (let i = 0; i < clSyms.length; i++) {
      const s = clSyms[i];
      w.writeCode(cl.codes[s], clLengths[s]);
      if (s === 16) w.writeBits(clExtra[i], 2);
      else if (s === 17) w.writeBits(clExtra[i], 3);
      else if (s === 18) w.writeBits(clExtra[i], 7);
    }
    for (const t of tokens) {
      if (t.lit >= 0) {
        w.writeCode(lit.codes[t.lit], litLengths[t.lit]);
      } else {
        const s = LEN_SYM[t.len];
        w.writeCode(lit.codes[257 + s], litLengths[257 + s]);
        if (LEN_EXTRA[s] > 0) w.writeBits(t.len - LEN_BASE[s], LEN_EXTRA[s]);
        const ds = DIST_SYM[t.dist];
        w.writeCode(dist.codes[ds], distLengths[ds]);
        if (DIST_EXTRA[ds] > 0) w.writeBits(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    w.writeCode(lit.codes[256], litLengths[256]);
  } else {
    const fixLit = canonicalCodes(FIXED_LIT);
    const fixDist = canonicalCodes(FIXED_DIST);
    w.writeBits(1, 2); // fixed Huffman
    for (const t of tokens) {
      if (t.lit >= 0) {
        w.writeCode(fixLit.codes[t.lit], FIXED_LIT[t.lit]);
      } else {
        const s = LEN_SYM[t.len];
        w.writeCode(fixLit.codes[257 + s], FIXED_LIT[257 + s]);
        if (LEN_EXTRA[s] > 0) w.writeBits(t.len - LEN_BASE[s], LEN_EXTRA[s]);
        const ds = DIST_SYM[t.dist];
        w.writeCode(fixDist.codes[ds], 5);
        if (DIST_EXTRA[ds] > 0) w.writeBits(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    w.writeCode(fixLit.codes[256], FIXED_LIT[256]);
  }
}

/**
 * Compress `data` with the optimal parser, spending at most `budget`
 * positions of optimal parsing (shared across images by the caller, so the
 * whole run's work is bounded deterministically). A block the budget does
 * not cover keeps the greedy parse. Returns null only when the result fails
 * its re-inflate verification, and the caller then keeps zlib's stream.
 */
function deflateOptimal(data: Uint8Array, budget: { remaining: number }): Uint8Array | null {
  const BLOCK = 262144;
  const m = new Matcher(data);
  const w = new BitWriter();
  let pos = 0;
  while (pos < data.length) {
    const end = Math.min(data.length, pos + BLOCK);
    const isLast = end === data.length;
    // First pass: greedy parse for initial frequencies. Prime the matcher
    // with the 32 KiB before this block: DEFLATE's window reaches that far
    // back, and matches may start in the previous block.
    m.reset();
    for (let p = Math.max(0, pos - 32768); p < pos; p++) m.insert(p);
    let tokens: Token[] = greedyParse(m, pos, end);
    if (budget.remaining >= end - pos) {
      // One optimal parse under the greedy parse's cost model. A second
      // iteration buys ~0.7% and costs as much as the first, so it is not
      // worth it when eight images share one wall budget.
      budget.remaining -= end - pos;
      const { litFreq: lf, distFreq: df } = countFrequencies(tokens);
      const litLengths = huffmanLengths(lf, 15);
      const distLengths = huffmanLengths(df, 15);
      const costs = costsOf(litLengths, distLengths);
      m.reset();
      for (let p = Math.max(0, pos - 32768); p < pos; p++) m.insert(p);
      tokens = optimalParse(m, pos, end, costs);
    }
    writeBlock(w, tokens, isLast);
    pos = end;
  }
  w.alignByte();
  const body = w.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  // Verify by re-inflating before trusting it.
  try {
    const back = new Uint8Array(inflateSync(out));
    if (back.length !== data.length) return null;
    for (let i = 0; i < data.length; i++) if (back[i] !== data[i]) return null;
  } catch {
    return null;
  }
  return out;
}

// ----------------------------------------------------------------- main ---

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Optimal-parsing budget for the whole run, in filtered-data positions.
 * The wall is budgeted by work, never by the clock: two executions must
 * write the same bytes, so no Date.now() appears anywhere in this program.
 * 12,000,000 positions is about 17 s of optimal parsing here, leaving the
 * screen (~10 s) and the greedy/zlib passes well inside the 60 s wall. */
const OPT_POSITIONS = 12000000;

interface Winner {
  id: string;
  width: number;
  height: number;
  form: Form;
  data: Uint8Array;
  zlibBest: Uint8Array;
}

// Phase 1: screen every instance (form + filters at zlib level 6).
const winners: Winner[] = [];
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const win = screen(image.rgba, image.width, image.height);
  let bestIdat: Uint8Array | null = null;
  let bestLen = Infinity;
  for (const opts of [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  ]) {
    const z = new Uint8Array(deflateSync(win.data, opts));
    if (z.length < bestLen) {
      bestLen = z.length;
      bestIdat = z;
    }
  }
  winners.push({ id, width: image.width, height: image.height, form: win.form, data: win.data, zlibBest: bestIdat as Uint8Array });
}

// Phase 2: the optimal-parsing deflate, sharing one deterministic work
// budget. Images go in order of zlib's bytes per filtered byte, highest
// first: the optimal parse gains the most where zlib struggles most per
// byte (smooth grey gradients, rich photo patches), and the least where
// zlib already squeezes the data dry. Any image the budget does not reach
// keeps zlib's best.
const order = [...winners].sort((a, b) => b.zlibBest.length / b.data.length - a.zlibBest.length / a.data.length);
const budget = { remaining: OPT_POSITIONS };
for (const w of order) {
  if (budget.remaining <= 0) break;
  const opt = deflateOptimal(w.data, budget);
  if (opt !== null && opt.length < w.zlibBest.length) {
    w.zlibBest = opt;
  }
}

for (const w of winners) {
  mkdirSync(join(O, w.id), { recursive: true });
  writeFileSync(join(O, w.id, 'image.png'), pngOfForm(w.width, w.height, w.form, w.zlibBest));
}
