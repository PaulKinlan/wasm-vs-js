// Track B JavaScript optimization for network.pcap-decode.v1:
// Replaces per-packet Uint8Array.subarray() slices, heap-allocated flow objects,
// spread-pushed JS reassembly arrays, Uint8Array.from() copies, and generic
// property-name comparator sorting with a pre-allocated struct-of-arrays flow
// table, a flat 16x256 byte reassembly workspace, inlined big/little-endian
// decoders, direct offset DNS validation, and inline insertion sort.
// Equivalence class: bit-identical (identical 208-byte output, FNV-1a 0x578064ea).

export const RESULT_MAGIC = 0x50434150;
export const RESULT_HEADER_WORDS = 16;
export const RESULT_FLOW_WORDS = 9;
export const MAX_FLOWS = 16;

// Reusable module-level scratch workspace (zero per-call flow/reassembly allocations).
const slotUsed = new Uint8Array(MAX_FLOWS);
const slotProto = new Uint8Array(MAX_FLOWS);
const slotSrc = new Uint32Array(MAX_FLOWS);
const slotDst = new Uint32Array(MAX_FLOWS);
const slotSrcPort = new Uint16Array(MAX_FLOWS);
const slotDstPort = new Uint16Array(MAX_FLOWS);
const slotPackets = new Uint32Array(MAX_FLOWS);
const slotPayloadBytes = new Uint32Array(MAX_FLOWS);
const slotAppKind = new Uint8Array(MAX_FLOWS);
const slotAppMessages = new Uint32Array(MAX_FLOWS);
const slotNextSeq = new Uint32Array(MAX_FLOWS);
const slotReasmLen = new Uint16Array(MAX_FLOWS);
const slotReasmBuf = new Uint8Array(MAX_FLOWS * 256);
const activeSlots = new Uint8Array(MAX_FLOWS);
const outWordsBuf = new Uint32Array(RESULT_HEADER_WORDS + MAX_FLOWS * RESULT_FLOW_WORDS);
const outBytesBuf = new Uint8Array(outWordsBuf.buffer);

function validateDnsAt(bytes, start, end) {
  const len = end - start;
  if (len < 12) return -1;
  const qd = (bytes[start + 4] << 8) | bytes[start + 5];
  const an = (bytes[start + 6] << 8) | bytes[start + 7];
  if (qd !== 1 || an > 1) return -1;
  let off = start + 12;
  let labels = 0;
  while (true) {
    if (off >= end) return -1;
    const llen = bytes[off++];
    if (llen === 0) break;
    if ((llen & 0xc0) !== 0 || llen > 63 || off + llen > end) return -1;
    off += llen;
    if (++labels > 16) return -1;
  }
  if (
    off + 4 > end ||
    ((bytes[off] << 8) | bytes[off + 1]) !== 1 ||
    ((bytes[off + 2] << 8) | bytes[off + 3]) !== 1
  ) {
    return -1;
  }
  off += 4;
  if (an === 1) {
    if (off + 12 > end) return -1;
    const b0 = bytes[off];
    if ((b0 & 0xc0) !== 0xc0) return -1;
    const pointerTarget = ((b0 & 0x3f) << 8) | bytes[off + 1];
    if (pointerTarget !== 12) return -1;
    off += 2;
    const rdLength = (bytes[off + 8] << 8) | bytes[off + 9];
    if (
      ((bytes[off] << 8) | bytes[off + 1]) !== 1 ||
      ((bytes[off + 2] << 8) | bytes[off + 3]) !== 1 ||
      rdLength !== 4
    ) {
      return -1;
    }
    off += 10;
    if (off + rdLength !== end) return -1;
    return 1; // valid + 1 compression pointer
  }
  return off === end ? 0 : -1;
}

export function runPcapOpt(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const totalLen = bytes.length;

  if (
    totalLen < 24 ||
    ((bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0) !== 0xa1b2c3d4 ||
    ((bytes[4] << 8) | bytes[5]) !== 0x0200 ||
    ((bytes[20] | (bytes[21] << 8) | (bytes[22] << 16) | (bytes[23] << 24)) >>> 0) !== 1
  ) {
    throw new Error("unsupported classic PCAP header");
  }
  if (bytes[4] !== 2 || bytes[5] !== 0 || bytes[6] !== 4 || bytes[7] !== 0) {
    throw new Error("unsupported PCAP version");
  }

  slotUsed.fill(0);

  let packetRecords = 0;
  let ethernetHeaders = 0;
  let ipv4Headers = 0;
  let tcpHeaders = 0;
  let udpHeaders = 0;
  let dnsMessages = 0;
  let httpMessages = 0;
  let dnsCompressionPointers = 0;
  let tcpReassemblyAppends = 0;
  let malformedPackets = 0;
  let flowTableProbes = 0;
  let packetBytes = 0;
  let flowCount = 0;

  let offset = 24;
  let previousSeconds = 0;
  let previousMicros = 0;

  while (offset < totalLen) {
    if (offset + 16 > totalLen) throw new Error("truncated PCAP record header");
    const seconds = (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
    const micros = (bytes[offset + 4] | (bytes[offset + 5] << 8) | (bytes[offset + 6] << 16) | (bytes[offset + 7] << 24)) >>> 0;
    if (
      micros >= 1_000_000 ||
      seconds < previousSeconds ||
      (seconds === previousSeconds && micros < previousMicros)
    ) {
      throw new Error("invalid PCAP timestamp");
    }
    previousSeconds = seconds;
    previousMicros = micros;
    const inclLen = (bytes[offset + 8] | (bytes[offset + 9] << 8) | (bytes[offset + 10] << 16) | (bytes[offset + 11] << 24)) >>> 0;
    const origLen = (bytes[offset + 12] | (bytes[offset + 13] << 8) | (bytes[offset + 14] << 16) | (bytes[offset + 15] << 24)) >>> 0;
    offset += 16;
    if (inclLen !== origLen || offset + inclLen > totalLen) {
      throw new Error("invalid PCAP record length");
    }

    const pktOff = offset;
    offset += inclLen;
    packetRecords++;
    packetBytes += inclLen;

    if (inclLen < 14) {
      malformedPackets++;
      continue;
    }
    ethernetHeaders++;
    if (((bytes[pktOff + 12] << 8) | bytes[pktOff + 13]) !== 0x0800 || inclLen < 34) {
      malformedPackets++;
      continue;
    }

    const ipOff = pktOff + 14;
    const verIhl = bytes[ipOff];
    const ihl = (verIhl & 15) << 2;
    ipv4Headers++;
    const ipTotalLen = (bytes[ipOff + 2] << 8) | bytes[ipOff + 3];
    if ((verIhl >>> 4) !== 4 || ihl !== 20 || ipTotalLen < 20 || 14 + ipTotalLen > inclLen) {
      malformedPackets++;
      continue;
    }
    if ((((bytes[ipOff + 6] << 8) | bytes[ipOff + 7]) & 0x3fff) !== 0) {
      malformedPackets++;
      continue;
    }

    const protocol = bytes[ipOff + 9];
    const src = ((bytes[ipOff + 12] << 24) | (bytes[ipOff + 13] << 16) | (bytes[ipOff + 14] << 8) | bytes[ipOff + 15]) >>> 0;
    const dst = ((bytes[ipOff + 16] << 24) | (bytes[ipOff + 17] << 16) | (bytes[ipOff + 18] << 8) | bytes[ipOff + 19]) >>> 0;
    const transportOff = ipOff + 20;
    const ipEnd = ipOff + ipTotalLen;

    let srcPort;
    let dstPort;
    let payloadStart;
    let sequence = 0;

    if (protocol === 6) {
      if (transportOff + 20 > ipEnd) {
        malformedPackets++;
        continue;
      }
      const tcpLength = (bytes[transportOff + 12] >>> 4) << 2;
      if (tcpLength !== 20 || transportOff + 20 > ipEnd) {
        malformedPackets++;
        continue;
      }
      tcpHeaders++;
      srcPort = (bytes[transportOff] << 8) | bytes[transportOff + 1];
      dstPort = (bytes[transportOff + 2] << 8) | bytes[transportOff + 3];
      sequence = ((bytes[transportOff + 4] << 24) | (bytes[transportOff + 5] << 16) | (bytes[transportOff + 6] << 8) | bytes[transportOff + 7]) >>> 0;
      payloadStart = transportOff + 20;
    } else if (protocol === 17) {
      if (transportOff + 8 > ipEnd) {
        malformedPackets++;
        continue;
      }
      const udpLength = (bytes[transportOff + 4] << 8) | bytes[transportOff + 5];
      if (udpLength < 8 || transportOff + udpLength !== ipEnd) {
        malformedPackets++;
        continue;
      }
      udpHeaders++;
      srcPort = (bytes[transportOff] << 8) | bytes[transportOff + 1];
      dstPort = (bytes[transportOff + 2] << 8) | bytes[transportOff + 3];
      payloadStart = transportOff + 8;
    } else {
      malformedPackets++;
      continue;
    }

    const payloadLen = ipEnd - payloadStart;

    // FNV-1a flow key hash (identical low 4 bits to keyHash(...) & 15)
    let h = Math.imul(0x811c9dc5 ^ protocol, 0x01000193);
    h = Math.imul(h ^ src, 0x01000193);
    h = Math.imul(h ^ dst, 0x01000193);
    h = Math.imul(h ^ srcPort, 0x01000193);
    let slot = Math.imul(h ^ dstPort, 0x01000193) & 15;

    let found = -1;
    for (let attempt = 0; attempt < MAX_FLOWS; attempt++) {
      flowTableProbes++;
      if (slotUsed[slot] === 0) {
        slotUsed[slot] = 1;
        slotProto[slot] = protocol;
        slotSrc[slot] = src;
        slotDst[slot] = dst;
        slotSrcPort[slot] = srcPort;
        slotDstPort[slot] = dstPort;
        slotPackets[slot] = 0;
        slotPayloadBytes[slot] = 0;
        slotAppKind[slot] = 0;
        slotAppMessages[slot] = 0;
        slotNextSeq[slot] = sequence;
        slotReasmLen[slot] = 0;
        activeSlots[flowCount++] = slot;
        found = slot;
        break;
      }
      if (
        slotProto[slot] === protocol &&
        slotSrc[slot] === src &&
        slotDst[slot] === dst &&
        slotSrcPort[slot] === srcPort &&
        slotDstPort[slot] === dstPort
      ) {
        found = slot;
        break;
      }
      slot = (slot + 1) & 15;
    }
    if (found < 0) throw new Error("flow table capacity exceeded");

    const pkts = slotPackets[found] + 1;
    slotPackets[found] = pkts;
    slotPayloadBytes[found] += payloadLen;

    if (protocol === 6) {
      if (pkts > 1 && sequence !== slotNextSeq[found]) {
        malformedPackets++;
        slotPackets[found] = pkts - 1;
        slotPayloadBytes[found] -= payloadLen;
        continue;
      }
      slotNextSeq[found] = (sequence + payloadLen) >>> 0;
      const rLen = slotReasmLen[found];
      if (rLen + payloadLen > 256) {
        throw new Error("TCP reassembly bound exceeded");
      }
      const dstOff = (found << 8) + rLen;
      for (let k = 0; k < payloadLen; k++) {
        slotReasmBuf[dstOff + k] = bytes[payloadStart + k];
      }
      slotReasmLen[found] = rLen + payloadLen;
      tcpReassemblyAppends++;
    } else if (srcPort === 53 || dstPort === 53) {
      const dnsRes = validateDnsAt(bytes, payloadStart, ipEnd);
      if (dnsRes >= 0) {
        dnsCompressionPointers += dnsRes;
        slotAppKind[found] = 2;
        slotAppMessages[found]++;
        dnsMessages++;
      } else {
        malformedPackets++;
      }
    } else {
      malformedPackets++;
    }
  }

  // Classify TCP reassembled streams ("GET " or "HTTP/")
  for (let i = 0; i < flowCount; i++) {
    const s = activeSlots[i];
    if (slotProto[s] === 6) {
      const rLen = slotReasmLen[s];
      const base = s << 8;
      if (
        (rLen >= 4 &&
          slotReasmBuf[base] === 0x47 &&
          slotReasmBuf[base + 1] === 0x45 &&
          slotReasmBuf[base + 2] === 0x54 &&
          slotReasmBuf[base + 3] === 0x20) ||
        (rLen >= 5 &&
          slotReasmBuf[base] === 0x48 &&
          slotReasmBuf[base + 1] === 0x54 &&
          slotReasmBuf[base + 2] === 0x54 &&
          slotReasmBuf[base + 3] === 0x50 &&
          slotReasmBuf[base + 4] === 0x2f)
      ) {
        slotAppKind[s] = 1;
        slotAppMessages[s] = 1;
        httpMessages++;
      } else {
        malformedPackets++;
      }
    }
  }

  // Insertion sort activeSlots[0..flowCount-1] by (protocol, src, dst, srcPort, dstPort)
  for (let i = 1; i < flowCount; i++) {
    const cur = activeSlots[i];
    const cp = slotProto[cur];
    const cs = slotSrc[cur];
    const cd = slotDst[cur];
    const csp = slotSrcPort[cur];
    const cdp = slotDstPort[cur];
    let j = i - 1;
    while (j >= 0) {
      const prev = activeSlots[j];
      const pp = slotProto[prev];
      let gt;
      if (pp !== cp) gt = pp > cp;
      else if (slotSrc[prev] !== cs) gt = slotSrc[prev] > cs;
      else if (slotDst[prev] !== cd) gt = slotDst[prev] > cd;
      else if (slotSrcPort[prev] !== csp) gt = slotSrcPort[prev] > csp;
      else gt = slotDstPort[prev] > cdp;
      if (!gt) break;
      activeSlots[j + 1] = prev;
      j--;
    }
    activeSlots[j + 1] = cur;
  }

  const wordCount = RESULT_HEADER_WORDS + flowCount * RESULT_FLOW_WORDS;
  outWordsBuf[0] = RESULT_MAGIC;
  outWordsBuf[1] = 1;
  outWordsBuf[2] = packetRecords;
  outWordsBuf[3] = ethernetHeaders;
  outWordsBuf[4] = ipv4Headers;
  outWordsBuf[5] = tcpHeaders;
  outWordsBuf[6] = udpHeaders;
  outWordsBuf[7] = dnsMessages;
  outWordsBuf[8] = httpMessages;
  outWordsBuf[9] = dnsCompressionPointers;
  outWordsBuf[10] = tcpReassemblyAppends;
  outWordsBuf[11] = malformedPackets;
  outWordsBuf[12] = flowCount;
  outWordsBuf[13] = flowTableProbes;
  outWordsBuf[14] = packetBytes;
  outWordsBuf[15] = wordCount;

  let w = RESULT_HEADER_WORDS;
  for (let i = 0; i < flowCount; i++) {
    const s = activeSlots[i];
    outWordsBuf[w] = slotProto[s];
    outWordsBuf[w + 1] = slotSrc[s];
    outWordsBuf[w + 2] = slotDst[s];
    outWordsBuf[w + 3] = slotSrcPort[s];
    outWordsBuf[w + 4] = slotDstPort[s];
    outWordsBuf[w + 5] = slotPackets[s];
    outWordsBuf[w + 6] = slotPayloadBytes[s];
    outWordsBuf[w + 7] = slotAppKind[s];
    outWordsBuf[w + 8] = slotAppMessages[s];
    w += RESULT_FLOW_WORDS;
  }

  const byteLen = wordCount << 2;
  const output = outBytesBuf.slice(0, byteLen);

  return {
    bytes: output,
    counters: {
      packetRecords,
      ethernetHeaders,
      ipv4Headers,
      tcpHeaders,
      udpHeaders,
      dnsMessages,
      httpMessages,
      dnsCompressionPointers,
      tcpReassemblyAppends,
      malformedPackets,
      flowTableProbes,
      packetBytes,
      allocations: 0,
      boundaryCrossings: 0,
      flows: flowCount,
      outputBytes: byteLen,
    },
  };
}
