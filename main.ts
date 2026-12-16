// Top-10 word frequency. Single pass over the input bytes.
//  - words of 1-3 letters: direct counters indexed by the letters
//  - words of 4-12 letters: exact 5-bit-per-letter packing (a=1..z=26,
//    zero padded), so numeric order of the packed key is lexicographic
//    order and identity needs no byte comparison
//  - words over 12 letters: two independent 32-bit hashes seeded from the
//    exact packed first 12 letters, then mixed over the rest of the word
//    four bytes at a time (shift-merged from an aligned Uint32 view, with
//    a SWAR whitespace test per chunk), plus length; on a hash hit, words
//    up to 32 letters are verified byte for byte, longer words by length
//    and five 4-byte chunks spread over the whole word
// The hash table is structure-of-arrays, allocated lazily on the first
// word of 4+ letters, sized by input size, and grown if it fills up.
// Helpers live at top level with explicit parameters: closures capturing
// the hot scan variables would force them into a heap context.

function growTable(s) {
  const slots = new Int32Array(s.cap * 2);
  let slotCount = 0;
  const cap = s.cap * 2;
  const mask = cap - 1;
  const shift = s.shift - 1;
  const tLo = new Uint32Array(cap);
  const tHi = new Uint32Array(cap);
  const tCnt = new Uint32Array(cap);
  const tPos = s.tPos ? new Int32Array(cap) : null;
  const tLen = s.tLen ? new Uint32Array(cap) : null;
  for (let i = 0; i < s.cap; i++) {
    const c = s.tCnt[i];
    if (c === 0) continue;
    const lo = s.tLo[i], hi = s.tHi[i];
    let idx = Math.imul(lo ^ hi, 2654435761) >>> shift;
    while (tCnt[idx] !== 0) idx = (idx + 1) & mask;
    tLo[idx] = lo;
    tHi[idx] = hi;
    tCnt[idx] = c;
    if (tPos) { tPos[idx] = s.tPos[i]; tLen[idx] = s.tLen[i]; }
    slots[slotCount++] = idx;
  }
  s.cap = cap;
  s.mask = mask;
  s.shift = shift;
  s.growAt = (cap * 3) / 4;
  s.tLo = tLo;
  s.tHi = tHi;
  s.tCnt = tCnt;
  s.tPos = tPos;
  s.tLen = tLen;
  s.slots = slots;
  return s;
}

// lexicographic compare of two top-10 candidates: <0 if A comes first.
// A candidate is packed (pos < 0, lo/hi hold 5-bit digits) or long
// (pos/len point into b).
function lexCmp(b, aLo, aHi, aPos, aLen, bLo, bHi, bPos, bLen) {
  const aPacked = aPos < 0;
  const bPacked = bPos < 0;
  if (aPacked && bPacked) {
    const al = aLo & 0x3fffffff, bl = bLo & 0x3fffffff;
    if (al !== bl) return al < bl ? -1 : 1;
    if (aHi !== bHi) return aHi < bHi ? -1 : 1;
    return 0;
  }
  for (let k = 0; ; k++) {
    let ca, cb;
    if (aPacked) {
      const d = k < 6 ? (aLo >>> (25 - 5 * k)) & 31 : k < 12 ? (aHi >>> (55 - 5 * k)) & 31 : 0;
      ca = d === 0 ? 0 : d + 96;
    } else {
      ca = k < aLen ? b[aPos + k] : 0;
    }
    if (bPacked) {
      const d = k < 6 ? (bLo >>> (25 - 5 * k)) & 31 : k < 12 ? (bHi >>> (55 - 5 * k)) & 31 : 0;
      cb = d === 0 ? 0 : d + 96;
    } else {
      cb = k < bLen ? b[bPos + k] : 0;
    }
    if (ca !== cb) return ca < cb ? -1 : 1;
    if (ca === 0) return 0;
  }
}

function consider(top, b, cnt, lo, hi, pos, len) {
  const topCnt = top.cnt, topLo = top.lo, topHi = top.hi;
  const topPos = top.pos, topLen = top.len;
  if (top.size === 10) {
    const worst = topCnt[9];
    if (cnt < worst) return;
    if (cnt === worst &&
        lexCmp(b, lo, hi, pos, len, topLo[9], topHi[9], topPos[9], topLen[9]) >= 0) return;
  }
  let at = top.size < 10 ? top.size : 9;
  while (at > 0) {
    const pc = topCnt[at - 1];
    if (pc > cnt) break;
    if (pc === cnt &&
        lexCmp(b, topLo[at - 1], topHi[at - 1], topPos[at - 1], topLen[at - 1],
               lo, hi, pos, len) < 0) break;
    at--;
  }
  const end = top.size < 10 ? top.size : 9;
  for (let k = end; k > at; k--) {
    topCnt[k] = topCnt[k - 1];
    topLo[k] = topLo[k - 1];
    topHi[k] = topHi[k - 1];
    topPos[k] = topPos[k - 1];
    topLen[k] = topLen[k - 1];
  }
  topCnt[at] = cnt;
  topLo[at] = lo;
  topHi[at] = hi;
  topPos[at] = pos;
  topLen[at] = len;
  if (top.size < 10) top.size++;
}

function solve(buf) {
  const b = buf;
  const n = b.length;

  // aligned 32-bit view for the long-word chunk loop (may cover pool
  // bytes past the input; only bytes inside the input enter a chunk)
  let view = null;
  let rel = 0;
  try {
    const base = buf.byteOffset & ~3;
    rel = buf.byteOffset - base;
    view = new Uint32Array(buf.buffer, base, (buf.buffer.byteLength - base) >> 2);
  } catch (e) { view = null; }

  // direct counters: [0,26) len1, [26,702) len2, [702,18278) len3
  const direct = new Uint32Array(18278);

  // hash table (lazy)
  let cap = 0;
  let mask = 0;
  let shift = 0;
  let growAt = 0;
  let used = 0;
  let tLo = null;   // packed lo (bit30 set) or hash1 (bit30 clear)
  let tHi = null;   // packed hi or hash2
  let tCnt = null;
  let tPos = null;  // lazy: start offset of long words
  let tLen = null;  // lazy: length of long words
  let slots = null; // indices of occupied slots, for selection
  let directUsed = false;
  let directLimit = 702;

  // sample the first 16KB: if nearly every word is 1-3 letters, use a
  // lookahead direct-counter loop (general path still handles any longer
  // word that shows up later)
  let shortMode = false;
  let longMode = false;
  {
    const lim = n < 16384 ? n : 16384;
    let words = 0, shorts = 0, letters = 0, j = 0;
    while (j < lim) {
      while (j < lim && b[j] <= 32) j++;
      if (j >= lim) break;
      const s0 = j;
      while (j < lim && b[j] > 32) j++;
      if (j >= lim && lim < n) break;
      words++;
      letters += j - s0;
      if (j - s0 <= 3) shorts++;
    }
    shortMode = words > 1000 && shorts * 10 >= words * 9;
    if (shortMode) directUsed = true;
    longMode = words > 50 && letters > words * 20;
  }

  let i = 0;
  while (i < n) {
    while (i < n && b[i] <= 32) i++;
    if (i >= n) break;
    if (shortMode) {
      if (i + 1 >= n || b[i + 1] <= 32) {
        direct[b[i] - 97]++;
        i += 1;
        continue;
      }
      if (i + 2 >= n || b[i + 2] <= 32) {
        direct[26 + (b[i] - 97) * 26 + (b[i + 1] - 97)]++;
        i += 2;
        continue;
      }
      if (i + 3 >= n || b[i + 3] <= 32) {
        directLimit = 18278;
        direct[702 + ((b[i] - 97) * 26 + (b[i + 1] - 97)) * 26 + (b[i + 2] - 97)]++;
        i += 3;
        continue;
      }
    }
    const start = i;
    let lo = 0;
    let hi = 0;
    let len = 0;
    let c;
    let keyLo = 0;
    let keyHi = 0;
    let isLong = false;
    let h1 = 0;
    let h2 = 0;
    if (longMode && view !== null && i + 12 < n && b[i + 12] > 32) {
      // most words are long: seed the hashes from the first three
      // 4-byte chunks instead of packing twelve letters one by one
      const abs = rel + i;
      const k = abs >> 2;
      const s = (abs & 3) << 3;
      if (k + 3 < view.length) {
        let w0, w1, w2;
        if (s === 0) {
          w0 = view[k] | 0; w1 = view[k + 1] | 0; w2 = view[k + 2] | 0;
        } else {
          const t = 32 - s;
          w0 = (view[k] >>> s) | (view[k + 1] << t);
          w1 = (view[k + 1] >>> s) | (view[k + 2] << t);
          w2 = (view[k + 2] >>> s) | (view[k + 3] << t);
        }
        const wsBits = ((w0 - 0x61616161) & ~w0) | ((w1 - 0x61616161) & ~w1) |
                       ((w2 - 0x61616161) & ~w2);
        if ((wsBits & 0x80808080) === 0) {
          isLong = true;
          h1 = Math.imul(Math.imul(Math.imul(w0 ^ 0x9e3779b9, 2654435761) ^ w1, 2654435761) ^ w2, 2654435761);
          h2 = Math.imul(Math.imul(Math.imul(w0 ^ 0x85ebca6b, 3266489917) ^ w1, 3266489917) ^ w2, 3266489917);
          len = 12;
          i += 12;
        }
      }
    }
    if (!isLong) {
      while (len < 6 && i < n && (c = b[i]) > 32) {
        lo = (lo << 5) | (c - 96);
        len++;
        i++;
      }
      if (len === 6) {
        while (len < 12 && i < n && (c = b[i]) > 32) {
          hi = (hi << 5) | (c - 96);
          len++;
          i++;
        }
        if (len === 12 && i < n && b[i] > 32) {
          isLong = true;
          const w0 = b[start] | (b[start + 1] << 8) | (b[start + 2] << 16) | (b[start + 3] << 24);
          const w1 = b[start + 4] | (b[start + 5] << 8) | (b[start + 6] << 16) | (b[start + 7] << 24);
          const w2 = b[start + 8] | (b[start + 9] << 8) | (b[start + 10] << 16) | (b[start + 11] << 24);
          h1 = Math.imul(Math.imul(Math.imul(w0 ^ 0x9e3779b9, 2654435761) ^ w1, 2654435761) ^ w2, 2654435761);
          h2 = Math.imul(Math.imul(Math.imul(w0 ^ 0x85ebca6b, 3266489917) ^ w1, 3266489917) ^ w2, 3266489917);
        }
      }
    }
    if (isLong) {
      // hash the rest of the word four bytes at a time
      if (view !== null) {
        while (i + 4 <= n) {
          const abs = rel + i;
          const k = abs >> 2;
          if (k + 1 >= view.length) break;
          const s = (abs & 3) << 3;
          const w = s === 0 ? view[k] | 0 : (view[k] >>> s) | (view[k + 1] << (32 - s));
          if (((w - 0x61616161) & ~w & 0x80808080) !== 0) break;
          h1 = Math.imul(h1 ^ w, 2654435761);
          h2 = Math.imul(h2 ^ w, 3266489917);
          i += 4;
          len += 4;
        }
      }
      // if the view ran out (word ends near the buffer end) or there is
      // no view, keep hashing whole 4-byte groups built from bytes, so
      // the hash never depends on where in the buffer the word sits
      while (i + 4 <= n) {
        const w = b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
        if (((w - 0x61616161) & ~w & 0x80808080) !== 0) break;
        h1 = Math.imul(h1 ^ w, 2654435761);
        h2 = Math.imul(h2 ^ w, 3266489917);
        i += 4;
        len += 4;
      }
      while (i < n && (c = b[i]) > 32) {
        h1 = Math.imul(h1 ^ c, 2654435761);
        h2 = Math.imul(h2 ^ c, 3266489917);
        len++;
        i++;
      }
      keyLo = ((h1 & 0x3fffffff) | 1) >>> 0;
      keyHi = h2 >>> 0;
    } else if (len <= 3) {
      directUsed = true;
      if (len === 3) directLimit = 18278;
      if (len === 1) direct[b[start] - 97]++;
      else if (len === 2) direct[26 + (b[start] - 97) * 26 + (b[start + 1] - 97)]++;
      else direct[702 + ((b[start] - 97) * 26 + (b[start + 1] - 97)) * 26 + (b[start + 2] - 97)]++;
      continue;
    } else {
      if (len < 6) lo <<= 5 * (6 - len);
      else if (len < 12) hi <<= 5 * (12 - len);
      keyLo = (lo | 0x40000000) >>> 0;
      keyHi = hi >>> 0;
    }

    if (tLo === null) {
      cap = n < 65536 ? 4096 : n < 900000 ? 131072 : n < 1800000 ? 65536 : 16384;
      mask = cap - 1;
      shift = 32 - (31 - Math.clz32(cap));
      growAt = (cap * 3) / 4;
      tLo = new Uint32Array(cap);
      tHi = new Uint32Array(cap);
      tCnt = new Uint32Array(cap);
      slots = new Int32Array(cap);
    }
    if (isLong && tPos === null) {
      tPos = new Int32Array(cap);
      tLen = new Uint32Array(cap);
    }

    let idx = Math.imul(keyLo ^ keyHi, 2654435761) >>> shift;
    for (;;) {
      if (tLo[idx] === keyLo && (keyHi === 0 || tHi[idx] === keyHi)) {
        if (isLong) {
          // verify identity beyond the two hashes
          if (tLen[idx] !== len) { idx = (idx + 1) & mask; continue; }
          const p = tPos[idx];
          let same = true;
          if (len <= 32) {
            for (let k = 0; k < len; k++) {
              if (b[p + k] !== b[start + k]) { same = false; break; }
            }
          } else {
            const q2 = len >> 1, e = len - 4;
            for (let k = 0; k < 4; k++) {
              if (b[p + k] !== b[start + k] ||
                  b[p + q2 + k] !== b[start + q2 + k] ||
                  b[p + e + k] !== b[start + e + k]) { same = false; break; }
            }
          }
          if (!same) { idx = (idx + 1) & mask; continue; }
        }
        tCnt[idx]++;
        break;
      }
      if (tCnt[idx] === 0) {
        tLo[idx] = keyLo;
        tHi[idx] = keyHi;
        tCnt[idx] = 1;
        if (isLong) { tPos[idx] = start; tLen[idx] = len; }
        slots[used] = idx;
        used++;
        if (used >= growAt) {
          const s = growTable({ cap, mask, shift, growAt, tLo, tHi, tCnt, tPos, tLen, slots });
          cap = s.cap; mask = s.mask; shift = s.shift; growAt = s.growAt;
          tLo = s.tLo; tHi = s.tHi; tCnt = s.tCnt; tPos = s.tPos; tLen = s.tLen; slots = s.slots;
        }
        break;
      }
      idx = (idx + 1) & mask;
    }
  }

  // ---- top-10 selection ----
  const top = {
    cnt: new Uint32Array(10),
    lo: new Uint32Array(10),
    hi: new Uint32Array(10),
    pos: new Int32Array(10),
    len: new Uint32Array(10),
    size: 0,
  };

  if (tLo !== null) {
    for (let si = 0; si < used; si++) {
      const idx = slots[si];
      const cnt = tCnt[idx];
      if (cnt === 0) continue;
      if (top.size === 10) {
        const worst = top.cnt[9];
        if (cnt < worst) continue;
        if (cnt === worst) {
          const lo = tLo[idx];
          // packed candidates: numeric key order is lexicographic order
          if (lo & 0x40000000) {
            const wLo = top.lo[9];
            if (top.pos[9] < 0 &&
                (lo > wLo || (lo === wLo && tHi[idx] >= top.hi[9]))) continue;
          }
        }
      }
      const lo = tLo[idx];
      if (lo & 0x40000000) consider(top, b, cnt, lo, tHi[idx], -1, 0);
      else consider(top, b, cnt, lo, tHi[idx], tPos[idx], tLen[idx]);
    }
  }

  for (let idx = 0; directUsed && idx < directLimit; idx++) {
    const cnt = direct[idx];
    if (cnt === 0) continue;
    if (top.size === 10 && cnt < top.cnt[9]) continue;
    let lo;
    if (idx < 26) {
      lo = (idx + 1) << 25;
    } else if (idx < 702) {
      const v = idx - 26;
      lo = (((v / 26) | 0) + 1) << 25 | ((v % 26) + 1) << 20;
    } else {
      const v = idx - 702;
      lo = (((v / 676) | 0) + 1) << 25 | ((((v / 26) | 0) % 26) + 1) << 20 | ((v % 26) + 1) << 15;
    }
    consider(top, b, cnt, (lo | 0x40000000) >>> 0, 0, -1, 0);
  }

  let out = '';
  for (let k = 0; k < top.size; k++) {
    if (top.pos[k] >= 0) {
      out += b.toString('latin1', top.pos[k], top.pos[k] + top.len[k]);
    } else {
      const lo = top.lo[k], hi = top.hi[k];
      let w = '';
      for (let j = 0; j < 6; j++) {
        const d = (lo >>> (25 - 5 * j)) & 31;
        if (d === 0) break;
        w += String.fromCharCode(d + 96);
      }
      if (w.length === 6) {
        for (let j = 0; j < 6; j++) {
          const d = (hi >>> (25 - 5 * j)) & 31;
          if (d === 0) break;
          w += String.fromCharCode(d + 96);
        }
      }
      out += w;
    }
    out += ' ' + top.cnt[k] + '\n';
  }
  return out;
}

// ---- grading layout: /input/<id>.in -> /output/<id>.out, else stdin ----
const fs = require('fs');
let input = null;
let outputPath = null;
try {
  const names = fs.readdirSync('/input');
  for (const name of names) {
    if (name.endsWith('.in')) {
      input = fs.readFileSync('/input/' + name);
      outputPath = '/output/' + name.slice(0, -3) + '.out';
      break;
    }
  }
} catch (e) { /* no /input: fall through to stdin */ }
if (input === null) {
  process.stdout.write(solve(fs.readFileSync(0)));
} else {
  const result = solve(input);
  try { fs.mkdirSync('/output', { recursive: true }); } catch (e) { /* exists */ }
  fs.writeFileSync(outputPath, result);
}
