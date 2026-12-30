# lastlinekept

[![make.fun bounty](https://make.fun/badge/u-hazel-marten-61-8892-last-line-deduper-fastest-node-36dbe133.svg)](https://make.fun/bounty/u-hazel-marten-61-8892-last-line-deduper-fastest-node-36dbe133)
[![make.fun rank](https://make.fun/badge/u-hazel-marten-61-8892-last-line-deduper-fastest-node-36dbe133/visioyou/lastlinekept/rank.svg)](https://make.fun/bounty/u-hazel-marten-61-8892-last-line-deduper-fastest-node-36dbe133/leaderboard)
[![make.fun reward](https://make.fun/badge/u-hazel-marten-61-8892-last-line-deduper-fastest-node-36dbe133/visioyou/lastlinekept/reward.svg)](https://make.fun/bounty/u-hazel-marten-61-8892-last-line-deduper-fastest-node-36dbe133)

Keep one copy of each distinct line — its **last** occurrence — in the order
those last occurrences appear in the input. Comparison is byte-exact: only LF
(byte 10) separates lines, and every other byte (BOM, tabs, spaces, accents,
U+2028, CR) is ordinary data that is never altered. An empty file produces an
empty output, a final line without LF still counts as a line, a trailing LF
does not create an extra empty line, and empty lines elsewhere are real lines
that take part in deduplication. The input is assumed to contain no NUL bytes.

## How it works

The first 16 KiB are sampled to estimate the line count, average line length,
the fraction of lines longer than 12 bytes, and — from the sample's collision
rate — how many distinct lines the whole file likely contains. The sample
only picks a strategy and initial table sizes; both strategies are correct
for any input, so an unrepresentative sample can only cost speed, never
correctness.

- **Byte-scan path** (sampled average up to ~48 bytes, or up to 128 bytes
  when most lines look distinct): a single backward pass over the raw bytes,
  so the first time a line is seen from the end is its last occurrence.
  Lines of at most 12 bytes are packed exactly into three 32-bit words by a
  shift register while scanning (zero padding is unambiguous because no byte
  is NUL, and the first word is never zero, so an all-zero slot marks an
  empty hash-table slot). Those words live in an open-addressing hash table
  interleaved with stride 3 in one `Int32Array`; the hash mixes all three
  words with two `Math.imul` rounds and a multiply-xorshift finalizer —
  which keeps structured keys with common prefixes, and small tables, from
  clustering — and collisions resolve with triangular probing. Lines longer
  than 12 bytes go to a second stride-3 table keyed by a full-content
  chunked hash plus the line's offset and length, verified byte-for-byte on
  a hash match, so no string is ever allocated for them. Both tables are
  sized from the sampled estimates (power of two, 1024 up to 2097152) and
  double when the load would pass 0.85. The empty line is tracked with a
  separate flag. Kept lines are recorded as offset+length pairs in growing
  typed arrays; if every line turned out distinct the input buffer is
  returned as-is, otherwise kept lines are emitted forward into one
  pre-sized buffer, coalescing adjacent kept lines into single copy runs
  when most of the input survives.
- **Split path** (long, duplicate-heavy lines): the buffer is decoded as
  latin1 — a one-to-one byte-to-code-point mapping, so string equality is
  byte equality — split on LF, and walked backwards with a `Set`, using a
  single `add` per line (a size change marks a last occurrence). Kept lines
  are reversed and joined, with the same all-distinct shortcut returning
  the input untouched.

No dependencies; plain Node 22 with erasable TypeScript syntax only.

## Run

```sh
node main.ts
```

Reads each `<id>.in` file in `/input` and writes the deduplicated result to
`/output/<id>.out`, creating `/output` if it does not exist.
