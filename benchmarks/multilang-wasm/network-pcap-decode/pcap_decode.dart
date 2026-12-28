// network-pcap-decode Dart WasmGC kernel — exact mirror of pcap_decode.c.
//
// Parses a PCAP capture (Ethernet -> IPv4 -> TCP/UDP -> TCP stream reassembly
// + HTTP prefix check / DNS pointer validation), aggregates into a 16-slot
// open-addressed flow table, sorts active flows canonically, and emits the
// little-endian binary summary (16 header u32 words + count * 9 flow u32
// words).
//
// The capture is copied into a Dart Uint8List before timing
// (stage_pcap_decode), as the linear-memory variants run on a copy in their
// memory; the harness then times pcap_decode_staged and reads the summary
// back with read_pcap_decode_out.
//
// Dart ints are 64-bit signed, so u32 hashes and TCP sequence wraparounds are
// masked explicitly with `& 0xFFFFFFFF`.

import 'dart:js_interop';
import 'dart:typed_data';

const int _maxInput = 262144;
const int _maxOutput = 4096;
const int _maxFlows = 16;
const int _headerWords = 16;
const int _flowWords = 9;
const int _resultMagic = 0x50434150;
const int _u32 = 0xFFFFFFFF;

class _Flow {
  int used = 0;
  int protocol = 0;
  int src = 0;
  int dst = 0;
  int srcPort = 0;
  int dstPort = 0;
  int packets = 0;
  int payloadBytes = 0;
  int appKind = 0;
  int appMessages = 0;
  int nextSequence = 0;
  int reassemblyLen = 0;
  final Uint8List reassembly = Uint8List(256);

  void reset() {
    used = 0;
    protocol = 0;
    src = 0;
    dst = 0;
    srcPort = 0;
    dstPort = 0;
    packets = 0;
    payloadBytes = 0;
    appKind = 0;
    appMessages = 0;
    nextSequence = 0;
    reassemblyLen = 0;
  }
}

@JSExport()
class PcapDecodeKernels {
  // The staged capture and its length, and the lists the kernel writes and
  // works on.
  static Uint8List _inputBuf = Uint8List(0);
  static int _length = 0;
  static Uint8List _outputBuf = Uint8List(0);
  static Uint32List _output32 = Uint32List.view(Uint8List(0).buffer);
  static List<_Flow> _flows = <_Flow>[];
  static List<_Flow?> _ordered = List<_Flow?>.filled(0, null);

  // What the last run returned.
  static int _resultLen = 0;

  static int _dnsPointers = 0;

  /// Copies the capture into a Dart list and allocates the output and the
  /// flow table. The harness calls this once, before timing, the way it
  /// writes the capture into a linear-memory module. The lists have the fixed
  /// sizes of input_buffer and output_buffer in pcap_decode.c, so the output
  /// argument is not used. A length the kernel rejects is remembered without
  /// a copy.
  @JSExport('stage_pcap_decode')
  void stagePcapDecode(JSUint8Array inputJs, int length, JSUint8Array outJs) {
    final input = Uint8List(_maxInput);
    if (length >= 0 && length <= _maxInput) {
      input.setRange(0, length, inputJs.toDart);
    }
    final output = Uint8List(_maxOutput);
    _inputBuf = input;
    _length = length;
    _outputBuf = output;
    _output32 = Uint32List.view(output.buffer);
    _flows = List<_Flow>.generate(_maxFlows, (_) => _Flow());
    _ordered = List<_Flow?>.filled(_maxFlows, null);
  }

  /// The timed kernel: decodes the staged capture and returns the length of
  /// the summary. The kernel does not modify its input, so nothing is
  /// restored.
  @JSExport('pcap_decode_staged')
  int pcapDecodeStaged() {
    final bytes = _inputBuf;
    final length = _length;
    final out32 = _output32;
    final flows = _flows;
    final ordered = _ordered;
    final resultLen = _pcapDecode(bytes, length, out32, flows, ordered);
    _resultLen = resultLen;
    return resultLen;
  }

  /// Copies the summary of the last run to the caller, for the output check.
  @JSExport('read_pcap_decode_out')
  void readPcapDecodeOut(JSUint8Array outJs) {
    final resultLen = _resultLen;
    if (resultLen > 0) {
      outJs.toDart.setRange(0, resultLen, _outputBuf);
    }
  }

  /// Stages, decodes and reads back in one call, for callers that pass the
  /// arrays along.
  @JSExport('pcap_decode')
  int pcap_decode(JSUint8Array inputJs, int length, JSUint8Array outJs) {
    stagePcapDecode(inputJs, length, outJs);
    final resultLen = pcapDecodeStaged();
    readPcapDecodeOut(outJs);
    return resultLen;
  }

  static int _be16(Uint8List b, int p) => (b[p] << 8) | b[p + 1];

  static int _be32(Uint8List b, int p) =>
      ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) & _u32;

  static int _le32(Uint8List b, int p) =>
      (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) & _u32;

  static int _keyHash(int protocol, int src, int dst, int sp, int dp) {
    var h = 2166136261;
    h = ((h ^ protocol) * 16777619) & _u32;
    h = ((h ^ src) * 16777619) & _u32;
    h = ((h ^ dst) * 16777619) & _u32;
    h = ((h ^ sp) * 16777619) & _u32;
    h = ((h ^ dp) * 16777619) & _u32;
    return h;
  }

  static bool _sameFlow(_Flow f, int protocol, int src, int dst, int sp, int dp) =>
      f.protocol == protocol &&
      f.src == src &&
      f.dst == dst &&
      f.srcPort == sp &&
      f.dstPort == dp;

  static bool _startsWith(Uint8List bytes, int len, String text) {
    if (len < text.length) return false;
    for (var i = 0; i < text.length; i++) {
      if (bytes[i] != text.codeUnitAt(i)) return false;
    }
    return true;
  }

  static bool _dnsValid(Uint8List bytes, int base, int len) {
    if (len < 12) return false;
    final qd = _be16(bytes, base + 4);
    final an = _be16(bytes, base + 6);
    if (qd != 1 || an > 1) return false;
    var o = 12;
    var labels = 0;
    for (;;) {
      if (o >= len) return false;
      final n = bytes[base + o++];
      if (n == 0) break;
      if ((n & 0xc0) != 0 || n > 63 || o + n > len) return false;
      o += n;
      if (++labels > 16) return false;
    }
    if (o + 4 > len ||
        _be16(bytes, base + o) != 1 ||
        _be16(bytes, base + o + 2) != 1) {
      return false;
    }
    o += 4;
    if (an == 1) {
      if (o + 12 > len || (bytes[base + o] & 0xc0) != 0xc0) return false;
      final pointerTarget =
          ((bytes[base + o] & 0x3f) << 8) | bytes[base + o + 1];
      if (pointerTarget != 12) return false;
      o += 2;
      final rdlen = _be16(bytes, base + o + 8);
      if (_be16(bytes, base + o) != 1 ||
          _be16(bytes, base + o + 2) != 1 ||
          rdlen != 4 ||
          o + 10 + rdlen != len) {
        return false;
      }
      _dnsPointers++;
      return true;
    }
    return o == len;
  }

  static bool _flowLess(_Flow a, _Flow b) {
    if (a.protocol != b.protocol) return a.protocol < b.protocol;
    if (a.src != b.src) return a.src < b.src;
    if (a.dst != b.dst) return a.dst < b.dst;
    if (a.srcPort != b.srcPort) return a.srcPort < b.srcPort;
    return a.dstPort < b.dstPort;
  }

  /// The kernel, a mirror of run() in pcap_decode.c.
  static int _pcapDecode(
    Uint8List bytes,
    int length,
    Uint32List out32,
    List<_Flow> flows,
    List<_Flow?> ordered,
  ) {
    for (var i = 0; i < _maxFlows; i++) {
      flows[i].reset();
    }
    var packetRecords = 0;
    var ethernetHeaders = 0;
    var ipv4Headers = 0;
    var tcpHeaders = 0;
    var udpHeaders = 0;
    var dnsMessages = 0;
    var httpMessages = 0;
    _dnsPointers = 0;
    var reassemblyAppends = 0;
    var malformed = 0;
    var probes = 0;
    var packetBytes = 0;

    if (length < 0 || length > _maxInput) return -5;

    if (length < 24 ||
        _le32(bytes, 0) != 0xa1b2c3d4 ||
        bytes[4] != 2 ||
        bytes[5] != 0 ||
        bytes[6] != 4 ||
        bytes[7] != 0 ||
        _le32(bytes, 20) != 1) {
      return -1;
    }

    var offset = 24;
    var previousSeconds = 0;
    var previousMicros = 0;

    while (offset < length) {
      if (offset + 16 > length) return -2;
      final seconds = _le32(bytes, offset);
      final micros = _le32(bytes, offset + 4);
      if (micros >= 1000000 ||
          seconds < previousSeconds ||
          (seconds == previousSeconds && micros < previousMicros)) {
        return -7;
      }
      previousSeconds = seconds;
      previousMicros = micros;
      final incl = _le32(bytes, offset + 8);
      final orig = _le32(bytes, offset + 12);
      offset += 16;
      if (incl != orig || offset + incl > length) return -3;
      final packet = offset;
      offset += incl;
      packetRecords++;
      packetBytes += incl;
      if (incl < 14) {
        malformed++;
        continue;
      }
      ethernetHeaders++;
      if (_be16(bytes, packet + 12) != 0x0800 || incl < 34) {
        malformed++;
        continue;
      }
      const ip = 14;
      final ihl = (bytes[packet + ip] & 15) * 4;
      ipv4Headers++;
      final total = _be16(bytes, packet + ip + 2);
      if ((bytes[packet + ip] >> 4) != 4 ||
          ihl != 20 ||
          total < ihl ||
          ip + total > incl) {
        malformed++;
        continue;
      }
      if ((_be16(bytes, packet + ip + 6) & 0x3fff) != 0) {
        malformed++;
        continue;
      }
      final protocol = bytes[packet + ip + 9];
      final src = _be32(bytes, packet + ip + 12);
      final dst = _be32(bytes, packet + ip + 16);
      final transport = ip + ihl;
      int sp, dp, payloadOffset;
      var sequence = 0;

      if (protocol == 6) {
        if (transport + 20 > ip + total) {
          malformed++;
          continue;
        }
        final tcpLen = (bytes[packet + transport + 12] >> 4) * 4;
        if (tcpLen != 20 || transport + tcpLen > ip + total) {
          malformed++;
          continue;
        }
        tcpHeaders++;
        sp = _be16(bytes, packet + transport);
        dp = _be16(bytes, packet + transport + 2);
        sequence = _be32(bytes, packet + transport + 4);
        payloadOffset = transport + tcpLen;
      } else if (protocol == 17) {
        if (transport + 8 > ip + total) {
          malformed++;
          continue;
        }
        final udpLen = _be16(bytes, packet + transport + 4);
        if (udpLen < 8 || transport + udpLen != ip + total) {
          malformed++;
          continue;
        }
        udpHeaders++;
        sp = _be16(bytes, packet + transport);
        dp = _be16(bytes, packet + transport + 2);
        payloadOffset = transport + 8;
      } else {
        malformed++;
        continue;
      }

      final payloadLen = ip + total - payloadOffset;
      final payloadBase = packet + payloadOffset;
      var slot = _keyHash(protocol, src, dst, sp, dp) & (_maxFlows - 1);
      _Flow? f;
      for (var attempt = 0; attempt < _maxFlows; attempt++) {
        probes++;
        final cand = flows[slot];
        if (cand.used == 0) {
          cand.used = 1;
          cand.protocol = protocol;
          cand.src = src;
          cand.dst = dst;
          cand.srcPort = sp;
          cand.dstPort = dp;
          cand.nextSequence = sequence;
          f = cand;
          break;
        }
        if (_sameFlow(cand, protocol, src, dst, sp, dp)) {
          f = cand;
          break;
        }
        slot = (slot + 1) & (_maxFlows - 1);
      }
      if (f == null) return -8;

      f.packets++;
      f.payloadBytes += payloadLen;
      if (protocol == 6) {
        if (f.packets > 1 && sequence != f.nextSequence) {
          malformed++;
          f.packets--;
          f.payloadBytes -= payloadLen;
          continue;
        }
        f.nextSequence = (sequence + payloadLen) & _u32;
        if (f.reassemblyLen + payloadLen > 256) return -4;
        for (var i = 0; i < payloadLen; i++) {
          f.reassembly[f.reassemblyLen + i] = bytes[payloadBase + i];
        }
        f.reassemblyLen += payloadLen;
        reassemblyAppends++;
      } else if ((sp == 53 || dp == 53) &&
          _dnsValid(bytes, payloadBase, payloadLen)) {
        f.appKind = 2;
        f.appMessages++;
        dnsMessages++;
      } else {
        malformed++;
      }
    }

    var count = 0;
    for (var i = 0; i < _maxFlows; i++) {
      final f = flows[i];
      if (f.used == 0) continue;
      if (f.protocol == 6) {
        if (_startsWith(f.reassembly, f.reassemblyLen, 'GET ') ||
            _startsWith(f.reassembly, f.reassemblyLen, 'HTTP/')) {
          f.appKind = 1;
          f.appMessages = 1;
          httpMessages++;
        } else {
          malformed++;
        }
      }
      ordered[count++] = f;
    }

    for (var i = 1; i < count; i++) {
      final value = ordered[i]!;
      var j = i;
      while (j > 0 && _flowLess(value, ordered[j - 1]!)) {
        ordered[j] = ordered[j - 1];
        j--;
      }
      ordered[j] = value;
    }

    final resultLen = (_headerWords + count * _flowWords) * 4;
    if (resultLen > _maxOutput) return -6;

    out32[0] = _resultMagic;
    out32[1] = 1;
    out32[2] = packetRecords;
    out32[3] = ethernetHeaders;
    out32[4] = ipv4Headers;
    out32[5] = tcpHeaders;
    out32[6] = udpHeaders;
    out32[7] = dnsMessages;
    out32[8] = httpMessages;
    out32[9] = _dnsPointers;
    out32[10] = reassemblyAppends;
    out32[11] = malformed;
    out32[12] = count;
    out32[13] = probes;
    out32[14] = packetBytes;
    out32[15] = _headerWords + count * _flowWords;

    for (var i = 0; i < count; i++) {
      final f = ordered[i]!;
      final r = _headerWords + i * _flowWords;
      out32[r] = f.protocol;
      out32[r + 1] = f.src;
      out32[r + 2] = f.dst;
      out32[r + 3] = f.srcPort;
      out32[r + 4] = f.dstPort;
      out32[r + 5] = f.packets;
      out32[r + 6] = f.payloadBytes;
      out32[r + 7] = f.appKind;
      out32[r + 8] = f.appMessages;
    }

    return resultLen;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(PcapDecodeKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
