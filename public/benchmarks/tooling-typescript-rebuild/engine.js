// TypeScript Incremental Rebuild Benchmark Engine (tooling.typescript-rebuild.v1)
// Deterministic 1,000-module TypeScript project graph with reverse-dependency BFS invalidation,
// token-level TypeScript type stripping, symbol/arity validation, and JS bundle emission.
// Bit-identical across JavaScript, C, C++, and Rust WebAssembly implementations.

export const WORKLOAD_ID = "tooling.typescript-rebuild.v1";
export const MODULE_COUNT = 1000;
export const EDITED_MODULE_ID = 7;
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

function xorshift32(state) {
  let x = state >>> 0;
  x ^= (x << 13) >>> 0;
  x ^= x >>> 17;
  x ^= (x << 5) >>> 0;
  return x >>> 0;
}

function pad3(n) {
  return String(n).padStart(3, "0");
}

function buildModuleSource(id, imports, seed) {
  const tag = pad3(id);
  const k1 = (seed % 11) + 2;
  const k2 = ((seed >>> 5) % 17) + 3;
  const lines = [
    `// Module M${tag}: deterministic TypeScript unit\n`,
    `/* Incremental rebuild fixture module ${id} */\n`,
  ];

  for (let i = 0; i < imports.length; i++) {
    const dep = imports[i];
    const dtag = pad3(dep);
    lines.push(`import { computeM${dtag}, formatM${dtag} } from "./mod_${dtag}";\n`);
  }
  for (let i = 0; i < imports.length && i < 2; i++) {
    const dep = imports[i];
    const dtag = pad3(dep);
    lines.push(`import type { RecordM${dtag}, SummaryM${dtag} } from "./mod_${dtag}";\n`);
  }

  lines.push(
    `export interface RecordM${tag} {\n`,
    `  id: number;\n`,
    `  label: string;\n`,
    `  score: number;\n`,
    `  meta: { tag: string; flags: number };\n`,
    `}\n`,
    `export type SummaryM${tag} = RecordM${tag} | { id: number; status: string; };\n`,
    `type KeyM${tag} = string | number;\n`,
    `export function computeM${tag}(input: number, label: string, scale: number): number {\n`,
    `  const base: number = input * ${k1} + scale;\n`,
    `  const tag: string = label + ":${tag}";\n`,
    `  const clamped: number = base > 0 ? base : 1;\n`,
    `  const info = { id: clamped, tag: tag };\n`,
  );

  if (imports.length > 0) {
    const dep0 = pad3(imports[0]);
    lines.push(`  let acc: number = computeM${dep0}(info.id, info.tag, ${k2});\n`);
    for (let i = 1; i < imports.length; i++) {
      const depi = pad3(imports[i]);
      lines.push(`  acc = acc + computeM${depi}(clamped, tag, ${i + 1});\n`);
    }
    lines.push(`  return acc + (info.id ^ ${id});\n`);
  } else {
    lines.push(`  return (info.id * ${k2}) ^ ${id};\n`);
  }

  lines.push(
    `}\n`,
    `export function formatM${tag}(value: number, prefix: string): string {\n`,
  );
  if (imports.length > 0) {
    const dep0 = pad3(imports[0]);
    lines.push(`  const inner: string = formatM${dep0}(value, prefix);\n`);
    lines.push(`  return inner + ":${tag}";\n`);
  } else {
    lines.push(`  const out: string = prefix + "-" + value;\n`);
    lines.push(`  return out;\n`);
  }
  lines.push(
    `}\n`,
    `export const VERSION_M${tag}: number = ${id + 1};\n`,
  );

  return lines.join("");
}

/**
 * Generate a deterministic 1,000-module TypeScript project binary fixture.
 * Binary format (little-endian u32 header):
 *   [moduleCount=1000, editedModuleId,
 *    per-module { importCount, importIds[importCount], srcOffset, srcLen } * moduleCount,
 *    ...utf8 module source bytes]
 */
export function generateFixture() {
  const encoder = new TextEncoder();
  let state = 0x54535242; // "TSRB"
  const next = () => {
    state = xorshift32(state);
    return state;
  };

  const modules = new Array(MODULE_COUNT);
  let descriptorWords = 2;
  let totalSrcBytes = 0;

  for (let m = 0; m < MODULE_COUNT; m++) {
    const imports = [];
    const addUnique = (dep) => {
      if (dep >= 0 && dep < m && !imports.includes(dep)) {
        imports.push(dep);
      }
    };

    if (m < 40) {
      // Layer 0: 40 foundation modules (no imports)
    } else if (m < 200) {
      // Layer 1: 160 core utilities, each imports 2 foundation modules
      addUnique(next() % 40);
      addUnique(next() % 40);
    } else if (m < 550) {
      // Layer 2: 350 services, each imports 2 layer-1 modules and 1 foundation module
      addUnique(40 + (next() % 160));
      addUnique(40 + (next() % 160));
      addUnique(next() % 40);
    } else {
      // Layer 3: 450 features, each imports 2 layer-2 modules and 1 layer-1 module
      addUnique(200 + (next() % 350));
      addUnique(200 + (next() % 350));
      addUnique(40 + (next() % 160));
    }

    imports.sort((a, b) => a - b);
    const srcText = buildModuleSource(m, imports, next());
    const srcBytes = encoder.encode(srcText);
    modules[m] = { imports, srcBytes };
    descriptorWords += 1 + imports.length + 2;
    totalSrcBytes += srcBytes.byteLength;
  }

  const headerBytes = descriptorWords * 4;
  const totalBytes = headerBytes + totalSrcBytes;
  if (totalBytes > MAX_INPUT_BYTES) {
    throw new Error(`TS fixture exceeds MAX_INPUT_BYTES (${totalBytes} > ${MAX_INPUT_BYTES})`);
  }

  const buf = new Uint8Array(totalBytes);
  const view = new DataView(buf.buffer);
  view.setUint32(0, MODULE_COUNT, true);
  view.setUint32(4, EDITED_MODULE_ID, true);

  let hdrPos = 8;
  let srcPos = headerBytes;
  for (let m = 0; m < MODULE_COUNT; m++) {
    const { imports, srcBytes } = modules[m];
    view.setUint32(hdrPos, imports.length, true);
    hdrPos += 4;
    for (let k = 0; k < imports.length; k++) {
      view.setUint32(hdrPos, imports[k], true);
      hdrPos += 4;
    }
    view.setUint32(hdrPos, srcPos, true);
    hdrPos += 4;
    view.setUint32(hdrPos, srcBytes.byteLength, true);
    hdrPos += 4;
    buf.set(srcBytes, srcPos);
    srcPos += srcBytes.byteLength;
  }

  return buf;
}

function readLe32(buf, off) {
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function formatHex32(v) {
  return `0x${(v >>> 0).toString(16).padStart(8, "0")}`;
}

function isWs(b) {
  return b === 32 || b === 9 || b === 10 || b === 13 || b === 12;
}

function isIdentStart(b) {
  return (b >= 97 && b <= 122) || (b >= 65 && b <= 90) || b === 95 || b === 36;
}

function isIdentCont(b) {
  return isIdentStart(b) || (b >= 48 && b <= 57);
}

function isDigit(b) {
  return b >= 48 && b <= 57;
}

function isWordTok(kind) {
  return kind === TOK_IDENT || kind === TOK_NUMBER;
}

function fnv1aSlice(buf, off, len) {
  let h = 0x811c9dc5;
  for (let i = 0; i < len; i++) {
    h = Math.imul((h ^ buf[off + i]) >>> 0, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const KW_IMPORT = new TextEncoder().encode("import");
const KW_EXPORT = new TextEncoder().encode("export");
const KW_TYPE = new TextEncoder().encode("type");
const KW_INTERFACE = new TextEncoder().encode("interface");
const KW_FUNCTION = new TextEncoder().encode("function");
const KW_CONST = new TextEncoder().encode("const");
const KW_LET = new TextEncoder().encode("let");
const KW_VAR = new TextEncoder().encode("var");

/**
 * Pure JavaScript reference implementation of ts_rebuild.
 * Bit-identical to C, C++, and Rust Wasm implementations.
 */
export function runJs(fixtureBytes) {
  const inputLen = fixtureBytes.byteLength >>> 0;
  const zeroResult = () => ({
    moduleCount: 0,
    rebuiltModules: 0,
    strippedDecls: 0,
    exportedSymbols: 0,
    bundleBytes: 0,
    bundleHash: 0,
    digest: "0x00000000",
    bundle: new Uint8Array(0),
  });

  if (inputLen < 8 || inputLen > MAX_INPUT_BYTES) return zeroResult();

  const moduleCount = readLe32(fixtureBytes, 0);
  const editedId = readLe32(fixtureBytes, 4);
  if (moduleCount === 0 || moduleCount > MAX_MODULES || editedId >= moduleCount) {
    return zeroResult();
  }

  const modImpStart = new Uint32Array(moduleCount);
  const modImpCount = new Uint32Array(moduleCount);
  const modImpIds = new Uint32Array(MAX_EDGES);
  const modSrcOff = new Uint32Array(moduleCount);
  const modSrcLen = new Uint32Array(moduleCount);
  const revDeg = new Uint32Array(moduleCount);

  let pos = 8;
  let totalEdges = 0;
  for (let m = 0; m < moduleCount; m++) {
    if (pos + 4 > inputLen) return zeroResult();
    const impCount = readLe32(fixtureBytes, pos);
    pos += 4;
    if (impCount > 16 || pos + impCount * 4 + 8 > inputLen || totalEdges + impCount > MAX_EDGES) {
      return zeroResult();
    }
    modImpStart[m] = totalEdges;
    modImpCount[m] = impCount;
    for (let k = 0; k < impCount; k++) {
      const dep = readLe32(fixtureBytes, pos);
      pos += 4;
      if (dep >= moduleCount) return zeroResult();
      modImpIds[totalEdges++] = dep;
      revDeg[dep]++;
    }
    const srcOff = readLe32(fixtureBytes, pos);
    pos += 4;
    const srcLen = readLe32(fixtureBytes, pos);
    pos += 4;
    if (srcOff > inputLen || srcLen > inputLen - srcOff) return zeroResult();
    modSrcOff[m] = srcOff;
    modSrcLen[m] = srcLen;
  }

  // Build CSR reverse-dependency adjacency graph
  const revHead = new Uint32Array(moduleCount + 1);
  const revCursor = new Uint32Array(moduleCount);
  let sum = 0;
  for (let m = 0; m < moduleCount; m++) {
    revHead[m] = sum;
    revCursor[m] = sum;
    sum += revDeg[m];
  }
  revHead[moduleCount] = sum;

  const revEdges = new Uint32Array(sum);
  for (let m = 0; m < moduleCount; m++) {
    const start = modImpStart[m];
    const cnt = modImpCount[m];
    for (let k = 0; k < cnt; k++) {
      const dep = modImpIds[start + k];
      revEdges[revCursor[dep]++] = m;
    }
  }

  // BFS from editedId over reverse dependencies
  const visited = new Uint8Array(moduleCount);
  const queue = new Uint32Array(moduleCount);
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

  // Symbol table for exported function arity & binding integrity validation
  const symHash = new Uint32Array(SYM_CAP);
  const symArity = new Uint16Array(SYM_CAP);
  const symKind = new Uint8Array(SYM_CAP);
  const symUsed = new Uint8Array(SYM_CAP);

  const symInsert = (h, arity, kind) => {
    let slot = h & SYM_MASK;
    for (let step = 0; step < SYM_CAP; step++) {
      if (symUsed[slot] === 0 || symHash[slot] === h) {
        symUsed[slot] = 1;
        symHash[slot] = h;
        symArity[slot] = arity;
        symKind[slot] = kind;
        return;
      }
      slot = (slot + 1) & SYM_MASK;
    }
  };

  const symLookup = (h) => {
    let slot = h & SYM_MASK;
    for (let step = 0; step < SYM_CAP; step++) {
      if (symUsed[slot] === 0) return -1;
      if (symHash[slot] === h) return slot;
      slot = (slot + 1) & SYM_MASK;
    }
    return -1;
  };

  const out = new Uint8Array(MAX_OUTPUT_BYTES);
  let outPos = 0;
  let strippedDecls = 0;
  let exportedSymbols = 0;
  let validationErrors = 0;

  const emitByte = (b) => {
    if (outPos < MAX_OUTPUT_BYTES) out[outPos++] = b;
  };

  const emitBanner = (modId) => {
    // /*m<id>*/\n
    emitByte(47);
    emitByte(42);
    emitByte(109);
    const digits = new Uint8Array(10);
    let dlen = 0;
    let v = modId >>> 0;
    if (v === 0) {
      digits[dlen++] = 48;
    } else {
      while (v > 0) {
        digits[dlen++] = 48 + (v % 10);
        v = Math.floor(v / 10);
      }
    }
    for (let i = dlen - 1; i >= 0; i--) emitByte(digits[i]);
    emitByte(42);
    emitByte(47);
    emitByte(10);
  };

  const tokKind = new Uint8Array(MAX_TOKENS);
  const tokOff = new Uint32Array(MAX_TOKENS);
  const tokLen = new Uint32Array(MAX_TOKENS);

  const tokEq = (ti, kw) => {
    if (tokKind[ti] !== TOK_IDENT || tokLen[ti] !== kw.length) return false;
    const off = tokOff[ti];
    for (let i = 0; i < kw.length; i++) {
      if (fixtureBytes[off + i] !== kw[i]) return false;
    }
    return true;
  };

  const tokIsPunct = (ti, ch) => tokKind[ti] === TOK_PUNCT && fixtureBytes[tokOff[ti]] === ch;

  const skipTypeUntil = (startTi, ntok, mode) => {
    let ti = startTi;
    let dParen = 0;
    let dBrace = 0;
    let dBrack = 0;
    let dAngle = 0;
    while (ti < ntok) {
      if (tokKind[ti] === TOK_PUNCT) {
        const c = fixtureBytes[tokOff[ti]];
        if (dParen === 0 && dBrace === 0 && dBrack === 0 && dAngle === 0) {
          if (mode === 0 && (c === 44 || c === 41 || c === 61)) break; // , ) =
          if (mode === 1 && (c === 123 || c === 59)) break; // { ;
          if (mode === 2 && (c === 61 || c === 59 || c === 44)) break; // = ; ,
          if (mode === 3 && c === 59) break; // ;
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
  };

  // Rebuild every invalidated module in ascending ID (topological) order
  for (let m = 0; m < moduleCount; m++) {
    if (visited[m] === 0) continue;

    // Lex module source
    const start = modSrcOff[m];
    const end = start + modSrcLen[m];
    let ntok = 0;
    let i = start;
    while (i < end && ntok < MAX_TOKENS) {
      const b = fixtureBytes[i];
      if (isWs(b)) {
        i++;
      } else if (b === 47 && i + 1 < end && fixtureBytes[i + 1] === 47) {
        i += 2;
        while (i < end && fixtureBytes[i] !== 10 && fixtureBytes[i] !== 13) i++;
      } else if (b === 47 && i + 1 < end && fixtureBytes[i + 1] === 42) {
        i += 2;
        while (i + 1 < end && !(fixtureBytes[i] === 42 && fixtureBytes[i + 1] === 47)) i++;
        if (i + 1 < end) i += 2;
        else i = end;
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
        ntok++;
      } else if (isIdentStart(b)) {
        const s0 = i++;
        while (i < end && isIdentCont(fixtureBytes[i])) i++;
        tokKind[ntok] = TOK_IDENT;
        tokOff[ntok] = s0;
        tokLen[ntok] = i - s0;
        ntok++;
      } else if (isDigit(b)) {
        const s0 = i++;
        while (i < end && (isIdentCont(fixtureBytes[i]) || fixtureBytes[i] === 46)) i++;
        tokKind[ntok] = TOK_NUMBER;
        tokOff[ntok] = s0;
        tokLen[ntok] = i - s0;
        ntok++;
      } else {
        tokKind[ntok] = TOK_PUNCT;
        tokOff[ntok] = i;
        tokLen[ntok] = 1;
        ntok++;
        i++;
      }
    }

    emitBanner(m);

    let lastKind = 0;
    let lastByte = 0;
    const emitToken = (ti) => {
      const k = tokKind[ti];
      const off = tokOff[ti];
      const len = tokLen[ti];
      const firstB = fixtureBytes[off];
      if (lastByte !== 0) {
        if (
          (isWordTok(lastKind) && isWordTok(k)) ||
          (lastByte === 43 && firstB === 43) ||
          (lastByte === 45 && firstB === 45)
        ) {
          emitByte(32);
        }
      }
      for (let p = 0; p < len; p++) emitByte(fixtureBytes[off + p]);
      lastKind = k;
      lastByte = fixtureBytes[off + len - 1];
      if (k === TOK_PUNCT && (firstB === 59 || firstB === 123 || firstB === 125)) {
        emitByte(10);
        lastKind = 0;
        lastByte = 0;
      }
    };

    let braceDepth = 0;
    let ti = 0;
    while (ti < ntok) {
      // 1. import type ... ;
      if (braceDepth === 0 && tokEq(ti, KW_IMPORT) && ti + 1 < ntok && tokEq(ti + 1, KW_TYPE)) {
        strippedDecls++;
        ti += 2;
        while (ti < ntok && !tokIsPunct(ti, 59)) ti++;
        if (ti < ntok) ti++;
        continue;
      }

      // 2. [export] interface Name ... { ... }
      if (
        braceDepth === 0 &&
        (tokEq(ti, KW_INTERFACE) ||
          (tokEq(ti, KW_EXPORT) && ti + 1 < ntok && tokEq(ti + 1, KW_INTERFACE)))
      ) {
        strippedDecls++;
        if (tokEq(ti, KW_EXPORT)) ti++;
        ti++; // skip interface
        while (ti < ntok && !tokIsPunct(ti, 123)) ti++;
        if (ti < ntok) {
          let depth = 1;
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
      if (
        braceDepth === 0 &&
        (tokEq(ti, KW_TYPE) ||
          (tokEq(ti, KW_EXPORT) && ti + 1 < ntok && tokEq(ti + 1, KW_TYPE)))
      ) {
        strippedDecls++;
        if (tokEq(ti, KW_EXPORT)) ti++;
        ti++; // skip type
        ti = skipTypeUntil(ti, ntok, 3);
        if (ti < ntok && tokIsPunct(ti, 59)) ti++;
        continue;
      }

      // 4. [export] function name(params): RetType {
      if (
        tokEq(ti, KW_FUNCTION) ||
        (tokEq(ti, KW_EXPORT) && ti + 1 < ntok && tokEq(ti + 1, KW_FUNCTION))
      ) {
        const isExport = tokEq(ti, KW_EXPORT);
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
        if (ti < ntok && tokIsPunct(ti, 40)) {
          emitToken(ti++); // (
          let paramCount = 0;
          while (ti < ntok && !tokIsPunct(ti, 41)) {
            if (tokKind[ti] === TOK_IDENT) {
              paramCount++;
              emitToken(ti++);
              if (ti < ntok && tokIsPunct(ti, 63)) ti++; // optional ?
              if (ti < ntok && tokIsPunct(ti, 58)) {
                strippedDecls++;
                ti = skipTypeUntil(ti + 1, ntok, 0);
              }
              if (ti < ntok && tokIsPunct(ti, 61)) {
                emitToken(ti++); // =
                let dp = 0;
                while (ti < ntok) {
                  if (tokKind[ti] === TOK_PUNCT) {
                    const c = fixtureBytes[tokOff[ti]];
                    if (dp === 0 && (c === 44 || c === 41)) break;
                    if (c === 40 || c === 123 || c === 91) dp++;
                    else if ((c === 41 || c === 125 || c === 93) && dp > 0) dp--;
                  }
                  emitToken(ti++);
                }
              }
              if (ti < ntok && tokIsPunct(ti, 44)) emitToken(ti++);
            } else {
              validationErrors++;
              emitToken(ti++);
            }
          }
          if (ti < ntok && tokIsPunct(ti, 41)) {
            emitToken(ti++); // )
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
      const isVarDecl = tokEq(ti, KW_CONST) || tokEq(ti, KW_LET) || tokEq(ti, KW_VAR);
      const isExportVar = tokEq(ti, KW_EXPORT) && ti + 1 < ntok &&
        (tokEq(ti + 1, KW_CONST) || tokEq(ti + 1, KW_LET) || tokEq(ti + 1, KW_VAR));
      if (isVarDecl || isExportVar) {
        if (isExportVar) {
          exportedSymbols++;
          emitToken(ti++);
        }
        emitToken(ti++); // const/let/var
        if (ti < ntok && tokKind[ti] === TOK_IDENT) {
          if (isExportVar) {
            symInsert(fnv1aSlice(fixtureBytes, tokOff[ti], tokLen[ti]), 0, 2);
          }
          emitToken(ti++);
          if (ti < ntok && tokIsPunct(ti, 58)) {
            strippedDecls++;
            ti = skipTypeUntil(ti + 1, ntok, 2);
          }
        }
        continue;
      }

      // 6. Validate call-site symbol arity against rebuilt export symbol table
      if (
        tokKind[ti] === TOK_IDENT &&
        ti + 1 < ntok &&
        tokIsPunct(ti + 1, 40) &&
        !(ti > 0 && tokIsPunct(ti - 1, 46))
      ) {
        const slot = symLookup(fnv1aSlice(fixtureBytes, tokOff[ti], tokLen[ti]));
        if (slot >= 0 && symKind[slot] === 1) {
          let p = ti + 2;
          let argCount = 0;
          if (p < ntok && !tokIsPunct(p, 41)) {
            argCount = 1;
            let dp = 0;
            while (p < ntok) {
              if (tokKind[p] === TOK_PUNCT) {
                const c = fixtureBytes[tokOff[p]];
                if (dp === 0 && c === 41) break;
                if (dp === 0 && c === 44) argCount++;
                else if (c === 40 || c === 123 || c === 91) dp++;
                else if ((c === 41 || c === 125 || c === 93) && dp > 0) dp--;
              }
              p++;
            }
          }
          if (argCount !== symArity[slot]) {
            validationErrors++;
          }
        }
      }

      if (tokIsPunct(ti, 123)) braceDepth++;
      else if (tokIsPunct(ti, 125) && braceDepth > 0) braceDepth--;

      emitToken(ti++);
    }
  }

  if (validationErrors !== 0) {
    return zeroResult();
  }

  let bundleHash = 0x811c9dc5;
  for (let i = 0; i < outPos; i++) {
    bundleHash = Math.imul((bundleHash ^ out[i]) >>> 0, 0x01000193) >>> 0;
  }

  return {
    moduleCount: moduleCount >>> 0,
    rebuiltModules,
    strippedDecls: strippedDecls >>> 0,
    exportedSymbols: exportedSymbols >>> 0,
    bundleBytes: outPos >>> 0,
    bundleHash: bundleHash >>> 0,
    digest: formatHex32(bundleHash),
    bundle: out.subarray(0, outPos),
  };
}

/**
 * Instantiate a ts_rebuild WebAssembly module from bytes or URL.
 */
export async function instantiateWasm(wasmBytesOrUrl) {
  let bytes;
  if (typeof wasmBytesOrUrl === "string" || wasmBytesOrUrl instanceof URL) {
    const resp = await fetch(wasmBytesOrUrl, { cache: "no-store" });
    if (!resp.ok) {
      throw new Error(`Failed to fetch Wasm module (${wasmBytesOrUrl}): HTTP ${resp.status}`);
    }
    bytes = await resp.arrayBuffer();
  } else if (wasmBytesOrUrl instanceof ArrayBuffer) {
    bytes = wasmBytesOrUrl;
  } else if (ArrayBuffer.isView(wasmBytesOrUrl)) {
    bytes = wasmBytesOrUrl.buffer.slice(
      wasmBytesOrUrl.byteOffset,
      wasmBytesOrUrl.byteOffset + wasmBytesOrUrl.byteLength,
    );
  } else {
    throw new Error("instantiateWasm expects a URL string, ArrayBuffer, or TypedArray");
  }

  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance;
}

/**
 * Execute ts_rebuild on an instantiated Wasm module.
 */
export function runWasm(fixtureBytes, instance) {
  const exports = instance.exports;
  const inputPtr = exports.get_input_ptr() >>> 0;
  const len = fixtureBytes.byteLength >>> 0;
  if (len > MAX_INPUT_BYTES) {
    throw new Error(`Input exceeds MAX_INPUT_BYTES (${len} > ${MAX_INPUT_BYTES})`);
  }

  new Uint8Array(exports.memory.buffer, inputPtr, len).set(fixtureBytes);
  const returnedBytes = exports.ts_rebuild(len) >>> 0;

  const resultPtr = exports.get_result_ptr() >>> 0;
  const res = new Uint32Array(exports.memory.buffer, resultPtr, 6);
  const moduleCount = res[0] >>> 0;
  const rebuiltModules = res[1] >>> 0;
  const strippedDecls = res[2] >>> 0;
  const exportedSymbols = res[3] >>> 0;
  const bundleBytes = res[4] >>> 0;
  const bundleHash = res[5] >>> 0;

  if (returnedBytes !== bundleBytes || bundleBytes === 0) {
    throw new Error(
      `ts_rebuild failed or length mismatch: returned ${returnedBytes}, result[4]=${bundleBytes}`,
    );
  }

  const bundle = typeof exports.get_output_ptr === "function"
    ? new Uint8Array(exports.memory.buffer, exports.get_output_ptr() >>> 0, bundleBytes).slice()
    : new Uint8Array(0);

  return {
    moduleCount,
    rebuiltModules,
    strippedDecls,
    exportedSymbols,
    bundleBytes,
    bundleHash,
    digest: formatHex32(bundleHash),
    bundle,
  };
}
