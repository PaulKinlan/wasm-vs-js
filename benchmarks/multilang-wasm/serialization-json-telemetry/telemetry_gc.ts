// telemetry_gc.ts — AssemblyScript (--runtime incremental) managed-GC kernel
// for serialization.json-telemetry.v1.
//
// Same ABI and bit-identical canonical JSON summary (FNV-1a 0x85dc4c41) as
// telemetry.ts / telemetry.c, while allocating managed AST/record objects on
// AssemblyScript's TLSF/ITCMS incremental GC heap:
//   - Constructs managed UTF-8 vocabulary tables (`Array<Uint8Array>`) and a
//     managed `JsonParser` object.
//   - Parses all 1,000 strict JSON telemetry records into managed
//     `TelemetryRecord` and `TelemetryMeta` class instances (2,000 record/meta
//     objects + backing `Array<TelemetryRecord>`), preserving every strict
//     validation check and rejection code (-1..-15).
//   - Aggregates the parsed `TelemetryRecord` objects into a managed
//     `TelemetrySummary` object, serializes the canonical summary JSON into a
//     managed `SummaryWriter` (`Uint8Array`), copies it to `outputOffset`,
//     pops local roots, and invokes `__collect()`.
//
// Memory layout contract (compiled with --memoryBase 1048576 --initialMemory 64):
//   - [262144 .. ~400000): adapter writes JSON payload & reads output summary
//   - [1048576 .. ):       AS static data + shadow stack + TLSF/ITCMS GC heap
//   - 64 pages = 4 MiB (~3 MiB clean GC heap above memoryBase).

let gRecords: u32 = 0;
let gInputBytes: u32 = 0;
let gNumericValues: u32 = 0;
let gStringValues: u32 = 0;
let gBooleans: u32 = 0;
let gAllocations: u32 = 0;

function makeBytes(src: StaticArray<u8>): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) {
    unchecked(out[i] = unchecked(src[i]));
  }
  return out;
}

class VocabSet {
  regions: Array<Uint8Array>;
  kinds: Array<Uint8Array>;
  labels: Array<Uint8Array>;
  tags: Array<Uint8Array>;

  constructor() {
    this.regions = [
      makeBytes([0x61, 0x70]), // "ap"
      makeBytes([0x65, 0x75]), // "eu"
      makeBytes([0x6e, 0x61]), // "na"
      makeBytes([0x73, 0x61]), // "sa"
    ];
    this.kinds = [
      makeBytes([0x63, 0x6c, 0x69, 0x63, 0x6b]), // "click"
      makeBytes([0x70, 0x75, 0x72, 0x63, 0x68, 0x61, 0x73, 0x65]), // "purchase"
      makeBytes([0x76, 0x69, 0x65, 0x77]), // "view"
    ];
    this.labels = [
      makeBytes([0x43, 0x61, 0x66, 0xc3, 0xa9]), // "Café"
      makeBytes([0xe6, 0x9d, 0xb1, 0xe4, 0xba, 0xac]), // "東京"
      makeBytes([0xd9, 0x85, 0xd8, 0xb1, 0xd8, 0xad, 0xd8, 0xa8, 0xd8, 0xa7]), // "مرحبا"
      makeBytes([0xf0, 0x9f, 0x9a, 0x80]), // "🚀"
    ];
    this.tags = [
      makeBytes([0xce, 0xb1]), // "α"
      makeBytes([0xe6, 0x95, 0xb0, 0xe6, 0x8d, 0xae]), // "数据"
      makeBytes([0x6d, 0x61, 0xc3, 0xb1, 0x61, 0x6e, 0x61]), // "mañana"
      makeBytes([0xf0, 0x9f, 0xa7, 0xaa]), // "🧪"
    ];
  }
}

class TelemetryMeta {
  labelIndex: u32;
  tagIndex: u32;

  constructor(labelIndex: u32, tagIndex: u32) {
    this.labelIndex = labelIndex;
    this.tagIndex = tagIndex;
  }
}

class TelemetryRecord {
  id: u64;
  ts: u64;
  region: u32;
  kind: u32;
  ok: bool;
  value: u64;
  meta: TelemetryMeta;

  constructor(
    id: u64,
    ts: u64,
    region: u32,
    kind: u32,
    ok: bool,
    value: u64,
    meta: TelemetryMeta,
  ) {
    this.id = id;
    this.ts = ts;
    this.region = region;
    this.kind = kind;
    this.ok = ok;
    this.value = value;
    this.meta = meta;
  }
}

class TelemetrySummary {
  count: u32 = 0;
  okCount: u32 = 0;
  errorCount: u32 = 0;
  valueSum: u64 = 0;
  regionCounts: Uint32Array = new Uint32Array(4);
  kindCounts: Uint32Array = new Uint32Array(3);
}

class JsonParser {
  inputPtr: usize;
  inputLen: u32;
  at: u32 = 0;
  parsedUint: u64 = 0;
  selectedOption: u32 = 0;
  parsedBoolean: bool = false;

  constructor(inputPtr: usize, inputLen: u32) {
    this.inputPtr = inputPtr;
    this.inputLen = inputLen;
  }

  @inline
  byteAt(i: u32): u8 {
    return load<u8>(this.inputPtr + <usize>i);
  }

  @inline
  expectByte(value: u8): bool {
    if (this.at >= this.inputLen || this.byteAt(this.at) != value) return false;
    this.at++;
    return true;
  }

  expectAscii(value: string): bool {
    const n = value.length;
    for (let i = 0; i < n; i++) {
      if (!this.expectByte(<u8>value.charCodeAt(i))) return false;
    }
    return true;
  }

  parseUint(): bool {
    const start: u32 = this.at;
    let value: u64 = 0;
    while (this.at < this.inputLen) {
      const b = this.byteAt(this.at);
      if (b < 0x30 || b > 0x39) break;
      if (this.at > start && this.byteAt(start) == 0x30) return false;
      const next: u64 = value * 10 + <u64>(b - 0x30);
      if (next < value) return false;
      value = next;
      this.at++;
    }
    if (this.at == start) return false;
    this.parsedUint = value;
    return true;
  }

  bytesEqual(option: Uint8Array): bool {
    const length: u32 = <u32>option.length;
    if (this.at + length >= this.inputLen) return false;
    for (let i: u32 = 0; i < length; i++) {
      if (this.byteAt(this.at + i) != unchecked(option[<i32>i])) return false;
    }
    if (this.byteAt(this.at + length) != 0x22) return false;
    this.at += length + 1;
    return true;
  }

  parseOption(vocab: Array<Uint8Array>): bool {
    if (!this.expectByte(0x22)) return false;
    const count: i32 = vocab.length;
    for (let i: i32 = 0; i < count; i++) {
      const saved: u32 = this.at;
      if (this.bytesEqual(unchecked(vocab[i]))) {
        this.selectedOption = <u32>i;
        return true;
      }
      this.at = saved;
    }
    return false;
  }

  parseBoolean(): bool {
    const saved: u32 = this.at;
    if (this.expectAscii("true")) {
      this.parsedBoolean = true;
      return true;
    }
    this.at = saved;
    if (this.expectAscii("false")) {
      this.parsedBoolean = false;
      return true;
    }
    return false;
  }
}

class SummaryWriter {
  buf: Uint8Array;
  digits: Uint8Array;
  cap: u32;
  pos: u32 = 0;

  constructor(cap: u32) {
    this.cap = cap;
    this.buf = new Uint8Array(<i32>cap);
    this.digits = new Uint8Array(32);
  }

  @inline
  writeByte(value: u8): bool {
    if (this.pos >= this.cap) return false;
    unchecked(this.buf[<i32>this.pos] = value);
    this.pos++;
    return true;
  }

  writeAscii(value: string): bool {
    const n = value.length;
    for (let i = 0; i < n; i++) {
      if (!this.writeByte(<u8>value.charCodeAt(i))) return false;
    }
    return true;
  }

  writeUint(value0: u64): bool {
    let value: u64 = value0;
    let length: i32 = 0;
    do {
      unchecked(this.digits[length] = <u8>(0x30 + <u32>(value % 10)));
      length++;
      value /= 10;
    } while (value);
    while (length > 0) {
      length--;
      if (!this.writeByte(unchecked(this.digits[length]))) return false;
    }
    return true;
  }
}

function runProcess(
  inputOffset: u32,
  length: u32,
  outputOffset: u32,
  outputCapacity: u32,
): i32 {
  const vocab = new VocabSet();
  const parser = new JsonParser(<usize>inputOffset, length);
  const records = new Array<TelemetryRecord>();

  gRecords = 0;
  gInputBytes = length;
  gNumericValues = 0;
  gStringValues = 0;
  gBooleans = 0;
  gAllocations = 0;

  if (!parser.expectByte(0x5b)) return -1; // '['
  while (parser.at < parser.inputLen && parser.byteAt(parser.at) != 0x5d) { // ']'
    if (gRecords != 0 && !parser.expectByte(0x2c)) return -2; // ','
    if (!parser.expectAscii('{"id":')) return -3;
    if (!parser.parseUint() || parser.parsedUint != <u64>gRecords) return -4;
    const id: u64 = parser.parsedUint;
    if (!parser.expectAscii(',"ts":') || !parser.parseUint() || parser.parsedUint != 1700000000 + id) {
      return -5;
    }
    const ts: u64 = parser.parsedUint;
    if (!parser.expectAscii(',"region":')) return -6;
    if (!parser.parseOption(vocab.regions)) return -7;
    const region: u32 = parser.selectedOption;
    if (!parser.expectAscii(',"kind":') || !parser.parseOption(vocab.kinds)) return -8;
    const kind: u32 = parser.selectedOption;
    if (!parser.expectAscii(',"ok":') || !parser.parseBoolean()) return -9;
    const ok: bool = parser.parsedBoolean;
    if (!parser.expectAscii(',"value":') || !parser.parseUint() || parser.parsedUint > 9999) {
      return -10;
    }
    const value: u64 = parser.parsedUint;
    if (!parser.expectAscii(',"meta":{"label":') || !parser.parseOption(vocab.labels)) return -11;
    const labelIdx: u32 = parser.selectedOption;
    if (!parser.expectAscii(',"tag":') || !parser.parseOption(vocab.tags)) return -12;
    const tagIdx: u32 = parser.selectedOption;
    if (!parser.expectAscii("}}")) return -13;

    const meta = new TelemetryMeta(labelIdx, tagIdx);
    const rec = new TelemetryRecord(id, ts, region, kind, ok, value, meta);
    records.push(rec);

    gRecords++;
    gNumericValues += 3;
    gStringValues += 4;
    gBooleans++;
    gAllocations += 2;
  }
  if (!parser.expectByte(0x5d) || parser.at != parser.inputLen) return -14;

  // Aggregate across the managed TelemetryRecord array.
  const summary = new TelemetrySummary();
  const nRec = records.length;
  for (let i: i32 = 0; i < nRec; i++) {
    const r = unchecked(records[i]);
    summary.count++;
    unchecked(summary.regionCounts[<i32>r.region] = unchecked(summary.regionCounts[<i32>r.region]) + 1);
    unchecked(summary.kindCounts[<i32>r.kind] = unchecked(summary.kindCounts[<i32>r.kind]) + 1);
    if (r.ok) summary.okCount++;
    else summary.errorCount++;
    summary.valueSum += r.value;
  }

  // Format canonical JSON summary via managed SummaryWriter, then copy out.
  const writer = new SummaryWriter(outputCapacity);
  if (!writer.writeAscii('{"count":')) return -15;
  if (!writer.writeUint(<u64>summary.count)) return -15;
  if (!writer.writeAscii(',"errorCount":')) return -15;
  if (!writer.writeUint(<u64>summary.errorCount)) return -15;
  if (!writer.writeAscii(',"kind":{"click":')) return -15;
  if (!writer.writeUint(<u64>unchecked(summary.kindCounts[0]))) return -15;
  if (!writer.writeAscii(',"purchase":')) return -15;
  if (!writer.writeUint(<u64>unchecked(summary.kindCounts[1]))) return -15;
  if (!writer.writeAscii(',"view":')) return -15;
  if (!writer.writeUint(<u64>unchecked(summary.kindCounts[2]))) return -15;
  if (!writer.writeAscii('},"okCount":')) return -15;
  if (!writer.writeUint(<u64>summary.okCount)) return -15;
  if (!writer.writeAscii(',"region":{"ap":')) return -15;
  if (!writer.writeUint(<u64>unchecked(summary.regionCounts[0]))) return -15;
  if (!writer.writeAscii(',"eu":')) return -15;
  if (!writer.writeUint(<u64>unchecked(summary.regionCounts[1]))) return -15;
  if (!writer.writeAscii(',"na":')) return -15;
  if (!writer.writeUint(<u64>unchecked(summary.regionCounts[2]))) return -15;
  if (!writer.writeAscii(',"sa":')) return -15;
  if (!writer.writeUint(<u64>unchecked(summary.regionCounts[3]))) return -15;
  if (!writer.writeAscii('},"valueSum":')) return -15;
  if (!writer.writeUint(summary.valueSum)) return -15;
  if (!writer.writeAscii("}")) return -15;

  memory.copy(<usize>outputOffset, writer.buf.dataStart, <usize>writer.pos);
  return <i32>writer.pos;
}

export function process(
  inputOffset: u32,
  length: u32,
  outputOffset: u32,
  outputCapacity: u32,
): i32 {
  const written = runProcess(inputOffset, length, outputOffset, outputCapacity);
  __collect();
  return written;
}

export function get_records(): u32 {
  return gRecords;
}
export function get_input_bytes(): u32 {
  return gInputBytes;
}
export function get_numeric_values(): u32 {
  return gNumericValues;
}
export function get_string_values(): u32 {
  return gStringValues;
}
export function get_booleans(): u32 {
  return gBooleans;
}
export function get_query_aggregates(): u32 {
  return 11;
}
export function get_allocations(): u32 {
  return gAllocations;
}
