// Track B JavaScript optimization for dom.dependent-form-validation.v1:
// Replaces dynamic formState/errors objects + V8-deoptimizing `delete errors.*` +
// per-step regex email test + double parseInt() with scalar field state,
// zero-allocation ASCII rule validators, bitmask error tracking, and incremental
// per-rule dirty updates (runFormValidationOpt), plus a flat Uint8Array trace
// kernel (formValidateTraceOpt) mirroring the linear-memory Wasm kernels.
// Equivalence class: bit-identical (exact totalErrors=449, activeErrorCount=1,
// totalValidations=240, actionsProcessed=240, finalValid=false).

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmailStr(s) {
  const len = s.length;
  if (len === 0) return false;
  let at = -1;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c > 127) return EMAIL_RE.test(s);
    if (c === 32 || (c >= 9 && c <= 13)) return false;
    if (c === 64) {
      if (at >= 0) return false;
      at = i;
    }
  }
  if (at <= 0 || at >= len - 1) return false;
  for (let i = at + 2; i <= len - 2; i++) {
    if (s.charCodeAt(i) === 46) return true;
  }
  return false;
}

function isInvalidAgeStr(s) {
  const len = s.length;
  let i = 0;
  while (i < len) {
    const c = s.charCodeAt(i);
    if (c !== 32 && (c < 9 || c > 13)) break;
    i++;
  }
  let neg = false;
  if (i < len) {
    const c = s.charCodeAt(i);
    if (c === 45) {
      neg = true;
      i++;
    } else if (c === 43) {
      i++;
    }
  }
  let n = 0;
  let any = false;
  while (i < len) {
    const d = s.charCodeAt(i) - 48;
    if (d < 0 || d > 9) break;
    n = n * 10 + d;
    any = true;
    i++;
  }
  if (!any) return true; // NaN
  const val = neg ? -n : n;
  return val < 18;
}

// Drop-in Track B replacement for runFormValidationJS(actions).
export function runFormValidationOpt(actions) {
  let email = "";
  let password = "";
  let confirmPassword = "";
  let age = "";
  let agreeTerms = "";

  let errEmail = 0;
  let errPassword = 0;
  let errConfirm = 0;
  let errAge = 0;
  let errTerms = 0;
  let activeErrors = 0;
  let totalErrors = 0;

  const len = actions.length;
  for (let i = 0; i < len; i++) {
    const action = actions[i];
    const field = action.field;
    const val = action.value;

    if (field === "email") {
      email = val;
      const next = email.length > 0 && !isValidEmailStr(email) ? 1 : 0;
      activeErrors += next - errEmail;
      errEmail = next;
    } else if (field === "password") {
      password = val;
      const nextP = password.length > 0 && password.length < 8 ? 1 : 0;
      const nextC = confirmPassword.length > 0 && confirmPassword !== password ? 1 : 0;
      activeErrors += (nextP - errPassword) + (nextC - errConfirm);
      errPassword = nextP;
      errConfirm = nextC;
    } else if (field === "confirmPassword") {
      confirmPassword = val;
      const nextC = confirmPassword.length > 0 && confirmPassword !== password ? 1 : 0;
      activeErrors += nextC - errConfirm;
      errConfirm = nextC;
    } else if (field === "age") {
      age = val;
      const nextA = age.length > 0 && isInvalidAgeStr(age) ? 1 : 0;
      activeErrors += nextA - errAge;
      errAge = nextA;
    } else if (field === "agreeTerms") {
      agreeTerms = val;
      const nextT = agreeTerms.length > 0 && agreeTerms !== "true" ? 1 : 0;
      activeErrors += nextT - errTerms;
      errTerms = nextT;
    }

    totalErrors += activeErrors;
  }

  return {
    actionsProcessed: len,
    totalValidations: len,
    totalErrors,
    activeErrorCount: activeErrors,
    finalValid: activeErrors === 0,
  };
}

// Flat Uint8Array full-trace kernel mirroring form_validate_kernel.c and
// runFormValidationJS(generateFormActions()) with zero string/object allocations.
const FIELD_CAP = 32;
const FIELDS_BUF = new Uint8Array(10 * FIELD_CAP);
const FIELD_LENS = new Uint8Array(10);
const EMAIL_SUFFIX = new Uint8Array([64, 101, 120, 97, 109, 112, 108, 101, 46, 99, 111, 109]); // "@example.com"
const INV_2P32 = 1 / 4294967296;

function isValidEmailBytes(buf, base, len) {
  if (len === 0) return false;
  let at = -1;
  for (let i = 0; i < len; i++) {
    const c = buf[base + i];
    if (c === 32 || (c >= 9 && c <= 13)) return false;
    if (c === 64) {
      if (at >= 0) return false;
      at = i;
    }
  }
  if (at <= 0 || at >= len - 1) return false;
  for (let i = at + 2; i <= len - 2; i++) {
    if (buf[base + i] === 46) return true;
  }
  return false;
}

function bytesEqual(buf, aBase, aLen, bBase, bLen) {
  if (aLen !== bLen) return false;
  for (let i = 0; i < aLen; i++) {
    if (buf[aBase + i] !== buf[bBase + i]) return false;
  }
  return true;
}

function parseAgeBytes(buf, base, len) {
  let n = 0;
  let any = false;
  for (let i = 0; i < len; i++) {
    const d = buf[base + i] - 48;
    if (d < 0 || d > 9) break;
    n = n * 10 + d;
    any = true;
  }
  return any ? n : -1;
}

export function formValidateTraceOpt(out = null) {
  const fields = FIELDS_BUF;
  const lens = FIELD_LENS;
  lens.fill(0);

  let seed = 0x2468ace0 >>> 0;
  let totalErrors = 0;
  let errEmail = 0;
  let errPassword = 0;
  let errConfirm = 0;
  let errAge = 0;
  let errTerms = 0;
  let activeErrors = 0;

  for (let a = 0; a < 240; a++) {
    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;
    const field = Math.floor(seed * INV_2P32 * 10);

    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;
    const valLenAlpha = 3 + Math.floor(seed * INV_2P32 * 15);

    const base = field * FIELD_CAP;
    let vlen = 0;
    for (let j = 0; j < valLenAlpha; j++) {
      seed = (seed ^ (seed << 13)) >>> 0;
      seed = (seed ^ (seed >> 17)) >>> 0;
      seed = (seed ^ (seed << 5)) >>> 0;
      fields[base + vlen++] = 97 + Math.floor(seed * INV_2P32 * 26);
    }

    if (field === 0) {
      for (let j = 0; j < 12; j++) fields[base + vlen++] = EMAIL_SUFFIX[j];
    } else if (field === 3) {
      seed = (seed ^ (seed << 13)) >>> 0;
      seed = (seed ^ (seed >> 17)) >>> 0;
      seed = (seed ^ (seed << 5)) >>> 0;
      const age = 15 + Math.floor(seed * INV_2P32 * 50);
      if (age >= 10) {
        const tens = (age / 10) | 0;
        fields[base] = 48 + tens;
        fields[base + 1] = 48 + (age - tens * 10);
        vlen = 2;
      } else {
        fields[base] = 48 + age;
        vlen = 1;
      }
    } else if (field === 7) {
      seed = (seed ^ (seed << 13)) >>> 0;
      seed = (seed ^ (seed >> 17)) >>> 0;
      seed = (seed ^ (seed << 5)) >>> 0;
      if (seed * INV_2P32 > 0.5) {
        fields[base] = 116;
        fields[base + 1] = 114;
        fields[base + 2] = 117;
        fields[base + 3] = 101;
        vlen = 4;
      } else {
        fields[base] = 102;
        fields[base + 1] = 97;
        fields[base + 2] = 108;
        fields[base + 3] = 115;
        fields[base + 4] = 101;
        vlen = 5;
      }
    }

    // Consume action type PRNG step.
    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;

    lens[field] = vlen;

    if (field === 0) {
      const next = vlen > 0 && !isValidEmailBytes(fields, 0, vlen) ? 1 : 0;
      activeErrors += next - errEmail;
      errEmail = next;
    } else if (field === 1) {
      const nextP = vlen > 0 && vlen < 8 ? 1 : 0;
      const cLen = lens[2];
      const nextC = cLen > 0 && !bytesEqual(fields, 2 * FIELD_CAP, cLen, FIELD_CAP, vlen) ? 1 : 0;
      activeErrors += (nextP - errPassword) + (nextC - errConfirm);
      errPassword = nextP;
      errConfirm = nextC;
    } else if (field === 2) {
      const pLen = lens[1];
      const nextC = vlen > 0 && !bytesEqual(fields, 2 * FIELD_CAP, vlen, FIELD_CAP, pLen) ? 1 : 0;
      activeErrors += nextC - errConfirm;
      errConfirm = nextC;
    } else if (field === 3) {
      const aVal = vlen > 0 ? parseAgeBytes(fields, 3 * FIELD_CAP, vlen) : 18;
      const nextA = vlen > 0 && aVal < 18 ? 1 : 0;
      activeErrors += nextA - errAge;
      errAge = nextA;
    } else if (field === 7) {
      const isTrue = vlen === 4 &&
        fields[base] === 116 && fields[base + 1] === 114 &&
        fields[base + 2] === 117 && fields[base + 3] === 101;
      const nextT = vlen > 0 && !isTrue ? 1 : 0;
      activeErrors += nextT - errTerms;
      errTerms = nextT;
    }

    totalErrors += activeErrors;
  }

  if (out) {
    out[0] = totalErrors;
    out[1] = activeErrors;
    out[2] = 240;
  }

  return {
    actionsProcessed: 240,
    totalValidations: 240,
    totalErrors,
    activeErrorCount: activeErrors,
    finalValid: activeErrors === 0,
  };
}
