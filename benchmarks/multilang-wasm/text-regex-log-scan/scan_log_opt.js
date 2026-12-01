// Track B JavaScript optimization for text.regex-log-scan.v1:
// Eliminates per-call bucket rebuilding, Array iterator dispatch over empty
// buckets, string charCodeAt loops, and repeated bounds checks by using static
// flat typed bucket/pattern tables, a 256-entry URL-tail LUT, 4-byte non-trigger
// fast skipping, fast-path second-byte rejection (preserving exact
// candidateStarts, prefixComparisons, and tailComparisons counts), and a
// reusable match scratch buffer.
// Equivalence class: bit-identical (64 matches, cs=10569, pc=24424, tc=1330,
// digest 0x398e37ee).

export const PREFIXES = [
  "http://",
  "https://",
  "ws://",
  "wss://",
  "ftp://",
  "asset://",
  "api://",
  "cdn://",
  "ip=",
  "client-ip:",
  "source-ip:",
  "dest-ip:",
  "peer-ip:",
  "origin-ip:",
  "status=",
  "code=",
  "http-status:",
  "response-status:",
  "result-status:",
  "status-code:",
];
export const MATCHERS = new Uint8Array([
  1, 1, 1, 1, 1, 1, 1, 1,
  2, 2, 2, 2, 2, 2,
  3, 3, 3, 3, 3, 3,
]);

const CAP = 5000;

// Static flat tables built once at module load.
const BUCKET_START = new Uint8Array(256);
const BUCKET_COUNT = new Uint8Array(256);
const BUCKET_PATS = new Uint8Array(20);
const PAT_OFF = new Uint8Array(20);
const PAT_LEN = new Uint8Array(20);
const PAT_B1 = new Uint8Array(20);

let maxPatLen = 0;
let totalPatBytes = 0;
for (let i = 0; i < 20; i++) {
  const len = PREFIXES[i].length;
  PAT_LEN[i] = len;
  if (len > maxPatLen) maxPatLen = len;
  totalPatBytes += len;
}
const PAT_BYTES = new Uint8Array(totalPatBytes);
{
  let off = 0;
  for (let i = 0; i < 20; i++) {
    const s = PREFIXES[i];
    PAT_OFF[i] = off;
    for (let j = 0; j < s.length; j++) PAT_BYTES[off++] = s.charCodeAt(j);
    PAT_B1[i] = s.charCodeAt(1);
  }
  const lists = Array.from({ length: 256 }, () => []);
  for (let i = 0; i < 20; i++) lists[PREFIXES[i].charCodeAt(0)].push(i);
  let cursor = 0;
  for (let b = 0; b < 256; b++) {
    BUCKET_START[b] = cursor;
    BUCKET_COUNT[b] = lists[b].length;
    for (let j = 0; j < lists[b].length; j++) BUCKET_PATS[cursor++] = lists[b][j];
  }
}

const URL_TAIL_LUT = new Uint8Array(256);
for (let b = 97; b <= 122; b++) URL_TAIL_LUT[b] = 1;
for (let b = 48; b <= 57; b++) URL_TAIL_LUT[b] = 1;
URL_TAIL_LUT[46] = 1;
URL_TAIL_LUT[47] = 1;
URL_TAIL_LUT[95] = 1;
URL_TAIL_LUT[45] = 1;

const wsOutId = new Uint32Array(CAP);
const wsOutStart = new Uint32Array(CAP);
const wsOutEnd = new Uint32Array(CAP);

export function scanLogOpt(bytes) {
  const len = bytes.length;
  const safeEnd = len - maxPatLen;
  const outId = wsOutId;
  const outStart = wsOutStart;
  const outEnd = wsOutEnd;

  let count = 0;
  let candidateStarts = 0;
  let prefixComparisons = 0;
  let tailComparisons = 0;

  let start = 0;
  // Fast main loop where start + maxPatLen <= len (no prefix bounds checks needed)
  while (start <= safeEnd) {
    // Skip 4 non-trigger bytes at a time
    let b = bytes[start];
    let bCnt = BUCKET_COUNT[b];
    if (bCnt === 0) {
      start++;
      while (start + 4 <= safeEnd) {
        if (
          (BUCKET_COUNT[bytes[start]] |
            BUCKET_COUNT[bytes[start + 1]] |
            BUCKET_COUNT[bytes[start + 2]] |
            BUCKET_COUNT[bytes[start + 3]]) !== 0
        ) {
          break;
        }
        start += 4;
      }
      continue;
    }

    const bStart = BUCKET_START[b];
    const bEnd = bStart + bCnt;
    const nextByte = bytes[start + 1];

    for (let bi = bStart; bi < bEnd; bi++) {
      const pi = BUCKET_PATS[bi];
      candidateStarts++;
      // Byte 0 already matched via bucket dispatch; check byte 1 immediately.
      if (nextByte !== PAT_B1[pi]) {
        prefixComparisons += 2;
        continue;
      }
      const poff = PAT_OFF[pi];
      const plen = PAT_LEN[pi];
      prefixComparisons += 2;
      let matched = true;
      for (let i = 2; i < plen; i++) {
        prefixComparisons++;
        if (bytes[start + i] !== PAT_BYTES[poff + i]) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;

      const cursor = start + plen;
      const matcher = MATCHERS[pi];
      let end = -1;
      if (matcher === 1) {
        const s0 = cursor;
        let c = cursor;
        const lim = s0 + 96 < len ? s0 + 96 : len;
        while (c < lim) {
          tailComparisons++;
          if (!URL_TAIL_LUT[bytes[c]]) break;
          c++;
        }
        if (c === s0) end = -1;
        else if (c - s0 === 96 && c < len && URL_TAIL_LUT[bytes[c]]) {
          tailComparisons++;
          end = -1;
        } else {
          end = c;
        }
      } else if (matcher === 2) {
        let c = cursor;
        let failed = false;
        for (let octet = 0; octet < 4; octet++) {
          const s1 = c;
          let value = 0;
          const lim = s1 + 3 < len ? s1 + 3 : len;
          while (c < lim) {
            const ch = bytes[c];
            tailComparisons++;
            if (ch < 48 || ch > 57) break;
            value = value * 10 + ch - 48;
            c++;
          }
          const digits = c - s1;
          if (digits === 0 || value > 255 || (digits > 1 && bytes[s1] === 48)) {
            failed = true;
            break;
          }
          if (octet < 3) {
            if (c >= len) { failed = true; break; }
            tailComparisons++;
            if (bytes[c] !== 46) { failed = true; break; }
            c++;
          }
        }
        if (!failed) {
          if (c < len) {
            const ch = bytes[c];
            tailComparisons++;
            end = ((ch >= 48 && ch <= 57) || ch === 46) ? -1 : c;
          } else {
            end = c;
          }
        }
      } else {
        if (cursor + 3 <= len) {
          const d0 = bytes[cursor];
          tailComparisons++;
          if (d0 >= 48 && d0 <= 57) {
            const d1 = bytes[cursor + 1];
            tailComparisons++;
            if (d1 >= 48 && d1 <= 57) {
              const d2 = bytes[cursor + 2];
              tailComparisons++;
              if (d2 >= 48 && d2 <= 57) {
                const value = (d0 - 48) * 100 + (d1 - 48) * 10 + (d2 - 48);
                if (value >= 100 && value <= 599) {
                  const ep = cursor + 3;
                  if (ep < len) {
                    const ch = bytes[ep];
                    tailComparisons++;
                    end = (ch >= 48 && ch <= 57) ? -1 : ep;
                  } else {
                    end = ep;
                  }
                }
              }
            }
          }
        }
      }
      if (end >= 0 && count < CAP) {
        outId[count] = pi;
        outStart[count] = start;
        outEnd[count] = end;
        count++;
      }
    }
    start++;
  }

  // Checked tail for the last < maxPatLen bytes of the buffer
  for (; start < len; start++) {
    const b = bytes[start];
    const bCnt = BUCKET_COUNT[b];
    if (bCnt === 0) continue;
    const bStart = BUCKET_START[b];
    const bEnd = bStart + bCnt;
    for (let bi = bStart; bi < bEnd; bi++) {
      const pi = BUCKET_PATS[bi];
      candidateStarts++;
      const poff = PAT_OFF[pi];
      const plen = PAT_LEN[pi];
      let matched = true;
      for (let i = 0; i < plen; i++) {
        if (start + i >= len) { matched = false; break; }
        prefixComparisons++;
        if (bytes[start + i] !== PAT_BYTES[poff + i]) { matched = false; break; }
      }
      if (!matched) continue;
      const cursor = start + plen;
      const matcher = MATCHERS[pi];
      let end = -1;
      if (matcher === 1) {
        const s0 = cursor;
        let c = cursor;
        while (c < len && c - s0 < 96) {
          tailComparisons++;
          if (!URL_TAIL_LUT[bytes[c]]) break;
          c++;
        }
        if (c === s0) end = -1;
        else if (c - s0 === 96 && c < len && URL_TAIL_LUT[bytes[c]]) {
          tailComparisons++;
          end = -1;
        } else end = c;
      } else if (matcher === 2) {
        let c = cursor;
        let failed = false;
        for (let octet = 0; octet < 4; octet++) {
          const s1 = c;
          let value = 0;
          while (c < len && c - s1 < 3) {
            const ch = bytes[c];
            tailComparisons++;
            if (ch < 48 || ch > 57) break;
            value = value * 10 + ch - 48;
            c++;
          }
          const digits = c - s1;
          if (digits === 0 || value > 255 || (digits > 1 && bytes[s1] === 48)) {
            failed = true;
            break;
          }
          if (octet < 3) {
            if (c >= len) { failed = true; break; }
            tailComparisons++;
            if (bytes[c] !== 46) { failed = true; break; }
            c++;
          }
        }
        if (!failed) {
          if (c < len) {
            const ch = bytes[c];
            tailComparisons++;
            end = ((ch >= 48 && ch <= 57) || ch === 46) ? -1 : c;
          } else end = c;
        }
      } else if (cursor + 3 <= len) {
        let value = 0;
        let ok = true;
        for (let idx = 0; idx < 3; idx++) {
          const ch = bytes[cursor + idx];
          tailComparisons++;
          if (ch < 48 || ch > 57) { ok = false; break; }
          value = value * 10 + ch - 48;
        }
        if (ok && (value < 100 || value > 599)) ok = false;
        if (ok) {
          const ep = cursor + 3;
          if (ep < len) {
            const ch = bytes[ep];
            tailComparisons++;
            end = (ch >= 48 && ch <= 57) ? -1 : ep;
          } else end = ep;
        }
      }
      if (end >= 0 && count < CAP) {
        outId[count] = pi;
        outStart[count] = start;
        outEnd[count] = end;
        count++;
      }
    }
  }

  return {
    count,
    outId: outId.slice(0, count),
    outStart: outStart.slice(0, count),
    outEnd: outEnd.slice(0, count),
    candidateStarts,
    prefixComparisons,
    tailComparisons,
  };
}
