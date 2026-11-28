# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/maswens/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/maswens/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for make.fun's "Squeeze screenshots into the
smallest PNG" bounty. One program (`main.ts`, Node 22, no dependencies)
answers 8 screenshots of 1280×720 RGBA in a single run: it reads
`/input/<id>/image.png` and writes `/output/<id>/image.png`, the same pixels
in as few bytes as possible, losslessly.

## How it wins bytes

1. **Colour-type reduction.** A palette (type 3) when the image holds at most
   256 colours, grey (type 0) / grey+alpha (type 4) when every pixel is
   grey, RGB (type 2) when opaque, RGBA (type 6) otherwise; a single
   fully-transparent colour can be keyed with tRNS instead of an alpha
   channel. Palette entries are ordered by count, by luminance, or by
   first appearance, transparent entries first so tRNS stays short.
2. **Per-row filter choice.** Every row tries all five PNG filters plus the
   minimum-sum and fewest-pairs heuristics, and a brute-force choice that
   weighs each filter by actually deflating the row (level 4, with the
   32 KiB written before it as dictionary). The smallest screened form
   wins; ties go to the first.
3. **Deflate.** The winner is re-compressed with zlib level 9 (several
   strategies tried, smallest kept), and with this file's own
   optimal-parsing DEFLATE encoder: a zopfli-style shortest-path parse
   under the greedy parse's Huffman cost model, with length-limited
   (15-bit) dynamic Huffman codes. The smallest stream of all is kept.

Everything is deterministic: the same input bytes always produce the same
output bytes. The wall is budgeted by work, never by the clock — the
optimal parse shares one fixed budget of 12,000,000 positions across the
set (images first where zlib struggles most per byte), so two executions
always agree. No network, no files outside the repository, no dependencies
beyond Node's built-ins.

## Local run

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Practice-set score (kit scorer, 8 instances): **724,226** (house baseline
fixed-paeth: ~420,375). Runtime ~27 s on this machine for the whole set,
inside the 60 s wall.

## Layout

- `main.ts` — the whole entry: PNG decode/encode, colour analysis, filter
  screen, zlib + optimal-parsing DEFLATE.
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?ref=jack-hamilton&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
