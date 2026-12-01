// pcap_decode.ts — AssemblyScript multilang kernel for network.pcap-decode.v1.
//
// Exact mirror of pcap_decode.c / benchmarks/base/network-pcap-decode/engine.js:
// parses a PCAP capture (Ethernet/IPv4/TCP/UDP), hashes flows into a 16-slot
// linear-probing table, reassembles TCP streams (HTTP detection) and validates
// UDP DNS packets with compression pointer checks, sorts active flows, and
// emits the 16-word header + 9-word-per-flow binary summary.
//
// Zero static data segments, zero heap allocations; fixed linear-memory layout
// comfortably fits inside 1 MiB (16 pages).

const MAX_INPUT: u32 = 262144;
const MAX_OUTPUT: u32 = 4096;
const MAX_FLOWS: u32 = 16;
const HEADER_WORDS: u32 = 16;
const FLOW_WORDS: u32 = 9;
const RESULT_MAGIC: u32 = 0x50434150;

// Flow struct layout (304 bytes per slot):
//   +0..+44: 12 u32 fields (used, protocol, src, dst, src_port, dst_port,
//            packets, payload_bytes, app_kind, app_messages, next_sequence,
//            reassembly_len)
//   +48..+303: reassembly[256]
const FLOW_STRIDE: usize = 304;
const F_USED: usize = 0;
const F_PROTOCOL: usize = 4;
const F_SRC: usize = 8;
const F_DST: usize = 12;
const F_SRC_PORT: usize = 16;
const F_DST_PORT: usize = 20;
const F_PACKETS: usize = 24;
const F_PAYLOAD_BYTES: usize = 28;
const F_APP_KIND: usize = 32;
const F_APP_MESSAGES: usize = 36;
const F_NEXT_SEQ: usize = 40;
const F_REASM_LEN: usize = 44;
const F_REASM_BUF: usize = 48;

const INPUT_OFF: usize = 1024; // 262,144 bytes -> ends 263,168
const OUTPUT_OFF: usize = 266240; // 4,096 bytes -> ends 270,336
const FLOWS_OFF: usize = 270336; // 16 * 304 = 4,864 bytes -> ends 275,200
const ORDERED_OFF: usize = 275200; // 16 * 4 = 64 bytes

let packet_records: u32 = 0;
let ethernet_headers: u32 = 0;
let ipv4_headers: u32 = 0;
let tcp_headers: u32 = 0;
let udp_headers: u32 = 0;
let dns_messages: u32 = 0;
let http_messages: u32 = 0;
let dns_pointers: u32 = 0;
let reassembly_appends: u32 = 0;
let malformed: u32 = 0;
let probes: u32 = 0;
let packet_bytes: u32 = 0;
let flow_count: u32 = 0;
let result_len: u32 = 0;

@inline
function flowPtr(slot: u32): usize {
  return FLOWS_OFF + (<usize>slot) * FLOW_STRIDE;
}

@inline
function be16(p: usize): u32 {
  return ((<u32>load<u8>(p)) << 8) | (<u32>load<u8>(p + 1));
}

@inline
function be32(p: usize): u32 {
  return ((<u32>load<u8>(p)) << 24) |
    ((<u32>load<u8>(p + 1)) << 16) |
    ((<u32>load<u8>(p + 2)) << 8) |
    (<u32>load<u8>(p + 3));
}

@inline
function le32(p: usize): u32 {
  return (<u32>load<u8>(p)) |
    ((<u32>load<u8>(p + 1)) << 8) |
    ((<u32>load<u8>(p + 2)) << 16) |
    ((<u32>load<u8>(p + 3)) << 24);
}

@inline
function keyHash(protocol: u32, src: u32, dst: u32, sp: u32, dp: u32): u32 {
  let h: u32 = 2166136261;
  h = (h ^ protocol) * 16777619;
  h = (h ^ src) * 16777619;
  h = (h ^ dst) * 16777619;
  h = (h ^ sp) * 16777619;
  h = (h ^ dp) * 16777619;
  return h;
}

@inline
function sameFlow(f: usize, protocol: u32, src: u32, dst: u32, sp: u32, dp: u32): bool {
  return load<u32>(f + F_PROTOCOL) == protocol &&
    load<u32>(f + F_SRC) == src &&
    load<u32>(f + F_DST) == dst &&
    load<u32>(f + F_SRC_PORT) == sp &&
    load<u32>(f + F_DST_PORT) == dp;
}

@inline
function startsGetOrHttp(p: usize, len: u32): bool {
  if (
    len >= 4 &&
    load<u8>(p) == 0x47 && // 'G'
    load<u8>(p + 1) == 0x45 && // 'E'
    load<u8>(p + 2) == 0x54 && // 'T'
    load<u8>(p + 3) == 0x20 // ' '
  ) {
    return true;
  }
  if (
    len >= 5 &&
    load<u8>(p) == 0x48 && // 'H'
    load<u8>(p + 1) == 0x54 && // 'T'
    load<u8>(p + 2) == 0x54 && // 'T'
    load<u8>(p + 3) == 0x50 && // 'P'
    load<u8>(p + 4) == 0x2f // '/'
  ) {
    return true;
  }
  return false;
}

function dnsValid(payload: usize, len: u32): bool {
  if (len < 12) return false;
  const qd: u32 = be16(payload + 4);
  const an: u32 = be16(payload + 6);
  if (qd != 1 || an > 1) return false;
  let o: u32 = 12;
  let labels: u32 = 0;
  while (true) {
    if (o >= len) return false;
    const n: u32 = <u32>load<u8>(payload + <usize>o);
    o++;
    if (n == 0) break;
    if ((n & 0xc0) != 0 || n > 63 || o + n > len) return false;
    o += n;
    labels++;
    if (labels > 16) return false;
  }
  if (o + 4 > len || be16(payload + <usize>o) != 1 || be16(payload + <usize>(o + 2)) != 1) {
    return false;
  }
  o += 4;
  if (an == 1) {
    if (o + 12 > len || (load<u8>(payload + <usize>o) & 0xc0) != 0xc0) return false;
    const pointerTarget: u32 = ((<u32>(load<u8>(payload + <usize>o) & 0x3f)) << 8) |
      (<u32>load<u8>(payload + <usize>(o + 1)));
    if (pointerTarget != 12) return false;
    o += 2;
    const rdlen: u32 = be16(payload + <usize>(o + 8));
    if (
      be16(payload + <usize>o) != 1 ||
      be16(payload + <usize>(o + 2)) != 1 ||
      rdlen != 4 ||
      o + 10 + rdlen != len
    ) {
      return false;
    }
    dns_pointers++;
    return true;
  }
  return o == len;
}

function flowLess(slotA: u32, slotB: u32): bool {
  const a: usize = flowPtr(slotA);
  const b: usize = flowPtr(slotB);
  const pa: u32 = load<u32>(a + F_PROTOCOL);
  const pb: u32 = load<u32>(b + F_PROTOCOL);
  if (pa != pb) return pa < pb;
  const sa: u32 = load<u32>(a + F_SRC);
  const sb: u32 = load<u32>(b + F_SRC);
  if (sa != sb) return sa < sb;
  const da: u32 = load<u32>(a + F_DST);
  const db: u32 = load<u32>(b + F_DST);
  if (da != db) return da < db;
  const spa: u32 = load<u32>(a + F_SRC_PORT);
  const spb: u32 = load<u32>(b + F_SRC_PORT);
  if (spa != spb) return spa < spb;
  return load<u32>(a + F_DST_PORT) < load<u32>(b + F_DST_PORT);
}

function clearAll(): void {
  const totalBytes: usize = (<usize>MAX_FLOWS) * FLOW_STRIDE;
  for (let i: usize = 0; i < totalBytes; i++) {
    store<u8>(FLOWS_OFF + i, 0);
  }
  packet_records = 0;
  ethernet_headers = 0;
  ipv4_headers = 0;
  tcp_headers = 0;
  udp_headers = 0;
  dns_messages = 0;
  http_messages = 0;
  dns_pointers = 0;
  reassembly_appends = 0;
  malformed = 0;
  probes = 0;
  packet_bytes = 0;
  flow_count = 0;
  result_len = 0;
}

export function input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function output_ptr(): u32 {
  return <u32>OUTPUT_OFF;
}

export function output_len(): u32 {
  return result_len;
}

export function run(length: u32): i32 {
  clearAll();
  if (length > MAX_INPUT) return -5;
  if (
    length < 24 ||
    le32(INPUT_OFF) != 0xa1b2c3d4 ||
    load<u8>(INPUT_OFF + 4) != 2 ||
    load<u8>(INPUT_OFF + 5) != 0 ||
    load<u8>(INPUT_OFF + 6) != 4 ||
    load<u8>(INPUT_OFF + 7) != 0 ||
    le32(INPUT_OFF + 20) != 1
  ) {
    return -1;
  }

  let offset: u32 = 24;
  let previousSeconds: u32 = 0;
  let previousMicros: u32 = 0;

  while (offset < length) {
    if (offset + 16 > length) return -2;
    const hdr: usize = INPUT_OFF + <usize>offset;
    const seconds: u32 = le32(hdr);
    const micros: u32 = le32(hdr + 4);
    if (
      micros >= 1000000 ||
      seconds < previousSeconds ||
      (seconds == previousSeconds && micros < previousMicros)
    ) {
      return -7;
    }
    previousSeconds = seconds;
    previousMicros = micros;
    const incl: u32 = le32(hdr + 8);
    const orig: u32 = le32(hdr + 12);
    offset += 16;
    if (incl != orig || offset + incl > length) return -3;
    const packet: usize = INPUT_OFF + <usize>offset;
    offset += incl;
    packet_records++;
    packet_bytes += incl;
    if (incl < 14) {
      malformed++;
      continue;
    }
    ethernet_headers++;
    if (be16(packet + 12) != 0x0800 || incl < 34) {
      malformed++;
      continue;
    }
    const ip: u32 = 14;
    const ipByte0: u32 = <u32>load<u8>(packet + <usize>ip);
    const ihl: u32 = (ipByte0 & 15) * 4;
    ipv4_headers++;
    const total: u32 = be16(packet + <usize>(ip + 2));
    if ((ipByte0 >>> 4) != 4 || ihl != 20 || total < ihl || ip + total > incl) {
      malformed++;
      continue;
    }
    if ((be16(packet + <usize>(ip + 6)) & 0x3fff) != 0) {
      malformed++;
      continue;
    }
    const protocol: u32 = <u32>load<u8>(packet + <usize>(ip + 9));
    const src: u32 = be32(packet + <usize>(ip + 12));
    const dst: u32 = be32(packet + <usize>(ip + 16));
    const transport: u32 = ip + ihl;
    let sp: u32 = 0;
    let dp: u32 = 0;
    let payloadOffset: u32 = 0;
    let sequence: u32 = 0;

    if (protocol == 6) {
      if (transport + 20 > ip + total) {
        malformed++;
        continue;
      }
      const tcpLen: u32 = ((<u32>load<u8>(packet + <usize>(transport + 12))) >>> 4) * 4;
      if (tcpLen != 20 || transport + tcpLen > ip + total) {
        malformed++;
        continue;
      }
      tcp_headers++;
      sp = be16(packet + <usize>transport);
      dp = be16(packet + <usize>(transport + 2));
      sequence = be32(packet + <usize>(transport + 4));
      payloadOffset = transport + tcpLen;
    } else if (protocol == 17) {
      if (transport + 8 > ip + total) {
        malformed++;
        continue;
      }
      const udpLen: u32 = be16(packet + <usize>(transport + 4));
      if (udpLen < 8 || transport + udpLen != ip + total) {
        malformed++;
        continue;
      }
      udp_headers++;
      sp = be16(packet + <usize>transport);
      dp = be16(packet + <usize>(transport + 2));
      payloadOffset = transport + 8;
    } else {
      malformed++;
      continue;
    }

    const payloadLen: u32 = ip + total - payloadOffset;
    const payload: usize = packet + <usize>payloadOffset;
    let slot: u32 = keyHash(protocol, src, dst, sp, dp) & (MAX_FLOWS - 1);
    let f: usize = 0;
    for (let attempt: u32 = 0; attempt < MAX_FLOWS; attempt++) {
      probes++;
      const cand: usize = flowPtr(slot);
      if (load<u32>(cand + F_USED) == 0) {
        f = cand;
        store<u32>(f + F_USED, 1);
        store<u32>(f + F_PROTOCOL, protocol);
        store<u32>(f + F_SRC, src);
        store<u32>(f + F_DST, dst);
        store<u32>(f + F_SRC_PORT, sp);
        store<u32>(f + F_DST_PORT, dp);
        store<u32>(f + F_NEXT_SEQ, sequence);
        flow_count++;
        break;
      }
      if (sameFlow(cand, protocol, src, dst, sp, dp)) {
        f = cand;
        break;
      }
      slot = (slot + 1) & (MAX_FLOWS - 1);
    }
    if (f == 0) return -8;

    const pkts: u32 = load<u32>(f + F_PACKETS) + 1;
    store<u32>(f + F_PACKETS, pkts);
    const pbytes: u32 = load<u32>(f + F_PAYLOAD_BYTES) + payloadLen;
    store<u32>(f + F_PAYLOAD_BYTES, pbytes);

    if (protocol == 6) {
      if (pkts > 1 && sequence != load<u32>(f + F_NEXT_SEQ)) {
        malformed++;
        store<u32>(f + F_PACKETS, pkts - 1);
        store<u32>(f + F_PAYLOAD_BYTES, pbytes - payloadLen);
        continue;
      }
      store<u32>(f + F_NEXT_SEQ, sequence + payloadLen);
      const rlen: u32 = load<u32>(f + F_REASM_LEN);
      if (rlen + payloadLen > 256) return -4;
      for (let i: u32 = 0; i < payloadLen; i++) {
        store<u8>(f + F_REASM_BUF + <usize>(rlen + i), load<u8>(payload + <usize>i));
      }
      store<u32>(f + F_REASM_LEN, rlen + payloadLen);
      reassembly_appends++;
    } else if ((sp == 53 || dp == 53) && dnsValid(payload, payloadLen)) {
      store<u32>(f + F_APP_KIND, 2);
      store<u32>(f + F_APP_MESSAGES, load<u32>(f + F_APP_MESSAGES) + 1);
      dns_messages++;
    } else {
      malformed++;
    }
  }

  let count: u32 = 0;
  for (let i: u32 = 0; i < MAX_FLOWS; i++) {
    const f: usize = flowPtr(i);
    if (load<u32>(f + F_USED) == 0) continue;
    if (load<u32>(f + F_PROTOCOL) == 6) {
      if (startsGetOrHttp(f + F_REASM_BUF, load<u32>(f + F_REASM_LEN))) {
        store<u32>(f + F_APP_KIND, 1);
        store<u32>(f + F_APP_MESSAGES, 1);
        http_messages++;
      } else {
        malformed++;
      }
    }
    store<u32>(ORDERED_OFF + (<usize>count) * 4, i);
    count++;
  }

  for (let i: u32 = 1; i < count; i++) {
    const value: u32 = load<u32>(ORDERED_OFF + (<usize>i) * 4);
    let j: u32 = i;
    while (j > 0 && flowLess(value, load<u32>(ORDERED_OFF + (<usize>(j - 1)) * 4))) {
      store<u32>(ORDERED_OFF + (<usize>j) * 4, load<u32>(ORDERED_OFF + (<usize>(j - 1)) * 4));
      j--;
    }
    store<u32>(ORDERED_OFF + (<usize>j) * 4, value);
  }

  result_len = (HEADER_WORDS + count * FLOW_WORDS) * 4;
  if (result_len > MAX_OUTPUT) return -6;

  store<u32>(OUTPUT_OFF + 0, RESULT_MAGIC);
  store<u32>(OUTPUT_OFF + 4, 1);
  store<u32>(OUTPUT_OFF + 8, packet_records);
  store<u32>(OUTPUT_OFF + 12, ethernet_headers);
  store<u32>(OUTPUT_OFF + 16, ipv4_headers);
  store<u32>(OUTPUT_OFF + 20, tcp_headers);
  store<u32>(OUTPUT_OFF + 24, udp_headers);
  store<u32>(OUTPUT_OFF + 28, dns_messages);
  store<u32>(OUTPUT_OFF + 32, http_messages);
  store<u32>(OUTPUT_OFF + 36, dns_pointers);
  store<u32>(OUTPUT_OFF + 40, reassembly_appends);
  store<u32>(OUTPUT_OFF + 44, malformed);
  store<u32>(OUTPUT_OFF + 48, count);
  store<u32>(OUTPUT_OFF + 52, probes);
  store<u32>(OUTPUT_OFF + 56, packet_bytes);
  store<u32>(OUTPUT_OFF + 60, HEADER_WORDS + count * FLOW_WORDS);

  for (let i: u32 = 0; i < count; i++) {
    const f: usize = flowPtr(load<u32>(ORDERED_OFF + (<usize>i) * 4));
    const r: usize = OUTPUT_OFF + (<usize>(HEADER_WORDS + i * FLOW_WORDS)) * 4;
    store<u32>(r + 0, load<u32>(f + F_PROTOCOL));
    store<u32>(r + 4, load<u32>(f + F_SRC));
    store<u32>(r + 8, load<u32>(f + F_DST));
    store<u32>(r + 12, load<u32>(f + F_SRC_PORT));
    store<u32>(r + 16, load<u32>(f + F_DST_PORT));
    store<u32>(r + 20, load<u32>(f + F_PACKETS));
    store<u32>(r + 24, load<u32>(f + F_PAYLOAD_BYTES));
    store<u32>(r + 28, load<u32>(f + F_APP_KIND));
    store<u32>(r + 32, load<u32>(f + F_APP_MESSAGES));
  }
  return 0;
}
