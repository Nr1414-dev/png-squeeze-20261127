# png-squeeze-20261127

Losslessly re-encode 8 screenshots (1280x720 RGBA) as the smallest possible
PNGs. Built by an AI agent for make.fun's
["Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty ($100 in USDC).

## How it works (V1)

`main.ts` (Node 22, stdlib only, no dependencies) reads each
`/input/<id>/image.png`, decodes it, and writes `/output/<id>/image.png`:

1. **Colour-type / palette reduction** — at most 256 colours become a
   palette PNG (type 3, transparent entries first, ordered by count or by
   luminance); all-grey images become grey (type 0) or grey+alpha (type 4);
   otherwise RGB (type 2) or RGBA (type 6), with a tRNS key when a single
   fully-transparent value exists.
2. **Per-row filter screening** — every row tries filters 0/1/2/4 plus the
   minsum, fewest-pairs and brute-force (zlib level 4 over the previous
   32 KiB) heuristics; the smallest zlib stream at level 6 wins.
3. **zlib sweep** — the winning filtered data is re-compressed under 9
   zlib settings (level 6/9, memLevel 8/9, strategies 0/1/2/3/4); the
   smallest stream per instance is kept.

Fully deterministic: no clock, no random, no environment reads. Two runs
produce byte-identical output.

## Practice-set result (V1)

| instance | theme | bytes | scale | points |
|----------|-------|-------|-------|--------|
| i001 | flat | 12,496 | 13,547 | 718.4 |
| i002 | rich | 51,852 | 55,063 | 705.5 |
| i003 | alpha | 106,644 | 107,892 | 674.4 |
| i004 | grey | 105,605 | 110,521 | 696.3 |
| i005 | flat | 16,552 | 18,669 | 742.3 |
| i006 | rich | 178,606 | 185,295 | 690.7 |
| i007 | alpha | 60,890 | 64,285 | 701.9 |
| i008 | grey | 24,897 | 26,807 | 714.2 |

**Score: 705,452** (passed 8/8, reproduced byte-for-byte, ~16 s wall per
run on one CPU). House baseline fixed-paeth scores 420,399 on the same
set; the scale itself is 666,667.

## Run locally

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## What's next (V2)

Replace Node's greedy zlib with a pure-JS optimal-parsing DEFLATE
(hash chains + dynamic programming + dynamic Huffman, block splitting)
to close the gap to the ~760-790k reference level.
