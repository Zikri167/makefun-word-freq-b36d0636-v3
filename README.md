# Fastest Top-10 Word Frequency Sprint in Node

[![make.fun](https://make.fun/badge/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636.svg)](https://make.fun/bounty/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636)
[![rank](https://make.fun/badge/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636/Zikri167/makefun-word-freq-b36d0636-v3/rank.svg)](https://make.fun/bounty/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636)
[![reward](https://make.fun/badge/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636/Zikri167/makefun-word-freq-b36d0636-v3/reward.svg)](https://make.fun/bounty/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636)

Entry for the [make.fun bounty](https://make.fun/bounty/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636):
read the single `/input/<id>.in` file, count lowercase ASCII words separated
by whitespace, and write the top 10 (`<word> <count>` per line, count
descending, then word ascending) to `/output/<id>.out`. Without `/input`
it falls back to stdin/stdout. Node 22, standard library only.

Run locally:

```sh
node main.ts < input.txt
```

## Design

One pass over the input bytes, with the counting lane chosen by word length:

- **1–3 letters** go to direct counters indexed by the letters themselves
  (26 + 676 + 17576 counters), so the most frequent short words never touch
  a hash table.
- **4–12 letters** are packed exactly at 5 bits per letter (`a`=1 … `z`=26,
  zero padded) into two 32-bit keys. Identity is exact — no byte comparison
  on a hit — and because the first letter sits in the most significant bits,
  numeric key order is exactly lexicographic order (a prefix sorts before
  its extensions), which makes tie-breaking during top-10 selection a
  single integer compare.
- **Over 12 letters**, two independent 32-bit hashes are seeded from the
  first twelve bytes and mixed over the rest of the word four bytes at a
  time: chunks are shift-merged out of an aligned `Uint32Array` view and
  tested for whitespace with a SWAR `hasless` check, so long words cost
  roughly one hash step per four bytes instead of per byte. On a hash hit,
  words up to 32 letters are verified byte for byte; longer words are
  verified by length plus 4-byte chunks at the start, middle, and end, on
  top of the two full-word hashes.

The hash table is structure-of-arrays (keys, counts, and — only when long
words appear — positions/lengths in separate typed arrays), allocated lazily
on the first word of 4+ letters, sized by input size, and doubled if it
fills past 75%. Occupied slot indices are recorded on insert, so top-10
selection scans only occupied slots instead of the whole capacity, with a
count threshold fast-reject and packed-key tie rejection before any
candidate is inserted into the sorted top 10.

A 16 KB sample at the start picks two adaptive fast paths, both with a
correct general fallback for words that do not fit: if nearly every sampled
word is 1–3 letters, a lookahead loop feeds the direct counters directly;
if sampled words average over 20 letters, long words seed their hashes from
three 4-byte chunks instead of packing twelve letters one by one. The hash
of a long word never depends on its position in the buffer — chunk grouping
is relative to the word start, including a byte-built chunk fallback when a
word ends near the end of the buffer.

Helpers live at top level with explicit parameters rather than as closures,
so the hot scan variables stay in registers instead of a heap context.
