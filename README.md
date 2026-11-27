[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/daniular/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/daniular/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# PNG Squeeze

A lossless PNG re-encoder for the make.fun "Squeeze screenshots into the
smallest PNG" bounty. One program, Node 22, standard library only: it reads
every 1280x720 RGBA screenshot in `/input/<id>/image.png` and writes the same
pixels back as the smallest PNG it can find, losslessly, to
`/output/<id>/image.png`.

## How it squeezes

- **Colour-type reduction.** A picture with at most 256 colours becomes a
  palette PNG (transparent entries first, so tRNS stays short); a grey
  picture becomes grey or grey+alpha; an opaque picture drops the alpha
  channel; a picture with a single transparent value keys it by tRNS. RGBA
  is only the last resort.
- **Filter screening.** For each form it tries every fixed filter, a
  minimum-sum adaptive choice, a fewest-pairs adaptive choice, and a
  brute-force per-row choice that weighs each filter by actually deflating
  the row — then keeps the smallest level-6 stream.
- **Final deflate.** The two best screened candidates are re-deflated under
  several zlib settings (level 9, memLevel 9/8, filtered strategy), and the
  screened winner is also tried through an optimal-parsing deflate written
  for this entry (hash-chain matches, dynamic-programming parse in the manner
  of zopfli, dynamic Huffman blocks) — the smallest stream wins.

Everything is deterministic — no clock, no randomness — so two runs write
the same bytes. The whole set of 8 fits the 60-second wall budget.

## Run locally

```
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT — see `LICENSE`.
