#![no_std]

use core::ptr::addr_of_mut;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// HTTP/2, HPACK, QUIC, and QPACK state-machine kernel — Rust / Linear-Memory Wasm
//
// Bit-identical mirror of http2_quic_kernel.c and
// benchmarks/v1/network-http2-quic-state/engine.js.

const MAX_INPUT_BYTES: usize = 65536;
const STATE_WORDS: usize = 64;
const PENDING_CAP: usize = 1024;

const SCHEMA: usize = 0;
const RECORDS: usize = 1;
const BYTES: usize = 2;
const H2_FRAMES: usize = 3;
const H2_SETTINGS: usize = 4;
const H2_HEADERS: usize = 5;
const H2_CONT: usize = 6;
const H2_DATA: usize = 7;
const H2_WINDOW_UPDATE: usize = 8;
const H2_RST: usize = 9;
const HPACK_STATIC: usize = 10;
const HPACK_INSERTS: usize = 11;
const HPACK_HITS: usize = 12;
const HPACK_BYTES: usize = 13;
const H2_OPEN: usize = 14;
const H2_CLOSED: usize = 15;
const H2_DATA_BYTES: usize = 16;
const H2_WINDOW: usize = 17;
const QUIC_FRAMES: usize = 18;
const QUIC_STREAM: usize = 19;
const QUIC_ACK: usize = 20;
const QUIC_MAX_DATA: usize = 21;
const QUIC_RESET: usize = 22;
const QUIC_CLOSE: usize = 23;
const QPACK_CAP: usize = 24;
const QPACK_INSERTS: usize = 25;
const QPACK_DUPS: usize = 26;
const QPACK_BYTES: usize = 27;
const QUIC_STREAM_BYTES: usize = 28;
const QUIC_MAX_VALUE: usize = 29;
const EVENTS: usize = 30;
const ERRORS: usize = 31;
const EVENT_BASE: usize = 32;

static mut INPUT_BUF: [u8; MAX_INPUT_BYTES] = [0; MAX_INPUT_BYTES];
static mut RESULT_BUF: [u32; STATE_WORDS] = [0; STATE_WORDS];
static mut PENDING_BUF: [u8; PENDING_CAP] = [0; PENDING_CAP];

#[inline(always)]
unsafe fn r_get(o: *mut u32, idx: usize) -> u32 {
    *o.add(idx)
}

#[inline(always)]
unsafe fn r_set(o: *mut u32, idx: usize, v: u32) {
    *o.add(idx) = v;
}

#[inline(always)]
unsafe fn r_add(o: *mut u32, idx: usize, v: u32) {
    *o.add(idx) = (*o.add(idx)).wrapping_add(v);
}

#[inline(always)]
unsafe fn push_event(o: *mut u32, code: u32) {
    let i = r_get(o, EVENTS);
    r_set(o, EVENTS, i.wrapping_add(1));
    if i < 32 {
        r_set(o, EVENT_BASE + (i as usize), code);
    }
}

#[inline(always)]
unsafe fn fail_code(o: *mut u32, code: u32) {
    r_add(o, ERRORS, 1);
    push_event(o, 0x8000 | code);
}

#[inline(always)]
unsafe fn u24be(b: *const u8, p: usize) -> u32 {
    ((*b.add(p) as u32) << 16) | ((*b.add(p + 1) as u32) << 8) | (*b.add(p + 2) as u32)
}

#[inline(always)]
unsafe fn u32be(b: *const u8, p: usize) -> u32 {
    ((*b.add(p) as u32) << 24)
        | ((*b.add(p + 1) as u32) << 16)
        | ((*b.add(p + 2) as u32) << 8)
        | (*b.add(p + 3) as u32)
}

unsafe fn read_prefixed(
    b: *const u8,
    n: usize,
    p: &mut usize,
    prefix: u32,
    v: &mut u32,
) -> bool {
    if *p >= n {
        return false;
    }
    let mask = (1u32 << prefix) - 1;
    let mut val = (*b.add(*p) as u32) & mask;
    *p += 1;
    if val < mask {
        *v = val;
        return true;
    }
    let mut shift: u32 = 0;
    while *p < n && shift <= 28 {
        let x = *b.add(*p);
        *p += 1;
        val = val.wrapping_add(((x & 127) as u32) << shift);
        if (x & 128) == 0 {
            *v = val;
            return true;
        }
        shift += 7;
    }
    false
}

unsafe fn read_qvar(b: *const u8, n: usize, p: &mut usize, v: &mut u32) -> bool {
    if *p >= n {
        return false;
    }
    let f = *b.add(*p);
    let count = 1usize << ((f >> 6) as usize);
    if count > 4 || *p + count > n {
        return false;
    }
    let mut val = (f & 63) as u32;
    *p += 1;
    let mut i: usize = 1;
    while i < count {
        val = (val << 8) | (*b.add(*p) as u32);
        *p += 1;
        i += 1;
    }
    *v = val;
    true
}

unsafe fn parse_hpack(b: *const u8, n: usize, o: *mut u32) {
    let mut p: usize = 0;
    while p < n {
        let first = *b.add(p);
        if (first & 128) != 0 {
            let mut idx: u32 = 0;
            if !read_prefixed(b, n, &mut p, 7, &mut idx) || idx == 0 {
                fail_code(o, 11);
                return;
            }
            if idx <= 61 {
                r_add(o, HPACK_STATIC, 1);
            } else if idx <= 61u32.wrapping_add(r_get(o, HPACK_INSERTS)) {
                r_add(o, HPACK_HITS, 1);
            } else {
                fail_code(o, 12);
            }
            push_event(o, 0x1100 | (idx & 255));
            continue;
        }
        if (first & 64) != 0 {
            let mut ni: u32 = 0;
            if !read_prefixed(b, n, &mut p, 6, &mut ni) {
                fail_code(o, 13);
                return;
            }
            let mut nl: u32 = 0;
            if ni == 0 {
                if !read_prefixed(b, n, &mut p, 7, &mut nl) {
                    fail_code(o, 14);
                    return;
                }
                if p + (nl as usize) > n {
                    fail_code(o, 15);
                    return;
                }
                p += nl as usize;
            } else if ni <= 61 {
                r_add(o, HPACK_STATIC, 1);
            }
            let mut vl: u32 = 0;
            if !read_prefixed(b, n, &mut p, 7, &mut vl) {
                fail_code(o, 16);
                return;
            }
            if p + (vl as usize) > n {
                fail_code(o, 17);
                return;
            }
            p += vl as usize;
            r_add(o, HPACK_INSERTS, 1);
            r_add(o, HPACK_BYTES, nl.wrapping_add(vl).wrapping_add(32));
            push_event(o, 0x1200 | (r_get(o, HPACK_INSERTS) & 255));
            continue;
        }
        fail_code(o, 18);
        return;
    }
}

unsafe fn parse_h2(b: *const u8, n: usize, o: *mut u32, pending: *mut u8, pn: &mut usize) {
    let mut p: usize = 0;
    while p < n {
        if p + 9 > n {
            fail_code(o, 1);
            return;
        }
        let len = u24be(b, p) as usize;
        let ftype = *b.add(p + 3);
        let flags = *b.add(p + 4);
        let stream = u32be(b, p + 5) & 0x7fff_ffff;
        p += 9;
        if p + len > n {
            fail_code(o, 2);
            return;
        }
        let payload = b.add(p);
        p += len;
        r_add(o, H2_FRAMES, 1);
        if ftype == 4 {
            if stream != 0 || (len % 6) != 0 {
                fail_code(o, 3);
            } else {
                r_add(o, H2_SETTINGS, 1);
            }
            push_event(o, 0x0104);
        } else if ftype == 1 {
            if stream == 0 {
                fail_code(o, 4);
            }
            r_add(o, H2_HEADERS, 1);
            r_set(o, H2_OPEN, stream);
            *pn = 0;
            let mut i: usize = 0;
            while i < len && *pn < PENDING_CAP {
                *pending.add(*pn) = *payload.add(i);
                *pn += 1;
                i += 1;
            }
            if (flags & 4) != 0 {
                parse_hpack(pending, *pn, o);
                *pn = 0;
            }
            push_event(o, 0x0101);
        } else if ftype == 9 {
            r_add(o, H2_CONT, 1);
            if *pn == 0 || stream != r_get(o, H2_OPEN) {
                fail_code(o, 5);
            }
            let mut i: usize = 0;
            while i < len && *pn < PENDING_CAP {
                *pending.add(*pn) = *payload.add(i);
                *pn += 1;
                i += 1;
            }
            if (flags & 4) != 0 {
                parse_hpack(pending, *pn, o);
                *pn = 0;
            }
            push_event(o, 0x0109);
        } else if ftype == 0 {
            r_add(o, H2_DATA, 1);
            r_add(o, H2_DATA_BYTES, len as u32);
            if (flags & 1) != 0 {
                r_set(o, H2_CLOSED, stream);
            }
            push_event(o, 0x0100);
        } else if ftype == 8 {
            r_add(o, H2_WINDOW_UPDATE, 1);
            if len != 4 {
                fail_code(o, 6);
            } else {
                r_add(o, H2_WINDOW, u32be(payload, 0) & 0x7fff_ffff);
            }
            push_event(o, 0x0108);
        } else if ftype == 3 {
            r_add(o, H2_RST, 1);
            if len != 4 || stream == 0 {
                fail_code(o, 7);
            } else {
                r_set(o, H2_CLOSED, stream);
            }
            push_event(o, 0x0103);
        } else {
            fail_code(o, 8);
        }
    }
}

unsafe fn parse_qpack(b: *const u8, n: usize, o: *mut u32) {
    let mut p: usize = 0;
    while p < n {
        let first = *b.add(p);
        if (first & 0xe0) == 0x20 {
            let mut v: u32 = 0;
            if !read_prefixed(b, n, &mut p, 5, &mut v) {
                fail_code(o, 31);
                return;
            }
            r_set(o, QPACK_CAP, v);
            push_event(o, 0x2201);
        } else if (first & 0xc0) == 0x40 {
            let mut nl: u32 = 0;
            if !read_prefixed(b, n, &mut p, 5, &mut nl) {
                fail_code(o, 32);
                return;
            }
            if p + (nl as usize) > n {
                fail_code(o, 33);
                return;
            }
            p += nl as usize;
            let mut vl: u32 = 0;
            if !read_prefixed(b, n, &mut p, 7, &mut vl) {
                fail_code(o, 34);
                return;
            }
            if p + (vl as usize) > n {
                fail_code(o, 35);
                return;
            }
            p += vl as usize;
            r_add(o, QPACK_INSERTS, 1);
            r_add(o, QPACK_BYTES, nl.wrapping_add(vl).wrapping_add(32));
            push_event(o, 0x2202);
        } else if (first & 0xe0) == 0 {
            let mut d: u32 = 0;
            if !read_prefixed(b, n, &mut p, 5, &mut d) {
                fail_code(o, 36);
                return;
            }
            if d >= r_get(o, QPACK_INSERTS) {
                fail_code(o, 37);
            } else {
                r_add(o, QPACK_DUPS, 1);
                r_set(o, QPACK_BYTES, r_get(o, QPACK_BYTES).wrapping_mul(2));
            }
            push_event(o, 0x2203);
        } else {
            fail_code(o, 38);
            return;
        }
    }
}

unsafe fn parse_quic(b: *const u8, n: usize, o: *mut u32) {
    let mut p: usize = 0;
    while p < n {
        let mut ftype: u32 = 0;
        if !read_qvar(b, n, &mut p, &mut ftype) {
            fail_code(o, 20);
            return;
        }
        r_add(o, QUIC_FRAMES, 1);
        if (ftype & 0xf8) == 8 {
            let mut stream: u32 = 0;
            if !read_qvar(b, n, &mut p, &mut stream) {
                fail_code(o, 21);
                return;
            }
            if (ftype & 4) != 0 {
                let mut off: u32 = 0;
                if !read_qvar(b, n, &mut p, &mut off) {
                    fail_code(o, 22);
                    return;
                }
            }
            let mut len = (n - p) as u32;
            if (ftype & 2) != 0 {
                if !read_qvar(b, n, &mut p, &mut len) {
                    fail_code(o, 23);
                    return;
                }
            }
            let len_u = len as usize;
            if p + len_u > n {
                fail_code(o, 24);
                return;
            }
            let data = b.add(p);
            p += len_u;
            r_add(o, QUIC_STREAM, 1);
            r_add(o, QUIC_STREAM_BYTES, len);
            if stream == 2 {
                parse_qpack(data, len_u, o);
            }
            push_event(o, 0x0208 | (ftype & 7));
        } else if ftype == 2 {
            let mut v: u32 = 0;
            let mut i = 0;
            while i < 4 {
                if !read_qvar(b, n, &mut p, &mut v) {
                    fail_code(o, 25);
                    return;
                }
                i += 1;
            }
            r_add(o, QUIC_ACK, 1);
            push_event(o, 0x0202);
        } else if ftype == 0x10 {
            let mut v: u32 = 0;
            if !read_qvar(b, n, &mut p, &mut v) {
                fail_code(o, 26);
                return;
            }
            r_add(o, QUIC_MAX_DATA, 1);
            r_set(o, QUIC_MAX_VALUE, v);
            push_event(o, 0x0210);
        } else if ftype == 4 {
            let mut v: u32 = 0;
            let mut i = 0;
            while i < 3 {
                if !read_qvar(b, n, &mut p, &mut v) {
                    fail_code(o, 27);
                    return;
                }
                i += 1;
            }
            r_add(o, QUIC_RESET, 1);
            push_event(o, 0x0204);
        } else if ftype == 0x1c {
            let mut v: u32 = 0;
            let mut i = 0;
            while i < 2 {
                if !read_qvar(b, n, &mut p, &mut v) {
                    fail_code(o, 28);
                    return;
                }
                i += 1;
            }
            if !read_qvar(b, n, &mut p, &mut v) {
                fail_code(o, 29);
                return;
            }
            if p + (v as usize) > n {
                fail_code(o, 30);
                return;
            }
            p += v as usize;
            r_add(o, QUIC_CLOSE, 1);
            push_event(o, 0x021c);
        } else {
            fail_code(o, 39);
            return;
        }
    }
}

#[no_mangle]
pub extern "C" fn get_input_ptr() -> u32 {
    addr_of_mut!(INPUT_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn get_result_ptr() -> u32 {
    addr_of_mut!(RESULT_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn http2_quic_state(mut input_len: u32) -> u32 {
    if (input_len as usize) > MAX_INPUT_BYTES {
        input_len = MAX_INPUT_BYTES as u32;
    }
    let n = input_len as usize;
    unsafe {
        let inp = addr_of_mut!(INPUT_BUF) as *const u8;
        let out = addr_of_mut!(RESULT_BUF) as *mut u32;
        let pending = addr_of_mut!(PENDING_BUF) as *mut u8;

        let mut i: usize = 0;
        while i < STATE_WORDS {
            r_set(out, i, 0);
            i += 1;
        }
        r_set(out, SCHEMA, 1);
        r_set(out, BYTES, input_len);

        let mut pn: usize = 0;
        let mut p: usize = 0;
        while p < n {
            if p + 3 > n {
                fail_code(out, 40);
                break;
            }
            let proto = *inp.add(p);
            let len = (*inp.add(p + 1) as usize) | ((*inp.add(p + 2) as usize) << 8);
            p += 3;
            if p + len > n {
                fail_code(out, 41);
                break;
            }
            r_add(out, RECORDS, 1);
            if proto == 1 {
                parse_h2(inp.add(p), len, out, pending, &mut pn);
            } else if proto == 2 {
                parse_quic(inp.add(p), len, out);
            } else {
                fail_code(out, 42);
            }
            p += len;
        }
        if pn != 0 {
            fail_code(out, 43);
        }
        r_get(out, ERRORS)
    }
}
