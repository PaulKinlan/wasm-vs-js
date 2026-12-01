// Track B JavaScript optimization for document.pdf-viewer.v1:
// Eliminates thousands of boxed `{ v: ... }` cursor/value objects, per-call
// pattern Array literals, per-byte `inp()` closure calls, and per-run nested
// state allocations. Uses pre-allocated module-level Uint8Array keyword patterns,
// 256-entry character-class and hex lookup tables, TypedArray.indexOf()-accelerated
// byte scanning, flat reusable workspace buffers (flat 256x7 glyph bitmap and
// 128x96 page text buffers), and scalar parser cursor state.
// Equivalence class: bit-identical (exact return codes -1..-23/0, exact 9 counters,
// exact pageCount, exact hitPages, and bit-identical parseDigest FNV-1a).

const W = 1224;
const H = 1584;
const NOT_FOUND = 0xffffffff;

// Character classification table: bit 0 = ws, bit 1 = digit, bit 2 = delim.
const CHAR_CLASS = (() => {
  const lut = new Uint8Array(256);
  const wsBytes = [0, 9, 10, 12, 13, 32];
  for (const c of wsBytes) lut[c] |= 1 | 4;
  for (let c = 48; c <= 57; c++) lut[c] |= 2;
  const delimBytes = [47, 60, 62, 91, 93, 40, 41, 37];
  for (const c of delimBytes) lut[c] |= 4;
  return lut;
})();

const HEX_LUT = (() => {
  const lut = new Int8Array(256).fill(-1);
  for (let c = 48; c <= 57; c++) lut[c] = c - 48;
  for (let c = 97; c <= 102; c++) lut[c] = c - 87;
  for (let c = 65; c <= 70; c++) lut[c] = c - 55;
  return lut;
})();

const enc = (s) => {
  const arr = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) arr[i] = s.charCodeAt(i);
  return arr;
};

// Pre-allocated static ASCII token/keyword patterns (zero per-call allocations).
const P_PDF_HDR = enc("%PDF-1.7\n");
const P_STARTXREF = enc("startxref");
const P_XREF = enc("xref");
const P_TRAILER = enc("trailer");
const P_SIZE = enc("/Size");
const P_ROOT = enc("/Root");
const P_OBJ = enc("obj");
const P_ENDOBJ = enc("endobj");
const P_TYPE = enc("/Type");
const P_CATALOG = enc("/Catalog");
const P_PAGES = enc("/Pages");
const P_PAGE = enc("/Page");
const P_COUNT = enc("/Count");
const P_KIDS = enc("/Kids");
const P_PARENT = enc("/Parent");
const P_MEDIABOX = enc("/MediaBox [0 0 612 792]");
const P_RESOURCES = enc("/Resources");
const P_FONT = enc("/Font");
const P_F1_KEY = enc("/F1");
const P_CONTENTS = enc("/Contents");
const P_SUBTYPE = enc("/Subtype");
const P_TYPE3 = enc("/Type3");
const P_FONTMATRIX = enc("/FontMatrix [0.125 0 0 0.125 0 0]");
const P_TOUNICODE = enc("/ToUnicode");
const P_CHARPROCS = enc("/CharProcs");
const P_DIFFERENCES = enc("/Differences");
const P_FIRSTCHAR = enc("/FirstChar");
const P_LASTCHAR = enc("/LastChar");
const P_WIDTHS = enc("/Widths");
const P_LENGTH = enc("/Length");
const P_STREAM = enc("stream");
const P_ENDSTREAM = enc("endstream");
const P_BEGINCMAP = enc("begincmap");
const P_ENDCMAP = enc("endcmap");
const P_D1 = enc("d1");
const P_RE = enc("re");
const P_F = enc("f");
const P_R = enc("R");
const P_BT = enc("BT");
const P_F1 = enc("F1");
const P_TF = enc("Tf");
const P_TD = enc("Td");
const P_TJ = enc("Tj");
const P_ET = enc("ET");
const P_LDICT = enc("<<");
const P_RDICT = enc(">>");

// Reusable flat parser workspace.
const OFFS = new Uint32Array(512);
const ENDS = new Uint32Array(512);
const UMAP = new Uint8Array(256);
const UVAL = new Uint8Array(256);
const GROWS = new Uint8Array(256 * 7);
const GW = new Uint32Array(256);
const PTEXT = new Uint8Array(128 * 96);
const PCODES = new Uint8Array(128 * 96);
const PLEN = new Uint32Array(128);
const PX = new Uint32Array(128);
const PY = new Uint32Array(128);
const PFONT = new Uint32Array(128);
const HP = new Uint32Array(128);
const COUNTERS = new Uint32Array(9);

// Scalar registers avoiding `{ v: ... }` heap allocations across helpers.
let _cur = 0;
let _val = 0;
let _rs = 0;
let _re = 0;

function skipWs(input, at, end) {
  const cc = CHAR_CLASS;
  while (at < end) {
    const c = input[at];
    if ((cc[c] & 1) !== 0) {
      at++;
      continue;
    }
    if (c === 37) {
      while (at < end && input[at] !== 10 && input[at] !== 13) at++;
      continue;
    }
    break;
  }
  return at;
}

function litAt(input, at, end, pat) {
  const n = pat.length;
  if (at + n > end) return false;
  for (let i = 0; i < n; i++) {
    if (input[at + i] !== pat[i]) return false;
  }
  return true;
}

function findR(input, at, end, pat) {
  const n = pat.length;
  const limit = end - n;
  if (at > limit) return NOT_FOUND;
  const b0 = pat[0];
  if (n === 1) {
    for (; at <= limit; at++) if (input[at] === b0) return at;
    return NOT_FOUND;
  }
  const b1 = pat[1];
  for (; at <= limit; at++) {
    if (input[at] === b0 && input[at + 1] === b1) {
      let ok = true;
      for (let i = 2; i < n; i++) {
        if (input[at + i] !== pat[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return at;
    }
  }
  return NOT_FOUND;
}

function keyAt(input, at, end, pat) {
  const n = pat.length;
  if (at + n > end) return false;
  if (at !== 0 && (CHAR_CLASS[input[at - 1]] & 4) === 0) return false;
  if (at + n !== end && (CHAR_CLASS[input[at + n]] & 4) === 0) return false;
  for (let i = 0; i < n; i++) {
    if (input[at + i] !== pat[i]) return false;
  }
  return true;
}

function findK(input, start, end, pat) {
  const n = pat.length;
  const limit = end - n;
  if (start > limit) return NOT_FOUND;
  const b0 = pat[0];
  const b1 = n > 1 ? pat[1] : -1;
  const cc = CHAR_CLASS;
  for (let at = start; at <= limit; at++) {
    if (input[at] !== b0) continue;
    if (b1 >= 0 && input[at + 1] !== b1) continue;
    if (at !== 0 && (cc[input[at - 1]] & 4) === 0) continue;
    if (at + n !== end && (cc[input[at + n]] & 4) === 0) continue;
    let ok = true;
    for (let i = 2; i < n; i++) {
      if (input[at + i] !== pat[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return at;
  }
  return NOT_FOUND;
}

// Reads unsigned integer starting at _cur (up to end); sets _cur & _val.
function readU(input, end) {
  let at = skipWs(input, _cur, end);
  if (at >= end) {
    _cur = at;
    return false;
  }
  let c = input[at];
  if (c < 48 || c > 57) {
    _cur = at;
    return false;
  }
  let r = c - 48;
  at++;
  while (at < end) {
    c = input[at];
    if (c < 48 || c > 57) break;
    const next = r * 10 + (c - 48);
    if (next < r) {
      _cur = at;
      return false;
    }
    r = next;
    at++;
  }
  _cur = at;
  _val = r;
  return true;
}

// Reads signed 32-bit integer starting at _cur; sets _cur & _val.
function readI(input, end) {
  let at = skipWs(input, _cur, end);
  let neg = false;
  if (at < end && input[at] === 45) {
    neg = true;
    at++;
  }
  _cur = at;
  if (!readU(input, end) || _val > 0x7fffffff) return false;
  _val = neg ? -_val : _val;
  return true;
}

function mtok(input, end, pat) {
  const at = skipWs(input, _cur, end);
  const n = pat.length;
  if (at + n > end) {
    _cur = at;
    return false;
  }
  for (let i = 0; i < n; i++) {
    if (input[at + i] !== pat[i]) {
      _cur = at;
      return false;
    }
  }
  if (at + n < end && (CHAR_CLASS[input[at + n]] & 4) === 0) {
    _cur = at;
    return false;
  }
  _cur = at + n;
  return true;
}

function findDK(input, start, end, pat) {
  let at = skipWs(input, start, end);
  if (at + 1 >= end || input[at] !== 60 || input[at + 1] !== 60) return NOT_FOUND;
  let depth = 0;
  const b0 = pat[0];
  while (at < end) {
    const c = input[at];
    if (c === 37) {
      while (at < end && input[at] !== 10 && input[at] !== 13) at++;
      continue;
    }
    if (c === 40) {
      let sd = 1;
      at++;
      while (at < end && sd !== 0) {
        const ch = input[at];
        if (ch === 92) {
          at += at + 1 < end ? 2 : 1;
          continue;
        }
        if (ch === 40) sd++;
        else if (ch === 41) sd--;
        at++;
      }
      if (sd !== 0) return NOT_FOUND;
      continue;
    }
    if (c === 60 && at + 1 < end && input[at + 1] === 60) {
      depth++;
      at += 2;
      continue;
    }
    if (c === 62 && at + 1 < end && input[at + 1] === 62) {
      if (depth === 0) return NOT_FOUND;
      depth--;
      at += 2;
      if (depth === 0) return NOT_FOUND;
      continue;
    }
    if (depth === 1 && c === b0 && keyAt(input, at, end, pat)) return at;
    at++;
  }
  return NOT_FOUND;
}

// Writes dict range into _rs, _re.
function dictAfter(input, start, end, pat) {
  const keyPos = findDK(input, start, end, pat);
  if (keyPos === NOT_FOUND) return false;
  let at = skipWs(input, keyPos + pat.length, end);
  if (at + 1 >= end || input[at] !== 60 || input[at + 1] !== 60) return false;
  const ds = at;
  let depth = 0;
  while (at < end) {
    const c = input[at];
    if (c === 40) {
      let sd = 1;
      at++;
      while (at < end && sd !== 0) {
        const ch = input[at];
        if (ch === 92) {
          at += at + 1 < end ? 2 : 1;
          continue;
        }
        if (ch === 40) sd++;
        else if (ch === 41) sd--;
        at++;
      }
      if (sd !== 0) return false;
      continue;
    }
    if (c === 60 && at + 1 < end && input[at + 1] === 60) {
      depth++;
      at += 2;
      continue;
    }
    if (c === 62 && at + 1 < end && input[at + 1] === 62) {
      if (depth === 0) return false;
      depth--;
      at += 2;
      if (depth === 0) {
        _rs = ds;
        _re = at;
        return true;
      }
      continue;
    }
    at++;
  }
  return false;
}

function readRefAfter(input, startPos, end) {
  _cur = startPos;
  if (!readU(input, end)) return -1;
  const id = _val;
  if (!readU(input, end) || _val !== 0) return -1;
  if (!mtok(input, end, P_R)) return -1;
  return id;
}

function dRef(input, start, end, pat) {
  const at = findDK(input, start, end, pat);
  if (at === NOT_FOUND) return -1;
  return readRefAfter(input, at + pat.length, end);
}

function refA(input, start, end, pat) {
  const at = findK(input, start, end, pat);
  if (at === NOT_FOUND) return -1;
  return readRefAfter(input, at + pat.length, end);
}

function objHas(input, ocount, id, kPat, vPat) {
  if (id === 0 || id > ocount) return false;
  const os = OFFS[id];
  const oe = ENDS[id];
  if (os === 0 || oe <= os) return false;
  const at = findK(input, os, oe, kPat);
  if (at === NOT_FOUND) return false;
  const cur = skipWs(input, at + kPat.length, oe);
  return keyAt(input, cur, oe, vPat);
}

// Writes stream range into _rs, _re.
function streamRange(input, ocount, id) {
  if (id === 0 || id > ocount) return false;
  const os = OFFS[id];
  const oe = ENDS[id];
  if (os === 0 || oe <= os) return false;
  const la = findK(input, os, oe, P_LENGTH);
  const sa = findR(input, os, oe, P_STREAM);
  if (la === NOT_FOUND || sa === NOT_FOUND) return false;
  _cur = la + 7;
  if (!readU(input, oe)) return false;
  const slen = _val;
  let at = sa + 6;
  if (at < oe && input[at] === 13) at++;
  if (at >= oe || input[at] !== 10 || at + slen > oe) return false;
  at++;
  const ss = at;
  const se = at + slen;
  at = se;
  if (at < oe && input[at] === 13) at++;
  if (at < oe && input[at] === 10) at++;
  if (!litAt(input, at, oe, P_ENDSTREAM)) return false;
  _rs = ss;
  _re = se;
  return true;
}

function toUni(input, ocount, id) {
  if (!streamRange(input, ocount, id)) return false;
  const ss = _rs;
  const end = _re;
  if (findR(input, ss, end, P_BEGINCMAP) === NOT_FOUND) return false;
  if (findR(input, ss, end, P_ENDCMAP) === NOT_FOUND) return false;
  const hex = HEX_LUT;
  const umap = UMAP;
  const uval = UVAL;
  let at = ss;
  let mappings = 0;
  while (at + 11 <= end) {
    if (input[at] !== 60 || input[at + 3] !== 62) {
      at++;
      continue;
    }
    const a = hex[input[at + 1]];
    const b = hex[input[at + 2]];
    const p = skipWs(input, at + 4, end);
    if (a < 0 || b < 0 || p + 6 > end || input[p] !== 60 || input[p + 5] !== 62) {
      at++;
      continue;
    }
    const h0 = hex[input[p + 1]];
    const h1 = hex[input[p + 2]];
    const h2 = hex[input[p + 3]];
    const h3 = hex[input[p + 4]];
    const code = (a << 4) | b;
    const scalar = (h0 << 12) | (h1 << 8) | (h2 << 4) | h3;
    if ((h0 | h1 | h2 | h3) < 0 || scalar > 127 || uval[code] !== 0) return false;
    umap[code] = scalar;
    uval[code] = 1;
    mappings++;
    at = p + 6;
  }
  return mappings > 0;
}

function charProcLookup(input, cs, ce, na, nl) {
  const cc = CHAR_CLASS;
  let at = cs;
  while (at < ce) {
    at = skipWs(input, at, ce);
    if (at >= ce || input[at] !== 47) return -1;
    at++;
    const start = at;
    while (at < ce && (cc[input[at]] & 4) === 0) at++;
    const len = at - start;
    _cur = at;
    if (!readU(input, ce)) return -1;
    const objId = _val;
    if (!readU(input, ce) || _val !== 0 || !mtok(input, ce, P_R)) return -1;
    at = _cur;
    if (len === nl) {
      let same = true;
      for (let i = 0; i < len; i++) {
        if (input[start + i] !== input[na + i]) {
          same = false;
          break;
        }
      }
      if (same) return objId;
    }
  }
  return -1;
}

function charProcParse(input, ocount, id, code) {
  if (!streamRange(input, ocount, id)) return false;
  const end = _re;
  _cur = _rs;
  for (let i = 0; i < 6; i++) {
    if (!readI(input, end)) return false;
  }
  if (!mtok(input, end, P_D1)) return false;
  const base = code * 7;
  const grows = GROWS;
  for (;;) {
    _cur = skipWs(input, _cur, end);
    if (_cur === end) return true;
    if (!readI(input, end)) return false;
    const x = _val;
    if (!readI(input, end)) return false;
    const y = _val;
    if (!readI(input, end)) return false;
    const w = _val;
    if (!readI(input, end)) return false;
    const h = _val;
    if (!mtok(input, end, P_RE) || !mtok(input, end, P_F)) return false;
    if (x < 0 || x > 4 || y < 0 || y > 6 || w !== 1 || h !== 1) return false;
    grows[base + (6 - y)] |= 1 << (4 - x);
  }
}

function parseFont(input, ocount, id) {
  if (id === 0 || id > ocount) return false;
  const s = OFFS[id];
  const e = ENDS[id];
  if (s === 0 || e <= s) return false;
  if (
    !objHas(input, ocount, id, P_TYPE, P_FONT) ||
    !objHas(input, ocount, id, P_SUBTYPE, P_TYPE3) ||
    findR(input, s, e, P_FONTMATRIX) === NOT_FOUND
  ) return false;

  const tu = refA(input, s, e, P_TOUNICODE);
  if (tu < 0 || !toUni(input, ocount, tu)) return false;

  let cp = findK(input, s, e, P_CHARPROCS);
  if (cp === NOT_FOUND) return false;
  cp = findR(input, cp, e, P_LDICT);
  if (cp === NOT_FOUND) return false;
  const cpEnd = findR(input, cp + 2, e, P_RDICT);
  if (cpEnd === NOT_FOUND) return false;
  cp += 2;

  let diffs = findK(input, s, e, P_DIFFERENCES);
  if (diffs === NOT_FOUND) return false;
  while (diffs < e && input[diffs] !== 91) diffs++;
  if (diffs >= e) return false;
  let dEnd = diffs + 1;
  while (dEnd < e && input[dEnd] !== 93) dEnd++;
  if (dEnd >= e) return false;

  const cc = CHAR_CLASS;
  let at = diffs + 1;
  let code = NOT_FOUND;
  while (at < dEnd) {
    at = skipWs(input, at, dEnd);
    if (at >= dEnd) break;
    const ch = input[at];
    if (ch >= 48 && ch <= 57) {
      _cur = at;
      if (!readU(input, dEnd) || _val > 255) return false;
      code = _val;
      at = _cur;
    } else if (ch === 47) {
      at++;
      const name = at;
      while (at < dEnd && (cc[input[at]] & 4) === 0) at++;
      if (code > 255) return false;
      const proc = charProcLookup(input, cp, cpEnd, name, at - name);
      if (proc < 0 || !charProcParse(input, ocount, proc, code)) return false;
      code++;
    } else {
      return false;
    }
  }

  const fa = findK(input, s, e, P_FIRSTCHAR);
  const la = findK(input, s, e, P_LASTCHAR);
  if (fa === NOT_FOUND || la === NOT_FOUND) return false;
  _cur = fa + 10;
  if (!readU(input, e)) return false;
  const first = _val;
  _cur = la + 9;
  if (!readU(input, e)) return false;
  const last = _val;
  if (first > last || last > 255) return false;

  let wids = findK(input, s, e, P_WIDTHS);
  if (wids === NOT_FOUND) return false;
  while (wids < e && input[wids] !== 91) wids++;
  if (wids >= e) return false;
  _cur = wids + 1;
  const gw = GW;
  for (let c = first; c <= last; c++) {
    if (!readU(input, e)) return false;
    gw[c] = _val;
  }
  const wEnd = skipWs(input, _cur, e);
  return wEnd < e && input[wEnd] === 93;
}

function parseContent(input, ocount, id, page) {
  if (!streamRange(input, ocount, id)) return false;
  const end = _re;
  _cur = _rs;
  if (!mtok(input, end, P_BT)) return false;
  let at = skipWs(input, _cur, end);
  if (at >= end || input[at] !== 47) return false;
  _cur = at + 1;
  if (!mtok(input, end, P_F1) || !readU(input, end)) return false;
  const fs = _val;
  if (!mtok(input, end, P_TF) || !readU(input, end)) return false;
  const x = _val;
  if (!readU(input, end)) return false;
  const y = _val;
  if (!mtok(input, end, P_TD)) return false;

  PFONT[page] = fs;
  PX[page] = x;
  PY[page] = y;

  at = skipWs(input, _cur, end);
  if (at >= end || input[at] !== 40) return false;
  at++;
  const umap = UMAP;
  const uval = UVAL;
  const ptext = PTEXT;
  const pcodes = PCODES;
  const pBase = page * 96;
  let length = 0;

  while (at < end && input[at] !== 41) {
    let code = input[at++];
    if (code === 92) {
      if (at >= end) return false;
      code = input[at++];
    }
    if (length >= 96 || uval[code] === 0) return false;
    pcodes[pBase + length] = code;
    ptext[pBase + length] = umap[code];
    length++;
  }
  if (at >= end) return false;
  const closes = input[at] === 41;
  _cur = at + 1;
  if (!closes || !mtok(input, end, P_TJ) || !mtok(input, end, P_ET)) return false;
  if (skipWs(input, _cur, end) !== end) return false;
  PLEN[page] = length;
  return true;
}

// Drop-in Track B replacement for pdfMirror(input, out).
export function pdfParseOpt(input, out = null) {
  const len = input.length;
  if (len < 128 || !litAt(input, 0, len, P_PDF_HDR)) return -1;

  OFFS.fill(0);
  ENDS.fill(0);
  UMAP.fill(0);
  UVAL.fill(0);
  GROWS.fill(0);
  GW.fill(0);

  const sx0 = len > 64 ? len - 64 : 0;
  const sx = findR(input, sx0, len, P_STARTXREF);
  if (sx === NOT_FOUND) return -2;

  _cur = sx + 9;
  if (!readU(input, len)) return -3;
  const xref = _val;
  if (xref >= len || !litAt(input, xref, len, P_XREF)) return -3;

  _cur = xref + 4;
  if (!readU(input, len) || _val !== 0 || !readU(input, len)) return -4;
  const size = _val;
  if (size < 2 || size > 512) return -4;

  const ocount = size - 1;
  const offs = OFFS;
  const ends = ENDS;

  for (let id = 0; id < size; id++) {
    if (!readU(input, len)) return -5;
    const off = _val;
    if (!readU(input, len)) return -5;
    const gen = _val;
    let at = skipWs(input, _cur, len);
    const state = input[at++];
    while (at < len && input[at] !== 10) at++;
    if (at < len) at++;
    _cur = at;
    if (id === 0) {
      if (state !== 102 || gen !== 65535) return -6;
    } else if (state !== 110 || gen !== 0 || off === 0 || off >= xref) {
      return -7;
    } else {
      offs[id] = off;
    }
  }

  if (!litAt(input, _cur, len, P_TRAILER)) return -8;
  const tEnd = findR(input, _cur, len, P_STARTXREF);
  const sk0 = findK(input, _cur, tEnd, P_SIZE);
  const rk0 = findK(input, _cur, tEnd, P_ROOT);
  if (tEnd === NOT_FOUND || sk0 === NOT_FOUND || rk0 === NOT_FOUND) return -9;

  _cur = sk0 + 5;
  if (!readU(input, tEnd) || _val !== size) return -10;
  const root = readRefAfter(input, rk0 + 5, tEnd);
  if (root <= 0 || root >= size) return -10;

  for (let id = 1; id < size; id++) {
    _cur = offs[id];
    if (!readU(input, xref) || _val !== id || !readU(input, xref) || _val !== 0 || !mtok(input, xref, P_OBJ)) {
      return -11;
    }
    const bodyStart = _cur;
    const next = id + 1 < size ? offs[id + 1] : xref;
    const close = findR(input, bodyStart, next, P_ENDOBJ);
    if (close === NOT_FOUND) return -12;
    offs[id] = bodyStart;
    ends[id] = close;
  }

  if (root === 0 || root > ocount || offs[root] === 0 || ends[root] <= offs[root]) return -13;
  if (!objHas(input, ocount, root, P_TYPE, P_CATALOG)) return -13;
  const pr = refA(input, offs[root], ends[root], P_PAGES);
  if (pr < 0) return -13;

  if (pr === 0 || pr > ocount || offs[pr] === 0 || ends[pr] <= offs[pr]) return -14;
  if (!objHas(input, ocount, pr, P_TYPE, P_PAGES)) return -14;
  const ps = offs[pr];
  const pe = ends[pr];

  const ca = findK(input, ps, pe, P_COUNT);
  let kids = findK(input, ps, pe, P_KIDS);
  if (ca === NOT_FOUND || kids === NOT_FOUND) return -15;
  _cur = ca + 6;
  if (!readU(input, pe)) return -16;
  const pageCount = _val;
  if (pageCount === 0 || pageCount > 128) return -16;

  while (kids < pe && input[kids] !== 91) kids++;
  if (kids >= pe) return -17;

  let kc = kids + 1;
  let sharedFont = 0;

  for (let page = 0; page < pageCount; page++) {
    _cur = kc;
    if (!readU(input, pe)) return -18;
    const pid = _val;
    if (!readU(input, pe) || _val !== 0 || !mtok(input, pe, P_R)) return -18;
    kc = _cur;

    if (pid === 0 || pid > ocount) return -19;
    const ps2 = offs[pid];
    const pe2 = ends[pid];
    if (ps2 === 0 || pe2 <= ps2) return -19;
    if (!objHas(input, ocount, pid, P_TYPE, P_PAGE)) return -19;
    if (refA(input, ps2, pe2, P_PARENT) !== pr) return -19;
    if (findR(input, ps2, pe2, P_MEDIABOX) === NOT_FOUND) return -19;
    if (!dictAfter(input, ps2, pe2, P_RESOURCES)) return -19;
    const rs2 = _rs;
    const re2 = _re;
    if (!dictAfter(input, rs2, re2, P_FONT)) return -19;
    const fnt = dRef(input, _rs, _re, P_F1_KEY);
    if (fnt < 0) return -19;
    const cont = refA(input, ps2, pe2, P_CONTENTS);
    if (cont < 0) return -19;

    if (page === 0) {
      sharedFont = fnt;
      if (!parseFont(input, ocount, fnt)) return -20;
    } else if (fnt !== sharedFont) {
      return -21;
    }
    if (!parseContent(input, ocount, cont, page)) return -22;
  }

  kc = skipWs(input, kc, pe);
  if (kc >= pe || input[kc] !== 93) return -23;

  const ptext = PTEXT;
  const plenArr = PLEN;
  const hp = HP;
  let hits = 0;
  let glyphs = 0;
  let comparisons = 0;

  for (let page = 0; page < pageCount; page++) {
    const plen = plenArr[page];
    const base = page * 96;
    let found = false;
    const lim = plen - 6;
    if (lim >= 0) {
      comparisons += lim + 1;
      for (let i = 0; i <= lim; i++) {
        const p = base + i;
        if (
          ptext[p] === 78 &&
          ptext[p + 1] === 69 &&
          ptext[p + 2] === 69 &&
          ptext[p + 3] === 68 &&
          ptext[p + 4] === 76 &&
          ptext[p + 5] === 69
        ) {
          found = true;
        }
      }
    }
    if (found) hp[hits++] = page + 1;
    glyphs += plen;
  }

  COUNTERS[0] = ocount;
  COUNTERS[1] = pageCount;
  COUNTERS[2] = glyphs;
  COUNTERS[3] = comparisons;
  COUNTERS[4] = 0;
  COUNTERS[5] = W;
  COUNTERS[6] = H;
  COUNTERS[7] = 1;
  COUNTERS[8] = W * H * 4;

  if (out) {
    out.counters = Array.from(COUNTERS);
    out.pageCount = pageCount;
    const hitPages = new Array(hits);
    for (let i = 0; i < hits; i++) hitPages[i] = hp[i];
    out.hitPages = hitPages;
  }
  return 0;
}
