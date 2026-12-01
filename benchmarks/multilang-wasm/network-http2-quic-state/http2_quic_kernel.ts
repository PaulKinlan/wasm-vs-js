// AssemblyScript Track A kernel for network.http2-quic-state.v1.
// Bit-identical mirror of http2_quic_kernel.c using fixed linear-memory buffers.

const MAX_INPUT_BYTES: u32 = 65536;
const STATE_WORDS: u32 = 64;
const PENDING_CAP: u32 = 1024;

// Fixed linear-memory layout starting at 64 KiB (no heap allocations):
//   INPUT_OFF:   u8[65536] @ 65536..131072
//   RESULT_OFF:  u32[64]   @ 131072..131328
//   PENDING_OFF: u8[1024]  @ 131328..132352
// Total = 132,352 bytes -> 3 Wasm pages (196,608 bytes).
const INPUT_OFF: usize = 65536;
const RESULT_OFF: usize = 131072;
const PENDING_OFF: usize = 131328;

const SCHEMA: u32 = 0;
const RECORDS: u32 = 1;
const BYTES: u32 = 2;
const H2_FRAMES: u32 = 3;
const H2_SETTINGS: u32 = 4;
const H2_HEADERS: u32 = 5;
const H2_CONT: u32 = 6;
const H2_DATA: u32 = 7;
const H2_WINDOW_UPDATE: u32 = 8;
const H2_RST: u32 = 9;
const HPACK_STATIC: u32 = 10;
const HPACK_INSERTS: u32 = 11;
const HPACK_HITS: u32 = 12;
const HPACK_BYTES: u32 = 13;
const H2_OPEN: u32 = 14;
const H2_CLOSED: u32 = 15;
const H2_DATA_BYTES: u32 = 16;
const H2_WINDOW: u32 = 17;
const QUIC_FRAMES: u32 = 18;
const QUIC_STREAM: u32 = 19;
const QUIC_ACK: u32 = 20;
const QUIC_MAX_DATA: u32 = 21;
const QUIC_RESET: u32 = 22;
const QUIC_CLOSE: u32 = 23;
const QPACK_CAP: u32 = 24;
const QPACK_INSERTS: u32 = 25;
const QPACK_DUPS: u32 = 26;
const QPACK_BYTES: u32 = 27;
const QUIC_STREAM_BYTES: u32 = 28;
const QUIC_MAX_VALUE: u32 = 29;
const EVENTS: u32 = 30;
const ERRORS: u32 = 31;
const EVENT_BASE: u32 = 32;

// Shared cursor/value/pending registers (no heap allocations).
let gPos: u32 = 0;
let gVal: u32 = 0;
let gPendingLen: u32 = 0;

@inline function rGet(idx: u32): u32 {
  return load<u32>(RESULT_OFF + (<usize>idx << 2));
}

@inline function rSet(idx: u32, v: u32): void {
  store<u32>(RESULT_OFF + (<usize>idx << 2), v);
}

@inline function rAdd(idx: u32, v: u32): void {
  rSet(idx, rGet(idx) + v);
}

@inline function pushEvent(code: u32): void {
  const i: u32 = rGet(EVENTS);
  rSet(EVENTS, i + 1);
  if (i < 32) rSet(EVENT_BASE + i, code);
}

@inline function failCode(code: u32): void {
  rAdd(ERRORS, 1);
  pushEvent(0x8000 | code);
}

@inline function u24be(base: usize, p: u32): u32 {
  const a: usize = base + <usize>p;
  return (<u32>load<u8>(a) << 16) | (<u32>load<u8>(a + 1) << 8) | <u32>load<u8>(a + 2);
}

@inline function u32be(base: usize, p: u32): u32 {
  const a: usize = base + <usize>p;
  return (<u32>load<u8>(a) << 24) |
    (<u32>load<u8>(a + 1) << 16) |
    (<u32>load<u8>(a + 2) << 8) |
    <u32>load<u8>(a + 3);
}

function readPrefixed(base: usize, n: u32, prefix: u32): bool {
  let p: u32 = gPos;
  if (p >= n) return false;
  const mask: u32 = (1 << prefix) - 1;
  let val: u32 = <u32>load<u8>(base + <usize>p) & mask;
  p++;
  if (val < mask) {
    gPos = p;
    gVal = val;
    return true;
  }
  let shift: u32 = 0;
  while (p < n && shift <= 28) {
    const x: u32 = <u32>load<u8>(base + <usize>p);
    p++;
    val += (x & 127) << shift;
    if ((x & 128) == 0) {
      gPos = p;
      gVal = val;
      return true;
    }
    shift += 7;
  }
  gPos = p;
  return false;
}

function readQvar(base: usize, n: u32): bool {
  let p: u32 = gPos;
  if (p >= n) return false;
  const f: u32 = <u32>load<u8>(base + <usize>p);
  const count: u32 = 1 << (f >> 6);
  if (count > 4 || p + count > n) return false;
  let val: u32 = f & 63;
  p++;
  for (let i: u32 = 1; i < count; i++) {
    val = (val << 8) | <u32>load<u8>(base + <usize>p);
    p++;
  }
  gPos = p;
  gVal = val;
  return true;
}

function parseHpack(base: usize, n: u32): void {
  const savedPos: u32 = gPos;
  gPos = 0;
  while (gPos < n) {
    const first: u32 = <u32>load<u8>(base + <usize>gPos);
    if ((first & 128) != 0) {
      if (!readPrefixed(base, n, 7) || gVal == 0) {
        failCode(11);
        gPos = savedPos;
        return;
      }
      const idx: u32 = gVal;
      if (idx <= 61) rAdd(HPACK_STATIC, 1);
      else if (idx <= 61 + rGet(HPACK_INSERTS)) rAdd(HPACK_HITS, 1);
      else failCode(12);
      pushEvent(0x1100 | (idx & 255));
      continue;
    }
    if ((first & 64) != 0) {
      if (!readPrefixed(base, n, 6)) {
        failCode(13);
        gPos = savedPos;
        return;
      }
      const ni: u32 = gVal;
      let nl: u32 = 0;
      if (ni == 0) {
        if (!readPrefixed(base, n, 7)) {
          failCode(14);
          gPos = savedPos;
          return;
        }
        nl = gVal;
        if (gPos + nl > n) {
          failCode(15);
          gPos = savedPos;
          return;
        }
        gPos += nl;
      } else if (ni <= 61) {
        rAdd(HPACK_STATIC, 1);
      }
      if (!readPrefixed(base, n, 7)) {
        failCode(16);
        gPos = savedPos;
        return;
      }
      const vl: u32 = gVal;
      if (gPos + vl > n) {
        failCode(17);
        gPos = savedPos;
        return;
      }
      gPos += vl;
      rAdd(HPACK_INSERTS, 1);
      rAdd(HPACK_BYTES, nl + vl + 32);
      pushEvent(0x1200 | (rGet(HPACK_INSERTS) & 255));
      continue;
    }
    failCode(18);
    gPos = savedPos;
    return;
  }
  gPos = savedPos;
}

function parseH2(base: usize, n: u32): void {
  let p: u32 = 0;
  while (p < n) {
    if (p + 9 > n) {
      failCode(1);
      return;
    }
    const len: u32 = u24be(base, p);
    const type: u32 = <u32>load<u8>(base + <usize>(p + 3));
    const flags: u32 = <u32>load<u8>(base + <usize>(p + 4));
    const stream: u32 = u32be(base, p + 5) & 0x7fffffff;
    p += 9;
    if (p + len > n) {
      failCode(2);
      return;
    }
    const payload: usize = base + <usize>p;
    p += len;
    rAdd(H2_FRAMES, 1);
    if (type == 4) {
      if (stream != 0 || (len % 6) != 0) failCode(3);
      else rAdd(H2_SETTINGS, 1);
      pushEvent(0x0104);
    } else if (type == 1) {
      if (stream == 0) failCode(4);
      rAdd(H2_HEADERS, 1);
      rSet(H2_OPEN, stream);
      gPendingLen = 0;
      for (let i: u32 = 0; i < len && gPendingLen < PENDING_CAP; i++) {
        store<u8>(PENDING_OFF + <usize>gPendingLen, load<u8>(payload + <usize>i));
        gPendingLen++;
      }
      if ((flags & 4) != 0) {
        parseHpack(PENDING_OFF, gPendingLen);
        gPendingLen = 0;
      }
      pushEvent(0x0101);
    } else if (type == 9) {
      rAdd(H2_CONT, 1);
      if (gPendingLen == 0 || stream != rGet(H2_OPEN)) failCode(5);
      for (let i: u32 = 0; i < len && gPendingLen < PENDING_CAP; i++) {
        store<u8>(PENDING_OFF + <usize>gPendingLen, load<u8>(payload + <usize>i));
        gPendingLen++;
      }
      if ((flags & 4) != 0) {
        parseHpack(PENDING_OFF, gPendingLen);
        gPendingLen = 0;
      }
      pushEvent(0x0109);
    } else if (type == 0) {
      rAdd(H2_DATA, 1);
      rAdd(H2_DATA_BYTES, len);
      if ((flags & 1) != 0) rSet(H2_CLOSED, stream);
      pushEvent(0x0100);
    } else if (type == 8) {
      rAdd(H2_WINDOW_UPDATE, 1);
      if (len != 4) failCode(6);
      else rAdd(H2_WINDOW, u32be(payload, 0) & 0x7fffffff);
      pushEvent(0x0108);
    } else if (type == 3) {
      rAdd(H2_RST, 1);
      if (len != 4 || stream == 0) failCode(7);
      else rSet(H2_CLOSED, stream);
      pushEvent(0x0103);
    } else {
      failCode(8);
    }
  }
}

function parseQpack(base: usize, n: u32): void {
  const savedPos: u32 = gPos;
  gPos = 0;
  while (gPos < n) {
    const first: u32 = <u32>load<u8>(base + <usize>gPos);
    if ((first & 0xe0) == 0x20) {
      if (!readPrefixed(base, n, 5)) {
        failCode(31);
        gPos = savedPos;
        return;
      }
      rSet(QPACK_CAP, gVal);
      pushEvent(0x2201);
    } else if ((first & 0xc0) == 0x40) {
      if (!readPrefixed(base, n, 5)) {
        failCode(32);
        gPos = savedPos;
        return;
      }
      const nl: u32 = gVal;
      if (gPos + nl > n) {
        failCode(33);
        gPos = savedPos;
        return;
      }
      gPos += nl;
      if (!readPrefixed(base, n, 7)) {
        failCode(34);
        gPos = savedPos;
        return;
      }
      const vl: u32 = gVal;
      if (gPos + vl > n) {
        failCode(35);
        gPos = savedPos;
        return;
      }
      gPos += vl;
      rAdd(QPACK_INSERTS, 1);
      rAdd(QPACK_BYTES, nl + vl + 32);
      pushEvent(0x2202);
    } else if ((first & 0xe0) == 0) {
      if (!readPrefixed(base, n, 5)) {
        failCode(36);
        gPos = savedPos;
        return;
      }
      const d: u32 = gVal;
      if (d >= rGet(QPACK_INSERTS)) {
        failCode(37);
      } else {
        rAdd(QPACK_DUPS, 1);
        rSet(QPACK_BYTES, rGet(QPACK_BYTES) * 2);
      }
      pushEvent(0x2203);
    } else {
      failCode(38);
      gPos = savedPos;
      return;
    }
  }
  gPos = savedPos;
}

function parseQuic(base: usize, n: u32): void {
  gPos = 0;
  while (gPos < n) {
    if (!readQvar(base, n)) {
      failCode(20);
      return;
    }
    const type: u32 = gVal;
    rAdd(QUIC_FRAMES, 1);
    if ((type & 0xf8) == 8) {
      if (!readQvar(base, n)) {
        failCode(21);
        return;
      }
      const stream: u32 = gVal;
      if ((type & 4) != 0) {
        if (!readQvar(base, n)) {
          failCode(22);
          return;
        }
      }
      let len: u32 = n - gPos;
      if ((type & 2) != 0) {
        if (!readQvar(base, n)) {
          failCode(23);
          return;
        }
        len = gVal;
      }
      if (gPos + len > n) {
        failCode(24);
        return;
      }
      const data: usize = base + <usize>gPos;
      gPos += len;
      rAdd(QUIC_STREAM, 1);
      rAdd(QUIC_STREAM_BYTES, len);
      if (stream == 2) parseQpack(data, len);
      pushEvent(0x0208 | (type & 7));
    } else if (type == 2) {
      for (let i: u32 = 0; i < 4; i++) {
        if (!readQvar(base, n)) {
          failCode(25);
          return;
        }
      }
      rAdd(QUIC_ACK, 1);
      pushEvent(0x0202);
    } else if (type == 0x10) {
      if (!readQvar(base, n)) {
        failCode(26);
        return;
      }
      rAdd(QUIC_MAX_DATA, 1);
      rSet(QUIC_MAX_VALUE, gVal);
      pushEvent(0x0210);
    } else if (type == 4) {
      for (let i: u32 = 0; i < 3; i++) {
        if (!readQvar(base, n)) {
          failCode(27);
          return;
        }
      }
      rAdd(QUIC_RESET, 1);
      pushEvent(0x0204);
    } else if (type == 0x1c) {
      for (let i: u32 = 0; i < 2; i++) {
        if (!readQvar(base, n)) {
          failCode(28);
          return;
        }
      }
      if (!readQvar(base, n)) {
        failCode(29);
        return;
      }
      const rlen: u32 = gVal;
      if (gPos + rlen > n) {
        failCode(30);
        return;
      }
      gPos += rlen;
      rAdd(QUIC_CLOSE, 1);
      pushEvent(0x021c);
    } else {
      failCode(39);
      return;
    }
  }
}

export function get_input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function get_result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

export function http2_quic_state(input_len: u32): u32 {
  const n: u32 = input_len > MAX_INPUT_BYTES ? MAX_INPUT_BYTES : input_len;
  for (let i: u32 = 0; i < STATE_WORDS; i++) rSet(i, 0);
  rSet(SCHEMA, 1);
  rSet(BYTES, n);
  gPendingLen = 0;

  let p: u32 = 0;
  while (p < n) {
    if (p + 3 > n) {
      failCode(40);
      break;
    }
    const proto: u32 = <u32>load<u8>(INPUT_OFF + <usize>p);
    const len: u32 = <u32>load<u8>(INPUT_OFF + <usize>(p + 1)) |
      (<u32>load<u8>(INPUT_OFF + <usize>(p + 2)) << 8);
    p += 3;
    if (p + len > n) {
      failCode(41);
      break;
    }
    rAdd(RECORDS, 1);
    if (proto == 1) {
      parseH2(INPUT_OFF + <usize>p, len);
    } else if (proto == 2) {
      parseQuic(INPUT_OFF + <usize>p, len);
    } else {
      failCode(42);
    }
    p += len;
  }
  if (gPendingLen != 0) failCode(43);
  return rGet(ERRORS);
}
