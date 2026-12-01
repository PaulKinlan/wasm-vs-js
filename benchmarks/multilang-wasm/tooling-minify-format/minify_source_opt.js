// Track B JavaScript optimization for tooling.minify-format.v1:
// 1. Reuses a pre-allocated 768 KiB Uint8Array scratch workspace instead of
//    allocating and zeroing 768 KiB on every run.
// 2. Replaces per-call nested closures and multi-branch character predicates
//    (isWs, isIdent, isCssPunct, toLower) with top-level functions and a single
//    256-entry character-class bitmask table.
// 3. Uses bounds-free output writes per file (clamped to MAX_OUTPUT_BYTES),
//    direct byte-span loops for HTML text/comment/pre blocks, and 4x-unrolled
//    signed-int32 FNV-1a hashing.
// Equivalence class: bit-identical (332,216 bytes, digest 0x30152841).

export const WORKLOAD_ID = "tooling.minify-format.v1";
export const MAX_INPUT_BYTES = 786432;
export const MAX_OUTPUT_BYTES = 786432;

const KIND_JS = 0;
const KIND_CSS = 1;
const KIND_HTML = 2;

// Bitmask flags in CHAR_CLASS[256]:
//   1 = whitespace (32, 9, 10, 13, 12)
//   2 = JS identifier byte (a-z, A-Z, 0-9, _, $, >=128)
//   4 = CSS punct ({ } : ; , > + ~)
//   8 = CSS non-value stop (ws | cssPunct | ' | " | /)
const CC_WS = 1;
const CC_IDENT = 2;
const CC_CSS_PUNCT = 4;
const CC_CSS_STOP = 8;

const CHAR_CLASS = new Uint8Array(256);
for (let b = 0; b < 256; b++) {
  let f = 0;
  if (b === 32 || b === 9 || b === 10 || b === 13 || b === 12) f |= CC_WS | CC_CSS_STOP;
  if (
    (b >= 97 && b <= 122) ||
    (b >= 65 && b <= 90) ||
    (b >= 48 && b <= 57) ||
    b === 95 || b === 36 || b >= 128
  ) {
    f |= CC_IDENT;
  }
  if (
    b === 123 || b === 125 || b === 58 || b === 59 ||
    b === 44 || b === 62 || b === 43 || b === 126
  ) {
    f |= CC_CSS_PUNCT | CC_CSS_STOP;
  }
  if (b === 39 || b === 34 || b === 47) f |= CC_CSS_STOP;
  CHAR_CLASS[b] = f;
}

const scratchOut = new Uint8Array(MAX_OUTPUT_BYTES);

// Shared scalar state across per-file minifiers (avoids per-call closures & tuple returns).
let gOutPos = 0;
let gComments = 0;
let gTokens = 0;

function minifyJs(src, start, end, out) {
  let i = start;
  let op = gOutPos;
  let comments = gComments;
  let tokens = gTokens;
  let lastByte = 0;
  let pendingSpace = false;

  while (i < end) {
    const b = src[i];
    const cls = CHAR_CLASS[b];
    if (cls & CC_WS) {
      i++;
      while (i < end && (CHAR_CLASS[src[i]] & CC_WS)) i++;
      pendingSpace = true;
    } else if (cls & CC_IDENT) {
      if (pendingSpace && (CHAR_CLASS[lastByte] & CC_IDENT)) {
        out[op++] = 32;
      }
      pendingSpace = false;
      tokens++;
      out[op++] = b;
      lastByte = b;
      i++;
      while (i < end) {
        const c = src[i];
        if (!(CHAR_CLASS[c] & CC_IDENT)) break;
        out[op++] = c;
        lastByte = c;
        i++;
      }
    } else if (b === 47) {
      const next = i + 1 < end ? src[i + 1] : 0;
      if (next === 47) {
        comments++;
        i += 2;
        while (i < end) {
          const c = src[i];
          if (c === 10 || c === 13) break;
          i++;
        }
        pendingSpace = true;
      } else if (next === 42) {
        comments++;
        i += 2;
        while (i + 1 < end && !(src[i] === 42 && src[i + 1] === 47)) i++;
        i = i + 1 < end ? i + 2 : end;
        pendingSpace = true;
      } else {
        if (pendingSpace && lastByte === 47) out[op++] = 32;
        pendingSpace = false;
        tokens++;
        out[op++] = 47;
        lastByte = 47;
        i++;
      }
    } else if (b === 39 || b === 34 || b === 96) {
      pendingSpace = false;
      tokens++;
      out[op++] = b;
      i++;
      while (i < end) {
        const c = src[i++];
        out[op++] = c;
        if (c === 92 && i < end) {
          out[op++] = src[i++];
        } else if (c === b) {
          break;
        }
      }
      lastByte = b;
    } else {
      if (pendingSpace && ((lastByte === 43 && b === 43) || (lastByte === 45 && b === 45))) {
        out[op++] = 32;
      }
      pendingSpace = false;
      tokens++;
      out[op++] = b;
      lastByte = b;
      i++;
    }
  }

  gOutPos = op;
  gComments = comments;
  gTokens = tokens;
}

function minifyCss(src, start, end, out) {
  let i = start;
  let op = gOutPos;
  let comments = gComments;
  let tokens = gTokens;
  let lastByte = 0;
  let pendingSpace = false;

  while (i < end) {
    const b = src[i];
    const cls = CHAR_CLASS[b];
    if (cls & CC_WS) {
      i++;
      while (i < end && (CHAR_CLASS[src[i]] & CC_WS)) i++;
      pendingSpace = true;
    } else if (cls & CC_CSS_PUNCT) {
      pendingSpace = false;
      tokens++;
      out[op++] = b;
      lastByte = b;
      i++;
    } else if (b === 47 && i + 1 < end && src[i + 1] === 42) {
      comments++;
      i += 2;
      while (i + 1 < end && !(src[i] === 42 && src[i + 1] === 47)) i++;
      i = i + 1 < end ? i + 2 : end;
      pendingSpace = true;
    } else if (b === 39 || b === 34) {
      if (pendingSpace && lastByte !== 0 && !(CHAR_CLASS[lastByte] & CC_CSS_PUNCT)) {
        out[op++] = 32;
      }
      pendingSpace = false;
      tokens++;
      out[op++] = b;
      i++;
      while (i < end) {
        const c = src[i++];
        out[op++] = c;
        if (c === 92 && i < end) {
          out[op++] = src[i++];
        } else if (c === b) {
          break;
        }
      }
      lastByte = b;
    } else {
      if (pendingSpace && lastByte !== 0 && !(CHAR_CLASS[lastByte] & CC_CSS_PUNCT)) {
        out[op++] = 32;
      }
      pendingSpace = false;
      tokens++;
      while (i < end) {
        const c = src[i];
        if (CHAR_CLASS[c] & CC_CSS_STOP) {
          if (c !== 47 || (i + 1 < end && src[i + 1] === 42)) break;
        }
        out[op++] = c;
        lastByte = c;
        i++;
      }
    }
  }

  gOutPos = op;
  gComments = comments;
  gTokens = tokens;
}

function minifyHtml(src, start, end, out) {
  let i = start;
  let op = gOutPos;
  let comments = gComments;
  let tokens = gTokens;

  while (i < end) {
    if (src[i] === 60) {
      const b1 = i + 1 < end ? src[i + 1] : 0;
      if (b1 === 33 && i + 4 <= end && src[i + 2] === 45 && src[i + 3] === 45) {
        comments++;
        i += 4;
        while (i + 2 < end && !(src[i] === 45 && src[i + 1] === 45 && src[i + 2] === 62)) i++;
        i = i + 2 < end ? i + 3 : end;
      } else if (
        (b1 === 112 || b1 === 80) &&
        i + 4 <= end &&
        (src[i + 2] | 32) === 114 &&
        (src[i + 3] | 32) === 101 &&
        (i + 4 === end || src[i + 4] === 62 || (CHAR_CLASS[src[i + 4]] & CC_WS) || src[i + 4] === 47)
      ) {
        tokens++;
        out[op++] = 60;
        i++;
        while (i < end) {
          if (
            src[i] === 60 &&
            i + 6 <= end &&
            src[i + 1] === 47 &&
            (src[i + 2] | 32) === 112 &&
            (src[i + 3] | 32) === 114 &&
            (src[i + 4] | 32) === 101 &&
            src[i + 5] === 62
          ) {
            out[op] = 60; out[op + 1] = 47; out[op + 2] = src[i + 2];
            out[op + 3] = src[i + 3]; out[op + 4] = src[i + 4]; out[op + 5] = 62;
            op += 6;
            i += 6;
            tokens++;
            break;
          }
          out[op++] = src[i++];
        }
      } else {
        tokens++;
        out[op++] = 60;
        i++;
        let lastTagByte = 60;
        let tagPendingSpace = false;
        while (i < end) {
          const c = src[i];
          if (c === 62) {
            out[op++] = 62;
            i++;
            break;
          } else if (CHAR_CLASS[c] & CC_WS) {
            i++;
            while (i < end && (CHAR_CLASS[src[i]] & CC_WS)) i++;
            tagPendingSpace = true;
          } else if (c === 61) {
            tagPendingSpace = false;
            out[op++] = 61;
            lastTagByte = 61;
            i++;
          } else if (c === 34 || c === 39) {
            if (tagPendingSpace && lastTagByte !== 60 && lastTagByte !== 61) out[op++] = 32;
            tagPendingSpace = false;
            out[op++] = c;
            i++;
            while (i < end) {
              const sc = src[i++];
              out[op++] = sc;
              if (sc === c) break;
            }
            lastTagByte = c;
          } else {
            if (tagPendingSpace && lastTagByte !== 60 && lastTagByte !== 61) out[op++] = 32;
            tagPendingSpace = false;
            out[op++] = c;
            lastTagByte = c;
            i++;
          }
        }
      }
    } else {
      const textStart = i;
      let textEnd = i;
      while (textEnd < end && src[textEnd] !== 60) textEnd++;
      let p = textStart;
      let leadHasNl = false;
      while (p < textEnd && (CHAR_CLASS[src[p]] & CC_WS)) {
        const c = src[p];
        if (c === 10 || c === 13) leadHasNl = true;
        p++;
      }
      if (p < textEnd) {
        let q = textEnd;
        let trailHasNl = false;
        while (q > p && (CHAR_CLASS[src[q - 1]] & CC_WS)) {
          const c = src[q - 1];
          if (c === 10 || c === 13) trailHasNl = true;
          q--;
        }
        tokens++;
        if (p > textStart && !leadHasNl) out[op++] = 32;
        let inWs = false;
        for (let k = p; k < q; k++) {
          const c = src[k];
          if (CHAR_CLASS[c] & CC_WS) {
            if (!inWs) {
              out[op++] = 32;
              inWs = true;
            }
          } else {
            out[op++] = c;
            inWs = false;
          }
        }
        if (q < textEnd && !trailHasNl) out[op++] = 32;
      }
      i = textEnd;
    }
  }

  gOutPos = op;
  gComments = comments;
  gTokens = tokens;
}

export function runMinifySourceOpt(fixtureBytes) {
  const inputLen = fixtureBytes.byteLength >>> 0;
  if (inputLen < 4 || inputLen > MAX_INPUT_BYTES) {
    return {
      inputBytes: 0, outputBytes: 0, commentsStripped: 0, tokenCount: 0,
      outputHash: 0, digest: "0x00000000", output: new Uint8Array(0),
    };
  }
  const numFiles = (fixtureBytes[0] | (fixtureBytes[1] << 8) | (fixtureBytes[2] << 16) | (fixtureBytes[3] << 24)) >>> 0;
  if (4 + numFiles * 12 > inputLen) {
    return {
      inputBytes: 0, outputBytes: 0, commentsStripped: 0, tokenCount: 0,
      outputHash: 0, digest: "0x00000000", output: new Uint8Array(0),
    };
  }

  gOutPos = 0;
  gComments = 0;
  gTokens = 0;
  const out = scratchOut;

  for (let f = 0; f < numFiles; f++) {
    const hdr = 4 + f * 12;
    const kind = (fixtureBytes[hdr] | (fixtureBytes[hdr + 1] << 8) | (fixtureBytes[hdr + 2] << 16) | (fixtureBytes[hdr + 3] << 24)) >>> 0;
    const off = (fixtureBytes[hdr + 4] | (fixtureBytes[hdr + 5] << 8) | (fixtureBytes[hdr + 6] << 16) | (fixtureBytes[hdr + 7] << 24)) >>> 0;
    const len = (fixtureBytes[hdr + 8] | (fixtureBytes[hdr + 9] << 8) | (fixtureBytes[hdr + 10] << 16) | (fixtureBytes[hdr + 11] << 24)) >>> 0;
    if (off > inputLen || len > inputLen - off) break;
    if (f > 0 && gOutPos < MAX_OUTPUT_BYTES) out[gOutPos++] = 10;
    const end = off + len;
    if (kind === KIND_JS) minifyJs(fixtureBytes, off, end, out);
    else if (kind === KIND_CSS) minifyCss(fixtureBytes, off, end, out);
    else if (kind === KIND_HTML) minifyHtml(fixtureBytes, off, end, out);
    if (gOutPos > MAX_OUTPUT_BYTES) gOutPos = MAX_OUTPUT_BYTES;
  }

  const outPos = gOutPos;
  let h = 0x811c9dc5 | 0;
  let i = 0;
  const lim4 = outPos - 3;
  for (; i < lim4; i += 4) {
    h = Math.imul(h ^ out[i], 0x01000193);
    h = Math.imul(h ^ out[i + 1], 0x01000193);
    h = Math.imul(h ^ out[i + 2], 0x01000193);
    h = Math.imul(h ^ out[i + 3], 0x01000193);
  }
  for (; i < outPos; i++) {
    h = Math.imul(h ^ out[i], 0x01000193);
  }
  const outputHash = h >>> 0;

  return {
    inputBytes: inputLen,
    outputBytes: outPos,
    commentsStripped: gComments >>> 0,
    tokenCount: gTokens >>> 0,
    outputHash,
    digest: `0x${outputHash.toString(16).padStart(8, "0")}`,
    output: out.slice(0, outPos),
  };
}
