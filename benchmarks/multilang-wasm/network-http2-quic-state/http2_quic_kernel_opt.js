// Track B optimized JavaScript kernel for network.http2-quic-state.v1.
//
// Zero-allocation byte-cursor implementation matching runProtocolTrace() in
// benchmarks/v1/network-http2-quic-state/engine.js bit-for-bit across all 64
// u32 state/event words. Eliminates per-varint [value, nextPos] tuple
// allocations, per-record/frame Uint8Array.subarray() views, pending Array
// spreads, and Uint8Array.from(pending) copies.

const STATE_WORDS = 64;
const PENDING_CAP = 1024;

const _pending = new Uint8Array(PENDING_CAP);
let _gPos = 0;
let _gVal = 0;
let _gPn = 0;

function pushEvent(o, code) {
  const i = o[30]++;
  if (i < 32) o[32 + i] = code;
}

function fail(o, code) {
  o[31]++;
  pushEvent(o, 0x8000 | code);
}

function readPrefixed(b, end, prefix) {
  let p = _gPos;
  if (p >= end) return false;
  const mask = (1 << prefix) - 1;
  let val = b[p++] & mask;
  if (val < mask) {
    _gPos = p;
    _gVal = val;
    return true;
  }
  let shift = 0;
  while (p < end && shift <= 28) {
    const x = b[p++];
    val = (val + ((x & 127) << shift)) >>> 0;
    if ((x & 128) === 0) {
      _gPos = p;
      _gVal = val;
      return true;
    }
    shift += 7;
  }
  _gPos = p;
  return false;
}

function readQvar(b, end) {
  let p = _gPos;
  if (p >= end) return false;
  const f = b[p];
  const tag = f >> 6;
  if (tag === 0) {
    _gPos = p + 1;
    _gVal = f;
    return true;
  }
  if (tag === 1) {
    if (p + 2 > end) return false;
    _gPos = p + 2;
    _gVal = ((f & 63) << 8) | b[p + 1];
    return true;
  }
  if (tag === 2) {
    if (p + 4 > end) return false;
    _gPos = p + 4;
    _gVal = (((f & 63) << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
    return true;
  }
  return false;
}

function parseHpack(b, end, o) {
  const saved = _gPos;
  _gPos = 0;
  while (_gPos < end) {
    const first = b[_gPos];
    if (first & 128) {
      if (!readPrefixed(b, end, 7) || _gVal === 0) {
        fail(o, 11);
        _gPos = saved;
        return;
      }
      const idx = _gVal;
      if (idx <= 61) o[10]++;
      else if (idx <= 61 + o[11]) o[12]++;
      else fail(o, 12);
      pushEvent(o, 0x1100 | (idx & 255));
      continue;
    }
    if (first & 64) {
      if (!readPrefixed(b, end, 6)) {
        fail(o, 13);
        _gPos = saved;
        return;
      }
      const ni = _gVal;
      let nl = 0;
      if (ni === 0) {
        if (!readPrefixed(b, end, 7)) {
          fail(o, 14);
          _gPos = saved;
          return;
        }
        nl = _gVal;
        if (_gPos + nl > end) {
          fail(o, 15);
          _gPos = saved;
          return;
        }
        _gPos += nl;
      } else if (ni <= 61) {
        o[10]++;
      }
      if (!readPrefixed(b, end, 7)) {
        fail(o, 16);
        _gPos = saved;
        return;
      }
      const vl = _gVal;
      if (_gPos + vl > end) {
        fail(o, 17);
        _gPos = saved;
        return;
      }
      _gPos += vl;
      o[11]++;
      o[13] += nl + vl + 32;
      pushEvent(o, 0x1200 | (o[11] & 255));
      continue;
    }
    fail(o, 18);
    _gPos = saved;
    return;
  }
  _gPos = saved;
}

function parseH2(b, start, end, o) {
  let p = start;
  while (p < end) {
    if (p + 9 > end) return fail(o, 1);
    const len = (b[p] << 16) | (b[p + 1] << 8) | b[p + 2];
    const type = b[p + 3];
    const flags = b[p + 4];
    const stream = ((b[p + 5] << 24) | (b[p + 6] << 16) | (b[p + 7] << 8) | b[p + 8]) & 0x7fffffff;
    p += 9;
    if (p + len > end) return fail(o, 2);
    const payloadOff = p;
    p += len;
    o[3]++;
    if (type === 4) {
      if (stream !== 0 || len % 6 !== 0) fail(o, 3);
      else o[4]++;
      pushEvent(o, 0x0104);
    } else if (type === 1) {
      if (stream === 0) fail(o, 4);
      o[5]++;
      o[14] = stream;
      _gPn = 0;
      const take = len < PENDING_CAP ? len : PENDING_CAP;
      for (let i = 0; i < take; i++) _pending[i] = b[payloadOff + i];
      _gPn = take;
      if (flags & 4) {
        parseHpack(_pending, _gPn, o);
        _gPn = 0;
      }
      pushEvent(o, 0x0101);
    } else if (type === 9) {
      o[6]++;
      if (_gPn === 0 || stream !== o[14]) fail(o, 5);
      let pn = _gPn;
      const room = PENDING_CAP - pn;
      const take = len < room ? len : room;
      for (let i = 0; i < take; i++) _pending[pn + i] = b[payloadOff + i];
      _gPn = pn + take;
      if (flags & 4) {
        parseHpack(_pending, _gPn, o);
        _gPn = 0;
      }
      pushEvent(o, 0x0109);
    } else if (type === 0) {
      o[7]++;
      o[16] += len;
      if (flags & 1) o[15] = stream;
      pushEvent(o, 0x0100);
    } else if (type === 8) {
      o[8]++;
      if (len !== 4) fail(o, 6);
      else {
        o[17] +=
          ((b[payloadOff] << 24) |
            (b[payloadOff + 1] << 16) |
            (b[payloadOff + 2] << 8) |
            b[payloadOff + 3]) &
          0x7fffffff;
      }
      pushEvent(o, 0x0108);
    } else if (type === 3) {
      o[9]++;
      if (len !== 4 || stream === 0) fail(o, 7);
      else o[15] = stream;
      pushEvent(o, 0x0103);
    } else {
      fail(o, 8);
    }
  }
}

function parseQpack(b, start, end, o) {
  const saved = _gPos;
  _gPos = start;
  while (_gPos < end) {
    const first = b[_gPos];
    if ((first & 0xe0) === 0x20) {
      if (!readPrefixed(b, end, 5)) {
        fail(o, 31);
        _gPos = saved;
        return;
      }
      o[24] = _gVal;
      pushEvent(o, 0x2201);
    } else if ((first & 0xc0) === 0x40) {
      if (!readPrefixed(b, end, 5)) {
        fail(o, 32);
        _gPos = saved;
        return;
      }
      const nl = _gVal;
      if (_gPos + nl > end) {
        fail(o, 33);
        _gPos = saved;
        return;
      }
      _gPos += nl;
      if (!readPrefixed(b, end, 7)) {
        fail(o, 34);
        _gPos = saved;
        return;
      }
      const vl = _gVal;
      if (_gPos + vl > end) {
        fail(o, 35);
        _gPos = saved;
        return;
      }
      _gPos += vl;
      o[25]++;
      o[27] += nl + vl + 32;
      pushEvent(o, 0x2202);
    } else if ((first & 0xe0) === 0) {
      if (!readPrefixed(b, end, 5)) {
        fail(o, 36);
        _gPos = saved;
        return;
      }
      const d = _gVal;
      if (d >= o[25]) fail(o, 37);
      else {
        o[26]++;
        o[27] = (o[27] << 1) >>> 0;
      }
      pushEvent(o, 0x2203);
    } else {
      fail(o, 38);
      _gPos = saved;
      return;
    }
  }
  _gPos = saved;
}

function parseQuic(b, start, end, o) {
  _gPos = start;
  while (_gPos < end) {
    if (!readQvar(b, end)) return fail(o, 20);
    const type = _gVal;
    o[18]++;
    if ((type & 0xf8) === 8) {
      if (!readQvar(b, end)) return fail(o, 21);
      const stream = _gVal;
      if (type & 4) {
        if (!readQvar(b, end)) return fail(o, 22);
      }
      let len = end - _gPos;
      if (type & 2) {
        if (!readQvar(b, end)) return fail(o, 23);
        len = _gVal;
      }
      if (_gPos + len > end) return fail(o, 24);
      const dataOff = _gPos;
      _gPos += len;
      o[19]++;
      o[28] += len;
      if (stream === 2) parseQpack(b, dataOff, dataOff + len, o);
      pushEvent(o, 0x0208 | (type & 7));
    } else if (type === 2) {
      if (!readQvar(b, end) || !readQvar(b, end) || !readQvar(b, end) || !readQvar(b, end)) {
        return fail(o, 25);
      }
      o[20]++;
      pushEvent(o, 0x0202);
    } else if (type === 0x10) {
      if (!readQvar(b, end)) return fail(o, 26);
      o[21]++;
      o[29] = _gVal;
      pushEvent(o, 0x0210);
    } else if (type === 4) {
      if (!readQvar(b, end) || !readQvar(b, end) || !readQvar(b, end)) return fail(o, 27);
      o[22]++;
      pushEvent(o, 0x0204);
    } else if (type === 0x1c) {
      if (!readQvar(b, end) || !readQvar(b, end)) return fail(o, 28);
      if (!readQvar(b, end)) return fail(o, 29);
      const rlen = _gVal;
      if (_gPos + rlen > end) return fail(o, 30);
      _gPos += rlen;
      o[23]++;
      pushEvent(o, 0x021c);
    } else {
      return fail(o, 39);
    }
  }
}

export function runHttp2QuicOpt(bytes, out = new Uint32Array(STATE_WORDS)) {
  out.fill(0);
  const n = bytes.length;
  out[0] = 1;
  out[2] = n;
  _gPn = 0;
  let p = 0;
  while (p < n) {
    if (p + 3 > n) {
      fail(out, 40);
      break;
    }
    const proto = bytes[p];
    const len = bytes[p + 1] | (bytes[p + 2] << 8);
    p += 3;
    if (p + len > n) {
      fail(out, 41);
      break;
    }
    out[1]++;
    if (proto === 1) parseH2(bytes, p, p + len, out);
    else if (proto === 2) parseQuic(bytes, p, p + len, out);
    else fail(out, 42);
    p += len;
  }
  if (_gPn !== 0) fail(out, 43);
  return out;
}
