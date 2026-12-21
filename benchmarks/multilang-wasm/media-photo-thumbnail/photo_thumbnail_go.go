// media-photo-thumbnail Go / Wasm (GOOS=js GOARCH=wasm) Track A kernel —
// exact mirror of photo_thumbnail.c and photo_thumbnail.dart.
//
// Fixed-point integer pipeline on a 640x480 RGBA photo:
//   1. EXIF auto-orient (640x480 -> 480x640 for orient = 6)
//   2. Separable Q12 6-tap Lanczos-3 resize (480x640 -> 240x320)
//   3. 3x3 unsharp-mask sharpen filter (240x320 -> 240x320)
//   4. Spec-compliant QOI binary encode + FNV-1a checksum over QOI bytes
//
// The harness calls stage_photo_thumbnail once and times
// photo_thumbnail_staged: the kernel runs on a copy of the photo in Go
// memory, as the linear-memory variants run on a copy in their memory.

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	maxPixels      = 640 * 480
	maxInputBytes  = maxPixels * 4
	maxHorizBytes  = (maxPixels / 2) * 4
	maxThumbBytes  = (maxPixels / 4) * 4
	maxOutputBytes = (maxPixels/4)*5 + 32

	l3W0 = int32(100)
	l3W1 = int32(-557)
	l3W2 = int32(2505)
)

type photoThumbnailState struct {
	input32   [maxPixels]uint32
	orient32  [maxPixels]uint32
	horizBuf  [maxHorizBytes]byte
	vertBuf   [maxThumbBytes]byte
	sharpBuf  [maxThumbBytes]byte
	outputBuf [maxOutputBytes]byte
	qoiIndex  [64]uint32
}

var (
	// The buffers the kernel works on, as the statics of photo_thumbnail.c.
	// input32 holds the staged photo.
	thumbnail photoThumbnailState

	// The staged width, height and orientation.
	stagedWidth  int
	stagedHeight int
	stagedOrient int
)

func clamp255(v int32) byte {
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return byte(v)
}

func (s *photoThumbnailState) stageExifOrient(width, height, orient int) {
	src32 := s.input32[:]
	dst32 := s.orient32[:]

	if orient == 6 {
		ow := height
		for sy := 0; sy < height; sy++ {
			dx := height - 1 - sy
			srcRow := sy * width
			for sx := 0; sx < width; sx++ {
				dst32[sx*ow+dx] = src32[srcRow+sx]
			}
		}
	} else if orient == 8 {
		ow := height
		for sy := 0; sy < height; sy++ {
			srcRow := sy * width
			for sx := 0; sx < width; sx++ {
				dst32[(width-1-sx)*ow+sy] = src32[srcRow+sx]
			}
		}
	} else if orient == 3 {
		total := width * height
		for i := 0; i < total; i++ {
			dst32[total-1-i] = src32[i]
		}
	} else {
		total := width * height
		copy(dst32[:total], src32[:total])
	}
}

func (s *photoThumbnailState) stageLanczos3Horiz(orient []byte, ow, oh, tw int) {
	srcStride := ow * 4
	dstStride := tw * 4
	horiz := s.horizBuf[:]

	for y := 0; y < oh; y++ {
		sRow := y * srcStride
		dRow := y * dstStride
		for x := 0; x < tw; x++ {
			base := x * 2
			x0 := base - 2
			if x0 < 0 {
				x0 = 0
			}
			x1 := base - 1
			if x1 < 0 {
				x1 = 0
			}
			x2 := base
			x3 := base + 1
			x4 := base + 2
			if x4 >= ow {
				x4 = ow - 1
			}
			x5 := base + 3
			if x5 >= ow {
				x5 = ow - 1
			}

			p0 := sRow + x0*4
			p1 := sRow + x1*4
			p2 := sRow + x2*4
			p3 := sRow + x3*4
			p4 := sRow + x4*4
			p5 := sRow + x5*4
			dst := dRow + x*4

			for c := 0; c < 4; c++ {
				sum := (int32(orient[p0+c])+int32(orient[p5+c]))*l3W0 +
					(int32(orient[p1+c])+int32(orient[p4+c]))*l3W1 +
					(int32(orient[p2+c])+int32(orient[p3+c]))*l3W2
				horiz[dst+c] = clamp255((sum + 2048) >> 12)
			}
		}
	}
}

func (s *photoThumbnailState) stageLanczos3Vert(tw, oh, th int) {
	stride := tw * 4
	horiz := s.horizBuf[:]
	vert := s.vertBuf[:]

	for y := 0; y < th; y++ {
		base := y * 2
		y0 := base - 2
		if y0 < 0 {
			y0 = 0
		}
		y1 := base - 1
		if y1 < 0 {
			y1 = 0
		}
		y2 := base
		y3 := base + 1
		y4 := base + 2
		if y4 >= oh {
			y4 = oh - 1
		}
		y5 := base + 3
		if y5 >= oh {
			y5 = oh - 1
		}

		r0 := y0 * stride
		r1 := y1 * stride
		r2 := y2 * stride
		r3 := y3 * stride
		r4 := y4 * stride
		r5 := y5 * stride
		dst := y * stride

		for i := 0; i < stride; i++ {
			sum := (int32(horiz[r0+i])+int32(horiz[r5+i]))*l3W0 +
				(int32(horiz[r1+i])+int32(horiz[r4+i]))*l3W1 +
				(int32(horiz[r2+i])+int32(horiz[r3+i]))*l3W2
			vert[dst+i] = clamp255((sum + 2048) >> 12)
		}
	}
}

func (s *photoThumbnailState) stageUnsharpMask(tw, th int) {
	stride := tw * 4
	vert := s.vertBuf[:]
	sharp := s.sharpBuf[:]

	for y := 0; y < th; y++ {
		ym1 := 0
		if y > 0 {
			ym1 = y - 1
		}
		yp1 := th - 1
		if y+1 < th {
			yp1 = y + 1
		}
		rm1 := ym1 * stride
		r0 := y * stride
		rp1 := yp1 * stride
		dst := y * stride

		for x := 0; x < tw; x++ {
			xm1 := 0
			if x > 0 {
				xm1 = (x - 1) * 4
			}
			x0 := x * 4
			xp1 := (tw - 1) * 4
			if x+1 < tw {
				xp1 = (x + 1) * 4
			}

			for c := 0; c < 4; c++ {
				diag := int32(vert[rm1+xm1+c]) +
					int32(vert[rm1+xp1+c]) +
					int32(vert[rp1+xm1+c]) +
					int32(vert[rp1+xp1+c])
				axial := int32(vert[rm1+x0+c]) +
					int32(vert[rp1+x0+c]) +
					int32(vert[r0+xm1+c]) +
					int32(vert[r0+xp1+c])
				acc := int32(vert[r0+x0+c])*28 - (axial << 1) - diag
				sharp[dst+x0+c] = clamp255((acc + 8) >> 4)
			}
		}
	}
}

func (s *photoThumbnailState) stageQoiEncode(tw, th int) int {
	out := s.outputBuf[:]
	sharp := s.sharpBuf[:]
	index := s.qoiIndex[:]

	out[0] = 0x71
	out[1] = 0x6f
	out[2] = 0x69
	out[3] = 0x66
	out[4] = byte((tw >> 24) & 0xff)
	out[5] = byte((tw >> 16) & 0xff)
	out[6] = byte((tw >> 8) & 0xff)
	out[7] = byte(tw & 0xff)
	out[8] = byte((th >> 24) & 0xff)
	out[9] = byte((th >> 16) & 0xff)
	out[10] = byte((th >> 8) & 0xff)
	out[11] = byte(th & 0xff)
	out[12] = 4
	out[13] = 0
	pos := 14

	clear(index)

	var pr, pg, pb byte
	pa := byte(255)
	prevPx := uint32(0xff000000)
	run := 0
	pixelCount := tw * th

	for i := 0; i < pixelCount; i++ {
		off := i * 4
		r := sharp[off]
		g := sharp[off+1]
		b := sharp[off+2]
		a := sharp[off+3]
		px := uint32(r) | (uint32(g) << 8) | (uint32(b) << 16) | (uint32(a) << 24)

		if px == prevPx {
			run++
			if run == 62 || i == pixelCount-1 {
				out[pos] = byte(0xc0 | (run - 1))
				pos++
				run = 0
			}
		} else {
			if run > 0 {
				out[pos] = byte(0xc0 | (run - 1))
				pos++
				run = 0
			}
			idx := (uint32(r)*3 + uint32(g)*5 + uint32(b)*7 + uint32(a)*11) & 63
			if index[idx] == px {
				out[pos] = byte(idx)
				pos++
			} else {
				index[idx] = px
				if a == pa {
					vr := int8(r - pr)
					vg := int8(g - pg)
					vb := int8(b - pb)
					vgR := int8(vr - vg)
					vgB := int8(vb - vg)
					if vr >= -2 && vr <= 1 && vg >= -2 && vg <= 1 && vb >= -2 && vb <= 1 {
						out[pos] = 0x40 | (byte(vr+2) << 4) | (byte(vg+2) << 2) | byte(vb+2)
						pos++
					} else if vg >= -32 && vg <= 31 && vgR >= -8 && vgR <= 7 && vgB >= -8 && vgB <= 7 {
						out[pos] = 0x80 | byte(vg+32)
						out[pos+1] = (byte(vgR+8) << 4) | byte(vgB+8)
						pos += 2
					} else {
						out[pos] = 0xfe
						out[pos+1] = r
						out[pos+2] = g
						out[pos+3] = b
						pos += 4
					}
				} else {
					out[pos] = 0xff
					out[pos+1] = r
					out[pos+2] = g
					out[pos+3] = b
					out[pos+4] = a
					pos += 5
				}
			}
			pr = r
			pg = g
			pb = b
			pa = a
			prevPx = px
		}
	}

	for i := 0; i < 7; i++ {
		out[pos] = 0
		pos++
	}
	out[pos] = 1
	pos++
	return pos
}

// stagePhotoThumbnail copies the photo into Go memory and remembers the
// width, height and orientation. The harness calls it once, before timing,
// the way it writes the photo into a linear-memory module. A photo of a size
// the kernel rejects is not copied: it would not fit the buffer.
func stagePhotoThumbnail(rgbaJs js.Value, width, height, orient int) {
	stagedWidth = width
	stagedHeight = height
	stagedOrient = orient
	if width < 4 || height < 4 || (width&1) != 0 || (height&1) != 0 {
		return
	}
	pixels := width * height
	if pixels > maxPixels {
		return
	}

	inputBytes := unsafe.Slice((*byte)(unsafe.Pointer(&thumbnail.input32[0])), pixels*4)
	js.CopyBytesToGo(inputBytes, rgbaJs)
}

// photoThumbnailStaged is the timed entry point: the kernel on the staged
// photo. It is a Wasm export, which the page calls directly, like a C export.
// A function published through js.FuncOf is dispatched through wasm_exec.js
// and the Go scheduler on every call; only the entry points that run once go
// that way. The kernel does not modify its input, so nothing is restored.
//
//go:wasmexport photo_thumbnail_staged
func photoThumbnailStaged() uint32 {
	return thumbnail.photoThumbnail(stagedWidth, stagedHeight, stagedOrient)
}

// photoThumbnail is the kernel, a mirror of photo_thumbnail.c: it runs on the
// photo in s.input32, as the C kernel runs on the photo in INPUT_BUF.
func (s *photoThumbnailState) photoThumbnail(width, height, orient int) uint32 {
	if width < 4 || height < 4 || (width&1) != 0 || (height&1) != 0 {
		return 0
	}
	pixels := width * height
	if pixels > maxPixels {
		return 0
	}

	ow, oh := width, height
	if orient == 6 || orient == 8 {
		ow, oh = height, width
	}
	s.stageExifOrient(width, height, orient)

	orientBytes := unsafe.Slice((*byte)(unsafe.Pointer(&s.orient32[0])), pixels*4)
	tw := ow >> 1
	th := oh >> 1
	s.stageLanczos3Horiz(orientBytes, ow, oh, tw)
	s.stageLanczos3Vert(tw, oh, th)
	s.stageUnsharpMask(tw, th)

	encodedBytes := s.stageQoiEncode(tw, th)
	qoiHash := uint32(0x811c9dc5)
	out := s.outputBuf[:encodedBytes]
	for i := 0; i < encodedBytes; i++ {
		qoiHash = (qoiHash ^ uint32(out[i])) * 0x01000193
	}
	return qoiHash
}

func main() {
	done := make(chan struct{})
	var disposeOnce sync.Once

	// photo_thumbnail stages and runs in one call, for callers that pass the
	// photo along. Nothing times it.
	photoFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stagePhotoThumbnail(args[0], args[1].Int(), args[2].Int(), args[3].Int())
		return photoThumbnailStaged()
	})
	stagePhotoFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stagePhotoThumbnail(args[0], args[1].Int(), args[2].Int(), args[3].Int())
		return nil
	})
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("photo_thumbnail", photoFn)
	obj.Set("stage_photo_thumbnail", stagePhotoFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	photoFn.Release()
	stagePhotoFn.Release()
	disposeFn.Release()
}
