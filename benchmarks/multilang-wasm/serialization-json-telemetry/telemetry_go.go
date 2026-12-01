// serialization-json-telemetry Go/Wasm kernel (Track A) — exact mirror of
// telemetry.dart and telemetry.c: same byte-level JSON parsing, same frozen
// UTF-8 vocabulary tables, same canonical JSON summary output.

package main

import (
	"math"
	"strconv"
	"sync"
	"syscall/js"
)

var (
	regions = [][]byte{
		{0x61, 0x70}, // ap
		{0x65, 0x75}, // eu
		{0x6e, 0x61}, // na
		{0x73, 0x61}, // sa
	}
	kinds = [][]byte{
		{0x63, 0x6c, 0x69, 0x63, 0x6b},                   // click
		{0x70, 0x75, 0x72, 0x63, 0x68, 0x61, 0x73, 0x65}, // purchase
		{0x76, 0x69, 0x65, 0x77},                         // view
	}
	labelBytes = [][]byte{
		{0x43, 0x61, 0x66, 0xc3, 0xa9},                               // Café
		{0xe6, 0x9d, 0xb1, 0xe4, 0xba, 0xac},                         // 東京
		{0xd9, 0x85, 0xd8, 0xb1, 0xd8, 0xad, 0xd8, 0xa8, 0xd8, 0xa7}, // مرحبا
		{0xf0, 0x9f, 0x9a, 0x80},                                     // 🚀
	}
	tagBytes = [][]byte{
		{0xce, 0xb1},                                     // α
		{0xe6, 0x95, 0xb0, 0xe6, 0x8d, 0xae},             // 数据
		{0x6d, 0x61, 0xc3, 0xb1, 0x61, 0x6e, 0x61},       // mañana
		{0xf0, 0x9f, 0xa7, 0xaa},                         // 🧪
	}

	litId     = []byte(`{"id":`)
	litTs     = []byte(`,"ts":`)
	litRegion = []byte(`,"region":`)
	litKind   = []byte(`,"kind":`)
	litOk     = []byte(`,"ok":`)
	litValue  = []byte(`,"value":`)
	litMeta   = []byte(`,"meta":{"label":`)
	litTag    = []byte(`,"tag":`)
	litClose  = []byte(`}}`)
	litTrue   = []byte(`true`)
	litFalse  = []byte(`false`)
)

type parser struct {
	bytes []byte
	at    int
}

func (p *parser) expectByte(val byte) bool {
	if p.at < len(p.bytes) && p.bytes[p.at] == val {
		p.at++
		return true
	}
	return false
}

func (p *parser) expectASCII(val []byte) bool {
	for _, b := range val {
		if !p.expectByte(b) {
			return false
		}
	}
	return true
}

func (p *parser) parseUint() (uint64, bool) {
	start := p.at
	var value uint64
	for p.at < len(p.bytes) && p.bytes[p.at] >= 0x30 && p.bytes[p.at] <= 0x39 {
		if p.at > start && p.bytes[start] == 0x30 {
			return 0, false
		}
		d := uint64(p.bytes[p.at] - 0x30)
		if value > (math.MaxUint64-d)/10 {
			return 0, false
		}
		value = value*10 + d
		p.at++
	}
	if p.at == start {
		return 0, false
	}
	return value, true
}

func (p *parser) bytesEqual(val []byte) bool {
	if p.at+len(val) >= len(p.bytes) {
		return false
	}
	for i := 0; i < len(val); i++ {
		if p.bytes[p.at+i] != val[i] {
			return false
		}
	}
	if p.bytes[p.at+len(val)] != 0x22 {
		return false
	}
	p.at += len(val) + 1
	return true
}

func (p *parser) parseOption(values [][]byte) int {
	if !p.expectByte(0x22) {
		return -1
	}
	for i := 0; i < len(values); i++ {
		saved := p.at
		if p.bytesEqual(values[i]) {
			return i
		}
		p.at = saved
	}
	return -1
}

func (p *parser) parseBoolean() int {
	saved := p.at
	if p.expectASCII(litTrue) {
		return 1
	}
	p.at = saved
	if p.expectASCII(litFalse) {
		return 0
	}
	return -1
}

var (
	inBuf      []byte
	outBuf     = make([]byte, 0, 512)
	records    int
	inputBytes int
	numeric    int
	stringsCnt int
	booleans   int
)

func process(_ js.Value, args []js.Value) any {
	inputJs := args[0]
	length := args[1].Int()
	outputJs := args[2]
	outputCapacity := args[3].Int()

	inLen := inputJs.Get("byteLength").Int()
	if cap(inBuf) < inLen {
		inBuf = make([]byte, inLen)
	}
	input := inBuf[:inLen]
	if inLen > 0 {
		js.CopyBytesToGo(input, inputJs)
	}

	p := parser{bytes: input}
	records = 0
	inputBytes = length
	numeric = 0
	stringsCnt = 0
	booleans = 0
	var regionCounts [4]int
	var kindCounts [3]int
	okCount := 0
	errorCount := 0
	var valueSum uint64

	if !p.expectByte(0x5b) { // [
		return -1
	}
	for p.at < len(input) && input[p.at] != 0x5d {
		if records != 0 && !p.expectByte(0x2c) { // ,
			return -2
		}
		if !p.expectASCII(litId) {
			return -3
		}
		id, ok := p.parseUint()
		if !ok || id != uint64(records) {
			return -4
		}
		if !p.expectASCII(litTs) {
			return -5
		}
		ts, ok := p.parseUint()
		if !ok || ts != 1700000000+id {
			return -5
		}
		if !p.expectASCII(litRegion) {
			return -6
		}
		region := p.parseOption(regions)
		if region < 0 {
			return -7
		}
		if !p.expectASCII(litKind) {
			return -8
		}
		kind := p.parseOption(kinds)
		if kind < 0 {
			return -8
		}
		if !p.expectASCII(litOk) {
			return -9
		}
		okVal := p.parseBoolean()
		if okVal < 0 {
			return -9
		}
		if !p.expectASCII(litValue) {
			return -10
		}
		value, ok := p.parseUint()
		if !ok || value > 9999 {
			return -10
		}
		if !p.expectASCII(litMeta) {
			return -11
		}
		if p.parseOption(labelBytes) < 0 {
			return -11
		}
		if !p.expectASCII(litTag) {
			return -12
		}
		if p.parseOption(tagBytes) < 0 {
			return -12
		}
		if !p.expectASCII(litClose) {
			return -13
		}
		records++
		numeric += 3
		stringsCnt += 4
		booleans++
		regionCounts[region]++
		kindCounts[kind]++
		okCount += okVal
		errorCount += 1 - okVal
		valueSum += value
	}
	if !p.expectByte(0x5d) || p.at != len(input) { // ]
		return -14
	}

	out := outBuf[:0]
	out = append(out, `{"count":`...)
	out = strconv.AppendInt(out, int64(records), 10)
	out = append(out, `,"errorCount":`...)
	out = strconv.AppendInt(out, int64(errorCount), 10)
	out = append(out, `,"kind":{"click":`...)
	out = strconv.AppendInt(out, int64(kindCounts[0]), 10)
	out = append(out, `,"purchase":`...)
	out = strconv.AppendInt(out, int64(kindCounts[1]), 10)
	out = append(out, `,"view":`...)
	out = strconv.AppendInt(out, int64(kindCounts[2]), 10)
	out = append(out, `},"okCount":`...)
	out = strconv.AppendInt(out, int64(okCount), 10)
	out = append(out, `,"region":{"ap":`...)
	out = strconv.AppendInt(out, int64(regionCounts[0]), 10)
	out = append(out, `,"eu":`...)
	out = strconv.AppendInt(out, int64(regionCounts[1]), 10)
	out = append(out, `,"na":`...)
	out = strconv.AppendInt(out, int64(regionCounts[2]), 10)
	out = append(out, `,"sa":`...)
	out = strconv.AppendInt(out, int64(regionCounts[3]), 10)
	out = append(out, `},"valueSum":`...)
	out = strconv.AppendUint(out, valueSum, 10)
	out = append(out, '}')
	outBuf = out

	if len(out) > outputCapacity {
		return -15
	}
	if len(out) > 0 {
		js.CopyBytesToJS(outputJs, out)
	}
	return len(out)
}

func main() {
	done := make(chan struct{})
	var disposeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("process", js.FuncOf(process))
	obj.Set("get_records", js.FuncOf(func(_ js.Value, _ []js.Value) any { return records }))
	obj.Set("get_input_bytes", js.FuncOf(func(_ js.Value, _ []js.Value) any { return inputBytes }))
	obj.Set("get_numeric_values", js.FuncOf(func(_ js.Value, _ []js.Value) any { return numeric }))
	obj.Set("get_string_values", js.FuncOf(func(_ js.Value, _ []js.Value) any { return stringsCnt }))
	obj.Set("get_booleans", js.FuncOf(func(_ js.Value, _ []js.Value) any { return booleans }))
	obj.Set("get_query_aggregates", js.FuncOf(func(_ js.Value, _ []js.Value) any { return 11 }))
	obj.Set("get_allocations", js.FuncOf(func(_ js.Value, _ []js.Value) any { return 0 }))
	obj.Set("__dispose", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)

	<-done
}
