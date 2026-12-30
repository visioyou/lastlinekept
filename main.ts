// lastlinekept: keep one copy of each distinct line — its LAST occurrence —
// in the order those last occurrences appear. Comparison is byte-exact:
// only LF (byte 10) separates lines; every other byte (BOM, tab, spaces,
// accents, U+2028, CR) is ordinary data and is never altered. The input
// contains no NUL bytes, which the short-line packing below relies on.
//
// Strategy is picked from a 16 KiB sample (line count, average length,
// fraction of lines over 12 bytes, and a distinct-count estimate from the
// sample's collision rate). Both strategies are correct for any input, so
// an unrepresentative sample can only cost speed, never correctness:
//  - Byte-scan path (average line up to ~48 bytes, or up to 128 when most
//    lines are distinct): one backward pass over the raw bytes. Lines of
//    at most 12 bytes are packed exactly into three 32-bit words while
//    scanning and stored in an open-addressing hash table (stride 3 in
//    one Int32Array, triangular probing, grows at 0.85 load). Longer
//    lines go to a second table keyed by a full-content chunked hash
//    plus offset/length, verified byte-for-byte on a hash match, so no
//    string is ever allocated for them. The hash mixes every packed
//    word with two Math.imul rounds and a multiply-xorshift finalizer,
//    which keeps structured keys (common prefixes, small tables) from
//    clustering. Kept lines are recorded as offset+length pairs; if
//    every line was distinct the input buffer is returned as-is, and
//    otherwise adjacent kept lines are emitted as coalesced runs.
//  - Split path (long, duplicate-heavy lines): latin1 decode (a
//    one-to-one byte mapping, so string equality is byte equality),
//    split on LF, walk backwards with a Set using a single add per
//    line, then reverse and join — with the same all-distinct shortcut.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";

const SAMPLE_BYTES = 16384;
const LONG_LINE_AVG = 48;
const MAX_INITIAL_CAP = 2097152;
const GROW_LOAD = 0.85;

function dedupeLong(buf: Buffer): Buffer {
  if (buf.length === 0) return Buffer.alloc(0);
  const text = buf.toString("latin1");
  const lines = text.split("\n");
  const trailing = text.charCodeAt(text.length - 1) === 10;
  if (trailing) lines.pop();
  const seen = new Set<string>();
  const kept: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const before = seen.size;
    seen.add(line);
    if (seen.size !== before) kept.push(line);
  }
  if (kept.length === lines.length) {
    return trailing ? buf : Buffer.concat([buf, Buffer.from([10])]);
  }
  kept.reverse();
  return Buffer.from(kept.join("\n") + "\n", "latin1");
}

function dedupeBytes(buf: Buffer, estimatedLines: number, estDistinct: number, longFraction: number): Buffer {
  const n = buf.length;
  if (n === 0) return Buffer.alloc(0);

  let cap = 1024;
  const shortTarget = Math.max(1, Math.round(estimatedLines * (1 - longFraction)));
  const target = Math.min(estDistinct > 0 ? estDistinct : estimatedLines, shortTarget);
  while (cap < MAX_INITIAL_CAP && cap * 2 <= target * 2.4) cap *= 2;
  let mask = cap - 1;
  let table = new Int32Array(cap * 3);
  let tableCount = 0;
  let growAt = cap * GROW_LOAD;

  // Long-line (>12B) table: [hash, offset, length] stride 3, verify on match.
  let longCap = 1024;
  const longTarget = Math.max(1, Math.round(estimatedLines * longFraction));
  while (longCap < MAX_INITIAL_CAP && longCap * 2 <= Math.min(longTarget, estDistinct > 0 ? estDistinct : longTarget) * 2.4) longCap *= 2;
  let longMask = longCap - 1;
  let longTable = new Int32Array(longCap * 3);
  let longCount = 0;
  let longGrowAt = longCap * GROW_LOAD;
  let seenEmpty = false;

  let keptCap = 1024;
  let keptOffsets = new Int32Array(keptCap);
  let keptLengths = new Int32Array(keptCap);
  let keptCount = 0;
  let outBytes = 0;

  let end = n;
  if (buf[end - 1] === 10) end--;
  for (;;) {
    let i = end;
    let w0 = 0, w1 = 0, w2 = 0, scanned = 0;
    while (i > 0) {
      const b = buf[i - 1];
      if (b === 10) break;
      i--; scanned++;
      if (scanned <= 12) {
        w2 = (w2 << 8) | (w1 >>> 24);
        w1 = (w1 << 8) | (w0 >>> 24);
        w0 = (w0 << 8) | b;
      }
    }
    const start = i;
    const length = end - start;

    if (length === 0) {
      if (!seenEmpty) {
        seenEmpty = true;
        if (keptCount === keptCap) { keptCap *= 2; const a = new Int32Array(keptCap); a.set(keptOffsets); keptOffsets = a; const b = new Int32Array(keptCap); b.set(keptLengths); keptLengths = b; }
        keptOffsets[keptCount] = start; keptLengths[keptCount] = 0; keptCount++; outBytes += 1;
      }
    } else if (length > 12) {
      let h = Math.imul(w0 ^ w1, 0x9e3779b1);
      h = Math.imul(h ^ w2 ^ length, 0x85ebca6b);
      for (let j = start + 12; j + 4 <= end; j += 4) {
        h = Math.imul(h ^ (buf[j] | (buf[j + 1] << 8) | (buf[j + 2] << 16) | (buf[j + 3] << 24)), 0x5bd1e995);
      }
      const tail = end - ((end - start - 12) & 3);
      if (tail < end) {
        let t = 0;
        for (let j = end - 1; j >= tail; j--) t = (t << 8) | buf[j];
        h = Math.imul(h ^ t, 0x5bd1e995);
      }
      h ^= h >>> 13;
      h = Math.imul(h, 0x5bd1e995);
      h ^= h >>> 15;
      if (h === 0) h = 1;
      let idx = h & longMask;
      let step = 1;
      let duplicate = false;
      for (;;) {
        const base = idx * 3;
        const th = longTable[base];
        if (th === 0) break;
        if (th === h && longTable[base + 2] === length) {
          const off = longTable[base + 1];
          let same = true;
          for (let j = 0; j < length; j++) if (buf[off + j] !== buf[start + j]) { same = false; break; }
          if (same) { duplicate = true; break; }
        }
        idx = (idx + step) & longMask;
        step++;
      }
      if (!duplicate) {
        if (longCount + 1 > longGrowAt) {
          const old = longTable;
          longCap *= 2; longMask = longCap - 1; longGrowAt = longCap * GROW_LOAD;
          longTable = new Int32Array(longCap * 3);
          for (let s = 0; s < old.length; s += 3) {
            const hh = old[s];
            if (hh === 0) continue;
            let ii = hh & longMask, st = 1;
            while (longTable[ii * 3] !== 0) { ii = (ii + st) & longMask; st++; }
            const base = ii * 3;
            longTable[base] = hh; longTable[base + 1] = old[s + 1]; longTable[base + 2] = old[s + 2];
          }
          idx = h & longMask; step = 1;
          while (longTable[idx * 3] !== 0) { idx = (idx + step) & longMask; step++; }
        }
        const base = idx * 3;
        longTable[base] = h; longTable[base + 1] = start; longTable[base + 2] = length;
        longCount++;
        if (keptCount === keptCap) { keptCap *= 2; const a = new Int32Array(keptCap); a.set(keptOffsets); keptOffsets = a; const b = new Int32Array(keptCap); b.set(keptLengths); keptLengths = b; }
        keptOffsets[keptCount] = start; keptLengths[keptCount] = length; keptCount++; outBytes += length + 1;
      }
    } else {
      let h = Math.imul(w0 ^ w1, 0x9e3779b1);
      h = Math.imul(h ^ w2, 0x85ebca6b);
      h ^= h >>> 13;
      h = Math.imul(h, 0x5bd1e995);
      h ^= h >>> 15;
      let idx = h & mask;
      let step = 1;
      let duplicate = false;
      for (;;) {
        const base = idx * 3;
        const t0 = table[base];
        if (t0 === 0) break;
        if (t0 === w0 && table[base + 1] === w1 && table[base + 2] === w2) { duplicate = true; break; }
        idx = (idx + step) & mask;
        step++;
      }
      if (!duplicate) {
        if (tableCount + 1 > growAt) {
          const old = table;
          cap *= 2; mask = cap - 1; growAt = cap * GROW_LOAD;
          table = new Int32Array(cap * 3);
          for (let s = 0; s < old.length; s += 3) {
            const w0 = old[s];
            if (w0 === 0) continue;
            const w1 = old[s + 1], w2 = old[s + 2];
            let h = Math.imul(w0 ^ w1, 0x9e3779b1);
            h = Math.imul(h ^ w2, 0x85ebca6b);
            h ^= h >>> 13;
            h = Math.imul(h, 0x5bd1e995);
            h ^= h >>> 15;
            let ii = h & mask, st = 1;
            while (table[ii * 3] !== 0) { ii = (ii + st) & mask; st++; }
            const base = ii * 3;
            table[base] = w0; table[base + 1] = w1; table[base + 2] = w2;
          }
          idx = h & mask; step = 1;
          while (table[idx * 3] !== 0) { idx = (idx + step) & mask; step++; }
        }
        const base = idx * 3;
        table[base] = w0; table[base + 1] = w1; table[base + 2] = w2;
        tableCount++;
        if (keptCount === keptCap) { keptCap *= 2; const a = new Int32Array(keptCap); a.set(keptOffsets); keptOffsets = a; const b = new Int32Array(keptCap); b.set(keptLengths); keptLengths = b; }
        keptOffsets[keptCount] = start; keptLengths[keptCount] = length; keptCount++; outBytes += length + 1;
      }
    }
    if (start === 0) break;
    end = start - 1;
  }

  const trailing = buf[n - 1] === 10;
  if (outBytes === n + (trailing ? 0 : 1)) {
    return trailing ? buf : Buffer.concat([buf, Buffer.from([10])]);
  }
  const out = Buffer.allocUnsafe(outBytes);
  let pos = 0;
  if (outBytes * 2 > n) {
    let runStart = -1, runEnd = -1;
    for (let k = keptCount - 1; k >= 0; k--) {
      const offset = keptOffsets[k], length = keptLengths[k];
      if (runStart !== -1 && offset === runEnd + 1) { runEnd = offset + length; continue; }
      if (runStart !== -1) {
        const runLen = runEnd - runStart;
        if (runLen > 64) buf.copy(out, pos, runStart, runEnd);
        else for (let j = 0; j < runLen; j++) out[pos + j] = buf[runStart + j];
        pos += runLen; out[pos++] = 10;
      }
      runStart = offset; runEnd = offset + length;
    }
    if (runStart !== -1) {
      const runLen = runEnd - runStart;
      if (runLen > 64) buf.copy(out, pos, runStart, runEnd);
      else for (let j = 0; j < runLen; j++) out[pos + j] = buf[runStart + j];
      pos += runLen; out[pos++] = 10;
    }
  } else {
    for (let k = keptCount - 1; k >= 0; k--) {
      const offset = keptOffsets[k], length = keptLengths[k];
      if (length <= 32) { for (let j = 0; j < length; j++) out[pos + j] = buf[offset + j]; }
      else buf.copy(out, pos, offset, offset + length);
      pos += length; out[pos++] = 10;
    }
  }
  return out;
}

function dedupe(buf: Buffer): Buffer {
  const n = buf.length;
  if (n === 0) return Buffer.alloc(0);
  const sampleLen = Math.min(n, SAMPLE_BYTES);
  let sampleLines = 0, longLines = 0, cur = 0, lastLf = -1;
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 10) { sampleLines++; if (cur > 12) longLines++; cur = 0; lastLf = i; }
    else cur++;
  }
  const avgLine = sampleLines > 0 ? sampleLen / sampleLines : sampleLen;
  const estimatedLines = sampleLen === n
    ? sampleLines + (buf[n - 1] === 10 ? 0 : 1)
    : Math.max(1, Math.round((sampleLines * n) / sampleLen));
  let estDistinct = 0;
  if (estimatedLines > 50000 && lastLf > 0) {
    const d = new Set(buf.toString("latin1", 0, lastLf).split("\n")).size;
    if (d >= sampleLines) estDistinct = estimatedLines;
    else {
      const pool = (sampleLines * sampleLines) / (2 * (sampleLines - d));
      estDistinct = Math.min(estimatedLines, Math.max(d * 2, Math.round(pool * (1 - Math.exp(-estimatedLines / pool)))));
    }
  }
  // Byte-scan path wins up to ~48B average; beyond that it only wins when
  // most lines are distinct (split+Set wins dup-heavy long lines).
  const distinctRatio = estDistinct > 0 ? estDistinct / estimatedLines : 1;
  if (avgLine > LONG_LINE_AVG && !(avgLine <= 128 && distinctRatio > 0.35)) {
    return dedupeLong(buf);
  }
  return dedupeBytes(buf, estimatedLines, estDistinct, sampleLines > 0 ? longLines / sampleLines : 0);
}

try { mkdirSync("/output"); } catch { /* already exists */ }
for (const name of readdirSync("/input")) {
  if (!name.endsWith(".in")) continue;
  const buf = readFileSync("/input/" + name);
  writeFileSync("/output/" + name.slice(0, -3) + ".out", dedupe(buf));
}
