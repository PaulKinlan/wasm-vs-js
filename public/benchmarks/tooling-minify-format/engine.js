// Minify & Format Source Benchmark Engine (tooling.minify-format.v1)
// Deterministic ~512 KiB multi-file web source bundle (JS, CSS, HTML)
// and bit-identical byte-level lexer/minifier paired with C, C++, and Rust Wasm kernels.

export const WORKLOAD_ID = "tooling.minify-format.v1";
export const MAX_INPUT_BYTES = 786432;
export const MAX_OUTPUT_BYTES = 786432;

const KIND_JS = 0;
const KIND_CSS = 1;
const KIND_HTML = 2;

function xorshift32(state) {
  let x = state >>> 0;
  x ^= (x << 13) >>> 0;
  x ^= x >>> 17;
  x ^= (x << 5) >>> 0;
  return x >>> 0;
}

function buildJsFile(fileIdx, seed) {
  let s = seed >>> 0;
  const next = () => {
    s = xorshift32(s);
    return s;
  };
  const modName = `WidgetModule${fileIdx}`;
  const blocks = [
    `/*\n * ${modName} -- generated realistic UI & data module #${fileIdx}\n * Exercises comments, escapes, template literals, and operator spacing.\n */\n`,
    `/** @param {number} count @param {string} label */\n`,
    `export class ${modName} {\n`,
    `  constructor(label,   baseScale) {\n`,
    `    // Preserve escaped quotes and comment-like tokens inside strings\n`,
    `    this.label = label || 'widget\\_${fileIdx} // keep /* literal */ \\'ok\\'';\n`,
    `    this.path = "assets\\\\bundle\\\\mod_${fileIdx}\\\"v1\\\"   spaced";\n`,
    `    this.scale = baseScale > 0 ? baseScale : 1;\n`,
    `    this.records = [];\n`,
    `  }\n\n`,
  ];

  for (let m = 0; m < 10; m++) {
    const a = (next() % 19) + 1;
    const b = (next() % 31) + 3;
    const c = (next() % 13) + 2;
    blocks.push(
      `  // Method ${m}: arithmetic + + / - - boundaries and template strings\n`,
      `  computeMetric_${m}(inputVal,   offsetVal) {\n`,
      `    /* inline block comment * with * stars */ let total = inputVal + +offsetVal;\n`,
      `    let delta = total - -${a};\n`,
      `    let stepped = (delta++ + ${b}) - (total-- - ${c});\n`,
      `    const ratio = stepped / /* divisor */ ${a + 1};\n`,
      `    const tag = \`mod=\${this.label} :: m=${m} /* keep */ \\\`\${stepped}\\\` // raw\`;\n`,
      `    for (let idx = 0;   idx < ${a + 4};   idx += 1) {\n`,
      `      total = (total + idx * ${c}) - (idx % ${b});\n`,
      `    }\n`,
      `    if (total > 0 && stepped !== 0) {\n`,
      `      return { tag: tag,   total: total + ratio,   ok: true };\n`,
      `    }\n`,
      `    return { tag: "fallback // none",   total: 0,   ok: false };\n`,
      `  }\n\n`,
    );
  }

  blocks.push(
    `}\n`,
    `// Trailing line comment without trailing newline at end of ${modName}`,
  );
  return blocks.join("");
}

function buildCssFile(fileIdx, seed) {
  let s = seed >>> 0;
  const next = () => {
    s = xorshift32(s);
    return s;
  };
  const scope = `panel-${fileIdx}`;
  const blocks = [
    `/* =========================================================\n`,
    ` * Stylesheet ${scope}: selectors, comments, quoted strings, media queries\n`,
    ` * ========================================================= */\n`,
    `:root {\n`,
    `  --${scope}-gap :   12px ;\n`,
    `  --${scope}-fg  :   #1e293b ;\n`,
    `  --${scope}-font:   'Inter',   "Segoe UI",   sans-serif ;\n`,
    `}\n\n`,
  ];

  for (let r = 0; r < 15; r++) {
    const padA = (next() % 16) + 4;
    const padB = (next() % 24) + 8;
    const bp = 640 + (r % 5) * 120;
    const hue = next() % 360;
    blocks.push(
      `/* Rule group ${r} for ${scope} */\n`,
      `.${scope} > .section-${r} + .card-${r} ~ .meta-${r} ,\n`,
      `.${scope}   .item-${r}:hover {\n`,
      `  display :   grid ;\n`,
      `  margin  :   /* top */ ${padA}px   /* right */ ${padB}px   /* bottom */ ${padA}px   auto ;\n`,
      `  padding :   ${padA}px    ${padB}px ;\n`,
      `  color   :   hsl(${hue},   45%,   24%) ;\n`,
      `  border  :   1px   solid   rgba(15,   23,   42,   0.18) ;\n`,
      `  content :   "Badge ${fileIdx}-${r}  /* keep comment */  \\"quoted\\"" ;\n`,
      `}\n`,
      `@media ( min-width : ${bp}px ) and ( prefers-color-scheme : dark ) {\n`,
      `  .${scope} > .section-${r} {\n`,
      `    grid-template-columns :   repeat( 3 ,   minmax( 0 ,   1fr ) ) ;\n`,
      `    gap :   calc( 1rem   +   ${padA}px ) ;\n`,
      `  }\n`,
      `}\n\n`,
    );
  }
  return blocks.join("");
}

function buildHtmlFile(fileIdx, seed) {
  let s = seed >>> 0;
  const next = () => {
    s = xorshift32(s);
    return s;
  };
  const blocks = [
    `<!doctype html>\n`,
    `<!-- Document fragment #${fileIdx} for HTML minification -->\n`,
    `<section   id = "view-${fileIdx}"   class = "workspace   panel"   data-kind = 'tooling' >\n`,
    `  <!-- Header block with multi-line comment\n`,
    `       describing layout hierarchy -->\n`,
    `  <header   class = "view-header"   aria-label = "Section  ${fileIdx}" >\n`,
    `    <h2>\n`,
    `      Workspace   Report   #${fileIdx}\n`,
    `    </h2>\n`,
    `    <p>Inspect <a   href = "/report/${fileIdx}"   data-ref = "a = b" >entry ${fileIdx}</a> now.</p>\n`,
    `  </header>\n`,
  ];

  for (let k = 0; k < 10; k++) {
    const val = (next() % 900) + 100;
    const tagId = `${fileIdx}-${k}`;
    blocks.push(
      `  <!-- Card ${tagId} -->\n`,
      `  <article   class = "metric-card"   data-index = "${k}"   data-score = '${val}' >\n`,
      `    <div   class = "metric-body" >\n`,
      `      <p>\n`,
      `        Throughput   sample   <strong>${val}   ops/s</strong>   measured   on   shard   ${k}.\n`,
      `      </p>\n`,
      `      <pre   class = "code-block" >\n`,
      `function sample_${fileIdx}_${k}(x) {\n`,
      `    // preserve   exact   indentation   inside   pre\n`,
      `    <!-- literal inside pre -->\n`,
      `    return   x   +   ${val};\n`,
      `}\n`,
      `</pre>\n`,
      `    </div>\n`,
      `  </article>\n`,
    );
  }

  blocks.push(`</section>\n`);
  return blocks.join("");
}

/**
 * Generate a deterministic ~512 KiB packed multi-file web source bundle.
 * Binary format (little-endian u32 header):
 *   [numFiles, (kind, offset, len) * numFiles, ...utf8 file bytes]
 * where kind: 0 = JS, 1 = CSS, 2 = HTML.
 */
export function generateFixture() {
  const encoder = new TextEncoder();
  const numFiles = 72;
  const files = [];
  let seed = 0x544f4f4c;
  let totalPayload = 0;

  for (let i = 0; i < numFiles; i++) {
    seed = xorshift32(seed ^ (i + 1));
    const kind = i % 3;
    let text;
    if (kind === KIND_JS) text = buildJsFile(i, seed);
    else if (kind === KIND_CSS) text = buildCssFile(i, seed);
    else text = buildHtmlFile(i, seed);
    const bytes = encoder.encode(text);
    files.push({ kind, bytes });
    totalPayload += bytes.byteLength;
  }

  const headerSize = 4 + numFiles * 12;
  const totalSize = headerSize + totalPayload;
  if (totalSize > MAX_INPUT_BYTES) {
    throw new Error(`Fixture exceeds MAX_INPUT_BYTES (${totalSize} > ${MAX_INPUT_BYTES})`);
  }

  const bundle = new Uint8Array(totalSize);
  const view = new DataView(bundle.buffer);
  view.setUint32(0, numFiles, true);

  let writeOffset = headerSize;
  for (let i = 0; i < numFiles; i++) {
    const f = files[i];
    const hdr = 4 + i * 12;
    view.setUint32(hdr, f.kind, true);
    view.setUint32(hdr + 4, writeOffset, true);
    view.setUint32(hdr + 8, f.bytes.byteLength, true);
    bundle.set(f.bytes, writeOffset);
    writeOffset += f.bytes.byteLength;
  }

  return bundle;
}

function isWs(b) {
  return b === 32 || b === 9 || b === 10 || b === 13 || b === 12;
}

function isIdent(b) {
  return (b >= 97 && b <= 122) ||
    (b >= 65 && b <= 90) ||
    (b >= 48 && b <= 57) ||
    b === 95 || b === 36 || b >= 128;
}

function toLower(b) {
  return (b >= 65 && b <= 90) ? (b + 32) : b;
}

function isCssPunct(b) {
  // { } : ; , > + ~
  return b === 123 || b === 125 || b === 58 || b === 59 ||
    b === 44 || b === 62 || b === 43 || b === 126;
}

function matchCiPreOpen(src, pos, end) {
  if (pos + 4 > end) return false;
  if (
    src[pos] !== 60 ||
    toLower(src[pos + 1]) !== 112 ||
    toLower(src[pos + 2]) !== 114 ||
    toLower(src[pos + 3]) !== 101
  ) {
    return false;
  }
  if (pos + 4 === end) return true;
  const next = src[pos + 4];
  return next === 62 || isWs(next) || next === 47;
}

function matchCiPreClose(src, pos, end) {
  if (pos + 6 > end) return false;
  return src[pos] === 60 &&
    src[pos + 1] === 47 &&
    toLower(src[pos + 2]) === 112 &&
    toLower(src[pos + 3]) === 114 &&
    toLower(src[pos + 4]) === 101 &&
    src[pos + 5] === 62;
}

function readLe32(buf, off) {
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function formatHex32(v) {
  return `0x${(v >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Pure JavaScript reference implementation of minify_source.
 * Bit-identical to C, C++, and Rust Wasm implementations.
 */
export function runJs(fixtureBytes) {
  const inputLen = fixtureBytes.byteLength >>> 0;
  const out = new Uint8Array(MAX_OUTPUT_BYTES);
  let outPos = 0;
  let commentsStripped = 0;
  let tokenCount = 0;

  if (inputLen < 4 || inputLen > MAX_INPUT_BYTES) {
    return {
      inputBytes: 0,
      outputBytes: 0,
      commentsStripped: 0,
      tokenCount: 0,
      outputHash: 0,
      digest: "0x00000000",
      output: new Uint8Array(0),
    };
  }

  const numFiles = readLe32(fixtureBytes, 0);
  if (4 + numFiles * 12 > inputLen) {
    return {
      inputBytes: 0,
      outputBytes: 0,
      commentsStripped: 0,
      tokenCount: 0,
      outputHash: 0,
      digest: "0x00000000",
      output: new Uint8Array(0),
    };
  }

  const emit = (b) => {
    if (outPos < MAX_OUTPUT_BYTES) {
      out[outPos++] = b;
    }
  };

  const minifyJs = (src, start, end) => {
    let i = start;
    let lastByte = 0;
    let pendingSpace = false;

    const flushSpace = (nextByte) => {
      if (pendingSpace && lastByte !== 0) {
        if (
          (isIdent(lastByte) && isIdent(nextByte)) ||
          (lastByte === 43 && nextByte === 43) ||
          (lastByte === 45 && nextByte === 45) ||
          (lastByte === 47 && nextByte === 47)
        ) {
          emit(32);
        }
      }
      pendingSpace = false;
    };

    while (i < end) {
      const b = src[i];
      if (isWs(b)) {
        while (i < end && isWs(src[i])) i++;
        pendingSpace = true;
      } else if (b === 47 && i + 1 < end && src[i + 1] === 47) {
        commentsStripped++;
        i += 2;
        while (i < end && src[i] !== 10 && src[i] !== 13) i++;
        pendingSpace = true;
      } else if (b === 47 && i + 1 < end && src[i + 1] === 42) {
        commentsStripped++;
        i += 2;
        while (i + 1 < end && !(src[i] === 42 && src[i + 1] === 47)) i++;
        if (i + 1 < end) i += 2;
        else i = end;
        pendingSpace = true;
      } else if (b === 39 || b === 34 || b === 96) {
        const q = b;
        flushSpace(q);
        tokenCount++;
        emit(q);
        i++;
        while (i < end) {
          const c = src[i++];
          emit(c);
          if (c === 92 && i < end) {
            emit(src[i++]);
          } else if (c === q) {
            break;
          }
        }
        lastByte = q;
        pendingSpace = false;
      } else if (isIdent(b)) {
        flushSpace(b);
        tokenCount++;
        while (i < end && isIdent(src[i])) {
          const c = src[i++];
          emit(c);
          lastByte = c;
        }
        pendingSpace = false;
      } else {
        flushSpace(b);
        tokenCount++;
        emit(b);
        lastByte = b;
        i++;
        pendingSpace = false;
      }
    }
  };

  const minifyCss = (src, start, end) => {
    let i = start;
    let lastByte = 0;
    let pendingSpace = false;

    const flushSpace = (nextByte) => {
      if (pendingSpace && lastByte !== 0 && !isCssPunct(lastByte) && !isCssPunct(nextByte)) {
        emit(32);
      }
      pendingSpace = false;
    };

    while (i < end) {
      const b = src[i];
      if (isWs(b)) {
        while (i < end && isWs(src[i])) i++;
        pendingSpace = true;
      } else if (b === 47 && i + 1 < end && src[i + 1] === 42) {
        commentsStripped++;
        i += 2;
        while (i + 1 < end && !(src[i] === 42 && src[i + 1] === 47)) i++;
        if (i + 1 < end) i += 2;
        else i = end;
        pendingSpace = true;
      } else if (b === 39 || b === 34) {
        const q = b;
        flushSpace(q);
        tokenCount++;
        emit(q);
        i++;
        while (i < end) {
          const c = src[i++];
          emit(c);
          if (c === 92 && i < end) {
            emit(src[i++]);
          } else if (c === q) {
            break;
          }
        }
        lastByte = q;
        pendingSpace = false;
      } else if (isCssPunct(b)) {
        pendingSpace = false;
        tokenCount++;
        emit(b);
        lastByte = b;
        i++;
      } else {
        flushSpace(b);
        tokenCount++;
        while (
          i < end &&
          !isWs(src[i]) &&
          !isCssPunct(src[i]) &&
          src[i] !== 39 &&
          src[i] !== 34 &&
          !(src[i] === 47 && i + 1 < end && src[i + 1] === 42)
        ) {
          const c = src[i++];
          emit(c);
          lastByte = c;
        }
        pendingSpace = false;
      }
    }
  };

  const minifyHtml = (src, start, end) => {
    let i = start;
    while (i < end) {
      if (
        i + 4 <= end &&
        src[i] === 60 &&
        src[i + 1] === 33 &&
        src[i + 2] === 45 &&
        src[i + 3] === 45
      ) {
        commentsStripped++;
        i += 4;
        while (i + 2 < end && !(src[i] === 45 && src[i + 1] === 45 && src[i + 2] === 62)) i++;
        if (i + 2 < end) i += 3;
        else i = end;
      } else if (matchCiPreOpen(src, i, end)) {
        tokenCount++;
        emit(src[i++]);
        while (i < end) {
          if (matchCiPreClose(src, i, end)) {
            for (let k = 0; k < 6; k++) emit(src[i++]);
            tokenCount++;
            break;
          }
          emit(src[i++]);
        }
      } else if (src[i] === 60) {
        tokenCount++;
        emit(60);
        i++;
        let lastTagByte = 60;
        let tagPendingSpace = false;
        while (i < end) {
          const c = src[i];
          if (c === 62) {
            emit(62);
            i++;
            break;
          } else if (isWs(c)) {
            while (i < end && isWs(src[i])) i++;
            tagPendingSpace = true;
          } else if (c === 61) {
            tagPendingSpace = false;
            emit(61);
            lastTagByte = 61;
            i++;
          } else if (c === 34 || c === 39) {
            const q = c;
            if (tagPendingSpace && lastTagByte !== 60 && lastTagByte !== 61) {
              emit(32);
            }
            tagPendingSpace = false;
            emit(q);
            i++;
            while (i < end) {
              const sc = src[i++];
              emit(sc);
              if (sc === q) break;
            }
            lastTagByte = q;
          } else {
            if (tagPendingSpace && lastTagByte !== 60 && lastTagByte !== 61) {
              emit(32);
            }
            tagPendingSpace = false;
            emit(c);
            lastTagByte = c;
            i++;
          }
        }
      } else {
        const textStart = i;
        let textEnd = i;
        while (textEnd < end && src[textEnd] !== 60) textEnd++;
        let p = textStart;
        let leadHasNl = false;
        while (p < textEnd && isWs(src[p])) {
          if (src[p] === 10 || src[p] === 13) leadHasNl = true;
          p++;
        }
        if (p < textEnd) {
          let q = textEnd;
          let trailHasNl = false;
          while (q > p && isWs(src[q - 1])) {
            if (src[q - 1] === 10 || src[q - 1] === 13) trailHasNl = true;
            q--;
          }
          tokenCount++;
          if (p > textStart && !leadHasNl) emit(32);
          let inWs = false;
          for (let k = p; k < q; k++) {
            const c = src[k];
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
  };

  for (let f = 0; f < numFiles; f++) {
    const hdr = 4 + f * 12;
    const kind = readLe32(fixtureBytes, hdr);
    const off = readLe32(fixtureBytes, hdr + 4);
    const len = readLe32(fixtureBytes, hdr + 8);
    if (off > inputLen || len > inputLen - off) break;
    if (f > 0) emit(10);
    const end = off + len;
    if (kind === KIND_JS) minifyJs(fixtureBytes, off, end);
    else if (kind === KIND_CSS) minifyCss(fixtureBytes, off, end);
    else if (kind === KIND_HTML) minifyHtml(fixtureBytes, off, end);
  }

  let hash = 0x811c9dc5;
  for (let i = 0; i < outPos; i++) {
    hash = Math.imul((hash ^ out[i]) >>> 0, 0x01000193) >>> 0;
  }

  return {
    inputBytes: inputLen,
    outputBytes: outPos,
    commentsStripped: commentsStripped >>> 0,
    tokenCount: tokenCount >>> 0,
    outputHash: hash >>> 0,
    digest: formatHex32(hash),
    output: out.subarray(0, outPos),
  };
}

/**
 * Instantiate a minify_source WebAssembly module from bytes or URL.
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
 * Execute minify_source on an instantiated Wasm module.
 */
export function runWasm(fixtureBytes, instance) {
  const exports = instance.exports;
  const inputPtr = exports.get_input_ptr() >>> 0;
  const len = fixtureBytes.byteLength >>> 0;
  if (len > MAX_INPUT_BYTES) {
    throw new Error(`Input exceeds MAX_INPUT_BYTES (${len} > ${MAX_INPUT_BYTES})`);
  }

  new Uint8Array(exports.memory.buffer, inputPtr, len).set(fixtureBytes);
  const returnedLen = exports.minify_source(len) >>> 0;

  const resultPtr = exports.get_result_ptr() >>> 0;
  const res = new Uint32Array(exports.memory.buffer, resultPtr, 5);
  const inputBytes = res[0] >>> 0;
  const outputBytes = res[1] >>> 0;
  const commentsStripped = res[2] >>> 0;
  const tokenCount = res[3] >>> 0;
  const outputHash = res[4] >>> 0;

  if (returnedLen !== outputBytes) {
    throw new Error(`minify_source length mismatch: returned ${returnedLen}, result[1]=${outputBytes}`);
  }

  const outputPtr = exports.get_output_ptr() >>> 0;
  const output = new Uint8Array(exports.memory.buffer, outputPtr, outputBytes).slice();

  return {
    inputBytes,
    outputBytes,
    commentsStripped,
    tokenCount,
    outputHash,
    digest: formatHex32(outputHash),
    output,
  };
}
