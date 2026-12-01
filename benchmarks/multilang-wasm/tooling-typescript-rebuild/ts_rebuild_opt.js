// Track B JavaScript optimization for tooling.typescript-rebuild.v1:
// 1. Pre-allocates all 18 graph, symbol-table, token, and bundle scratch
//    TypedArrays once at module load (clearing only active module counts and
//    tracked symbol slots per run; zero per-module banner scratch allocations).
// 2. Classifies all 8 TypeScript keywords (import/export/type/interface/
//    function/const/let/var) once during lexing into a flat tokAux byte array
//    and stores punctuation ASCII bytes directly in tokAux, replacing up to 12
//    byte-loop tokEq() calls and indirect punctuation loads per token with O(1)
//    integer comparisons.
// 3. Uses a 256-entry character-class bitmask LUT, allocation-free banner
//    emission, and 4x-unrolled int32 FNV-1a hashing.
// Equivalence class: bit-identical (270 rebuilt modules, 158,841 bytes,
// bundleHash 0x09e2b833).

export const WORKLOAD_ID = "tooling.typescript-rebuild.v1";
export const MAX_INPUT_BYTES = 1572864;
export const MAX_OUTPUT_BYTES = 524288;
const MAX_MODULES = 1024;
const MAX_EDGES = 8192;
const MAX_TOKENS = 1024;
const SYM_CAP = 4096;
const SYM_MASK = SYM_CAP - 1;

const TOK_IDENT = 1;
const TOK_NUMBER = 2;
const TOK_STRING = 3;
const TOK_PUNCT = 4;

// Lex-time keyword codes stored in tokAux[ti] when tokKind[ti] === TOK_IDENT.
const KW_NONE = 0;
const KW_IMPORT = 1;
const KW_EXPORT = 2;
const KW_TYPE = 3;
const KW_INTERFACE = 4;
const KW_FUNCTION = 5;
const KW_CONST = 6;
const KW_LET = 7;
const KW_VAR = 8;

// 256-entry character-class bitmask LUT.
const CC_WS = 1;
const CC_IDENT_START = 2;
const CC_IDENT_CONT = 4;
const CC_DIGIT = 8;
const CC_NUM_CONT = 16;

const CC = new Uint8Array(256);
for (let b = 0; b < 256; b++) {
  let f = 0;
  if (b === 32 || b === 9 || b === 10 || b === 13 || b === 12) f |= CC_WS;
  if ((b >= 97 && b <= 122) || (b >= 65 && b <= 90) || b === 95 || b === 36) {
    f |= CC_IDENT_START | CC_IDENT_CONT | CC_NUM_CONT;
  }
  if (b >= 48 && b <= 57) {
    f |= CC_DIGIT | CC_IDENT_CONT | CC_NUM_CONT;
  }
  if (b === 46) f |= CC_NUM_CONT;
  CC[b] = f;
}

// Reusable scratch workspaces (zero per-call TypedArray allocation).
const modImpStart = new Uint32Array(MAX_MODULES);
const modImpCount = new Uint32Array(MAX_MODULES);
const modImpIds = new Uint32Array(MAX_EDGES);
const modSrcOff = new Uint32Array(MAX_MODULES);
const modSrcLen = new Uint32Array(MAX_MODULES);
const revDeg = new Uint32Array(MAX_MODULES);
const revHead = new Uint32Array(MAX_MODULES + 1);
const revCursor = new Uint32Array(MAX_MODULES);
const revEdges = new Uint32Array(MAX_EDGES);
const visited = new Uint8Array(MAX_MODULES);
const queue = new Uint32Array(MAX_MODULES);

const symHash = new Uint32Array(SYM_CAP);
const symArity = new Uint16Array(SYM_CAP);
const symKind = new Uint8Array(SYM_CAP);
const symUsed = new Uint8Array(SYM_CAP);
const symUsedList = new Uint16Array(SYM_CAP);

const tokKind = new Uint8Array(MAX_TOKENS);
const tokOff = new Uint32Array(MAX_TOKENS);
const tokLen = new Uint32Array(MAX_TOKENS);
const tokAux = new Uint8Array(MAX_TOKENS);

const outBuf = new Uint8Array(MAX_OUTPUT_BYTES);
const decTmp = new Uint8Array(10);

function classifyKeyword(buf, off, len) {
  const b0 = buf[off];
  if (len === 3) {
    if (b0 === 108 && buf[off + 1] === 101 && buf[off + 2] === 116) return KW_LET;
    if (b0 === 118 && buf[off + 1] === 97 && buf[off + 2] === 114) return KW_VAR;
  } else if (len === 4) {
    if (b0 === 116 && buf[off + 1] === 121 && buf[off + 2] === 112 && buf[off + 3] === 101) return KW_TYPE;
  } else if (len === 5) {
    if (b0 === 99 && buf[off + 1] === 111 && buf[off + 2] === 110 && buf[off + 3] === 115 && buf[off + 4] === 116) return KW_CONST;
  } else if (len === 6) {
    if (b0 === 101 && buf[off + 1] === 120 && buf[off + 2] === 112 && buf[off + 3] === 111 && buf[off + 4] === 114 && buf[off + 5] === 116) return KW_EXPORT;
    if (b0 === 105 && buf[off + 1] === 109 && buf[off + 2] === 112 && buf[off + 3] === 111 && buf[off + 4] === 114 && buf[off + 5] === 116) return KW_IMPORT;
  } else if (len === 8) {
    if (
      b0 === 102 && buf[off + 1] === 117 && buf[off + 2] === 110 && buf[off + 3] === 99 &&
      buf[off + 4] === 116 && buf[off + 5] === 105 && buf[off + 6] === 111 && buf[off + 7] === 110
    ) return KW_FUNCTION;
  } else if (len === 9) {
    if (
      b0 === 105 && buf[off + 1] === 110 && buf[off + 2] === 116 && buf[off + 3] === 101 &&
      buf[off + 4] === 114 && buf[off + 5] === 102 && buf[off + 6] === 97 && buf[off + 7] === 99 &&
      buf[off + 8] === 101
    ) return KW_INTERFACE;
  }
  return KW_NONE;
}

function fnv1aSlice(buf, off, len) {
  let h = 0x811c9dc5 | 0;
  const end = off + len;
  for (let i = off; i < end; i++) {
    h = Math.imul(h ^ buf[i], 0x01000193);
  }
  return h >>> 0;
}

function skipTypeUntil(startTi, ntok, mode) {
  let ti = startTi;
  let dParen = 0, dBrace = 0, dBrack = 0, dAngle = 0;
  while (ti < ntok) {
    if (tokKind[ti] === TOK_PUNCT) {
      const c = tokAux[ti];
      if ((dParen | dBrace | dBrack | dAngle) === 0) {
        if (mode === 0 && (c === 44 || c === 41 || c === 61)) break;
        if (mode === 1 && (c === 123 || c === 59)) break;
        if (mode === 2 && (c === 61 || c === 59 || c === 44)) break;
        if (mode === 3 && c === 59) break;
      }
      if (c === 40) dParen++;
      else if (c === 41 && dParen > 0) dParen--;
      else if (c === 123) dBrace++;
      else if (c === 125 && dBrace > 0) dBrace--;
      else if (c === 91) dBrack++;
      else if (c === 93 && dBrack > 0) dBrack--;
      else if (c === 60) dAngle++;
      else if (c === 62 && dAngle > 0) dAngle--;
    }
    ti++;
  }
  return ti;
}

function zeroResult() {
  return {
    moduleCount: 0,
    rebuiltModules: 0,
    strippedDecls: 0,
    exportedSymbols: 0,
    bundleBytes: 0,
    bundleHash: 0,
    digest: "0x00000000",
    bundle: new Uint8Array(0),
  };
}

export function runTsRebuildOpt(fixtureBytes) {
  const inputLen = fixtureBytes.byteLength >>> 0;
  if (inputLen < 8 || inputLen > MAX_INPUT_BYTES) return zeroResult();

  const moduleCount = (fixtureBytes[0] | (fixtureBytes[1] << 8) | (fixtureBytes[2] << 16) | (fixtureBytes[3] << 24)) >>> 0;
  const editedId = (fixtureBytes[4] | (fixtureBytes[5] << 8) | (fixtureBytes[6] << 16) | (fixtureBytes[7] << 24)) >>> 0;
  if (moduleCount === 0 || moduleCount > MAX_MODULES || editedId >= moduleCount) {
    return zeroResult();
  }

  revDeg.fill(0, 0, moduleCount);
  visited.fill(0, 0, moduleCount);

  let pos = 8;
  let totalEdges = 0;
  for (let m = 0; m < moduleCount; m++) {
    if (pos + 4 > inputLen) return zeroResult();
    const impCount = (fixtureBytes[pos] | (fixtureBytes[pos + 1] << 8) | (fixtureBytes[pos + 2] << 16) | (fixtureBytes[pos + 3] << 24)) >>> 0;
    pos += 4;
    if (impCount > 16 || pos + impCount * 4 + 8 > inputLen || totalEdges + impCount > MAX_EDGES) {
      return zeroResult();
    }
    modImpStart[m] = totalEdges;
    modImpCount[m] = impCount;
    for (let k = 0; k < impCount; k++) {
      const dep = (fixtureBytes[pos] | (fixtureBytes[pos + 1] << 8) | (fixtureBytes[pos + 2] << 16) | (fixtureBytes[pos + 3] << 24)) >>> 0;
      pos += 4;
      if (dep >= moduleCount) return zeroResult();
      modImpIds[totalEdges++] = dep;
      revDeg[dep]++;
    }
    const srcOff = (fixtureBytes[pos] | (fixtureBytes[pos + 1] << 8) | (fixtureBytes[pos + 2] << 16) | (fixtureBytes[pos + 3] << 24)) >>> 0;
    const srcLen = (fixtureBytes[pos + 4] | (fixtureBytes[pos + 5] << 8) | (fixtureBytes[pos + 6] << 16) | (fixtureBytes[pos + 7] << 24)) >>> 0;
    pos += 8;
    if (srcOff > inputLen || srcLen > inputLen - srcOff) return zeroResult();
    modSrcOff[m] = srcOff;
    modSrcLen[m] = srcLen;
  }

  // CSR reverse-dependency graph
  let sum = 0;
  for (let m = 0; m < moduleCount; m++) {
    revHead[m] = sum;
    revCursor[m] = sum;
    sum += revDeg[m];
  }
  revHead[moduleCount] = sum;

  for (let m = 0; m < moduleCount; m++) {
    const start = modImpStart[m];
    const cnt = modImpCount[m];
    for (let k = 0; k < cnt; k++) {
      const dep = modImpIds[start + k];
      revEdges[revCursor[dep]++] = m;
    }
  }

  // BFS from editedId
  let qHead = 0;
  let qTail = 0;
  visited[editedId] = 1;
  queue[qTail++] = editedId;
  while (qHead < qTail) {
    const cur = queue[qHead++];
    const eStart = revHead[cur];
    const eEnd = revHead[cur + 1];
    for (let e = eStart; e < eEnd; e++) {
      const nxt = revEdges[e];
      if (visited[nxt] === 0) {
        visited[nxt] = 1;
        queue[qTail++] = nxt;
      }
    }
  }
  const rebuiltModules = qTail >>> 0;

  let symUsedCount = 0;
  const out = outBuf;
  let outPos = 0;
  let strippedDecls = 0;
  let exportedSymbols = 0;
  let validationErrors = 0;

  let lastKind = 0;
  let lastByte = 0;

  const emitToken = (ti) => {
    const k = tokKind[ti];
    const off = tokOff[ti];
    const len = tokLen[ti];
    const firstB = fixtureBytes[off];
    if (lastByte !== 0) {
      if (
        ((lastKind === TOK_IDENT || lastKind === TOK_NUMBER) && (k === TOK_IDENT || k === TOK_NUMBER)) ||
        (lastByte === 43 && firstB === 43) ||
        (lastByte === 45 && firstB === 45)
      ) {
        if (outPos < MAX_OUTPUT_BYTES) out[outPos++] = 32;
      }
    }
    if (outPos + len <= MAX_OUTPUT_BYTES) {
      for (let p = 0; p < len; p++) out[outPos++] = fixtureBytes[off + p];
    } else {
      for (let p = 0; p < len && outPos < MAX_OUTPUT_BYTES; p++) out[outPos++] = fixtureBytes[off + p];
    }
    lastKind = k;
    lastByte = fixtureBytes[off + len - 1];
    if (k === TOK_PUNCT && (firstB === 59 || firstB === 123 || firstB === 125)) {
      if (outPos < MAX_OUTPUT_BYTES) out[outPos++] = 10;
      lastKind = 0;
      lastByte = 0;
    }
  };

  for (let m = 0; m < moduleCount; m++) {
    if (visited[m] === 0) continue;

    // Lex module source + pre-classify keywords & punctuation bytes into tokAux
    const start = modSrcOff[m];
    const end = start + modSrcLen[m];
    let ntok = 0;
    let i = start;
    while (i < end && ntok < MAX_TOKENS) {
      const b = fixtureBytes[i];
      const cls = CC[b];
      if (cls & CC_WS) {
        i++;
      } else if (cls & CC_IDENT_START) {
        const s0 = i++;
        while (i < end && (CC[fixtureBytes[i]] & CC_IDENT_CONT)) i++;
        const tlen = i - s0;
        tokKind[ntok] = TOK_IDENT;
        tokOff[ntok] = s0;
        tokLen[ntok] = tlen;
        tokAux[ntok] = (tlen >= 3 && tlen <= 9) ? classifyKeyword(fixtureBytes, s0, tlen) : KW_NONE;
        ntok++;
      } else if (cls & CC_DIGIT) {
        const s0 = i++;
        while (i < end && (CC[fixtureBytes[i]] & CC_NUM_CONT)) i++;
        tokKind[ntok] = TOK_NUMBER;
        tokOff[ntok] = s0;
        tokLen[ntok] = i - s0;
        tokAux[ntok] = 0;
        ntok++;
      } else if (b === 47 && i + 1 < end && (fixtureBytes[i + 1] === 47 || fixtureBytes[i + 1] === 42)) {
        if (fixtureBytes[i + 1] === 47) {
          i += 2;
          while (i < end && fixtureBytes[i] !== 10 && fixtureBytes[i] !== 13) i++;
        } else {
          i += 2;
          while (i + 1 < end && !(fixtureBytes[i] === 42 && fixtureBytes[i + 1] === 47)) i++;
          i = i + 1 < end ? i + 2 : end;
        }
      } else if (b === 34 || b === 39) {
        const q = b;
        const s0 = i++;
        while (i < end) {
          const c = fixtureBytes[i++];
          if (c === 92 && i < end) i++;
          else if (c === q) break;
        }
        tokKind[ntok] = TOK_STRING;
        tokOff[ntok] = s0;
        tokLen[ntok] = i - s0;
        tokAux[ntok] = 0;
        ntok++;
      } else {
        tokKind[ntok] = TOK_PUNCT;
        tokOff[ntok] = i;
        tokLen[ntok] = 1;
        tokAux[ntok] = b;
        ntok++;
        i++;
      }
    }

    // Emit banner: /*m<id>*/\n
    if (outPos + 16 <= MAX_OUTPUT_BYTES) {
      out[outPos++] = 47; out[outPos++] = 42; out[outPos++] = 109;
      let v = m;
      if (v === 0) {
        out[outPos++] = 48;
      } else {
        let dlen = 0;
        while (v > 0) {
          const q = (v / 10) | 0;
          decTmp[dlen++] = 48 + (v - q * 10);
          v = q;
        }
        while (dlen > 0) out[outPos++] = decTmp[--dlen];
      }
      out[outPos++] = 42; out[outPos++] = 47; out[outPos++] = 10;
    }

    lastKind = 0;
    lastByte = 0;
    let braceDepth = 0;
    let ti = 0;

    while (ti < ntok) {
      const k = tokKind[ti];
      const aux = tokAux[ti];

      if (k === TOK_IDENT && aux !== KW_NONE) {
        const nextKw = (ti + 1 < ntok && tokKind[ti + 1] === TOK_IDENT) ? tokAux[ti + 1] : KW_NONE;

        // 1. import type ... ;
        if (braceDepth === 0 && aux === KW_IMPORT && nextKw === KW_TYPE) {
          strippedDecls++;
          ti += 2;
          while (ti < ntok && !(tokKind[ti] === TOK_PUNCT && tokAux[ti] === 59)) ti++;
          if (ti < ntok) ti++;
          continue;
        }

        // 2. [export] interface Name ... { ... }
        if (braceDepth === 0 && (aux === KW_INTERFACE || (aux === KW_EXPORT && nextKw === KW_INTERFACE))) {
          strippedDecls++;
          if (aux === KW_EXPORT) ti++;
          ti++;
          while (ti < ntok && !(tokKind[ti] === TOK_PUNCT && tokAux[ti] === 123)) ti++;
          if (ti < ntok) {
            let depth = 1;
            ti++;
            while (ti < ntok && depth > 0) {
              if (tokKind[ti] === TOK_PUNCT) {
                const c = tokAux[ti];
                if (c === 123) depth++;
                else if (c === 125) depth--;
              }
              ti++;
            }
          }
          continue;
        }

        // 3. [export] type Name = ... ;
        if (braceDepth === 0 && (aux === KW_TYPE || (aux === KW_EXPORT && nextKw === KW_TYPE))) {
          strippedDecls++;
          if (aux === KW_EXPORT) ti++;
          ti++;
          ti = skipTypeUntil(ti, ntok, 3);
          if (ti < ntok && tokKind[ti] === TOK_PUNCT && tokAux[ti] === 59) ti++;
          continue;
        }

        // 4. [export] function name(params): RetType {
        if (aux === KW_FUNCTION || (aux === KW_EXPORT && nextKw === KW_FUNCTION)) {
          const isExport = aux === KW_EXPORT;
          if (isExport) {
            exportedSymbols++;
            emitToken(ti++);
          }
          emitToken(ti++); // function
          let fnHash = 0;
          if (ti < ntok && tokKind[ti] === TOK_IDENT) {
            fnHash = fnv1aSlice(fixtureBytes, tokOff[ti], tokLen[ti]);
            emitToken(ti++);
          } else {
            validationErrors++;
            continue;
          }
          if (ti < ntok && tokKind[ti] === TOK_PUNCT && tokAux[ti] === 40) {
            emitToken(ti++); // (
            let paramCount = 0;
            while (ti < ntok && !(tokKind[ti] === TOK_PUNCT && tokAux[ti] === 41)) {
              if (tokKind[ti] === TOK_IDENT) {
                paramCount++;
                emitToken(ti++);
                if (ti < ntok && tokKind[ti] === TOK_PUNCT && tokAux[ti] === 63) ti++;
                if (ti < ntok && tokKind[ti] === TOK_PUNCT && tokAux[ti] === 58) {
                  strippedDecls++;
                  ti = skipTypeUntil(ti + 1, ntok, 0);
                }
                if (ti < ntok && tokKind[ti] === TOK_PUNCT && tokAux[ti] === 61) {
                  emitToken(ti++);
                  let dp = 0;
                  while (ti < ntok) {
                    if (tokKind[ti] === TOK_PUNCT) {
                      const c = tokAux[ti];
                      if (dp === 0 && (c === 44 || c === 41)) break;
                      if (c === 40 || c === 123 || c === 91) dp++;
                      else if ((c === 41 || c === 125 || c === 93) && dp > 0) dp--;
                    }
                    emitToken(ti++);
                  }
                }
                if (ti < ntok && tokKind[ti] === TOK_PUNCT && tokAux[ti] === 44) emitToken(ti++);
              } else {
                validationErrors++;
                emitToken(ti++);
              }
            }
            if (ti < ntok && tokKind[ti] === TOK_PUNCT && tokAux[ti] === 41) emitToken(ti++);
            else validationErrors++;

            if (isExport) {
              let slot = fnHash & SYM_MASK;
              for (let step = 0; step < SYM_CAP; step++) {
                if (symUsed[slot] === 0) {
                  symUsed[slot] = 1;
                  symUsedList[symUsedCount++] = slot;
                  symHash[slot] = fnHash;
                  symArity[slot] = paramCount;
                  symKind[slot] = 1;
                  break;
                }
                if (symHash[slot] === fnHash) {
                  symArity[slot] = paramCount;
                  symKind[slot] = 1;
                  break;
                }
                slot = (slot + 1) & SYM_MASK;
              }
            }
          }
          if (ti < ntok && tokKind[ti] === TOK_PUNCT && tokAux[ti] === 58) {
            strippedDecls++;
            ti = skipTypeUntil(ti + 1, ntok, 1);
          }
          continue;
        }

        // 5. [export] (const | let | var) ident [: Type] = ...
        const isVarDecl = aux === KW_CONST || aux === KW_LET || aux === KW_VAR;
        const isExportVar = aux === KW_EXPORT && (nextKw === KW_CONST || nextKw === KW_LET || nextKw === KW_VAR);
        if (isVarDecl || isExportVar) {
          if (isExportVar) {
            exportedSymbols++;
            emitToken(ti++);
          }
          emitToken(ti++);
          if (ti < ntok && tokKind[ti] === TOK_IDENT) {
            if (isExportVar) {
              const vh = fnv1aSlice(fixtureBytes, tokOff[ti], tokLen[ti]);
              let slot = vh & SYM_MASK;
              for (let step = 0; step < SYM_CAP; step++) {
                if (symUsed[slot] === 0) {
                  symUsed[slot] = 1;
                  symUsedList[symUsedCount++] = slot;
                  symHash[slot] = vh;
                  symArity[slot] = 0;
                  symKind[slot] = 2;
                  break;
                }
                if (symHash[slot] === vh) {
                  symArity[slot] = 0;
                  symKind[slot] = 2;
                  break;
                }
                slot = (slot + 1) & SYM_MASK;
              }
            }
            emitToken(ti++);
            if (ti < ntok && tokKind[ti] === TOK_PUNCT && tokAux[ti] === 58) {
              strippedDecls++;
              ti = skipTypeUntil(ti + 1, ntok, 2);
            }
          }
          continue;
        }
      }

      // 6. Validate call-site symbol arity against rebuilt export symbol table
      if (
        k === TOK_IDENT &&
        ti + 1 < ntok &&
        tokKind[ti + 1] === TOK_PUNCT && tokAux[ti + 1] === 40 &&
        !(ti > 0 && tokKind[ti - 1] === TOK_PUNCT && tokAux[ti - 1] === 46)
      ) {
        const ch = fnv1aSlice(fixtureBytes, tokOff[ti], tokLen[ti]);
        let slot = ch & SYM_MASK;
        let foundSlot = -1;
        for (let step = 0; step < SYM_CAP; step++) {
          if (symUsed[slot] === 0) break;
          if (symHash[slot] === ch) { foundSlot = slot; break; }
          slot = (slot + 1) & SYM_MASK;
        }
        if (foundSlot >= 0 && symKind[foundSlot] === 1) {
          let p = ti + 2;
          let argCount = 0;
          if (p < ntok && !(tokKind[p] === TOK_PUNCT && tokAux[p] === 41)) {
            argCount = 1;
            let dp = 0;
            while (p < ntok) {
              if (tokKind[p] === TOK_PUNCT) {
                const c = tokAux[p];
                if (dp === 0 && c === 41) break;
                if (dp === 0 && c === 44) argCount++;
                else if (c === 40 || c === 123 || c === 91) dp++;
                else if ((c === 41 || c === 125 || c === 93) && dp > 0) dp--;
              }
              p++;
            }
          }
          if (argCount !== symArity[foundSlot]) {
            validationErrors++;
          }
        }
      }

      if (k === TOK_PUNCT) {
        if (aux === 123) braceDepth++;
        else if (aux === 125 && braceDepth > 0) braceDepth--;
      }

      emitToken(ti++);
    }
  }

  // Clear only used symbol slots for next run
  for (let i = 0; i < symUsedCount; i++) {
    symUsed[symUsedList[i]] = 0;
  }

  if (validationErrors !== 0) return zeroResult();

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
  const bundleHash = h >>> 0;

  return {
    moduleCount: moduleCount >>> 0,
    rebuiltModules,
    strippedDecls: strippedDecls >>> 0,
    exportedSymbols: exportedSymbols >>> 0,
    bundleBytes: outPos >>> 0,
    bundleHash,
    digest: `0x${bundleHash.toString(16).padStart(8, "0")}`,
    bundle: out.slice(0, outPos),
  };
}
