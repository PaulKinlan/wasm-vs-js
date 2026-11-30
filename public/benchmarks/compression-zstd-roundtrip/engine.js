// Deterministic Zstandard-framed LZ77 block round-trip codec (JavaScript + Wasm).
//
// RFC 8878 framing:
//   - Official Zstd magic 0xFD2FB528 (LE)
//   - Frame header descriptor 0xA4 (4-byte FCS, single segment, 4-byte content checksum)
//   - 3-byte block headers (up to 128 KiB per block; Raw / RLE / Compressed)
//   - Literals + repeat-offset LZ77 sequences (14-bit hash table, 64 KiB window)
//   - Trailing 4-byte xxHash32 content checksum verified on decode
//   - Full byte-for-byte restoration check against the 256 KiB input snapshot

export const FIXTURE_BYTES = 262144;
export const DEFAULT_WASM_URL = "/artifacts/multilang-wasm-benchmark/zstd_roundtrip_c.wasm";

const MAX_INPUT = 262144;
const MAX_COMPRESSED = MAX_INPUT + 4096;
const MAX_BLOCK_SIZE = 131072;
const MAX_SEQ_BUF = 196608;
const HASH_BITS = 14;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_EMPTY = 0xffffffff;
const MAX_OFFSET = 65535;
const ZSTD_MAGIC = 0xfd2fb528;
const FRAME_HEADER_DESC = 0xa4;

const jsOutputBuf = new Uint8Array(MAX_INPUT);
const jsCompressedBuf = new Uint8Array(MAX_COMPRESSED);
const jsLitBuf = new Uint8Array(MAX_BLOCK_SIZE);
const jsSeqBuf = new Uint8Array(MAX_SEQ_BUF);
const jsHashTable = new Uint32Array(HASH_SIZE);

function xorshift32(s) {
  let x = s >>> 0;
  x = (x ^ (x << 13)) >>> 0;
  x = (x ^ (x >>> 17)) >>> 0;
  x = (x ^ (x << 5)) >>> 0;
  return x >>> 0;
}

/**
 * Generate a deterministic 262,144-byte (256 KiB) web-IDE project snapshot
 * combining JSON ASTs, JavaScript ES modules, and structured binary records.
 */
export function generateFixture() {
  const out = new Uint8Array(FIXTURE_BYTES);
  const enc = new TextEncoder();
  let pos = 0;
  let state = 0x5a535444; // "ZSTD"

  const verbs = ["compute", "render", "validate", "resolve", "transform", "dispatch", "collect", "index"];
  const domains = ["editor", "ast", "worker", "symbol", "bundle", "graph", "cache", "layout"];
  const types = ["FunctionDeclaration", "VariableDeclaration", "CallExpression", "ReturnStatement"];

  const appendText = (str) => {
    const bytes = enc.encode(str);
    const take = Math.min(bytes.length, FIXTURE_BYTES - pos);
    out.set(bytes.subarray(0, take), pos);
    pos += take;
  };

  let moduleId = 0;
  while (pos < FIXTURE_BYTES) {
    state = xorshift32(state);
    const kind = moduleId % 3;
    const verb = verbs[state & 7];
    const domain = domains[(state >>> 3) & 7];
    const nodeType = types[(state >>> 6) & 3];
    const lineNo = 10 + ((state >>> 8) % 480);
    const flags = (state >>> 16) & 0xff;
    const tagId = String(moduleId).padStart(4, "0");

    if (kind === 0) {
      // JSON AST record
      const jsonChunk =
        `{"type":"${nodeType}","module":"src/${domain}/${verb}_${tagId}.js",` +
        `"loc":{"start":{"line":${lineNo},"col":2},"end":{"line":${lineNo + 14},"col":1}},` +
        `"id":{"type":"Identifier","name":"${verb}_${domain}_${tagId}"},` +
        `"params":[{"name":"state","flags":${flags}},{"name":"payload","flags":${flags ^ 0x5a}}],` +
        `"hash":"${state.toString(16).padStart(8, "0")}"}\n`;
      appendText(jsonChunk);
    } else if (kind === 1) {
      // JavaScript ES module snippet
      const s2 = xorshift32(state);
      state = s2;
      const stride = 1 + (s2 & 15);
      const mask = (s2 >>> 4) & 0xfff;
      const jsChunk =
        `export function ${verb}_${domain}_${tagId}(state, payload) {\n` +
        `  let acc = (state.seed ^ 0x${mask.toString(16)}) >>> 0;\n` +
        `  for (let i = 0; i < payload.length; i += ${stride}) {\n` +
        `    acc = Math.imul(acc ^ payload[i], 0x01000193) >>> 0;\n` +
        `  }\n` +
        `  return { module: "${domain}/${tagId}", line: ${lineNo}, checksum: acc };\n` +
        `}\n`;
      appendText(jsChunk);
    } else {
      // Structured 32-byte binary symbol-index records (4 records = 128 bytes)
      const count = Math.min(4, Math.floor((FIXTURE_BYTES - pos) / 32));
      if (count === 0) {
        while (pos < FIXTURE_BYTES) {
          state = xorshift32(state);
          out[pos++] = state & 0xff;
        }
        break;
      }
      const dv = new DataView(out.buffer, out.byteOffset);
      for (let r = 0; r < count; r++) {
        state = xorshift32(state);
        dv.setUint32(pos, 0x53594d31, true); // "SYM1"
        dv.setUint32(pos + 4, moduleId, true);
        dv.setUint32(pos + 8, (lineNo << 16) | (r * 16), true);
        dv.setUint32(pos + 12, flags | ((r & 3) << 8), true);
        dv.setUint32(pos + 16, state, true);
        dv.setUint32(pos + 20, (state ^ 0xa5a55a5a) >>> 0, true);
        dv.setUint32(pos + 24, (moduleId * 2654435761) >>> 0, true);
        dv.setUint32(pos + 28, 0x00000001 | (r << 24), true);
        pos += 32;
      }
    }
    moduleId++;
  }

  return out;
}

function readU32Le(buf, p) {
  return (buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24)) >>> 0;
}

function writeU32Le(buf, p, v) {
  buf[p] = v & 0xff;
  buf[p + 1] = (v >>> 8) & 0xff;
  buf[p + 2] = (v >>> 16) & 0xff;
  buf[p + 3] = (v >>> 24) & 0xff;
}

function rotl32(x, r) {
  return ((x << r) | (x >>> (32 - r))) >>> 0;
}

function xxhash32(buf, len) {
  const P1 = 0x9e3779b1;
  const P2 = 0x85ebca77;
  const P3 = 0xc2b2ae3d;
  const P4 = 0x27d4eb2f;
  const P5 = 0x165667b1;

  let h;
  let p = 0;

  if (len >= 16) {
    let v1 = (P1 + P2) >>> 0;
    let v2 = P2 >>> 0;
    let v3 = 0;
    let v4 = (0 - P1) >>> 0;
    const limit = len - 16;
    while (p <= limit) {
      v1 = Math.imul(rotl32((v1 + Math.imul(readU32Le(buf, p), P2)) >>> 0, 13), P1) >>> 0;
      p += 4;
      v2 = Math.imul(rotl32((v2 + Math.imul(readU32Le(buf, p), P2)) >>> 0, 13), P1) >>> 0;
      p += 4;
      v3 = Math.imul(rotl32((v3 + Math.imul(readU32Le(buf, p), P2)) >>> 0, 13), P1) >>> 0;
      p += 4;
      v4 = Math.imul(rotl32((v4 + Math.imul(readU32Le(buf, p), P2)) >>> 0, 13), P1) >>> 0;
      p += 4;
    }
    h = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) >>> 0;
  } else {
    h = P5 >>> 0;
  }

  h = (h + len) >>> 0;

  while (p + 4 <= len) {
    h = Math.imul(rotl32((h + Math.imul(readU32Le(buf, p), P3)) >>> 0, 17), P4) >>> 0;
    p += 4;
  }

  while (p < len) {
    h = Math.imul(rotl32((h + Math.imul(buf[p], P5)) >>> 0, 11), P1) >>> 0;
    p += 1;
  }

  h = Math.imul((h ^ (h >>> 15)) >>> 0, P2) >>> 0;
  h = Math.imul((h ^ (h >>> 13)) >>> 0, P3) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h >>> 0;
}

function fnv1a32(buf, len) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < len; i++) {
    h = Math.imul((h ^ buf[i]) >>> 0, 16777619) >>> 0;
  }
  return h >>> 0;
}

function hash4(src, base, pos) {
  const idx = base + pos;
  const v = (src[idx] | (src[idx + 1] << 8) | (src[idx + 2] << 16) | (src[idx + 3] << 24)) >>> 0;
  return (Math.imul(v, 2654435761) >>> (32 - HASH_BITS)) >>> 0;
}

function writeVarint(dst, pos, v) {
  let val = v >>> 0;
  while (val >= 128) {
    dst[pos++] = (val & 0x7f) | 0x80;
    val >>>= 7;
  }
  dst[pos++] = val & 0x7f;
  return pos;
}

function compressFrameJs(srcAll, inputLen) {
  writeU32Le(jsCompressedBuf, 0, ZSTD_MAGIC);
  jsCompressedBuf[4] = FRAME_HEADER_DESC;
  writeU32Le(jsCompressedBuf, 5, inputLen);
  let cpos = 9;

  let blockStart = 0;
  do {
    const remAll = inputLen - blockStart;
    const blockLen = remAll > MAX_BLOCK_SIZE ? MAX_BLOCK_SIZE : remAll;
    const lastBlock = blockStart + blockLen === inputLen ? 1 : 0;

    let isRle = blockLen > 0;
    if (isRle) {
      const b0 = srcAll[blockStart];
      for (let i = 1; i < blockLen; i++) {
        if (srcAll[blockStart + i] !== b0) {
          isRle = false;
          break;
        }
      }
    }

    if (isRle) {
      const bh = (lastBlock | (1 << 1) | (blockLen << 3)) >>> 0;
      jsCompressedBuf[cpos++] = bh & 0xff;
      jsCompressedBuf[cpos++] = (bh >>> 8) & 0xff;
      jsCompressedBuf[cpos++] = (bh >>> 16) & 0xff;
      jsCompressedBuf[cpos++] = srcAll[blockStart];
    } else {
      jsHashTable.fill(HASH_EMPTY);

      let rep0 = 1;
      let rep1 = 4;
      let litLen = 0;
      let seqBytes = 0;
      let seqCount = 0;
      let anchor = 0;
      let p = 0;

      while (p + 4 <= blockLen) {
        const h = hash4(srcAll, blockStart, p);
        const cand = jsHashTable[h];
        jsHashTable[h] = p;

        if (
          cand !== HASH_EMPTY &&
          p > cand &&
          p - cand <= MAX_OFFSET &&
          srcAll[blockStart + cand] === srcAll[blockStart + p] &&
          srcAll[blockStart + cand + 1] === srcAll[blockStart + p + 1] &&
          srcAll[blockStart + cand + 2] === srcAll[blockStart + p + 2] &&
          srcAll[blockStart + cand + 3] === srcAll[blockStart + p + 3]
        ) {
          const offset = p - cand;
          let ml = 4;
          while (
            p + ml < blockLen &&
            srcAll[blockStart + cand + ml] === srcAll[blockStart + p + ml]
          ) {
            ml++;
          }

          const ll = p - anchor;
          for (let i = 0; i < ll; i++) {
            jsLitBuf[litLen + i] = srcAll[blockStart + anchor + i];
          }
          litLen += ll;

          const llCode = ll < 7 ? ll : 7;
          const mlBase = ml - 4;
          const mlCode = mlBase < 7 ? mlBase : 7;
          let ofMode;
          if (offset === rep0) {
            ofMode = 0;
          } else if (offset === rep1) {
            ofMode = 1;
            rep1 = rep0;
            rep0 = offset;
          } else if (offset <= 255) {
            ofMode = 2;
            rep1 = rep0;
            rep0 = offset;
          } else {
            ofMode = 3;
            rep1 = rep0;
            rep0 = offset;
          }

          jsSeqBuf[seqBytes++] = (llCode << 5) | (mlCode << 2) | ofMode;
          if (llCode === 7) {
            seqBytes = writeVarint(jsSeqBuf, seqBytes, ll - 7);
          }
          if (mlCode === 7) {
            seqBytes = writeVarint(jsSeqBuf, seqBytes, mlBase - 7);
          }
          if (ofMode === 2) {
            jsSeqBuf[seqBytes++] = offset & 0xff;
          } else if (ofMode === 3) {
            jsSeqBuf[seqBytes++] = offset & 0xff;
            jsSeqBuf[seqBytes++] = (offset >>> 8) & 0xff;
          }

          seqCount++;
          if (p + 5 <= blockLen) {
            jsHashTable[hash4(srcAll, blockStart, p + 1)] = p + 1;
          }
          p += ml;
          anchor = p;
        } else {
          p++;
        }
      }

      const remLit = blockLen - anchor;
      for (let i = 0; i < remLit; i++) {
        jsLitBuf[litLen + i] = srcAll[blockStart + anchor + i];
      }
      litLen += remLit;

      const payloadLen = 8 + litLen + seqBytes;
      if (payloadLen < blockLen) {
        const bh = (lastBlock | (2 << 1) | (payloadLen << 3)) >>> 0;
        jsCompressedBuf[cpos++] = bh & 0xff;
        jsCompressedBuf[cpos++] = (bh >>> 8) & 0xff;
        jsCompressedBuf[cpos++] = (bh >>> 16) & 0xff;
        writeU32Le(jsCompressedBuf, cpos, litLen);
        cpos += 4;
        writeU32Le(jsCompressedBuf, cpos, seqCount);
        cpos += 4;
        jsCompressedBuf.set(jsLitBuf.subarray(0, litLen), cpos);
        cpos += litLen;
        jsCompressedBuf.set(jsSeqBuf.subarray(0, seqBytes), cpos);
        cpos += seqBytes;
      } else {
        const bh = (lastBlock | (0 << 1) | (blockLen << 3)) >>> 0;
        jsCompressedBuf[cpos++] = bh & 0xff;
        jsCompressedBuf[cpos++] = (bh >>> 8) & 0xff;
        jsCompressedBuf[cpos++] = (bh >>> 16) & 0xff;
        jsCompressedBuf.set(srcAll.subarray(blockStart, blockStart + blockLen), cpos);
        cpos += blockLen;
      }
    }

    blockStart += blockLen;
  } while (blockStart < inputLen);

  const checksum = xxhash32(srcAll, inputLen);
  writeU32Le(jsCompressedBuf, cpos, checksum);
  cpos += 4;
  return cpos;
}

function decompressFrameJs(compLen) {
  if (compLen < 13) return -1;
  if (readU32Le(jsCompressedBuf, 0) !== ZSTD_MAGIC) return -1;
  if (jsCompressedBuf[4] !== FRAME_HEADER_DESC) return -1;
  const expectedSize = readU32Le(jsCompressedBuf, 5);
  if (expectedSize > MAX_INPUT) return -1;

  const bodyEnd = compLen - 4;
  let cpos = 9;
  let opos = 0;
  let lastBlock = 0;

  while (lastBlock === 0) {
    if (cpos + 3 > bodyEnd) return -1;
    const bh =
      (jsCompressedBuf[cpos] |
        (jsCompressedBuf[cpos + 1] << 8) |
        (jsCompressedBuf[cpos + 2] << 16)) >>> 0;
    cpos += 3;

    lastBlock = bh & 1;
    const blockType = (bh >>> 1) & 3;
    const blockSize = bh >>> 3;

    if (blockType === 0) {
      if (cpos + blockSize > bodyEnd || opos + blockSize > expectedSize) return -1;
      jsOutputBuf.set(jsCompressedBuf.subarray(cpos, cpos + blockSize), opos);
      cpos += blockSize;
      opos += blockSize;
    } else if (blockType === 1) {
      if (cpos + 1 > bodyEnd || opos + blockSize > expectedSize) return -1;
      const val = jsCompressedBuf[cpos++];
      jsOutputBuf.fill(val, opos, opos + blockSize);
      opos += blockSize;
    } else if (blockType === 2) {
      if (blockSize < 8 || cpos + blockSize > bodyEnd) return -1;
      const blockEnd = cpos + blockSize;
      const litLen = readU32Le(jsCompressedBuf, cpos);
      cpos += 4;
      const seqCount = readU32Le(jsCompressedBuf, cpos);
      cpos += 4;
      const litStart = cpos;
      if (litStart + litLen > blockEnd) return -1;
      let litPos = 0;
      let seqPos = litStart + litLen;
      let rep0 = 1;
      let rep1 = 4;
      const blockOutStart = opos;

      for (let s = 0; s < seqCount; s++) {
        if (seqPos >= blockEnd) return -1;
        const tag = jsCompressedBuf[seqPos++];
        let ll = (tag >>> 5) & 7;
        const mlCode = (tag >>> 2) & 7;
        const ofMode = tag & 3;

        if (ll === 7) {
          let extra = 0;
          let shift = 0;
          for (;;) {
            if (seqPos >= blockEnd) return -1;
            const b = jsCompressedBuf[seqPos++];
            extra |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7;
          }
          ll = 7 + extra;
        }

        let ml = mlCode + 4;
        if (mlCode === 7) {
          let extra = 0;
          let shift = 0;
          for (;;) {
            if (seqPos >= blockEnd) return -1;
            const b = jsCompressedBuf[seqPos++];
            extra |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7;
          }
          ml = 11 + extra;
        }

        let offset;
        if (ofMode === 0) {
          offset = rep0;
        } else if (ofMode === 1) {
          offset = rep1;
          rep1 = rep0;
          rep0 = offset;
        } else if (ofMode === 2) {
          if (seqPos >= blockEnd) return -1;
          offset = jsCompressedBuf[seqPos++];
          rep1 = rep0;
          rep0 = offset;
        } else {
          if (seqPos + 2 > blockEnd) return -1;
          offset = jsCompressedBuf[seqPos] | (jsCompressedBuf[seqPos + 1] << 8);
          seqPos += 2;
          rep1 = rep0;
          rep0 = offset;
        }

        if (litPos + ll > litLen || opos + ll + ml > expectedSize) return -1;
        for (let i = 0; i < ll; i++) {
          jsOutputBuf[opos + i] = jsCompressedBuf[litStart + litPos + i];
        }
        litPos += ll;
        opos += ll;

        if (offset === 0 || offset > opos - blockOutStart) return -1;
        const matchSrc = opos - offset;
        for (let k = 0; k < ml; k++) {
          jsOutputBuf[opos + k] = jsOutputBuf[matchSrc + k];
        }
        opos += ml;
      }

      const remLit = litLen - litPos;
      if (opos + remLit > expectedSize) return -1;
      for (let i = 0; i < remLit; i++) {
        jsOutputBuf[opos + i] = jsCompressedBuf[litStart + litPos + i];
      }
      opos += remLit;

      if (seqPos !== blockEnd) return -1;
      cpos = blockEnd;
    } else {
      return -1;
    }
  }

  if (opos !== expectedSize || cpos !== bodyEnd) return -1;
  const storedXxh = readU32Le(jsCompressedBuf, bodyEnd);
  const calcXxh = xxhash32(jsOutputBuf, opos);
  if (calcXxh !== storedXxh) return -1;
  return opos;
}

/**
 * Run the full Zstd-framed compress + decompress + byte-verify round-trip in JavaScript.
 */
export function runJs(inputBytes) {
  const inputLen = inputBytes.length;
  if (inputLen > MAX_INPUT) {
    throw new Error(`Input exceeds ${MAX_INPUT} bytes`);
  }
  const compressedBytes = compressFrameJs(inputBytes, inputLen);
  const restoredBytes = decompressFrameJs(compressedBytes);
  if (restoredBytes !== inputLen) {
    throw new Error(`Zstd JS roundtrip length mismatch: ${restoredBytes} vs ${inputLen}`);
  }
  for (let i = 0; i < inputLen; i++) {
    if (jsOutputBuf[i] !== inputBytes[i]) {
      throw new Error(`Zstd JS roundtrip byte mismatch at offset ${i}`);
    }
  }
  const compressedHash = fnv1a32(jsCompressedBuf, compressedBytes);
  const restoredHash = fnv1a32(jsOutputBuf, restoredBytes);
  const combined = (compressedHash ^ restoredHash) >>> 0;
  return {
    digest: `0x${combined.toString(16).padStart(8, "0")}`,
    compressedBytes,
    restoredBytes,
    compressedHash,
    restoredHash,
  };
}

/**
 * Instantiate the compiled Wasm kernel from bytes, an ArrayBuffer, or a URL.
 */
export async function instantiateWasm(wasmBytesOrUrl = DEFAULT_WASM_URL) {
  let bytes;
  if (wasmBytesOrUrl instanceof Uint8Array) {
    bytes = wasmBytesOrUrl;
  } else if (wasmBytesOrUrl instanceof ArrayBuffer) {
    bytes = new Uint8Array(wasmBytesOrUrl);
  } else if (ArrayBuffer.isView(wasmBytesOrUrl)) {
    bytes = new Uint8Array(
      wasmBytesOrUrl.buffer,
      wasmBytesOrUrl.byteOffset,
      wasmBytesOrUrl.byteLength,
    );
  } else {
    const url = typeof wasmBytesOrUrl === "string" || wasmBytesOrUrl instanceof URL
      ? wasmBytesOrUrl
      : DEFAULT_WASM_URL;
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`Failed to fetch Wasm module (${response.status}): ${url}`);
    }
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance;
}

/**
 * Run the full Zstd-framed compress + decompress + byte-verify round-trip in WebAssembly.
 */
export function runWasm(inputBytes, instance) {
  const { memory, get_input_ptr, get_result_ptr, zstd_roundtrip } = instance.exports;
  const inputLen = inputBytes.length;
  const inPtr = get_input_ptr() >>> 0;
  new Uint8Array(memory.buffer, inPtr, inputLen).set(inputBytes);

  const rawDigest = zstd_roundtrip(inputLen) >>> 0;
  const resPtr = get_result_ptr() >>> 0;
  const resView = new Uint32Array(memory.buffer, resPtr, 4);
  const compressedBytes = resView[0] >>> 0;
  const restoredBytes = resView[1] >>> 0;
  const compressedHash = resView[2] >>> 0;
  const restoredHash = resView[3] >>> 0;

  if (restoredBytes !== inputLen || rawDigest === 0) {
    throw new Error(
      `Zstd Wasm roundtrip verification failed (restored=${restoredBytes}, expected=${inputLen})`,
    );
  }
  if (rawDigest !== ((compressedHash ^ restoredHash) >>> 0)) {
    throw new Error("Zstd Wasm digest mismatch against result buffer");
  }

  return {
    digest: `0x${rawDigest.toString(16).padStart(8, "0")}`,
    compressedBytes,
    restoredBytes,
    compressedHash,
    restoredHash,
  };
}
