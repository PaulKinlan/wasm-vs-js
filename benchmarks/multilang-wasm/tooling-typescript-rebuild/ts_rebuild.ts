// AssemblyScript Track A kernel for tooling.typescript-rebuild.v1.
// Bit-identical mirror of ts_rebuild.c using fixed linear-memory buffers.

const MAX_INPUT: u32 = 1572864;
const MAX_OUTPUT: u32 = 524288;
const MAX_MODULES: u32 = 1024;
const MAX_EDGES: u32 = 8192;
const MAX_TOKENS: u32 = 1024;
const SYM_CAP: u32 = 4096;
const SYM_MASK: u32 = 4095;

const TOK_IDENT: u8 = 1;
const TOK_NUMBER: u8 = 2;
const TOK_STRING: u8 = 3;
const TOK_PUNCT: u8 = 4;

// ASCII keyword constants in static data segment (< 64 bytes).
// "import" (6)
const KW_IMPORT: usize = memory.data<u8>([105, 109, 112, 111, 114, 116]);
// "type" (4)
const KW_TYPE: usize = memory.data<u8>([116, 121, 112, 101]);
// "interface" (9)
const KW_INTERFACE: usize = memory.data<u8>([105, 110, 116, 101, 114, 102, 97, 99, 101]);
// "export" (6)
const KW_EXPORT: usize = memory.data<u8>([101, 120, 112, 111, 114, 116]);
// "function" (8)
const KW_FUNCTION: usize = memory.data<u8>([102, 117, 110, 99, 116, 105, 111, 110]);
// "const" (5)
const KW_CONST: usize = memory.data<u8>([99, 111, 110, 115, 116]);
// "let" (3)
const KW_LET: usize = memory.data<u8>([108, 101, 116]);
// "var" (3)
const KW_VAR: usize = memory.data<u8>([118, 97, 114]);

// Fixed linear-memory layout starting at 64 KiB (16-byte aligned, no heap).
const INPUT_OFF: usize = 65536;
const OUTPUT_OFF: usize = INPUT_OFF + <usize>MAX_INPUT; // 1638400
const RESULT_OFF: usize = OUTPUT_OFF + <usize>MAX_OUTPUT; // 2162688
const MOD_IMP_START_OFF: usize = RESULT_OFF + 32; // 2162720
const MOD_IMP_COUNT_OFF: usize = MOD_IMP_START_OFF + (<usize>MAX_MODULES << 2); // 2166816
const MOD_IMP_IDS_OFF: usize = MOD_IMP_COUNT_OFF + (<usize>MAX_MODULES << 2); // 2170912
const MOD_SRC_OFF_OFF: usize = MOD_IMP_IDS_OFF + (<usize>MAX_EDGES << 2); // 2203680
const MOD_SRC_LEN_OFF: usize = MOD_SRC_OFF_OFF + (<usize>MAX_MODULES << 2); // 2207776
const REV_DEG_OFF: usize = MOD_SRC_LEN_OFF + (<usize>MAX_MODULES << 2); // 2211872
const REV_HEAD_OFF: usize = REV_DEG_OFF + (<usize>MAX_MODULES << 2); // 2215968
const REV_CURSOR_OFF: usize = REV_HEAD_OFF + ((<usize>(MAX_MODULES + 1) << 2) + 12); // 2220080 (16-byte aligned)
const REV_EDGES_OFF: usize = REV_CURSOR_OFF + (<usize>MAX_MODULES << 2); // 2224176
const VISITED_OFF: usize = REV_EDGES_OFF + (<usize>MAX_EDGES << 2); // 2256944
const QUEUE_OFF: usize = VISITED_OFF + <usize>MAX_MODULES; // 2257968
const SYM_HASH_OFF: usize = QUEUE_OFF + (<usize>MAX_MODULES << 2); // 2262064
const SYM_ARITY_OFF: usize = SYM_HASH_OFF + (<usize>SYM_CAP << 2); // 2278448
const SYM_KIND_OFF: usize = SYM_ARITY_OFF + (<usize>SYM_CAP << 1); // 2286640
const SYM_USED_OFF: usize = SYM_KIND_OFF + <usize>SYM_CAP; // 2290736
const TOK_KIND_OFF: usize = SYM_USED_OFF + <usize>SYM_CAP; // 2294832
const TOK_OFF_OFF: usize = TOK_KIND_OFF + <usize>MAX_TOKENS; // 2295856
const TOK_LEN_OFF: usize = TOK_OFF_OFF + (<usize>MAX_TOKENS << 2); // 2299952
const BANNER_DIGITS_OFF: usize = TOK_LEN_OFF + (<usize>MAX_TOKENS << 2); // 2304048
// Total end = 2304064 bytes -> 36 Wasm pages (2359296 bytes).

let gOutPos: u32 = 0;
let gLastKind: u8 = 0;
let gLastByte: u8 = 0;

@inline
function readLE32(buf: usize, off: u32): u32 {
  return load<u32>(buf + <usize>off);
}

@inline
function isWs(b: u8): bool {
  return b == 32 || b == 9 || b == 10 || b == 13 || b == 12;
}

@inline
function isIdentStart(b: u8): bool {
  return (b >= 97 && b <= 122) || (b >= 65 && b <= 90) || b == 95 || b == 36;
}

@inline
function isIdentCont(b: u8): bool {
  return isIdentStart(b) || (b >= 48 && b <= 57);
}

@inline
function isDigit(b: u8): bool {
  return b >= 48 && b <= 57;
}

@inline
function isWordTok(kind: u8): bool {
  return kind == TOK_IDENT || kind == TOK_NUMBER;
}

@inline
function fnv1aSlice(buf: usize, off: u32, len: u32): u32 {
  let h: u32 = 0x811c9dc5;
  for (let i: u32 = 0; i < len; i++) {
    h ^= <u32>load<u8>(buf + <usize>(off + i));
    h *= 0x01000193;
  }
  return h;
}

function symInsert(h: u32, arity: u16, kind: u8): void {
  let slot: u32 = h & SYM_MASK;
  for (let step: u32 = 0; step < SYM_CAP; step++) {
    if (load<u8>(SYM_USED_OFF + <usize>slot) == 0 || load<u32>(SYM_HASH_OFF + (<usize>slot << 2)) == h) {
      store<u8>(SYM_USED_OFF + <usize>slot, 1);
      store<u32>(SYM_HASH_OFF + (<usize>slot << 2), h);
      store<u16>(SYM_ARITY_OFF + (<usize>slot << 1), arity);
      store<u8>(SYM_KIND_OFF + <usize>slot, kind);
      return;
    }
    slot = (slot + 1) & SYM_MASK;
  }
}

function symLookup(h: u32): i32 {
  let slot: u32 = h & SYM_MASK;
  for (let step: u32 = 0; step < SYM_CAP; step++) {
    if (load<u8>(SYM_USED_OFF + <usize>slot) == 0) return -1;
    if (load<u32>(SYM_HASH_OFF + (<usize>slot << 2)) == h) return <i32>slot;
    slot = (slot + 1) & SYM_MASK;
  }
  return -1;
}

@inline
function emitByte(b: u8): void {
  if (gOutPos < MAX_OUTPUT) {
    store<u8>(OUTPUT_OFF + <usize>gOutPos, b);
    gOutPos++;
  }
}

function emitBanner(modId: u32): void {
  emitByte(47);
  emitByte(42);
  emitByte(109);
  let dlen: u32 = 0;
  let v: u32 = modId;
  if (v == 0) {
    store<u8>(BANNER_DIGITS_OFF, 48);
    dlen = 1;
  } else {
    while (v > 0) {
      store<u8>(BANNER_DIGITS_OFF + <usize>dlen, <u8>(48 + (v % 10)));
      dlen++;
      v /= 10;
    }
  }
  for (let i: u32 = dlen; i > 0; i--) {
    emitByte(load<u8>(BANNER_DIGITS_OFF + <usize>(i - 1)));
  }
  emitByte(42);
  emitByte(47);
  emitByte(10);
}

@inline
function tokEq(ti: u32, kw: usize, kwLen: u32): bool {
  if (load<u8>(TOK_KIND_OFF + <usize>ti) != TOK_IDENT ||
      load<u32>(TOK_LEN_OFF + (<usize>ti << 2)) != kwLen) {
    return false;
  }
  const off: u32 = load<u32>(TOK_OFF_OFF + (<usize>ti << 2));
  for (let i: u32 = 0; i < kwLen; i++) {
    if (load<u8>(INPUT_OFF + <usize>(off + i)) != load<u8>(kw + <usize>i)) return false;
  }
  return true;
}

@inline
function tokIsPunct(ti: u32, ch: u8): bool {
  return load<u8>(TOK_KIND_OFF + <usize>ti) == TOK_PUNCT &&
         load<u8>(INPUT_OFF + <usize>load<u32>(TOK_OFF_OFF + (<usize>ti << 2))) == ch;
}

function skipTypeUntil(startTi: u32, ntok: u32, mode: u32): u32 {
  let ti: u32 = startTi;
  let dParen: u32 = 0;
  let dBrace: u32 = 0;
  let dBrack: u32 = 0;
  let dAngle: u32 = 0;
  while (ti < ntok) {
    if (load<u8>(TOK_KIND_OFF + <usize>ti) == TOK_PUNCT) {
      const c: u8 = load<u8>(INPUT_OFF + <usize>load<u32>(TOK_OFF_OFF + (<usize>ti << 2)));
      if (dParen == 0 && dBrace == 0 && dBrack == 0 && dAngle == 0) {
        if (mode == 0 && (c == 44 || c == 41 || c == 61)) break;
        if (mode == 1 && (c == 123 || c == 59)) break;
        if (mode == 2 && (c == 61 || c == 59 || c == 44)) break;
        if (mode == 3 && c == 59) break;
      }
      if (c == 40) dParen++;
      else if (c == 41 && dParen > 0) dParen--;
      else if (c == 123) dBrace++;
      else if (c == 125 && dBrace > 0) dBrace--;
      else if (c == 91) dBrack++;
      else if (c == 93 && dBrack > 0) dBrack--;
      else if (c == 60) dAngle++;
      else if (c == 62 && dAngle > 0) dAngle--;
    }
    ti++;
  }
  return ti;
}

function emitToken(ti: u32): void {
  const k: u8 = load<u8>(TOK_KIND_OFF + <usize>ti);
  const off: u32 = load<u32>(TOK_OFF_OFF + (<usize>ti << 2));
  const len: u32 = load<u32>(TOK_LEN_OFF + (<usize>ti << 2));
  const firstB: u8 = load<u8>(INPUT_OFF + <usize>off);
  if (gLastByte != 0) {
    if ((isWordTok(gLastKind) && isWordTok(k)) ||
        (gLastByte == 43 && firstB == 43) ||
        (gLastByte == 45 && firstB == 45)) {
      emitByte(32);
    }
  }
  for (let p: u32 = 0; p < len; p++) {
    emitByte(load<u8>(INPUT_OFF + <usize>(off + p)));
  }
  gLastKind = k;
  gLastByte = load<u8>(INPUT_OFF + <usize>(off + len - 1));
  if (k == TOK_PUNCT && (firstB == 59 || firstB == 123 || firstB == 125)) {
    emitByte(10);
    gLastKind = 0;
    gLastByte = 0;
  }
}

function failZero(): u32 {
  for (let i: u32 = 0; i < 6; i++) store<u32>(RESULT_OFF + (<usize>i << 2), 0);
  return 0;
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

export function ts_rebuild(inputLen: u32): u32 {
  gOutPos = 0;

  if (inputLen < 8 || inputLen > MAX_INPUT) return failZero();

  const moduleCount: u32 = readLE32(INPUT_OFF, 0);
  const editedId: u32 = readLE32(INPUT_OFF, 4);
  if (moduleCount == 0 || moduleCount > MAX_MODULES || editedId >= moduleCount) {
    return failZero();
  }

  for (let m: u32 = 0; m < moduleCount; m++) {
    store<u32>(REV_DEG_OFF + (<usize>m << 2), 0);
    store<u8>(VISITED_OFF + <usize>m, 0);
  }

  let pos: u32 = 8;
  let totalEdges: u32 = 0;
  for (let m: u32 = 0; m < moduleCount; m++) {
    if (pos + 4 > inputLen) return failZero();
    const impCount: u32 = readLE32(INPUT_OFF, pos);
    pos += 4;
    if (impCount > 16 || pos + impCount * 4 + 8 > inputLen || totalEdges + impCount > MAX_EDGES) {
      return failZero();
    }
    store<u32>(MOD_IMP_START_OFF + (<usize>m << 2), totalEdges);
    store<u32>(MOD_IMP_COUNT_OFF + (<usize>m << 2), impCount);
    for (let k: u32 = 0; k < impCount; k++) {
      const dep: u32 = readLE32(INPUT_OFF, pos);
      pos += 4;
      if (dep >= moduleCount) return failZero();
      store<u32>(MOD_IMP_IDS_OFF + (<usize>totalEdges << 2), dep);
      totalEdges++;
      const degPtr: usize = REV_DEG_OFF + (<usize>dep << 2);
      store<u32>(degPtr, load<u32>(degPtr) + 1);
    }
    const srcOff: u32 = readLE32(INPUT_OFF, pos);
    pos += 4;
    const srcLen: u32 = readLE32(INPUT_OFF, pos);
    pos += 4;
    if (srcOff > inputLen || srcLen > inputLen - srcOff) return failZero();
    store<u32>(MOD_SRC_OFF_OFF + (<usize>m << 2), srcOff);
    store<u32>(MOD_SRC_LEN_OFF + (<usize>m << 2), srcLen);
  }

  // Build CSR reverse-dependency adjacency graph
  let sum: u32 = 0;
  for (let m: u32 = 0; m < moduleCount; m++) {
    store<u32>(REV_HEAD_OFF + (<usize>m << 2), sum);
    store<u32>(REV_CURSOR_OFF + (<usize>m << 2), sum);
    sum += load<u32>(REV_DEG_OFF + (<usize>m << 2));
  }
  store<u32>(REV_HEAD_OFF + (<usize>moduleCount << 2), sum);

  for (let m: u32 = 0; m < moduleCount; m++) {
    const start: u32 = load<u32>(MOD_IMP_START_OFF + (<usize>m << 2));
    const cnt: u32 = load<u32>(MOD_IMP_COUNT_OFF + (<usize>m << 2));
    for (let k: u32 = 0; k < cnt; k++) {
      const dep: u32 = load<u32>(MOD_IMP_IDS_OFF + (<usize>(start + k) << 2));
      const curPtr: usize = REV_CURSOR_OFF + (<usize>dep << 2);
      const cur: u32 = load<u32>(curPtr);
      store<u32>(curPtr, cur + 1);
      store<u32>(REV_EDGES_OFF + (<usize>cur << 2), m);
    }
  }

  // BFS from editedId
  let qHead: u32 = 0;
  let qTail: u32 = 0;
  store<u8>(VISITED_OFF + <usize>editedId, 1);
  store<u32>(QUEUE_OFF + (<usize>qTail << 2), editedId);
  qTail++;

  while (qHead < qTail) {
    const cur: u32 = load<u32>(QUEUE_OFF + (<usize>qHead << 2));
    qHead++;
    const eStart: u32 = load<u32>(REV_HEAD_OFF + (<usize>cur << 2));
    const eEnd: u32 = load<u32>(REV_HEAD_OFF + (<usize>(cur + 1) << 2));
    for (let e: u32 = eStart; e < eEnd; e++) {
      const nxt: u32 = load<u32>(REV_EDGES_OFF + (<usize>e << 2));
      if (load<u8>(VISITED_OFF + <usize>nxt) == 0) {
        store<u8>(VISITED_OFF + <usize>nxt, 1);
        store<u32>(QUEUE_OFF + (<usize>qTail << 2), nxt);
        qTail++;
      }
    }
  }
  const rebuiltModules: u32 = qTail;

  memory.fill(SYM_USED_OFF, 0, <usize>SYM_CAP);

  let strippedDecls: u32 = 0;
  let exportedSymbols: u32 = 0;
  let validationErrors: u32 = 0;

  for (let m: u32 = 0; m < moduleCount; m++) {
    if (load<u8>(VISITED_OFF + <usize>m) == 0) continue;

    const start: u32 = load<u32>(MOD_SRC_OFF_OFF + (<usize>m << 2));
    const end: u32 = start + load<u32>(MOD_SRC_LEN_OFF + (<usize>m << 2));
    let ntok: u32 = 0;
    let i: u32 = start;

    while (i < end && ntok < MAX_TOKENS) {
      const b: u8 = load<u8>(INPUT_OFF + <usize>i);
      if (isWs(b)) {
        i++;
      } else if (b == 47 && i + 1 < end && load<u8>(INPUT_OFF + <usize>(i + 1)) == 47) {
        i += 2;
        while (i < end && load<u8>(INPUT_OFF + <usize>i) != 10 && load<u8>(INPUT_OFF + <usize>i) != 13) i++;
      } else if (b == 47 && i + 1 < end && load<u8>(INPUT_OFF + <usize>(i + 1)) == 42) {
        i += 2;
        while (i + 1 < end && !(load<u8>(INPUT_OFF + <usize>i) == 42 && load<u8>(INPUT_OFF + <usize>(i + 1)) == 47)) i++;
        if (i + 1 < end) i += 2;
        else i = end;
      } else if (b == 34 || b == 39) {
        const q: u8 = b;
        const s0: u32 = i;
        i++;
        while (i < end) {
          const c: u8 = load<u8>(INPUT_OFF + <usize>i);
          i++;
          if (c == 92 && i < end) i++;
          else if (c == q) break;
        }
        store<u8>(TOK_KIND_OFF + <usize>ntok, TOK_STRING);
        store<u32>(TOK_OFF_OFF + (<usize>ntok << 2), s0);
        store<u32>(TOK_LEN_OFF + (<usize>ntok << 2), i - s0);
        ntok++;
      } else if (isIdentStart(b)) {
        const s0: u32 = i;
        i++;
        while (i < end && isIdentCont(load<u8>(INPUT_OFF + <usize>i))) i++;
        store<u8>(TOK_KIND_OFF + <usize>ntok, TOK_IDENT);
        store<u32>(TOK_OFF_OFF + (<usize>ntok << 2), s0);
        store<u32>(TOK_LEN_OFF + (<usize>ntok << 2), i - s0);
        ntok++;
      } else if (isDigit(b)) {
        const s0: u32 = i;
        i++;
        while (i < end && (isIdentCont(load<u8>(INPUT_OFF + <usize>i)) || load<u8>(INPUT_OFF + <usize>i) == 46)) i++;
        store<u8>(TOK_KIND_OFF + <usize>ntok, TOK_NUMBER);
        store<u32>(TOK_OFF_OFF + (<usize>ntok << 2), s0);
        store<u32>(TOK_LEN_OFF + (<usize>ntok << 2), i - s0);
        ntok++;
      } else {
        store<u8>(TOK_KIND_OFF + <usize>ntok, TOK_PUNCT);
        store<u32>(TOK_OFF_OFF + (<usize>ntok << 2), i);
        store<u32>(TOK_LEN_OFF + (<usize>ntok << 2), 1);
        ntok++;
        i++;
      }
    }

    emitBanner(m);

    gLastKind = 0;
    gLastByte = 0;
    let braceDepth: u32 = 0;
    let ti: u32 = 0;

    while (ti < ntok) {
      // 1. import type ... ;
      if (braceDepth == 0 && tokEq(ti, KW_IMPORT, 6) &&
          ti + 1 < ntok && tokEq(ti + 1, KW_TYPE, 4)) {
        strippedDecls++;
        ti += 2;
        while (ti < ntok && !tokIsPunct(ti, 59)) ti++;
        if (ti < ntok) ti++;
        continue;
      }

      // 2. [export] interface Name ... { ... }
      if (braceDepth == 0 &&
          (tokEq(ti, KW_INTERFACE, 9) ||
           (tokEq(ti, KW_EXPORT, 6) && ti + 1 < ntok && tokEq(ti + 1, KW_INTERFACE, 9)))) {
        strippedDecls++;
        if (tokEq(ti, KW_EXPORT, 6)) ti++;
        ti++;
        while (ti < ntok && !tokIsPunct(ti, 123)) ti++;
        if (ti < ntok) {
          let depth: u32 = 1;
          ti++;
          while (ti < ntok && depth > 0) {
            if (tokIsPunct(ti, 123)) depth++;
            else if (tokIsPunct(ti, 125)) depth--;
            ti++;
          }
        }
        continue;
      }

      // 3. [export] type Name = ... ;
      if (braceDepth == 0 &&
          (tokEq(ti, KW_TYPE, 4) ||
           (tokEq(ti, KW_EXPORT, 6) && ti + 1 < ntok && tokEq(ti + 1, KW_TYPE, 4)))) {
        strippedDecls++;
        if (tokEq(ti, KW_EXPORT, 6)) ti++;
        ti++;
        ti = skipTypeUntil(ti, ntok, 3);
        if (ti < ntok && tokIsPunct(ti, 59)) ti++;
        continue;
      }

      // 4. [export] function name(params): RetType {
      if (tokEq(ti, KW_FUNCTION, 8) ||
          (tokEq(ti, KW_EXPORT, 6) && ti + 1 < ntok && tokEq(ti + 1, KW_FUNCTION, 8))) {
        const isExport: bool = tokEq(ti, KW_EXPORT, 6);
        if (isExport) {
          exportedSymbols++;
          emitToken(ti);
          ti++;
        }
        emitToken(ti);
        ti++;
        let fnHash: u32 = 0;
        if (ti < ntok && load<u8>(TOK_KIND_OFF + <usize>ti) == TOK_IDENT) {
          fnHash = fnv1aSlice(
            INPUT_OFF,
            load<u32>(TOK_OFF_OFF + (<usize>ti << 2)),
            load<u32>(TOK_LEN_OFF + (<usize>ti << 2)),
          );
          emitToken(ti);
          ti++;
        } else {
          validationErrors++;
          continue;
        }
        if (ti < ntok && tokIsPunct(ti, 40)) {
          emitToken(ti);
          ti++;
          let paramCount: u16 = 0;
          while (ti < ntok && !tokIsPunct(ti, 41)) {
            if (load<u8>(TOK_KIND_OFF + <usize>ti) == TOK_IDENT) {
              paramCount++;
              emitToken(ti);
              ti++;
              if (ti < ntok && tokIsPunct(ti, 63)) ti++;
              if (ti < ntok && tokIsPunct(ti, 58)) {
                strippedDecls++;
                ti = skipTypeUntil(ti + 1, ntok, 0);
              }
              if (ti < ntok && tokIsPunct(ti, 61)) {
                emitToken(ti);
                ti++;
                let dp: u32 = 0;
                while (ti < ntok) {
                  if (load<u8>(TOK_KIND_OFF + <usize>ti) == TOK_PUNCT) {
                    const c: u8 = load<u8>(INPUT_OFF + <usize>load<u32>(TOK_OFF_OFF + (<usize>ti << 2)));
                    if (dp == 0 && (c == 44 || c == 41)) break;
                    if (c == 40 || c == 123 || c == 91) dp++;
                    else if ((c == 41 || c == 125 || c == 93) && dp > 0) dp--;
                  }
                  emitToken(ti);
                  ti++;
                }
              }
              if (ti < ntok && tokIsPunct(ti, 44)) {
                emitToken(ti);
                ti++;
              }
            } else {
              validationErrors++;
              emitToken(ti);
              ti++;
            }
          }
          if (ti < ntok && tokIsPunct(ti, 41)) {
            emitToken(ti);
            ti++;
          } else {
            validationErrors++;
          }
          if (isExport) {
            symInsert(fnHash, paramCount, 1);
          }
        }
        if (ti < ntok && tokIsPunct(ti, 58)) {
          strippedDecls++;
          ti = skipTypeUntil(ti + 1, ntok, 1);
        }
        continue;
      }

      // 5. [export] (const | let | var) ident [: Type] = ...
      const isVarDecl: bool = tokEq(ti, KW_CONST, 5) || tokEq(ti, KW_LET, 3) || tokEq(ti, KW_VAR, 3);
      const isExportVar: bool =
        tokEq(ti, KW_EXPORT, 6) && ti + 1 < ntok &&
        (tokEq(ti + 1, KW_CONST, 5) || tokEq(ti + 1, KW_LET, 3) || tokEq(ti + 1, KW_VAR, 3));
      if (isVarDecl || isExportVar) {
        if (isExportVar) {
          exportedSymbols++;
          emitToken(ti);
          ti++;
        }
        emitToken(ti);
        ti++;
        if (ti < ntok && load<u8>(TOK_KIND_OFF + <usize>ti) == TOK_IDENT) {
          if (isExportVar) {
            symInsert(
              fnv1aSlice(
                INPUT_OFF,
                load<u32>(TOK_OFF_OFF + (<usize>ti << 2)),
                load<u32>(TOK_LEN_OFF + (<usize>ti << 2)),
              ),
              0,
              2,
            );
          }
          emitToken(ti);
          ti++;
          if (ti < ntok && tokIsPunct(ti, 58)) {
            strippedDecls++;
            ti = skipTypeUntil(ti + 1, ntok, 2);
          }
        }
        continue;
      }

      // 6. Validate call-site symbol arity against rebuilt export symbol table
      if (load<u8>(TOK_KIND_OFF + <usize>ti) == TOK_IDENT &&
          ti + 1 < ntok &&
          tokIsPunct(ti + 1, 40) &&
          !(ti > 0 && tokIsPunct(ti - 1, 46))) {
        const slot: i32 = symLookup(
          fnv1aSlice(
            INPUT_OFF,
            load<u32>(TOK_OFF_OFF + (<usize>ti << 2)),
            load<u32>(TOK_LEN_OFF + (<usize>ti << 2)),
          ),
        );
        if (slot >= 0 && load<u8>(SYM_KIND_OFF + <usize>slot) == 1) {
          let p: u32 = ti + 2;
          let argCount: u16 = 0;
          if (p < ntok && !tokIsPunct(p, 41)) {
            argCount = 1;
            let dp: u32 = 0;
            while (p < ntok) {
              if (load<u8>(TOK_KIND_OFF + <usize>p) == TOK_PUNCT) {
                const c: u8 = load<u8>(INPUT_OFF + <usize>load<u32>(TOK_OFF_OFF + (<usize>p << 2)));
                if (dp == 0 && c == 41) break;
                if (dp == 0 && c == 44) argCount++;
                else if (c == 40 || c == 123 || c == 91) dp++;
                else if ((c == 41 || c == 125 || c == 93) && dp > 0) dp--;
              }
              p++;
            }
          }
          if (argCount != load<u16>(SYM_ARITY_OFF + (<usize>slot << 1))) {
            validationErrors++;
          }
        }
      }

      if (tokIsPunct(ti, 123)) braceDepth++;
      else if (tokIsPunct(ti, 125) && braceDepth > 0) braceDepth--;

      emitToken(ti);
      ti++;
    }
  }

  if (validationErrors != 0) return failZero();

  let bundleHash: u32 = 0x811c9dc5;
  for (let i: u32 = 0; i < gOutPos; i++) {
    bundleHash ^= <u32>load<u8>(OUTPUT_OFF + <usize>i);
    bundleHash *= 0x01000193;
  }

  store<u32>(RESULT_OFF + 0, moduleCount);
  store<u32>(RESULT_OFF + 4, rebuiltModules);
  store<u32>(RESULT_OFF + 8, strippedDecls);
  store<u32>(RESULT_OFF + 12, exportedSymbols);
  store<u32>(RESULT_OFF + 16, gOutPos);
  store<u32>(RESULT_OFF + 20, bundleHash);
  return gOutPos;
}
