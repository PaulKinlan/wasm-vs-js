// AssemblyScript Track A kernel for media.photo-thumbnail.v1.
// Bit-identical mirror of photo_thumbnail.c (scalar baseline) using fixed linear-memory buffers.

const MAX_PIXELS: u32 = 640 * 480; // 307200
const MAX_INPUT_BYTES: u32 = MAX_PIXELS * 4; // 1228800
const MAX_HORIZ_BYTES: u32 = (MAX_PIXELS / 2) * 4; // 614400
const MAX_THUMB_BYTES: u32 = (MAX_PIXELS / 4) * 4; // 307200
const MAX_OUTPUT_BYTES: u32 = (MAX_PIXELS / 4) * 5 + 32; // 384032

const L3_W0: i32 = 100;
const L3_W1: i32 = -557;
const L3_W2: i32 = 2505;

// Fixed linear-memory layout starting at 64 KiB (16-byte aligned, no heap).
const INPUT_OFF: usize = 65536;
const ORIENT_OFF: usize = INPUT_OFF + <usize>MAX_INPUT_BYTES; // 1294336
const HORIZ_OFF: usize = ORIENT_OFF + <usize>MAX_INPUT_BYTES; // 2523136
const VERT_OFF: usize = HORIZ_OFF + <usize>MAX_HORIZ_BYTES; // 3137536
const SHARP_OFF: usize = VERT_OFF + <usize>MAX_THUMB_BYTES; // 3444736
const OUTPUT_OFF: usize = SHARP_OFF + <usize>MAX_THUMB_BYTES; // 3751936
const RESULT_OFF: usize = OUTPUT_OFF + <usize>MAX_OUTPUT_BYTES; // 4135968
const QOI_IDX_OFF: usize = RESULT_OFF + 16; // 4135984
// Total end = 4136240 bytes -> 64 Wasm pages (4194304 bytes).

let gOw: u32 = 0;
let gOh: u32 = 0;

@inline
function clamp255(v: i32): u8 {
  if (v < 0) return 0;
  if (v > 255) return 255;
  return <u8>v;
}

function stageExifOrient(width: u32, height: u32, orient: u32): void {
  if (orient == 6) {
    const ow: u32 = height;
    const oh: u32 = width;
    gOw = ow;
    gOh = oh;
    for (let sy: u32 = 0; sy < height; sy++) {
      const dx: u32 = height - 1 - sy;
      const srcRow: u32 = sy * width;
      for (let sx: u32 = 0; sx < width; sx++) {
        const px: u32 = load<u32>(INPUT_OFF + (<usize>(srcRow + sx) << 2));
        store<u32>(ORIENT_OFF + (<usize>(sx * ow + dx) << 2), px);
      }
    }
  } else if (orient == 8) {
    const ow: u32 = height;
    const oh: u32 = width;
    gOw = ow;
    gOh = oh;
    for (let sy: u32 = 0; sy < height; sy++) {
      const srcRow: u32 = sy * width;
      for (let sx: u32 = 0; sx < width; sx++) {
        const px: u32 = load<u32>(INPUT_OFF + (<usize>(srcRow + sx) << 2));
        store<u32>(ORIENT_OFF + (<usize>((width - 1 - sx) * ow + sy) << 2), px);
      }
    }
  } else if (orient == 3) {
    gOw = width;
    gOh = height;
    const total: u32 = width * height;
    for (let i: u32 = 0; i < total; i++) {
      const px: u32 = load<u32>(INPUT_OFF + (<usize>i << 2));
      store<u32>(ORIENT_OFF + (<usize>(total - 1 - i) << 2), px);
    }
  } else {
    gOw = width;
    gOh = height;
    const totalBytes: usize = <usize>(width * height) << 2;
    memory.copy(ORIENT_OFF, INPUT_OFF, totalBytes);
  }
}

function stageLanczos3Horiz(ow: u32, oh: u32, tw: u32): void {
  const srcStride: u32 = ow * 4;
  const dstStride: u32 = tw * 4;
  const owI: i32 = <i32>ow;

  for (let y: u32 = 0; y < oh; y++) {
    const sRow: usize = ORIENT_OFF + <usize>(y * srcStride);
    const dRow: usize = HORIZ_OFF + <usize>(y * dstStride);
    for (let x: u32 = 0; x < tw; x++) {
      const base: i32 = <i32>(x * 2);
      const x0: u32 = base - 2 < 0 ? 0 : <u32>(base - 2);
      const x1: u32 = base - 1 < 0 ? 0 : <u32>(base - 1);
      const x2: u32 = <u32>base;
      const x3: u32 = <u32>(base + 1);
      const x4: u32 = base + 2 >= owI ? <u32>(owI - 1) : <u32>(base + 2);
      const x5: u32 = base + 3 >= owI ? <u32>(owI - 1) : <u32>(base + 3);

      const p0: usize = sRow + (<usize>x0 << 2);
      const p1: usize = sRow + (<usize>x1 << 2);
      const p2: usize = sRow + (<usize>x2 << 2);
      const p3: usize = sRow + (<usize>x3 << 2);
      const p4: usize = sRow + (<usize>x4 << 2);
      const p5: usize = sRow + (<usize>x5 << 2);
      const dst: usize = dRow + (<usize>x << 2);

      for (let c: usize = 0; c < 4; c++) {
        const sum: i32 =
          (<i32>load<u8>(p0 + c) + <i32>load<u8>(p5 + c)) * L3_W0 +
          (<i32>load<u8>(p1 + c) + <i32>load<u8>(p4 + c)) * L3_W1 +
          (<i32>load<u8>(p2 + c) + <i32>load<u8>(p3 + c)) * L3_W2;
        store<u8>(dst + c, clamp255((sum + 2048) >> 12));
      }
    }
  }
}

function stageLanczos3Vert(tw: u32, oh: u32, th: u32): void {
  const stride: u32 = tw * 4;
  const ohI: i32 = <i32>oh;

  for (let y: u32 = 0; y < th; y++) {
    const base: i32 = <i32>(y * 2);
    const y0: u32 = base - 2 < 0 ? 0 : <u32>(base - 2);
    const y1: u32 = base - 1 < 0 ? 0 : <u32>(base - 1);
    const y2: u32 = <u32>base;
    const y3: u32 = <u32>(base + 1);
    const y4: u32 = base + 2 >= ohI ? <u32>(ohI - 1) : <u32>(base + 2);
    const y5: u32 = base + 3 >= ohI ? <u32>(ohI - 1) : <u32>(base + 3);

    const r0: usize = HORIZ_OFF + <usize>(y0 * stride);
    const r1: usize = HORIZ_OFF + <usize>(y1 * stride);
    const r2: usize = HORIZ_OFF + <usize>(y2 * stride);
    const r3: usize = HORIZ_OFF + <usize>(y3 * stride);
    const r4: usize = HORIZ_OFF + <usize>(y4 * stride);
    const r5: usize = HORIZ_OFF + <usize>(y5 * stride);
    const dst: usize = VERT_OFF + <usize>(y * stride);

    for (let i: usize = 0; i < <usize>stride; i++) {
      const sum: i32 =
        (<i32>load<u8>(r0 + i) + <i32>load<u8>(r5 + i)) * L3_W0 +
        (<i32>load<u8>(r1 + i) + <i32>load<u8>(r4 + i)) * L3_W1 +
        (<i32>load<u8>(r2 + i) + <i32>load<u8>(r3 + i)) * L3_W2;
      store<u8>(dst + i, clamp255((sum + 2048) >> 12));
    }
  }
}

function stageUnsharpMask(tw: u32, th: u32): void {
  const stride: u32 = tw * 4;

  for (let y: u32 = 0; y < th; y++) {
    const rm1: usize = VERT_OFF + <usize>((y > 0 ? y - 1 : <u32>0) * stride);
    const r0: usize = VERT_OFF + <usize>(y * stride);
    const rp1: usize = VERT_OFF + <usize>((y + 1 < th ? y + 1 : th - 1) * stride);
    const dst: usize = SHARP_OFF + <usize>(y * stride);

    for (let x: u32 = 0; x < tw; x++) {
      const xm1: usize = <usize>(x > 0 ? x - 1 : <u32>0) << 2;
      const x0: usize = <usize>x << 2;
      const xp1: usize = <usize>(x + 1 < tw ? x + 1 : tw - 1) << 2;

      for (let c: usize = 0; c < 4; c++) {
        const diag: i32 =
          <i32>load<u8>(rm1 + xm1 + c) + <i32>load<u8>(rm1 + xp1 + c) +
          <i32>load<u8>(rp1 + xm1 + c) + <i32>load<u8>(rp1 + xp1 + c);
        const axial: i32 =
          <i32>load<u8>(rm1 + x0 + c) + <i32>load<u8>(rp1 + x0 + c) +
          <i32>load<u8>(r0 + xm1 + c) + <i32>load<u8>(r0 + xp1 + c);
        const acc: i32 = <i32>load<u8>(r0 + x0 + c) * 28 - (axial << 1) - diag;
        store<u8>(dst + x0 + c, clamp255((acc + 8) >> 4));
      }
    }
  }
}

function stageQoiEncode(tw: u32, th: u32): u32 {
  store<u8>(OUTPUT_OFF + 0, 0x71);
  store<u8>(OUTPUT_OFF + 1, 0x6f);
  store<u8>(OUTPUT_OFF + 2, 0x69);
  store<u8>(OUTPUT_OFF + 3, 0x66);
  store<u8>(OUTPUT_OFF + 4, <u8>((tw >> 24) & 0xff));
  store<u8>(OUTPUT_OFF + 5, <u8>((tw >> 16) & 0xff));
  store<u8>(OUTPUT_OFF + 6, <u8>((tw >> 8) & 0xff));
  store<u8>(OUTPUT_OFF + 7, <u8>(tw & 0xff));
  store<u8>(OUTPUT_OFF + 8, <u8>((th >> 24) & 0xff));
  store<u8>(OUTPUT_OFF + 9, <u8>((th >> 16) & 0xff));
  store<u8>(OUTPUT_OFF + 10, <u8>((th >> 8) & 0xff));
  store<u8>(OUTPUT_OFF + 11, <u8>(th & 0xff));
  store<u8>(OUTPUT_OFF + 12, 4);
  store<u8>(OUTPUT_OFF + 13, 0);
  let pos: u32 = 14;

  memory.fill(QOI_IDX_OFF, 0, 256);

  let pr: u8 = 0;
  let pg: u8 = 0;
  let pb: u8 = 0;
  let pa: u8 = 255;
  let prevPx: u32 = 0xff000000;
  let run: u32 = 0;
  const pixelCount: u32 = tw * th;

  for (let i: u32 = 0; i < pixelCount; i++) {
    const off: usize = SHARP_OFF + (<usize>i << 2);
    const r: u8 = load<u8>(off + 0);
    const g: u8 = load<u8>(off + 1);
    const b: u8 = load<u8>(off + 2);
    const a: u8 = load<u8>(off + 3);
    const px: u32 = <u32>r | (<u32>g << 8) | (<u32>b << 16) | (<u32>a << 24);

    if (px == prevPx) {
      run++;
      if (run == 62 || i == pixelCount - 1) {
        store<u8>(OUTPUT_OFF + <usize>pos, <u8>(0xc0 | (run - 1)));
        pos++;
        run = 0;
      }
    } else {
      if (run > 0) {
        store<u8>(OUTPUT_OFF + <usize>pos, <u8>(0xc0 | (run - 1)));
        pos++;
        run = 0;
      }
      const idx: u32 = (<u32>r * 3 + <u32>g * 5 + <u32>b * 7 + <u32>a * 11) & 63;
      const idxPtr: usize = QOI_IDX_OFF + (<usize>idx << 2);
      if (load<u32>(idxPtr) == px) {
        store<u8>(OUTPUT_OFF + <usize>pos, <u8>idx);
        pos++;
      } else {
        store<u32>(idxPtr, px);
        if (a == pa) {
          const vr: i32 = <i32><i8>(r - pr);
          const vg: i32 = <i32><i8>(g - pg);
          const vb: i32 = <i32><i8>(b - pb);
          const vgR: i32 = <i32><i8>(vr - vg);
          const vgB: i32 = <i32><i8>(vb - vg);
          if (vr >= -2 && vr <= 1 && vg >= -2 && vg <= 1 && vb >= -2 && vb <= 1) {
            store<u8>(OUTPUT_OFF + <usize>pos, <u8>(0x40 | ((vr + 2) << 4) | ((vg + 2) << 2) | (vb + 2)));
            pos++;
          } else if (vg >= -32 && vg <= 31 && vgR >= -8 && vgR <= 7 && vgB >= -8 && vgB <= 7) {
            store<u8>(OUTPUT_OFF + <usize>pos, <u8>(0x80 | (vg + 32)));
            pos++;
            store<u8>(OUTPUT_OFF + <usize>pos, <u8>(((vgR + 8) << 4) | (vgB + 8)));
            pos++;
          } else {
            store<u8>(OUTPUT_OFF + <usize>pos, 0xfe); pos++;
            store<u8>(OUTPUT_OFF + <usize>pos, r); pos++;
            store<u8>(OUTPUT_OFF + <usize>pos, g); pos++;
            store<u8>(OUTPUT_OFF + <usize>pos, b); pos++;
          }
        } else {
          store<u8>(OUTPUT_OFF + <usize>pos, 0xff); pos++;
          store<u8>(OUTPUT_OFF + <usize>pos, r); pos++;
          store<u8>(OUTPUT_OFF + <usize>pos, g); pos++;
          store<u8>(OUTPUT_OFF + <usize>pos, b); pos++;
          store<u8>(OUTPUT_OFF + <usize>pos, a); pos++;
        }
      }
      pr = r;
      pg = g;
      pb = b;
      pa = a;
      prevPx = px;
    }
  }

  for (let i: u32 = 0; i < 7; i++) {
    store<u8>(OUTPUT_OFF + <usize>pos, 0);
    pos++;
  }
  store<u8>(OUTPUT_OFF + <usize>pos, 1);
  pos++;
  return pos;
}

export function get_input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function get_output_ptr(): u32 {
  return <u32>OUTPUT_OFF;
}

export function get_result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

export function photo_thumbnail(width: u32, height: u32, orient: u32): u32 {
  store<u32>(RESULT_OFF + 0, 0);
  store<u32>(RESULT_OFF + 4, 0);
  store<u32>(RESULT_OFF + 8, 0);
  store<u32>(RESULT_OFF + 12, 0);

  if (width < 4 || height < 4 || (width & 1) != 0 || (height & 1) != 0) return 0;
  if (width * height > MAX_PIXELS) return 0;

  stageExifOrient(width, height, orient);
  const ow: u32 = gOw;
  const oh: u32 = gOh;

  const tw: u32 = ow >> 1;
  const th: u32 = oh >> 1;
  stageLanczos3Horiz(ow, oh, tw);
  stageLanczos3Vert(tw, oh, th);
  stageUnsharpMask(tw, th);

  const encodedBytes: u32 = stageQoiEncode(tw, th);
  let qoiHash: u32 = 0x811c9dc5;
  for (let i: u32 = 0; i < encodedBytes; i++) {
    qoiHash = (qoiHash ^ <u32>load<u8>(OUTPUT_OFF + <usize>i)) * 0x01000193;
  }

  store<u32>(RESULT_OFF + 0, tw);
  store<u32>(RESULT_OFF + 4, th);
  store<u32>(RESULT_OFF + 8, encodedBytes);
  store<u32>(RESULT_OFF + 12, qoiHash);
  return qoiHash;
}
