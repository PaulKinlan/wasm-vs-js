// AssemblyScript Track A kernel for tooling.minify-format.v1.
// Bit-identical mirror of minify_source.c using fixed linear-memory buffers.

const MAX_INPUT: u32 = 786432;
const MAX_OUTPUT: u32 = 786432;
const KIND_JS: u32 = 0;
const KIND_CSS: u32 = 1;
const KIND_HTML: u32 = 2;

// Fixed linear-memory layout starting at 64 KiB (16-byte aligned, no heap).
const INPUT_OFF: usize = 65536;
const OUTPUT_OFF: usize = INPUT_OFF + <usize>MAX_INPUT; // 851968
const RESULT_OFF: usize = OUTPUT_OFF + <usize>MAX_OUTPUT; // 1638400
// Total end = 1638420 bytes -> 26 Wasm pages (1703936 bytes).

let gOutPos: u32 = 0;
let gCommentsStripped: u32 = 0;
let gTokenCount: u32 = 0;

@inline
function readLE32(buf: usize, off: u32): u32 {
  return load<u32>(buf + <usize>off);
}

@inline
function isWs(b: u8): bool {
  return b == 32 || b == 9 || b == 10 || b == 13 || b == 12;
}

@inline
function isIdent(b: u8): bool {
  return (b >= 97 && b <= 122) ||
         (b >= 65 && b <= 90) ||
         (b >= 48 && b <= 57) ||
         b == 95 || b == 36 || b >= 128;
}

@inline
function toLower(b: u8): u8 {
  return (b >= 65 && b <= 90) ? <u8>(b + 32) : b;
}

@inline
function isCssPunct(b: u8): bool {
  return b == 123 || b == 125 || b == 58 || b == 59 ||
         b == 44 || b == 62 || b == 43 || b == 126;
}

@inline
function emit(b: u8): void {
  if (gOutPos < MAX_OUTPUT) {
    store<u8>(OUTPUT_OFF + <usize>gOutPos, b);
    gOutPos++;
  }
}

@inline
function matchCiPreOpen(src: usize, pos: u32, end: u32): bool {
  if (pos + 4 > end) return false;
  if (load<u8>(src + <usize>pos) != 60 ||
      toLower(load<u8>(src + <usize>(pos + 1))) != 112 ||
      toLower(load<u8>(src + <usize>(pos + 2))) != 114 ||
      toLower(load<u8>(src + <usize>(pos + 3))) != 101) {
    return false;
  }
  if (pos + 4 == end) return true;
  const next: u8 = load<u8>(src + <usize>(pos + 4));
  return next == 62 || isWs(next) || next == 47;
}

@inline
function matchCiPreClose(src: usize, pos: u32, end: u32): bool {
  if (pos + 6 > end) return false;
  return load<u8>(src + <usize>pos) == 60 &&
         load<u8>(src + <usize>(pos + 1)) == 47 &&
         toLower(load<u8>(src + <usize>(pos + 2))) == 112 &&
         toLower(load<u8>(src + <usize>(pos + 3))) == 114 &&
         toLower(load<u8>(src + <usize>(pos + 4))) == 101 &&
         load<u8>(src + <usize>(pos + 5)) == 62;
}

function minifyJs(src: usize, start: u32, end: u32): void {
  let i: u32 = start;
  let lastByte: u8 = 0;
  let pendingSpace: bool = false;

  while (i < end) {
    const b: u8 = load<u8>(src + <usize>i);
    if (isWs(b)) {
      while (i < end && isWs(load<u8>(src + <usize>i))) i++;
      pendingSpace = true;
    } else if (b == 47 && i + 1 < end && load<u8>(src + <usize>(i + 1)) == 47) {
      gCommentsStripped++;
      i += 2;
      while (i < end && load<u8>(src + <usize>i) != 10 && load<u8>(src + <usize>i) != 13) i++;
      pendingSpace = true;
    } else if (b == 47 && i + 1 < end && load<u8>(src + <usize>(i + 1)) == 42) {
      gCommentsStripped++;
      i += 2;
      while (i + 1 < end && !(load<u8>(src + <usize>i) == 42 && load<u8>(src + <usize>(i + 1)) == 47)) i++;
      if (i + 1 < end) i += 2;
      else i = end;
      pendingSpace = true;
    } else if (b == 39 || b == 34 || b == 96) {
      const q: u8 = b;
      if (pendingSpace && lastByte != 0) {
        if ((isIdent(lastByte) && isIdent(q)) ||
            (lastByte == 43 && q == 43) ||
            (lastByte == 45 && q == 45) ||
            (lastByte == 47 && q == 47)) {
          emit(32);
        }
      }
      pendingSpace = false;
      gTokenCount++;
      emit(q);
      i++;
      while (i < end) {
        const c: u8 = load<u8>(src + <usize>i);
        i++;
        emit(c);
        if (c == 92 && i < end) {
          emit(load<u8>(src + <usize>i));
          i++;
        } else if (c == q) {
          break;
        }
      }
      lastByte = q;
      pendingSpace = false;
    } else if (isIdent(b)) {
      if (pendingSpace && lastByte != 0) {
        if ((isIdent(lastByte) && isIdent(b)) ||
            (lastByte == 43 && b == 43) ||
            (lastByte == 45 && b == 45) ||
            (lastByte == 47 && b == 47)) {
          emit(32);
        }
      }
      pendingSpace = false;
      gTokenCount++;
      while (i < end && isIdent(load<u8>(src + <usize>i))) {
        const c: u8 = load<u8>(src + <usize>i);
        i++;
        emit(c);
        lastByte = c;
      }
      pendingSpace = false;
    } else {
      if (pendingSpace && lastByte != 0) {
        if ((isIdent(lastByte) && isIdent(b)) ||
            (lastByte == 43 && b == 43) ||
            (lastByte == 45 && b == 45) ||
            (lastByte == 47 && b == 47)) {
          emit(32);
        }
      }
      pendingSpace = false;
      gTokenCount++;
      emit(b);
      lastByte = b;
      i++;
      pendingSpace = false;
    }
  }
}

function minifyCss(src: usize, start: u32, end: u32): void {
  let i: u32 = start;
  let lastByte: u8 = 0;
  let pendingSpace: bool = false;

  while (i < end) {
    const b: u8 = load<u8>(src + <usize>i);
    if (isWs(b)) {
      while (i < end && isWs(load<u8>(src + <usize>i))) i++;
      pendingSpace = true;
    } else if (b == 47 && i + 1 < end && load<u8>(src + <usize>(i + 1)) == 42) {
      gCommentsStripped++;
      i += 2;
      while (i + 1 < end && !(load<u8>(src + <usize>i) == 42 && load<u8>(src + <usize>(i + 1)) == 47)) i++;
      if (i + 1 < end) i += 2;
      else i = end;
      pendingSpace = true;
    } else if (b == 39 || b == 34) {
      const q: u8 = b;
      if (pendingSpace && lastByte != 0 && !isCssPunct(lastByte) && !isCssPunct(q)) {
        emit(32);
      }
      pendingSpace = false;
      gTokenCount++;
      emit(q);
      i++;
      while (i < end) {
        const c: u8 = load<u8>(src + <usize>i);
        i++;
        emit(c);
        if (c == 92 && i < end) {
          emit(load<u8>(src + <usize>i));
          i++;
        } else if (c == q) {
          break;
        }
      }
      lastByte = q;
      pendingSpace = false;
    } else if (isCssPunct(b)) {
      pendingSpace = false;
      gTokenCount++;
      emit(b);
      lastByte = b;
      i++;
    } else {
      if (pendingSpace && lastByte != 0 && !isCssPunct(lastByte) && !isCssPunct(b)) {
        emit(32);
      }
      pendingSpace = false;
      gTokenCount++;
      while (i < end) {
        const c: u8 = load<u8>(src + <usize>i);
        if (isWs(c) || isCssPunct(c) || c == 39 || c == 34 ||
            (c == 47 && i + 1 < end && load<u8>(src + <usize>(i + 1)) == 42)) {
          break;
        }
        i++;
        emit(c);
        lastByte = c;
      }
      pendingSpace = false;
    }
  }
}

function minifyHtml(src: usize, start: u32, end: u32): void {
  let i: u32 = start;
  while (i < end) {
    if (i + 4 <= end &&
        load<u8>(src + <usize>i) == 60 &&
        load<u8>(src + <usize>(i + 1)) == 33 &&
        load<u8>(src + <usize>(i + 2)) == 45 &&
        load<u8>(src + <usize>(i + 3)) == 45) {
      gCommentsStripped++;
      i += 4;
      while (i + 2 < end && !(load<u8>(src + <usize>i) == 45 && load<u8>(src + <usize>(i + 1)) == 45 && load<u8>(src + <usize>(i + 2)) == 62)) {
        i++;
      }
      if (i + 2 < end) i += 3;
      else i = end;
    } else if (matchCiPreOpen(src, i, end)) {
      gTokenCount++;
      emit(load<u8>(src + <usize>i));
      i++;
      while (i < end) {
        if (matchCiPreClose(src, i, end)) {
          for (let k: u32 = 0; k < 6; k++) {
            emit(load<u8>(src + <usize>i));
            i++;
          }
          gTokenCount++;
          break;
        }
        emit(load<u8>(src + <usize>i));
        i++;
      }
    } else if (load<u8>(src + <usize>i) == 60) {
      gTokenCount++;
      emit(60);
      i++;
      let lastTagByte: u8 = 60;
      let tagPendingSpace: bool = false;
      while (i < end) {
        const c: u8 = load<u8>(src + <usize>i);
        if (c == 62) {
          emit(62);
          i++;
          break;
        } else if (isWs(c)) {
          while (i < end && isWs(load<u8>(src + <usize>i))) i++;
          tagPendingSpace = true;
        } else if (c == 61) {
          tagPendingSpace = false;
          emit(61);
          lastTagByte = 61;
          i++;
        } else if (c == 34 || c == 39) {
          const q: u8 = c;
          if (tagPendingSpace && lastTagByte != 60 && lastTagByte != 61) {
            emit(32);
          }
          tagPendingSpace = false;
          emit(q);
          i++;
          while (i < end) {
            const sc: u8 = load<u8>(src + <usize>i);
            i++;
            emit(sc);
            if (sc == q) break;
          }
          lastTagByte = q;
        } else {
          if (tagPendingSpace && lastTagByte != 60 && lastTagByte != 61) {
            emit(32);
          }
          tagPendingSpace = false;
          emit(c);
          lastTagByte = c;
          i++;
        }
      }
    } else {
      const textStart: u32 = i;
      let textEnd: u32 = i;
      while (textEnd < end && load<u8>(src + <usize>textEnd) != 60) textEnd++;
      let p: u32 = textStart;
      let leadHasNl: bool = false;
      while (p < textEnd && isWs(load<u8>(src + <usize>p))) {
        const pc: u8 = load<u8>(src + <usize>p);
        if (pc == 10 || pc == 13) leadHasNl = true;
        p++;
      }
      if (p < textEnd) {
        let q: u32 = textEnd;
        let trailHasNl: bool = false;
        while (q > p && isWs(load<u8>(src + <usize>(q - 1)))) {
          const qc: u8 = load<u8>(src + <usize>(q - 1));
          if (qc == 10 || qc == 13) trailHasNl = true;
          q--;
        }
        gTokenCount++;
        if (p > textStart && !leadHasNl) emit(32);
        let inWs: bool = false;
        for (let k: u32 = p; k < q; k++) {
          const c: u8 = load<u8>(src + <usize>k);
          if (isWs(c)) {
            if (!inWs) {
              emit(32);
              inWs = true;
            }
          } else {
            emit(c);
            inWs = false;
          }
        }
        if (q < textEnd && !trailHasNl) emit(32);
      }
      i = textEnd;
    }
  }
}

export function get_input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function get_output_ptr(): u32 {
  return <u32>OUTPUT_OFF;
}

export function get_result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

export function minify_source(inputLen: u32): u32 {
  gOutPos = 0;
  gCommentsStripped = 0;
  gTokenCount = 0;

  if (inputLen < 4 || inputLen > MAX_INPUT) {
    for (let k: u32 = 0; k < 5; k++) store<u32>(RESULT_OFF + (<usize>k << 2), 0);
    return 0;
  }

  const numFiles: u32 = readLE32(INPUT_OFF, 0);
  if (numFiles > (inputLen - 4) / 12) {
    for (let k: u32 = 0; k < 5; k++) store<u32>(RESULT_OFF + (<usize>k << 2), 0);
    return 0;
  }

  for (let f: u32 = 0; f < numFiles; f++) {
    const hdr: u32 = 4 + f * 12;
    const kind: u32 = readLE32(INPUT_OFF, hdr);
    const off: u32 = readLE32(INPUT_OFF, hdr + 4);
    const len: u32 = readLE32(INPUT_OFF, hdr + 8);
    if (off > inputLen || len > inputLen - off) break;
    if (f > 0) emit(10);
    const end: u32 = off + len;
    if (kind == KIND_JS) minifyJs(INPUT_OFF, off, end);
    else if (kind == KIND_CSS) minifyCss(INPUT_OFF, off, end);
    else if (kind == KIND_HTML) minifyHtml(INPUT_OFF, off, end);
  }

  let hash: u32 = 0x811c9dc5;
  for (let i: u32 = 0; i < gOutPos; i++) {
    hash ^= <u32>load<u8>(OUTPUT_OFF + <usize>i);
    hash *= 0x01000193;
  }

  store<u32>(RESULT_OFF + 0, inputLen);
  store<u32>(RESULT_OFF + 4, gOutPos);
  store<u32>(RESULT_OFF + 8, gCommentsStripped);
  store<u32>(RESULT_OFF + 12, gTokenCount);
  store<u32>(RESULT_OFF + 16, hash);
  return gOutPos;
}
