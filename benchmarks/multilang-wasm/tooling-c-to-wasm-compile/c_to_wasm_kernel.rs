#![no_std]

use core::ptr::addr_of_mut;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Self-hosted C-to-Wasm batch compiler kernel — Rust / Linear-Memory Wasm
//
// Bit-identical mirror of c_to_wasm_kernel.c and
// benchmarks/base/tooling-c-to-wasm-compile/compiler-js.js.

const MAX_BATCH_BYTES: usize = 16384;
const MAX_OUT_BYTES: usize = 16384;
const MAX_EXPR_BYTES: usize = 2048;
const MAX_MOD_BYTES: usize = 4096;

static mut INPUT_BUF: [u8; MAX_BATCH_BYTES] = [0; MAX_BATCH_BYTES];
static mut OUTPUT_BUF: [u8; MAX_OUT_BYTES] = [0; MAX_OUT_BYTES];
static mut RESULT_BUF: [u32; 6] = [0; 6];
static mut EXPR_BUF: [u8; MAX_EXPR_BYTES] = [0; MAX_EXPR_BYTES];
static mut MOD_BUF: [u8; MAX_MOD_BYTES] = [0; MAX_MOD_BYTES];

struct ParserState {
    src: *const u8,
    len: usize,
    pos: usize,
    base: u32,
    expr: *mut u8,
    expr_len: usize,
    tokens: u32,
    ast: u32,
    instructions: u32,
    error: i32,
}

#[inline(always)]
fn is_space(c: u8) -> bool {
    c == 9 || c == 10 || c == 13 || c == 32
}

#[inline(always)]
fn is_alpha(c: u8) -> bool {
    (c >= b'A' && c <= b'Z') || (c >= b'a' && c <= b'z') || c == b'_'
}

#[inline(always)]
fn is_digit(c: u8) -> bool {
    c >= b'0' && c <= b'9'
}

#[inline(always)]
fn is_ascii(c: u8) -> bool {
    c == 9 || c == 10 || c == 13 || (c >= 32 && c <= 126)
}

unsafe fn bytes_equal(a: *const u8, b: &[u8]) -> bool {
    let mut i = 0;
    while i < b.len() {
        if *a.add(i) != *b.as_ptr().add(i) {
            return false;
        }
        i += 1;
    }
    true
}

impl ParserState {
    #[inline(always)]
    unsafe fn skip_ws(&mut self) {
        while self.pos < self.len && is_space(*self.src.add(self.pos)) {
            self.pos += 1;
        }
    }

    unsafe fn consume_char(&mut self, c: u8) -> bool {
        self.skip_ws();
        if self.pos >= self.len || *self.src.add(self.pos) != c {
            return false;
        }
        self.pos += 1;
        self.tokens += 1;
        true
    }

    unsafe fn consume_pair(&mut self, a: u8, b: u8) -> bool {
        self.skip_ws();
        if self.pos + 1 >= self.len
            || *self.src.add(self.pos) != a
            || *self.src.add(self.pos + 1) != b
        {
            return false;
        }
        self.pos += 2;
        self.tokens += 1;
        true
    }

    unsafe fn consume_word(&mut self, word: &[u8]) -> bool {
        self.skip_ws();
        let n = word.len();
        if self.pos + n > self.len || !bytes_equal(self.src.add(self.pos), word) {
            return false;
        }
        if self.pos + n < self.len {
            let next = *self.src.add(self.pos + n);
            if is_alpha(next) || is_digit(next) {
                return false;
            }
        }
        self.pos += n;
        self.tokens += 1;
        true
    }

    #[inline(always)]
    unsafe fn emit_byte(&mut self, value: u8) {
        if self.expr_len < MAX_EXPR_BYTES {
            *self.expr.add(self.expr_len) = value;
            self.expr_len += 1;
        } else {
            self.error = -20;
        }
    }

    unsafe fn emit_sleb(&mut self, mut value: i32) {
        loop {
            let mut byte = (value & 0x7f) as u8;
            value >>= 7;
            let sign = (byte & 0x40) != 0;
            let more = !((value == 0 && !sign) || (value == -1 && sign));
            if more {
                byte |= 0x80;
            }
            self.emit_byte(byte);
            if !more {
                break;
            }
        }
    }

    unsafe fn emit_const(&mut self, value: u32) {
        self.emit_byte(0x41);
        self.emit_sleb(value as i32);
        self.ast += 1;
        self.instructions += 1;
    }

    unsafe fn parse_primary(&mut self, value: &mut u32) -> bool {
        self.skip_ws();
        if self.consume_char(b'(') {
            return self.parse_or(value) && self.consume_char(b')');
        }
        if self.consume_char(b'-') {
            self.emit_byte(0x41);
            self.emit_byte(0x00);
            self.instructions += 1;
            if !self.parse_primary(value) {
                return false;
            }
            self.emit_byte(0x6b);
            self.ast += 1;
            self.instructions += 1;
            *value = 0u32.wrapping_sub(*value);
            return true;
        }
        if self.pos < self.len && is_digit(*self.src.add(self.pos)) {
            let mut parsed: u32 = 0;
            while self.pos < self.len && is_digit(*self.src.add(self.pos)) {
                let digit = (*self.src.add(self.pos) - b'0') as u32;
                self.pos += 1;
                if parsed > 214_748_364 || (parsed == 214_748_364 && digit > 7) {
                    return false;
                }
                parsed = parsed * 10 + digit;
            }
            self.tokens += 1;
            self.emit_const(parsed);
            *value = parsed;
            return true;
        }
        if self.consume_word(b"BASE") {
            let b = self.base;
            self.emit_const(b);
            *value = b;
            return true;
        }
        false
    }

    unsafe fn parse_mul(&mut self, value: &mut u32) -> bool {
        if !self.parse_primary(value) {
            return false;
        }
        while self.consume_char(b'*') {
            let mut right: u32 = 0;
            if !self.parse_primary(&mut right) {
                return false;
            }
            self.emit_byte(0x6c);
            self.ast += 1;
            self.instructions += 1;
            *value = (*value).wrapping_mul(right);
        }
        true
    }

    unsafe fn parse_add(&mut self, value: &mut u32) -> bool {
        if !self.parse_mul(value) {
            return false;
        }
        loop {
            self.skip_ws();
            let op = if self.pos < self.len {
                *self.src.add(self.pos)
            } else {
                0
            };
            if op != b'+' && op != b'-' {
                break;
            }
            self.pos += 1;
            self.tokens += 1;
            let mut right: u32 = 0;
            if !self.parse_mul(&mut right) {
                return false;
            }
            self.emit_byte(if op == b'+' { 0x6a } else { 0x6b });
            self.ast += 1;
            self.instructions += 1;
            *value = if op == b'+' {
                (*value).wrapping_add(right)
            } else {
                (*value).wrapping_sub(right)
            };
        }
        true
    }

    unsafe fn parse_shift(&mut self, value: &mut u32) -> bool {
        if !self.parse_add(value) {
            return false;
        }
        loop {
            let opcode = if self.consume_pair(b'<', b'<') {
                0x74u8
            } else if self.consume_pair(b'>', b'>') {
                0x75u8
            } else {
                break;
            };
            let mut right: u32 = 0;
            if !self.parse_add(&mut right) || right >= 32 {
                return false;
            }
            self.emit_byte(opcode);
            self.ast += 1;
            self.instructions += 1;
            *value = if opcode == 0x74 {
                (*value).wrapping_shl(right)
            } else {
                ((*value as i32).wrapping_shr(right)) as u32
            };
        }
        true
    }

    unsafe fn parse_and(&mut self, value: &mut u32) -> bool {
        if !self.parse_shift(value) {
            return false;
        }
        while self.consume_char(b'&') {
            let mut right: u32 = 0;
            if !self.parse_shift(&mut right) {
                return false;
            }
            self.emit_byte(0x71);
            self.ast += 1;
            self.instructions += 1;
            *value &= right;
        }
        true
    }

    unsafe fn parse_xor(&mut self, value: &mut u32) -> bool {
        if !self.parse_and(value) {
            return false;
        }
        while self.consume_char(b'^') {
            let mut right: u32 = 0;
            if !self.parse_and(&mut right) {
                return false;
            }
            self.emit_byte(0x73);
            self.ast += 1;
            self.instructions += 1;
            *value ^= right;
        }
        true
    }

    unsafe fn parse_or(&mut self, value: &mut u32) -> bool {
        if !self.parse_xor(value) {
            return false;
        }
        while self.consume_char(b'|') {
            let mut right: u32 = 0;
            if !self.parse_xor(&mut right) {
                return false;
            }
            self.emit_byte(0x72);
            self.ast += 1;
            self.instructions += 1;
            *value |= right;
        }
        true
    }
}

unsafe fn put_uleb(out: *mut u8, mut pos: usize, mut value: u32) -> usize {
    loop {
        let mut b = (value & 0x7f) as u8;
        value >>= 7;
        if value != 0 {
            b |= 0x80;
        }
        *out.add(pos) = b;
        pos += 1;
        if value == 0 {
            break;
        }
    }
    pos
}

unsafe fn put_bytes(out: *mut u8, mut pos: usize, src: *const u8, count: usize) -> usize {
    let mut i = 0;
    while i < count {
        *out.add(pos) = *src.add(i);
        pos += 1;
        i += 1;
    }
    pos
}

static MAGIC: [u8; 8] = [0, 97, 115, 109, 1, 0, 0, 0];
static TYPE_SEC: [u8; 7] = [1, 5, 1, 0x60, 0, 1, 0x7f];
static FUNC_SEC: [u8; 4] = [3, 2, 1, 0];
static EXPORT_SEC: [u8; 10] = [7, 8, 1, 4, b't', b'e', b's', b't', 0, 0];

unsafe fn compile_one(
    source: *const u8,
    source_len: usize,
    header: *const u8,
    header_len: usize,
    out: *mut u8,
    capacity: usize,
    state: &mut ParserState,
) -> i32 {
    state.error = 0;
    state.expr_len = 0;
    state.tokens = 0;
    state.ast = 2;
    state.instructions = 0;

    let mut i = 0;
    while i < source_len {
        if !is_ascii(*source.add(i)) {
            return -9;
        }
        i += 1;
    }
    if source_len < 21 || !bytes_equal(source, b"#include \"fixture.h\"\n") {
        return -1;
    }
    i = 0;
    while i < header_len {
        if !is_ascii(*header.add(i)) {
            return -10;
        }
        i += 1;
    }
    if header_len < 15
        || !bytes_equal(header, b"#define BASE ")
        || *header.add(header_len - 1) != b'\n'
    {
        return -2;
    }

    let mut hp = 13usize;
    let mut negative = false;
    if *header.add(hp) == b'-' {
        negative = true;
        hp += 1;
    }
    if hp >= header_len - 1 || !is_digit(*header.add(hp)) {
        return -3;
    }
    let mut base: u32 = 0;
    let max_last: u32 = if negative { 8 } else { 7 };
    while hp < header_len - 1 && is_digit(*header.add(hp)) {
        let digit = (*header.add(hp) - b'0') as u32;
        hp += 1;
        if base > 214_748_364 || (base == 214_748_364 && digit > max_last) {
            return -4;
        }
        base = base * 10 + digit;
    }
    if hp != header_len - 1 {
        return -5;
    }
    state.base = if negative { 0u32.wrapping_sub(base) } else { base };
    state.src = source.add(21);
    state.len = source_len - 21;
    state.pos = 0;

    let mut expr_val: u32 = 0;
    if !state.consume_word(b"int")
        || !state.consume_word(b"test")
        || !state.consume_char(b'(')
        || !state.consume_word(b"void")
        || !state.consume_char(b')')
        || !state.consume_char(b'{')
        || !state.consume_word(b"return")
        || !state.parse_or(&mut expr_val)
        || !state.consume_char(b';')
        || !state.consume_char(b'}')
    {
        return -6;
    }
    state.skip_ws();
    if state.pos != state.len || state.error != 0 {
        return -7;
    }

    let body_len = 1 + state.expr_len + 1;
    let body_leb_len = if body_len < 128 { 1 } else { 2 };
    let code_payload_len = 1 + body_leb_len + body_len;
    let total = 8 + 7 + 4 + 10 + 1 + (if code_payload_len < 128 { 1 } else { 2 }) + code_payload_len;
    if capacity < total {
        return -8;
    }

    let mut p = 0usize;
    p = put_bytes(out, p, MAGIC.as_ptr(), 8);
    p = put_bytes(out, p, TYPE_SEC.as_ptr(), 7);
    p = put_bytes(out, p, FUNC_SEC.as_ptr(), 4);
    p = put_bytes(out, p, EXPORT_SEC.as_ptr(), 10);
    *out.add(p) = 10;
    p += 1;
    p = put_uleb(out, p, code_payload_len as u32);
    *out.add(p) = 1;
    p += 1;
    p = put_uleb(out, p, body_len as u32);
    *out.add(p) = 0;
    p += 1;
    p = put_bytes(out, p, state.expr, state.expr_len);
    *out.add(p) = 0x0b;
    p += 1;
    p as i32
}

#[inline(always)]
unsafe fn read_u32le(b: *const u8, p: usize) -> u32 {
    (*b.add(p) as u32)
        | ((*b.add(p + 1) as u32) << 8)
        | ((*b.add(p + 2) as u32) << 16)
        | ((*b.add(p + 3) as u32) << 24)
}

#[no_mangle]
pub extern "C" fn get_input_ptr() -> u32 {
    addr_of_mut!(INPUT_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn get_output_ptr() -> u32 {
    addr_of_mut!(OUTPUT_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn get_result_ptr() -> u32 {
    addr_of_mut!(RESULT_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn c_to_wasm_compile(batch_len: u32) -> i32 {
    let blen = batch_len as usize;
    if blen < 4 || blen > MAX_BATCH_BYTES {
        return -100;
    }
    unsafe {
        let inp = addr_of_mut!(INPUT_BUF) as *const u8;
        let out = addr_of_mut!(OUTPUT_BUF) as *mut u8;
        let res = addr_of_mut!(RESULT_BUF) as *mut u32;
        let mod_buf = addr_of_mut!(MOD_BUF) as *mut u8;

        let mut state = ParserState {
            src: inp,
            len: 0,
            pos: 0,
            base: 0,
            expr: addr_of_mut!(EXPR_BUF) as *mut u8,
            expr_len: 0,
            tokens: 0,
            ast: 0,
            instructions: 0,
            error: 0,
        };

        let count = read_u32le(inp, 0);
        let mut pos = 4usize;
        let mut out_pos = 0usize;
        let mut total_tokens: u32 = 0;
        let mut total_ast: u32 = 0;
        let mut total_insns: u32 = 0;
        let mut fnv: u32 = 0x811c_9dc5;

        let mut idx: u32 = 0;
        while idx < count {
            if pos + 8 > blen {
                return -101;
            }
            let src_len = read_u32le(inp, pos) as usize;
            let hdr_len = read_u32le(inp, pos + 4) as usize;
            pos += 8;
            if pos + src_len + hdr_len > blen {
                return -102;
            }
            let src = inp.add(pos);
            let hdr = src.add(src_len);
            pos += src_len + hdr_len;

            let mod_len = compile_one(src, src_len, hdr, hdr_len, mod_buf, MAX_MOD_BYTES, &mut state);
            if mod_len <= 0 {
                return mod_len;
            }
            let mlen = mod_len as usize;
            if out_pos + mlen > MAX_OUT_BYTES {
                return -103;
            }
            let mut j = 0usize;
            while j < mlen {
                let byte = *mod_buf.add(j);
                *out.add(out_pos) = byte;
                out_pos += 1;
                fnv = (fnv ^ (byte as u32)).wrapping_mul(0x0100_0193);
                j += 1;
            }
            total_tokens = total_tokens.wrapping_add(state.tokens);
            total_ast = total_ast.wrapping_add(state.ast);
            total_insns = total_insns.wrapping_add(state.instructions);
            idx += 1;
        }

        *res.add(0) = count;
        *res.add(1) = out_pos as u32;
        *res.add(2) = total_tokens;
        *res.add(3) = total_ast;
        *res.add(4) = total_insns;
        *res.add(5) = fnv;
        out_pos as i32
    }
}
