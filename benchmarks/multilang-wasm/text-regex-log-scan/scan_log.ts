// scan_log.ts — AssemblyScript multilang kernel for text.regex-log-scan.v1.
//
// Exact mirror of scan_log.c / benchmarks/text-regex-log-scan/workload.js
// scanControlled: same 20 SAFE_PATTERNS (fixed prefixes + matcher classes),
// same first-byte dispatch buckets, same prefix comparison, same url-tail /
// ipv4 / status matchers, same counter increments (candidateStarts,
// prefixComparisons, tailComparisons). Matches are emitted as
// (patternId, start, end) in scan order.
//
// Static pattern tables occupy < 400 bytes in low memory (well below the
// adapter's scratchOff = 2 MiB and dataOff = 4 MiB). Zero heap allocations.

const PATTERN_COUNT: u32 = 20;
const MAX_BUCKET: u32 = 4;
const PREFIX_STRIDE: usize = 16;

// 20 prefixes packed at 16 bytes each (ASCII bytes, zero-padded):
//  0: "http://"           (7)
//  1: "https://"          (8)
//  2: "ws://"             (5)
//  3: "wss://"            (6)
//  4: "ftp://"            (6)
//  5: "asset://"          (8)
//  6: "api://"            (6)
//  7: "cdn://"            (6)
//  8: "ip="               (3)
//  9: "client-ip:"       (10)
// 10: "source-ip:"       (10)
// 11: "dest-ip:"          (8)
// 12: "peer-ip:"          (8)
// 13: "origin-ip:"       (10)
// 14: "status="           (7)
// 15: "code="             (5)
// 16: "http-status:"     (12)
// 17: "response-status:" (16)
// 18: "result-status:"   (14)
// 19: "status-code:"     (12)
const PATTERN_PREFIXES: usize = memory.data<u8>([
  104, 116, 116, 112, 58, 47, 47, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  104, 116, 116, 112, 115, 58, 47, 47, 0, 0, 0, 0, 0, 0, 0, 0,
  119, 115, 58, 47, 47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  119, 115, 115, 58, 47, 47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  102, 116, 112, 58, 47, 47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  97, 115, 115, 101, 116, 58, 47, 47, 0, 0, 0, 0, 0, 0, 0, 0,
  97, 112, 105, 58, 47, 47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  99, 100, 110, 58, 47, 47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  105, 112, 61, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  99, 108, 105, 101, 110, 116, 45, 105, 112, 58, 0, 0, 0, 0, 0, 0,
  115, 111, 117, 114, 99, 101, 45, 105, 112, 58, 0, 0, 0, 0, 0, 0,
  100, 101, 115, 116, 45, 105, 112, 58, 0, 0, 0, 0, 0, 0, 0, 0,
  112, 101, 101, 114, 45, 105, 112, 58, 0, 0, 0, 0, 0, 0, 0, 0,
  111, 114, 105, 103, 105, 110, 45, 105, 112, 58, 0, 0, 0, 0, 0, 0,
  115, 116, 97, 116, 117, 115, 61, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  99, 111, 100, 101, 61, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  104, 116, 116, 112, 45, 115, 116, 97, 116, 117, 115, 58, 0, 0, 0, 0,
  114, 101, 115, 112, 111, 110, 115, 101, 45, 115, 116, 97, 116, 117, 115, 58,
  114, 101, 115, 117, 108, 116, 45, 115, 116, 97, 116, 117, 115, 58, 0, 0,
  115, 116, 97, 116, 117, 115, 45, 99, 111, 100, 101, 58, 0, 0, 0, 0,
]);

const PATTERN_LENS: usize = memory.data<u8>([
  7, 8, 5, 6, 6, 8, 6, 6, 3, 10, 10, 8, 8, 10, 7, 5, 12, 16, 14, 12,
]);

const PATTERN_MATCHERS: usize = memory.data<u8>([
  1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3,
]);

@inline
function isUrlTail(byte: u8): bool {
  return (byte >= 97 && byte <= 122) ||
    (byte >= 48 && byte <= 57) ||
    byte == 46 || byte == 47 || byte == 95 || byte == 45;
}

export function scan_log(
  bytes: usize,
  len: u32,
  out_id: usize,
  out_start: usize,
  out_end: usize,
  out_cap: u32,
  scratch: usize,
  out_candidate_starts: usize,
  out_prefix_comparisons: usize,
  out_tail_comparisons: usize,
): u32 {
  const bucketStride: usize = (<usize>(MAX_BUCKET + 1)) * 4;
  for (let b: u32 = 0; b < 256; b++) {
    store<u32>(scratch + (<usize>b) * bucketStride, 0);
  }
  for (let p: u32 = 0; p < PATTERN_COUNT; p++) {
    const first: u32 = <u32>load<u8>(PATTERN_PREFIXES + (<usize>p) * PREFIX_STRIDE);
    const slot: usize = scratch + (<usize>first) * bucketStride;
    const count: u32 = load<u32>(slot);
    store<u32>(slot + (<usize>(1 + count)) * 4, p);
    store<u32>(slot, count + 1);
  }

  let matchCount: u32 = 0;
  let candidateStarts: u32 = 0;
  let prefixComparisons: u32 = 0;
  let tailComparisons: u32 = 0;

  for (let start: u32 = 0; start < len; start++) {
    const firstByte: u32 = <u32>load<u8>(bytes + <usize>start);
    const slot: usize = scratch + (<usize>firstByte) * bucketStride;
    const count: u32 = load<u32>(slot);
    for (let bi: u32 = 0; bi < count; bi++) {
      const patternIndex: u32 = load<u32>(slot + (<usize>(1 + bi)) * 4);
      candidateStarts++;
      const prefix: usize = PATTERN_PREFIXES + (<usize>patternIndex) * PREFIX_STRIDE;
      const plen: u32 = <u32>load<u8>(PATTERN_LENS + <usize>patternIndex);
      let matched: bool = true;
      for (let index: u32 = 0; index < plen; index++) {
        if (start + index >= len) {
          matched = false;
          break;
        }
        prefixComparisons++;
        if (load<u8>(bytes + <usize>(start + index)) != load<u8>(prefix + <usize>index)) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;
      const cursor: u32 = start + plen;
      let end: i32 = -1;
      const matcher: u8 = load<u8>(PATTERN_MATCHERS + <usize>patternIndex);
      if (matcher == 1) {
        // url-tail
        const s0: u32 = cursor;
        let c: u32 = cursor;
        while (c < len && c - s0 < 96) {
          const b: u8 = load<u8>(bytes + <usize>c);
          tailComparisons++;
          if (!isUrlTail(b)) break;
          c++;
        }
        if (c == s0) {
          end = -1;
        } else if (c - s0 == 96 && c < len && isUrlTail(load<u8>(bytes + <usize>c))) {
          tailComparisons++;
          end = -1;
        } else {
          end = <i32>c;
        }
      } else if (matcher == 2) {
        // ipv4
        let c: u32 = cursor;
        let result: i32 = -1;
        let failed: bool = false;
        for (let octet: u32 = 0; octet < 4; octet++) {
          const s1: u32 = c;
          let value: u32 = 0;
          while (c < len && c - s1 < 3) {
            const b: u8 = load<u8>(bytes + <usize>c);
            tailComparisons++;
            if (b < 48 || b > 57) break;
            value = value * 10 + (<u32>b) - 48;
            c++;
          }
          const digits: u32 = c - s1;
          if (digits == 0 || value > 255 || (digits > 1 && load<u8>(bytes + <usize>s1) == 48)) {
            failed = true;
            break;
          }
          if (octet < 3) {
            if (c >= len) {
              failed = true;
              break;
            }
            tailComparisons++;
            if (load<u8>(bytes + <usize>c) != 46) {
              failed = true;
              break;
            }
            c++;
          }
        }
        if (!failed) {
          if (c < len) {
            const nb: u8 = load<u8>(bytes + <usize>c);
            tailComparisons++;
            if (nb >= 48 && nb <= 57) result = -1;
            else if (nb == 46) result = -1;
            else result = <i32>c;
          } else {
            result = <i32>c;
          }
        }
        end = result;
      } else {
        // status
        if (cursor + 3 > len) {
          end = -1;
        } else {
          let value: u32 = 0;
          let ok: bool = true;
          for (let index: u32 = 0; index < 3; index++) {
            const b: u8 = load<u8>(bytes + <usize>(cursor + index));
            tailComparisons++;
            if (b < 48 || b > 57) {
              ok = false;
              break;
            }
            value = value * 10 + (<u32>b) - 48;
          }
          if (ok && (value < 100 || value > 599)) ok = false;
          if (!ok) {
            end = -1;
          } else {
            const endp: u32 = cursor + 3;
            if (endp < len) {
              const nb: u8 = load<u8>(bytes + <usize>endp);
              tailComparisons++;
              if (nb >= 48 && nb <= 57) end = -1;
              else end = <i32>endp;
            } else {
              end = <i32>endp;
            }
          }
        }
      }
      if (end >= 0 && matchCount < out_cap) {
        store<u32>(out_id + (<usize>matchCount) * 4, patternIndex);
        store<u32>(out_start + (<usize>matchCount) * 4, start);
        store<u32>(out_end + (<usize>matchCount) * 4, <u32>end);
        matchCount++;
      }
    }
  }

  store<u32>(out_candidate_starts, candidateStarts);
  store<u32>(out_prefix_comparisons, prefixComparisons);
  store<u32>(out_tail_comparisons, tailComparisons);
  return matchCount;
}
