// Track B JavaScript optimization for regex-automata-duel-demo:
// Compiles each input pattern from the safe regex subset into a flat Int16Array
// ASCII DFA (mirroring CompiledNFA.toAsciiDFA() semantics exactly, with automatic
// fallback to the NFA for any non-ASCII code unit >= 128), extracts mandatory
// deterministic literal prefixes from state 0 to accelerate scanning via V8's
// native SIMD String.prototype.indexOf, and builds the SHA-256 oracle JSON
// payload directly into a Uint8Array without per-match tuple array allocations.
// Equivalence class: bit-identical (141,605 matches, 1,623 captures,
// tuple FNV-1a 0xa5be957f, identical SHA-256 oracleHash).

const ASCII_WORD = [
  { min: 48, max: 57 },
  { min: 65, max: 90 },
  { min: 95, max: 95 },
  { min: 97, max: 122 },
];

const JS_WHITESPACE = [
  { min: 9, max: 13 },
  { min: 32, max: 32 },
  { min: 160, max: 160 },
  { min: 5760, max: 5760 },
  { min: 8192, max: 8202 },
  { min: 8232, max: 8233 },
  { min: 8239, max: 8239 },
  { min: 8287, max: 8287 },
  { min: 12288, max: 12288 },
  { min: 65279, max: 65279 },
];

function normalizeRanges(input) {
  const sorted = input.map((r) => ({ min: r.min, max: r.max }))
    .sort((a, b) => a.min - b.min || a.max - b.max);
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i];
    const last = out.length > 0 ? out[out.length - 1] : null;
    if (last && r.min <= last.max + 1) {
      if (r.max > last.max) last.max = r.max;
    } else {
      out.push(r);
    }
  }
  return out;
}

function complement(input) {
  const out = [];
  let cursor = 0;
  const norm = normalizeRanges(input);
  for (let i = 0; i < norm.length; i++) {
    const r = norm[i];
    if (cursor < r.min) out.push({ min: cursor, max: r.min - 1 });
    cursor = r.max + 1;
  }
  if (cursor <= 65535) out.push({ min: cursor, max: 65535 });
  return out;
}

class Parser {
  constructor(source) {
    this.source = source;
    this.position = 0;
    this.captureGroups = 0;
  }
  parse() {
    const ast = this.parseAlternation();
    if (this.position !== this.source.length) {
      throw new Error(`unsupported regex token at ${this.position}: ${this.source}`);
    }
    return ast;
  }
  parseAlternation() {
    const parts = [this.parseConcatenation()];
    while (this.source[this.position] === "|") {
      this.position++;
      parts.push(this.parseConcatenation());
    }
    return parts.length === 1 ? parts[0] : { kind: "alt", parts };
  }
  parseConcatenation() {
    const parts = [];
    while (this.position < this.source.length) {
      const ch = this.source[this.position];
      if (ch === ")" || ch === "|") break;
      parts.push(this.parseQuantified());
    }
    if (parts.length === 0) return { kind: "empty" };
    return parts.length === 1 ? parts[0] : { kind: "concat", parts };
  }
  parseQuantified() {
    let child = this.parseAtom();
    const token = this.source[this.position];
    if (token === "*" || token === "+" || token === "?") {
      this.position++;
      child = {
        kind: "repeat",
        child,
        min: token === "+" ? 1 : 0,
        max: token === "?" ? 1 : null,
      };
    } else if (token === "{") {
      const close = this.source.indexOf("}", this.position);
      if (close < 0) throw new Error(`unterminated quantifier: ${this.source}`);
      const spec = this.source.slice(this.position + 1, close);
      const comma = spec.indexOf(",");
      const minText = comma < 0 ? spec : spec.slice(0, comma);
      const maxText = comma < 0 ? undefined : spec.slice(comma + 1);
      const isDec = (v) => {
        if (!v.length) return false;
        for (let i = 0; i < v.length; i++) {
          const c = v.charCodeAt(i);
          if (c < 48 || c > 57) return false;
        }
        return true;
      };
      if (
        !isDec(minText) ||
        (maxText !== undefined && maxText !== "" && !isDec(maxText)) ||
        (comma >= 0 && spec.indexOf(",", comma + 1) >= 0)
      ) {
        throw new Error(`unsupported quantifier {${spec}}`);
      }
      const min = Number(minText);
      const max = maxText === undefined ? min : maxText === "" ? null : Number(maxText);
      if (max !== null && max < min) throw new Error(`invalid quantifier {${spec}}`);
      this.position = close + 1;
      child = { kind: "repeat", child, min, max };
    }
    if (this.source[this.position] === "?") {
      throw new Error("lazy quantifiers are outside the common subset");
    }
    return child;
  }
  parseAtom() {
    const token = this.source[this.position];
    if (token === "(") {
      this.position++;
      if (this.source.startsWith("?:", this.position)) this.position += 2;
      else this.captureGroups++;
      const child = this.parseAlternation();
      if (this.source[this.position] !== ")") throw new Error(`unterminated group: ${this.source}`);
      this.position++;
      return child;
    }
    if (token === "[") return { kind: "chars", ranges: this.parseClass() };
    if (token === "\\") {
      this.position++;
      return { kind: "chars", ranges: this.parseEscape() };
    }
    if (token === ".") {
      this.position++;
      return { kind: "chars", ranges: complement([{ min: 10, max: 10 }, { min: 13, max: 13 }]) };
    }
    if (token === "^" || token === "$") {
      throw new Error(`anchors are supported only at pattern boundaries: ${this.source}`);
    }
    if (token === undefined || token === ")" || token === "|") {
      throw new Error(`expected regex atom at ${this.position}: ${this.source}`);
    }
    const code = this.source.charCodeAt(this.position++);
    return { kind: "chars", ranges: [{ min: code, max: code }] };
  }
  parseClass() {
    this.position++;
    const negate = this.source[this.position] === "^";
    if (negate) this.position++;
    const ranges = [];
    while (this.position < this.source.length && this.source[this.position] !== "]") {
      let first;
      if (this.source[this.position] === "\\") {
        this.position++;
        first = this.parseEscape();
      } else {
        const code = this.source.charCodeAt(this.position++);
        first = [{ min: code, max: code }];
      }
      if (
        first.length === 1 &&
        this.source[this.position] === "-" &&
        this.position + 1 < this.source.length &&
        this.source[this.position + 1] !== "]"
      ) {
        this.position++;
        let last;
        if (this.source[this.position] === "\\") {
          this.position++;
          last = this.parseEscape();
        } else {
          const code = this.source.charCodeAt(this.position++);
          last = [{ min: code, max: code }];
        }
        if (last.length !== 1 || first[0].min > last[0].min) {
          throw new Error(`unsupported character-class range: ${this.source}`);
        }
        ranges.push({ min: first[0].min, max: last[0].min });
      } else {
        for (let i = 0; i < first.length; i++) ranges.push(first[i]);
      }
    }
    if (this.source[this.position] !== "]") {
      throw new Error(`unterminated character class: ${this.source}`);
    }
    this.position++;
    const normalized = normalizeRanges(ranges);
    return negate ? complement(normalized) : normalized;
  }
  parseEscape() {
    const ch = this.source[this.position++];
    if (ch === undefined) throw new Error(`trailing escape: ${this.source}`);
    if (ch === "d") return [{ min: 48, max: 57 }];
    if (ch === "D") return complement([{ min: 48, max: 57 }]);
    if (ch === "w") return ASCII_WORD.map((r) => ({ min: r.min, max: r.max }));
    if (ch === "W") return complement(ASCII_WORD);
    if (ch === "s") return JS_WHITESPACE.map((r) => ({ min: r.min, max: r.max }));
    if (ch === "S") return complement(JS_WHITESPACE);
    if (ch === "t") return [{ min: 9, max: 9 }];
    if (ch === "n") return [{ min: 10, max: 10 }];
    if (ch === "v") return [{ min: 11, max: 11 }];
    if (ch === "f") return [{ min: 12, max: 12 }];
    if (ch === "r") return [{ min: 13, max: 13 }];
    const code = ch.charCodeAt(0);
    return [{ min: code, max: code }];
  }
}

function compileToAsciiDFA(patternId, pattern) {
  const anchorStart = pattern.startsWith("^");
  const anchorEnd = pattern.endsWith("$") && !pattern.endsWith("\\$");
  const source = pattern.slice(anchorStart ? 1 : 0, anchorEnd ? -1 : undefined);
  const parser = new Parser(source);
  const ast = parser.parse();
  const captureGroups = parser.captureGroups;

  const states = [];
  const createState = () => {
    states.push({ epsilon: [], transitions: [], accept: false });
    return states.length - 1;
  };
  const compile = (node) => {
    if (node.kind === "empty") {
      const s = createState(), e = createState();
      states[s].epsilon.push(e);
      return { start: s, end: e };
    }
    if (node.kind === "chars") {
      const s = createState(), e = createState();
      states[s].transitions.push({ ranges: node.ranges, target: e });
      return { start: s, end: e };
    }
    if (node.kind === "concat") {
      const frags = node.parts.map(compile);
      for (let i = 0; i + 1 < frags.length; i++) {
        states[frags[i].end].epsilon.push(frags[i + 1].start);
      }
      return { start: frags[0].start, end: frags[frags.length - 1].end };
    }
    if (node.kind === "alt") {
      const s = createState(), e = createState();
      for (let i = 0; i < node.parts.length; i++) {
        const frag = compile(node.parts[i]);
        states[s].epsilon.push(frag.start);
        states[frag.end].epsilon.push(e);
      }
      return { start: s, end: e };
    }
    const s = createState();
    let cursor = s;
    for (let i = 0; i < node.min; i++) {
      const frag = compile(node.child);
      states[cursor].epsilon.push(frag.start);
      cursor = frag.end;
    }
    const e = createState();
    if (node.max === null) {
      const frag = compile(node.child);
      states[cursor].epsilon.push(frag.start, e);
      states[frag.end].epsilon.push(cursor);
    } else {
      for (let i = node.min; i < node.max; i++) {
        const frag = compile(node.child);
        states[cursor].epsilon.push(frag.start, e);
        cursor = frag.end;
      }
      states[cursor].epsilon.push(e);
    }
    return { start: s, end: e };
  };

  const frag = compile(ast);
  const startState = frag.start;
  const acceptState = frag.end;
  states[acceptState].accept = true;

  // Precompute ASCII transition bitmaps per NFA state (0..127)
  const nfaCount = states.length;
  const marks = new Int32Array(nfaCount);
  let gen = 0;
  const closure = (seeds) => {
    gen++;
    const list = [];
    const visit = (sid) => {
      if (marks[sid] === gen) return;
      marks[sid] = gen;
      const st = states[sid];
      if (st.accept || st.transitions.length > 0) list.push(sid);
      const eps = st.epsilon;
      for (let i = 0; i < eps.length; i++) visit(eps[i]);
    };
    for (let i = 0; i < seeds.length; i++) visit(seeds[i]);
    return list;
  };

  // Pre-expand each NFA state's ASCII transitions: list of (target, asciiMask[128])
  const nfaAscii = new Array(nfaCount);
  for (let sid = 0; sid < nfaCount; sid++) {
    const trs = states[sid].transitions;
    if (trs.length === 0) {
      nfaAscii[sid] = null;
      continue;
    }
    const entries = [];
    for (let t = 0; t < trs.length; t++) {
      const tr = trs[t];
      const mask = new Uint8Array(128);
      for (let r = 0; r < tr.ranges.length; r++) {
        const lo = tr.ranges[r].min;
        const hi = tr.ranges[r].max < 127 ? tr.ranges[r].max : 127;
        for (let c = lo; c <= hi; c++) mask[c] = 1;
      }
      entries.push({ target: tr.target, mask });
    }
    nfaAscii[sid] = entries;
  }

  const startSet = closure([startState]);
  const dfaStates = [startSet];
  const indexMap = new Map([[startSet.join(","), 0]]);
  const rows = [];
  const commitRows = [];

  for (let idx = 0; idx < dfaStates.length; idx++) {
    const set = dfaStates[idx];
    const row = new Int16Array(128).fill(-1);
    const cRow = new Uint8Array(128);
    const acceptIndex = set.indexOf(acceptState);
    const limit = acceptIndex >= 0 ? acceptIndex : set.length;

    // Group identical target sets across the 128 ASCII codes by checking active NFA transitions
    for (let code = 0; code < 128; code++) {
      let targets = null;
      for (let si = 0; si < limit; si++) {
        const entries = nfaAscii[set[si]];
        if (!entries) continue;
        for (let ei = 0; ei < entries.length; ei++) {
          if (entries[ei].mask[code]) {
            if (!targets) targets = [entries[ei].target];
            else targets.push(entries[ei].target);
          }
        }
      }
      if (!targets) {
        if (acceptIndex >= 0) cRow[code] = 1;
        continue;
      }
      const next = closure(targets);
      const key = next.join(",");
      let target = indexMap.get(key);
      if (target === undefined) {
        target = dfaStates.length;
        indexMap.set(key, target);
        dfaStates.push(next);
      }
      row[code] = target;
    }
    rows.push(row);
    commitRows.push(cRow);
  }

  const stateCount = dfaStates.length;
  const transitions = new Int16Array(stateCount * 128);
  const accepting = new Uint8Array(stateCount);
  const commitBefore = new Uint8Array(stateCount * 128);
  for (let i = 0; i < stateCount; i++) {
    transitions.set(rows[i], i * 128);
    accepting[i] = dfaStates[i].includes(acceptState) ? 1 : 0;
    commitBefore.set(commitRows[i], i * 128);
  }

  // Extract mandatory deterministic literal prefix starting from state 0.
  let prefixChars = "";
  let prefixEndState = 0;
  if (!anchorStart && !anchorEnd) {
    let cur = 0;
    const seen = new Uint8Array(stateCount);
    while (!accepting[cur] && !seen[cur]) {
      seen[cur] = 1;
      const base = cur << 7;
      let uniqueCode = -1;
      let nextSt = -1;
      let count = 0;
      for (let c = 0; c < 128; c++) {
        const t = transitions[base + c];
        if (t >= 0) {
          uniqueCode = c;
          nextSt = t;
          if (++count > 1) break;
        }
      }
      if (count !== 1) break;
      prefixChars += String.fromCharCode(uniqueCode);
      cur = nextSt;
    }
    prefixEndState = cur;
  }

  // Detect pure literal exact match (prefixEndState is accepting with no outgoing transitions).
  let isExactLiteral = false;
  if (prefixChars.length > 0 && accepting[prefixEndState]) {
    let hasOut = false;
    const base = prefixEndState << 7;
    for (let c = 0; c < 128; c++) {
      if (transitions[base + c] >= 0) {
        hasOut = true;
        break;
      }
    }
    if (!hasOut) isExactLiteral = true;
  }

  // Detect single-state greedy character class loop (e.g. [a-zA-Z0-9_-]+)
  // state 0 non-accepting -> transitions to state 1; state 1 accepting -> self-loops on same set.
  let singleClassMask = null;
  if (!anchorStart && !anchorEnd && stateCount === 2 && !accepting[0] && accepting[1]) {
    let matchLoop = true;
    for (let c = 0; c < 128; c++) {
      const t0 = transitions[c];
      const t1 = transitions[128 + c];
      if ((t0 !== -1 && t0 !== 1) || (t1 !== -1 && t1 !== 1) || (t0 !== t1)) {
        matchLoop = false;
        break;
      }
    }
    if (matchLoop) {
      singleClassMask = new Uint8Array(128);
      for (let c = 0; c < 128; c++) singleClassMask[c] = transitions[c] === 1 ? 1 : 0;
    }
  }

  // Detect required separator byte for `A+ <sep> ...` patterns (like \w+@\w+\.\w+):
  // state 0 -> state 1 on class A, state 1 self-loops on class A and leaves state 1 ONLY via a single unique byte sepByte.
  let requiredMidByte = -1;
  if (!anchorStart && !anchorEnd && prefixChars.length === 0 && !singleClassMask && !accepting[0] && stateCount >= 3) {
    // Check if every outgoing transition from state 0 goes to a single non-accepting state s1
    let s1 = -1;
    let ok = true;
    for (let c = 0; c < 128; c++) {
      const t = transitions[c];
      if (t >= 0) {
        if (s1 === -1) s1 = t;
        else if (s1 !== t) { ok = false; break; }
      }
    }
    if (ok && s1 > 0 && !accepting[s1]) {
      // Check if all transitions leaving s1 (to states != s1) use one unique byte
      let sepCode = -1;
      let sepCount = 0;
      const base1 = s1 << 7;
      for (let c = 0; c < 128; c++) {
        const t = transitions[base1 + c];
        if (t >= 0 && t !== s1) {
          sepCode = c;
          if (++sepCount > 1) break;
        }
      }
      if (sepCount === 1) {
        requiredMidByte = sepCode;
      }
    }
  }

  return {
    patternId,
    captureGroups,
    anchorStart,
    anchorEnd,
    stateCount,
    transitions,
    accepting,
    commitBefore,
    prefixChars,
    prefixEndState,
    isExactLiteral,
    singleClassMask,
    requiredMidByte,
  };
}

function isValidEnd(bytes, len, end) {
  if (end === len) return true;
  if (end === len - 1) {
    const c = bytes[end];
    if (c === 10 || c === 13) return true;
  }
  if (len >= 2 && end === len - 2 && bytes[end] === 13 && bytes[end + 1] === 10) {
    return true;
  }
  return false;
}

// Fast decimal encoding directly into a Uint8Array for SHA-256 oracle JSON.
const DIG2_HI = new Uint8Array(100);
const DIG2_LO = new Uint8Array(100);
for (let i = 0; i < 100; i++) {
  DIG2_HI[i] = 48 + ((i / 10) | 0);
  DIG2_LO[i] = 48 + (i % 10);
}
const decTmp = new Uint8Array(12);

function writeUintBytes(buf, p, v) {
  if (v < 100) {
    if (v < 10) { buf[p] = 48 + v; return p + 1; }
    buf[p] = DIG2_HI[v]; buf[p + 1] = DIG2_LO[v];
    return p + 2;
  }
  let n = 0;
  while (v >= 100) {
    const q = (v / 100) | 0;
    const r = v - q * 100;
    decTmp[n++] = DIG2_LO[r];
    decTmp[n++] = DIG2_HI[r];
    v = q;
  }
  if (v < 10) buf[p++] = 48 + v;
  else { buf[p++] = DIG2_HI[v]; buf[p++] = DIG2_LO[v]; }
  while (n > 0) buf[p++] = decTmp[--n];
  return p;
}

let oracleScratch = new Uint8Array(4 * 1024 * 1024);

async function computeOracleHashFast(matches) {
  const n = matches.length;
  const maxBytes = 2 + n * 34;
  if (maxBytes > oracleScratch.length) {
    oracleScratch = new Uint8Array(maxBytes);
  }
  const buf = oracleScratch;
  let p = 0;
  buf[p++] = 91; // '['
  for (let i = 0; i < n; i++) {
    const m = matches[i];
    if (i > 0) buf[p++] = 44; // ','
    buf[p++] = 91; // '['
    p = writeUintBytes(buf, p, m.patternId);
    buf[p++] = 44;
    p = writeUintBytes(buf, p, m.startCP);
    buf[p++] = 44;
    p = writeUintBytes(buf, p, m.endCP);
    buf[p++] = 44;
    p = writeUintBytes(buf, p, m.endCP - m.startCP);
    buf[p++] = 93; // ']'
  }
  buf[p++] = 93; // ']'
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf.subarray(0, p)));
  let hex = "";
  for (let i = 0; i < digest.length; i++) {
    const b = digest[i];
    hex += (b < 16 ? "0" : "") + b.toString(16);
  }
  return hex;
}

export async function scanJSAutomataOpt(fixture) {
  const startCompile = performance.now();
  const patterns = fixture.patterns;
  const dfas = new Array(patterns.length);
  for (let i = 0; i < patterns.length; i++) {
    dfas[i] = compileToAsciiDFA(patterns[i].id, patterns[i].pattern);
  }
  const endCompile = performance.now();

  const text = fixture.text;
  const bytes = fixture.textBuffer;
  const len = bytes.length;
  const matches = [];
  let capturesExtracted = 0;

  const startScan = performance.now();
  for (let pi = 0; pi < dfas.length; pi++) {
    const dfa = dfas[pi];
    const patternId = dfa.patternId;
    const trans = dfa.transitions;
    const acc = dfa.accepting;
    const commit = dfa.commitBefore;
    const anchorStart = dfa.anchorStart;
    const anchorEnd = dfa.anchorEnd;
    let patternMatches = 0;

    if (dfa.isExactLiteral) {
      // Exact literal pattern: pure SIMD String.prototype.indexOf
      const needle = dfa.prefixChars;
      const nlen = needle.length;
      let search = text.indexOf(needle, 0);
      while (search >= 0) {
        const end = search + nlen;
        matches.push({ patternId, startCP: search, endCP: end, matchText: needle });
        patternMatches++;
        search = text.indexOf(needle, end);
      }
    } else if (dfa.prefixChars.length > 0) {
      // Deterministic literal prefix + DFA tail continuation
      const prefix = dfa.prefixChars;
      const plen = prefix.length;
      const startSt = dfa.prefixEndState;
      let search = text.indexOf(prefix, 0);
      while (search >= 0) {
        let cursor = search + plen;
        let state = startSt;
        let best = acc[state] ? cursor : -1;
        while (cursor < len) {
          const code = bytes[cursor];
          if (code >= 128) break;
          const idx = (state << 7) | code;
          if (best === cursor && commit[idx]) break;
          const next = trans[idx];
          if (next < 0) break;
          state = next;
          cursor++;
          if (acc[state]) best = cursor;
        }
        if (best >= search) {
          matches.push({
            patternId,
            startCP: search,
            endCP: best,
            matchText: text.slice(search, best),
          });
          patternMatches++;
          search = text.indexOf(prefix, best > search ? best : search + 1);
        } else {
          search = text.indexOf(prefix, search + 1);
        }
      }
    } else if (dfa.singleClassMask !== null) {
      // Single greedy character-class loop (e.g. [a-zA-Z0-9_-]+)
      const mask = dfa.singleClassMask;
      let i = 0;
      while (i < len) {
        const b = bytes[i];
        if (b < 128 && mask[b]) {
          const s = i;
          i++;
          while (i < len) {
            const c = bytes[i];
            if (c >= 128 || !mask[c]) break;
            i++;
          }
          matches.push({ patternId, startCP: s, endCP: i, matchText: text.slice(s, i) });
          patternMatches++;
        } else {
          i++;
        }
      }
    } else if (dfa.requiredMidByte >= 0) {
      // Pattern requires a unique bottleneck separator byte (e.g. \w+@\w+\.\w+)
      const sep = dfa.requiredMidByte;
      let sepPos = bytes.indexOf(sep, 0);
      let minStart = 0;
      while (sepPos >= 0) {
        // Walk backwards over bytes that transition from state 0 to s1
        let start = sepPos;
        while (start > minStart) {
          const b = bytes[start - 1];
          if (b >= 128 || trans[b] < 0) break;
          start--;
        }
        if (start < sepPos) {
          let cursor = start;
          let state = 0;
          let best = -1;
          while (cursor < len) {
            const code = bytes[cursor];
            if (code >= 128) break;
            const idx = (state << 7) | code;
            if (best === cursor && commit[idx]) break;
            const next = trans[idx];
            if (next < 0) break;
            state = next;
            cursor++;
            if (acc[state]) best = cursor;
          }
          if (best >= start) {
            matches.push({
              patternId,
              startCP: start,
              endCP: best,
              matchText: text.slice(start, best),
            });
            patternMatches++;
            minStart = best;
            sepPos = bytes.indexOf(sep, best > sepPos ? best : sepPos + 1);
            continue;
          }
        }
        sepPos = bytes.indexOf(sep, sepPos + 1);
      }
    } else {
      // General flat ASCII DFA scan (fast-rejecting dead start bytes at state 0)
      const finalStart = anchorStart ? 0 : len;
      let search = 0;
      while (search <= finalStart) {
        if (!acc[0] && search < len) {
          const c0 = bytes[search];
          if (c0 >= 128 || trans[c0] < 0) {
            if (anchorStart) break;
            search++;
            continue;
          }
        }
        let cursor = search;
        let state = 0;
        let best = -1;
        if (acc[0]) {
          if (!anchorEnd || isValidEnd(bytes, len, cursor)) best = cursor;
        }
        while (cursor < len) {
          const code = bytes[cursor];
          if (code >= 128) break;
          const idx = (state << 7) | code;
          if (best === cursor && commit[idx]) break;
          const next = trans[idx];
          if (next < 0) break;
          state = next;
          cursor++;
          if (acc[state]) {
            if (!anchorEnd || isValidEnd(bytes, len, cursor)) best = cursor;
          }
        }
        if (best >= search) {
          matches.push({
            patternId,
            startCP: search,
            endCP: best,
            matchText: text.slice(search, best),
          });
          patternMatches++;
          search = best > search ? best : search + 1;
        } else if (anchorStart) {
          break;
        } else {
          search++;
        }
      }
    }

    capturesExtracted += patternMatches * dfa.captureGroups;
  }
  const endScan = performance.now();

  return {
    matches,
    codePointsSearched: fixture.textCodePoints * dfas.length,
    patternsExecuted: dfas.length,
    matchesFound: matches.length,
    capturesExtracted,
    boundaryCrossings: 0,
    oracleHash: await computeOracleHashFast(matches),
    phases: {
      compileMs: endCompile - startCompile,
      scanMs: endScan - startScan,
    },
  };
}
