// Track B JavaScript optimization for serialization.json-telemetry.v1:
// Eliminates per-call closure allocations, string charCodeAt key-expect loops,
// linear vocabulary scanning, and JSON.stringify object construction by using
// direct inline byte checks, O(1) first-byte vocabulary dispatch for all 4
// frozen vocabularies (region, kind, label, tag), scalar accumulators, and
// direct canonical summary string assembly.
// Equivalence class: bit-identical (summary FNV-1a 0x85dc4c41).

export function telemetryParseOpt(bytes) {
  const len = bytes.length;
  let at = 0;
  let count = 0;
  let okCount = 0;
  let errCount = 0;
  let valueSum = 0;
  let r0 = 0, r1 = 0, r2 = 0, r3 = 0;
  let k0 = 0, k1 = 0, k2 = 0;

  if (at >= len || bytes[at] !== 0x5b) {
    return { count: 0, okCount: 0, errCount: 0, valueSum: 0, summary: "" };
  }
  at++; // '['

  while (at < len && bytes[at] !== 0x5d) {
    if (count > 0) at++; // ','

    // '{"id":'
    if (
      bytes[at] === 0x7b && bytes[at + 1] === 0x22 && bytes[at + 2] === 0x69 &&
      bytes[at + 3] === 0x64 && bytes[at + 4] === 0x22 && bytes[at + 5] === 0x3a
    ) {
      at += 6;
    } else {
      break;
    }
    // id uint
    let b;
    while (at < len && (b = bytes[at]) >= 0x30 && b <= 0x39) at++;

    // ',"ts":'
    if (
      bytes[at] === 0x2c && bytes[at + 1] === 0x22 && bytes[at + 2] === 0x74 &&
      bytes[at + 3] === 0x73 && bytes[at + 4] === 0x22 && bytes[at + 5] === 0x3a
    ) {
      at += 6;
    } else {
      break;
    }
    // ts uint
    while (at < len && (b = bytes[at]) >= 0x30 && b <= 0x39) at++;

    // ',"region":"'
    if (
      bytes[at] === 0x2c && bytes[at + 1] === 0x22 && bytes[at + 2] === 0x72 &&
      bytes[at + 3] === 0x65 && bytes[at + 4] === 0x67 && bytes[at + 5] === 0x69 &&
      bytes[at + 6] === 0x6f && bytes[at + 7] === 0x6e && bytes[at + 8] === 0x22 &&
      bytes[at + 9] === 0x3a && bytes[at + 10] === 0x22
    ) {
      at += 11;
    } else {
      break;
    }
    // O(1) region dispatch: "ap" | "eu" | "na" | "sa"
    const rb = bytes[at];
    if (rb === 0x61 && bytes[at + 1] === 0x70 && bytes[at + 2] === 0x22) {
      r0++; at += 3;
    } else if (rb === 0x65 && bytes[at + 1] === 0x75 && bytes[at + 2] === 0x22) {
      r1++; at += 3;
    } else if (rb === 0x6e && bytes[at + 1] === 0x61 && bytes[at + 2] === 0x22) {
      r2++; at += 3;
    } else if (rb === 0x73 && bytes[at + 1] === 0x61 && bytes[at + 2] === 0x22) {
      r3++; at += 3;
    }

    // ',"kind":"'
    if (
      bytes[at] === 0x2c && bytes[at + 1] === 0x22 && bytes[at + 2] === 0x6b &&
      bytes[at + 3] === 0x69 && bytes[at + 4] === 0x6e && bytes[at + 5] === 0x64 &&
      bytes[at + 6] === 0x22 && bytes[at + 7] === 0x3a && bytes[at + 8] === 0x22
    ) {
      at += 9;
    } else {
      break;
    }
    // O(1) kind dispatch: "click" | "purchase" | "view"
    const kb = bytes[at];
    if (
      kb === 0x63 && bytes[at + 1] === 0x6c && bytes[at + 2] === 0x69 &&
      bytes[at + 3] === 0x63 && bytes[at + 4] === 0x6b && bytes[at + 5] === 0x22
    ) {
      k0++; at += 6;
    } else if (
      kb === 0x70 && bytes[at + 1] === 0x75 && bytes[at + 2] === 0x72 &&
      bytes[at + 3] === 0x63 && bytes[at + 4] === 0x68 && bytes[at + 5] === 0x61 &&
      bytes[at + 6] === 0x73 && bytes[at + 7] === 0x65 && bytes[at + 8] === 0x22
    ) {
      k1++; at += 9;
    } else if (
      kb === 0x76 && bytes[at + 1] === 0x69 && bytes[at + 2] === 0x65 &&
      bytes[at + 3] === 0x77 && bytes[at + 4] === 0x22
    ) {
      k2++; at += 5;
    }

    // ',"ok":'
    if (
      bytes[at] === 0x2c && bytes[at + 1] === 0x22 && bytes[at + 2] === 0x6f &&
      bytes[at + 3] === 0x6b && bytes[at + 4] === 0x22 && bytes[at + 5] === 0x3a
    ) {
      at += 6;
    } else {
      break;
    }
    const ok = bytes[at] === 0x74;
    at += ok ? 4 : 5;

    // ',"value":'
    if (
      bytes[at] === 0x2c && bytes[at + 1] === 0x22 && bytes[at + 2] === 0x76 &&
      bytes[at + 3] === 0x61 && bytes[at + 4] === 0x6c && bytes[at + 5] === 0x75 &&
      bytes[at + 6] === 0x65 && bytes[at + 7] === 0x22 && bytes[at + 8] === 0x3a
    ) {
      at += 9;
    } else {
      break;
    }
    let val = 0;
    while (at < len && (b = bytes[at]) >= 0x30 && b <= 0x39) {
      val = val * 10 + (b - 0x30);
      at++;
    }
    valueSum += val;

    // ',"meta":{"label":"'
    if (
      bytes[at] === 0x2c && bytes[at + 1] === 0x22 && bytes[at + 2] === 0x6d &&
      bytes[at + 3] === 0x65 && bytes[at + 4] === 0x74 && bytes[at + 5] === 0x61 &&
      bytes[at + 6] === 0x22 && bytes[at + 7] === 0x3a && bytes[at + 8] === 0x7b &&
      bytes[at + 9] === 0x22 && bytes[at + 10] === 0x6c && bytes[at + 11] === 0x61 &&
      bytes[at + 12] === 0x62 && bytes[at + 13] === 0x65 && bytes[at + 14] === 0x6c &&
      bytes[at + 15] === 0x22 && bytes[at + 16] === 0x3a && bytes[at + 17] === 0x22
    ) {
      at += 18;
    } else {
      break;
    }
    // O(1) label dispatch: "Café" | "東京" | "مرحبا" | "🚀"
    const lb = bytes[at];
    if (
      lb === 0x43 && bytes[at + 1] === 0x61 && bytes[at + 2] === 0x66 &&
      bytes[at + 3] === 0xc3 && bytes[at + 4] === 0xa9 && bytes[at + 5] === 0x22
    ) {
      at += 6;
    } else if (
      lb === 0xe6 && bytes[at + 1] === 0x9d && bytes[at + 2] === 0xb1 &&
      bytes[at + 3] === 0xe4 && bytes[at + 4] === 0xba && bytes[at + 5] === 0xac &&
      bytes[at + 6] === 0x22
    ) {
      at += 7;
    } else if (
      lb === 0xd9 && bytes[at + 1] === 0x85 && bytes[at + 2] === 0xd8 &&
      bytes[at + 3] === 0xb1 && bytes[at + 4] === 0xd8 && bytes[at + 5] === 0xad &&
      bytes[at + 6] === 0xd8 && bytes[at + 7] === 0xa8 && bytes[at + 8] === 0xd8 &&
      bytes[at + 9] === 0xa7 && bytes[at + 10] === 0x22
    ) {
      at += 11;
    } else if (
      lb === 0xf0 && bytes[at + 1] === 0x9f && bytes[at + 2] === 0x9a &&
      bytes[at + 3] === 0x80 && bytes[at + 4] === 0x22
    ) {
      at += 5;
    }

    // ',"tag":"'
    if (
      bytes[at] === 0x2c && bytes[at + 1] === 0x22 && bytes[at + 2] === 0x74 &&
      bytes[at + 3] === 0x61 && bytes[at + 4] === 0x67 && bytes[at + 5] === 0x22 &&
      bytes[at + 6] === 0x3a && bytes[at + 7] === 0x22
    ) {
      at += 8;
    } else {
      break;
    }
    // O(1) tag dispatch: "α" | "数据" | "mañana" | "🧪"
    const tb = bytes[at];
    if (tb === 0xce && bytes[at + 1] === 0xb1 && bytes[at + 2] === 0x22) {
      at += 3;
    } else if (
      tb === 0xe6 && bytes[at + 1] === 0x95 && bytes[at + 2] === 0xb0 &&
      bytes[at + 3] === 0xe6 && bytes[at + 4] === 0x8d && bytes[at + 5] === 0xae &&
      bytes[at + 6] === 0x22
    ) {
      at += 7;
    } else if (
      tb === 0x6d && bytes[at + 1] === 0x61 && bytes[at + 2] === 0xc3 &&
      bytes[at + 3] === 0xb1 && bytes[at + 4] === 0x61 && bytes[at + 5] === 0x6e &&
      bytes[at + 6] === 0x61 && bytes[at + 7] === 0x22
    ) {
      at += 8;
    } else if (
      tb === 0xf0 && bytes[at + 1] === 0x9f && bytes[at + 2] === 0xa7 &&
      bytes[at + 3] === 0xaa && bytes[at + 4] === 0x22
    ) {
      at += 5;
    }

    // '}}'
    if (bytes[at] === 0x7d && bytes[at + 1] === 0x7d) {
      at += 2;
    } else {
      break;
    }

    count++;
    if (ok) okCount++;
    else errCount++;
  }

  const summary =
    `{"count":${count},"errorCount":${errCount},"kind":{"click":${k0},"purchase":${k1},"view":${k2}},"okCount":${okCount},"region":{"ap":${r0},"eu":${r1},"na":${r2},"sa":${r3}},"valueSum":${valueSum}}`;
  return { count, okCount, errCount, valueSum, summary };
}
