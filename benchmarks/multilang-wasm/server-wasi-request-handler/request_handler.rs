#![no_std]

use core::ptr::addr_of_mut;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Deterministic WASI-Style Order Request Handler — Rust / Linear-Memory Wasm
//
// Bit-identical mirror of public/benchmarks/server-wasi-request-handler/engine.js.

const MAX_INPUT_BYTES: usize = 262144;
const SKU_COUNT: usize = 256;

static mut INPUT_BUF: [u8; MAX_INPUT_BYTES] = [0; MAX_INPUT_BYTES];
static mut RESULT_BUF: [u32; 6] = [0; 6];
static mut INV_PRICE: [u32; SKU_COUNT] = [0; SKU_COUNT];
static mut INV_STOCK: [u32; SKU_COUNT] = [0; SKU_COUNT];

static HMAC_KEY: [u8; 32] = [
    0x77, 0x61, 0x73, 0x6d, 0x2d, 0x76, 0x73, 0x2d,
    0x6a, 0x73, 0x2d, 0x62, 0x65, 0x6e, 0x63, 0x68,
    0x6d, 0x61, 0x72, 0x6b, 0x2d, 0x74, 0x65, 0x73,
    0x74, 0x2d, 0x6b, 0x65, 0x79, 0x2d, 0x33, 0x32,
];

static SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

fn sha256_compress(state: &mut [u32; 8], block: &[u8; 64]) {
    let mut w = [0u32; 64];
    let mut i: usize = 0;
    while i < 16 {
        let j = i << 2;
        w[i] = ((block[j] as u32) << 24)
            | ((block[j + 1] as u32) << 16)
            | ((block[j + 2] as u32) << 8)
            | (block[j + 3] as u32);
        i += 1;
    }
    while i < 64 {
        let w15 = w[i - 15];
        let w2 = w[i - 2];
        let s0 = w15.rotate_right(7) ^ w15.rotate_right(18) ^ (w15 >> 3);
        let s1 = w2.rotate_right(17) ^ w2.rotate_right(19) ^ (w2 >> 10);
        w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        i += 1;
    }

    let mut a = state[0];
    let mut b = state[1];
    let mut c = state[2];
    let mut d = state[3];
    let mut e = state[4];
    let mut f = state[5];
    let mut g = state[6];
    let mut h = state[7];

    i = 0;
    while i < 64 {
        let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let ch = (e & f) ^ ((!e) & g);
        let temp1 = h.wrapping_add(s1).wrapping_add(ch).wrapping_add(SHA256_K[i]).wrapping_add(w[i]);
        let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let maj = (a & b) ^ (a & c) ^ (b & c);
        let temp2 = s0.wrapping_add(maj);

        h = g;
        g = f;
        f = e;
        e = d.wrapping_add(temp1);
        d = c;
        c = b;
        b = a;
        a = temp1.wrapping_add(temp2);
        i += 1;
    }

    state[0] = state[0].wrapping_add(a);
    state[1] = state[1].wrapping_add(b);
    state[2] = state[2].wrapping_add(c);
    state[3] = state[3].wrapping_add(d);
    state[4] = state[4].wrapping_add(e);
    state[5] = state[5].wrapping_add(f);
    state[6] = state[6].wrapping_add(g);
    state[7] = state[7].wrapping_add(h);
}

#[inline(always)]
fn sha256_reset(state: &mut [u32; 8]) {
    state[0] = 0x6a09e667;
    state[1] = 0xbb67ae85;
    state[2] = 0x3c6ef372;
    state[3] = 0xa54ff53a;
    state[4] = 0x510e527f;
    state[5] = 0x9b05688c;
    state[6] = 0x1f83d9ab;
    state[7] = 0x5be0cd19;
}

fn sha256_finish_short(state: &mut [u32; 8], data: &[u8], len: usize, total_bits: u32, out: &mut [u8; 32]) {
    let mut block = [0u8; 64];
    let mut i: usize = 0;
    while i < len {
        block[i] = data[i];
        i += 1;
    }
    block[len] = 0x80;
    block[60] = ((total_bits >> 24) & 0xff) as u8;
    block[61] = ((total_bits >> 16) & 0xff) as u8;
    block[62] = ((total_bits >> 8) & 0xff) as u8;
    block[63] = (total_bits & 0xff) as u8;
    sha256_compress(state, &block);
    i = 0;
    while i < 8 {
        let v = state[i];
        out[i * 4] = ((v >> 24) & 0xff) as u8;
        out[i * 4 + 1] = ((v >> 16) & 0xff) as u8;
        out[i * 4 + 2] = ((v >> 8) & 0xff) as u8;
        out[i * 4 + 3] = (v & 0xff) as u8;
        i += 1;
    }
}

fn hmac_sha256(msg: &[u8], msg_len: usize, out: &mut [u8; 32]) {
    let mut state = [0u32; 8];
    let mut pad = [0u8; 64];
    let mut inner = [0u8; 32];

    sha256_reset(&mut state);
    let mut i: usize = 0;
    while i < 32 {
        pad[i] = HMAC_KEY[i] ^ 0x36;
        i += 1;
    }
    while i < 64 {
        pad[i] = 0x36;
        i += 1;
    }
    sha256_compress(&mut state, &pad);
    sha256_finish_short(&mut state, msg, msg_len, ((64 + msg_len) * 8) as u32, &mut inner);

    sha256_reset(&mut state);
    i = 0;
    while i < 32 {
        pad[i] = HMAC_KEY[i] ^ 0x5c;
        i += 1;
    }
    while i < 64 {
        pad[i] = 0x5c;
        i += 1;
    }
    sha256_compress(&mut state, &pad);
    sha256_finish_short(&mut state, &inner, 32, ((64 + 32) * 8) as u32, out);
}

#[inline(always)]
fn write_bytes(buf: &mut [u8], mut pos: usize, lit: &[u8]) -> usize {
    let mut i: usize = 0;
    while i < lit.len() {
        buf[pos] = lit[i];
        pos += 1;
        i += 1;
    }
    pos
}

#[inline(always)]
fn write_uint(buf: &mut [u8], mut pos: usize, mut val: u32) -> usize {
    if val == 0 {
        buf[pos] = 0x30;
        return pos + 1;
    }
    let start = pos;
    while val > 0 {
        let q = val / 10;
        buf[pos] = (0x30 + (val - q * 10)) as u8;
        pos += 1;
        val = q;
    }
    let mut lo = start;
    let mut hi = pos - 1;
    while lo < hi {
        let tmp = buf[lo];
        buf[lo] = buf[hi];
        buf[hi] = tmp;
        lo += 1;
        hi -= 1;
    }
    pos
}

#[inline(always)]
fn hex_val(b: u8) -> i32 {
    if b >= 0x30 && b <= 0x39 {
        (b - 0x30) as i32
    } else if b >= 0x61 && b <= 0x66 {
        (b - 0x61 + 10) as i32
    } else if b >= 0x41 && b <= 0x46 {
        (b - 0x41 + 10) as i32
    } else {
        -1
    }
}

#[no_mangle]
pub extern "C" fn get_input_ptr() -> u32 {
    addr_of_mut!(INPUT_BUF) as u32
}

#[no_mangle]
pub extern "C" fn get_result_ptr() -> u32 {
    addr_of_mut!(RESULT_BUF) as u32
}

#[no_mangle]
pub extern "C" fn request_handler(mut input_len: u32) -> u32 {
    if (input_len as usize) > MAX_INPUT_BYTES {
        input_len = MAX_INPUT_BYTES as u32;
    }
    let len = input_len as usize;

    unsafe {
        let input = core::slice::from_raw_parts(addr_of_mut!(INPUT_BUF) as *const u8, len);
        let inv_price = core::slice::from_raw_parts_mut(addr_of_mut!(INV_PRICE) as *mut u32, SKU_COUNT);
        let inv_stock = core::slice::from_raw_parts_mut(addr_of_mut!(INV_STOCK) as *mut u32, SKU_COUNT);
        let result = core::slice::from_raw_parts_mut(addr_of_mut!(RESULT_BUF) as *mut u32, 6);

        let mut s: usize = 0;
        while s < SKU_COUNT {
            let sku_u = s as u32;
            inv_price[s] = 199 + ((sku_u * 37 + 13) % 50) * 100;
            inv_stock[s] = 8 + ((sku_u * 17 + 5) % 24);
            s += 1;
        }

        let mut total_reqs: u32 = 0;
        let mut ok_count: u32 = 0;
        let mut auth_fail_count: u32 = 0;
        let mut oos_count: u32 = 0;
        let mut revenue_cents_lo: u32 = 0;
        let mut response_hash: u32 = 0x811c9dc5;

        let mut sig_bytes = [0u8; 32];
        let mut mac_out = [0u8; 32];
        let mut msg_buf = [0u8; 64];
        let mut resp_buf = [0u8; 128];

        let mut pos: usize = 0;
        while pos < len {
            let line_start = pos;
            while pos < len && input[pos] != 0x0a {
                pos += 1;
            }
            let line_end = pos;
            if pos < len && input[pos] == 0x0a {
                pos += 1;
            }

            let mut p = line_start;
            while p < line_end && (input[p] == 0x20 || input[p] == 0x09 || input[p] == 0x0d) {
                p += 1;
            }
            if p >= line_end {
                continue;
            }

            total_reqs += 1;

            let mut req_id: u32 = 0;
            let mut sku: u32 = 0;
            let mut qty: u32 = 0;
            let mut seen_mask: u32 = 0;
            let mut sig_valid: bool = false;
            let mut parse_ok: bool = true;

            if input[p] != 0x7b {
                parse_ok = false;
            } else {
                p += 1;
                while p < line_end {
                    while p < line_end && (input[p] == 0x20 || input[p] == 0x09 || input[p] == 0x0d) {
                        p += 1;
                    }
                    if p < line_end && input[p] == 0x7d {
                        break;
                    }
                    if p >= line_end || input[p] != 0x22 {
                        parse_ok = false;
                        break;
                    }
                    p += 1;
                    let k_start = p;
                    while p < line_end && input[p] != 0x22 {
                        p += 1;
                    }
                    if p >= line_end {
                        parse_ok = false;
                        break;
                    }
                    let k_len = p - k_start;
                    p += 1;

                    while p < line_end && (input[p] == 0x20 || input[p] == 0x09 || input[p] == 0x0d) {
                        p += 1;
                    }
                    if p >= line_end || input[p] != 0x3a {
                        parse_ok = false;
                        break;
                    }
                    p += 1;
                    while p < line_end && (input[p] == 0x20 || input[p] == 0x09 || input[p] == 0x0d) {
                        p += 1;
                    }

                    let mut key_kind: u32 = 0;
                    if k_len == 2 && input[k_start] == 0x69 && input[k_start + 1] == 0x64 {
                        key_kind = 1;
                    } else if k_len == 3
                        && input[k_start] == 0x73
                        && input[k_start + 1] == 0x6b
                        && input[k_start + 2] == 0x75
                    {
                        key_kind = 2;
                    } else if k_len == 3
                        && input[k_start] == 0x71
                        && input[k_start + 1] == 0x74
                        && input[k_start + 2] == 0x79
                    {
                        key_kind = 3;
                    } else if k_len == 3
                        && input[k_start] == 0x73
                        && input[k_start + 1] == 0x69
                        && input[k_start + 2] == 0x67
                    {
                        key_kind = 4;
                    }

                    if key_kind >= 1 && key_kind <= 3 {
                        if p >= line_end || input[p] < 0x30 || input[p] > 0x39 {
                            parse_ok = false;
                            break;
                        }
                        let mut val: u32 = 0;
                        while p < line_end && input[p] >= 0x30 && input[p] <= 0x39 {
                            val = val.wrapping_mul(10).wrapping_add((input[p] - 0x30) as u32);
                            p += 1;
                        }
                        if key_kind == 1 {
                            req_id = val;
                            seen_mask |= 1;
                        } else if key_kind == 2 {
                            sku = val;
                            seen_mask |= 2;
                        } else {
                            qty = val;
                            seen_mask |= 4;
                        }
                    } else if key_kind == 4 {
                        if p >= line_end || input[p] != 0x22 {
                            parse_ok = false;
                            break;
                        }
                        p += 1;
                        let s_start = p;
                        while p < line_end && input[p] != 0x22 {
                            p += 1;
                        }
                        if p >= line_end {
                            parse_ok = false;
                            break;
                        }
                        let s_len = p - s_start;
                        p += 1;
                        if s_len == 64 {
                            let mut ok_hex = true;
                            let mut i: usize = 0;
                            while i < 32 {
                                let hi = hex_val(input[s_start + (i << 1)]);
                                let lo = hex_val(input[s_start + (i << 1) + 1]);
                                if hi < 0 || lo < 0 {
                                    ok_hex = false;
                                    break;
                                }
                                sig_bytes[i] = ((hi << 4) | lo) as u8;
                                i += 1;
                            }
                            sig_valid = ok_hex;
                        } else {
                            sig_valid = false;
                        }
                        seen_mask |= 8;
                    } else if p < line_end && input[p] == 0x22 {
                        p += 1;
                        while p < line_end && input[p] != 0x22 {
                            p += 1;
                        }
                        if p < line_end {
                            p += 1;
                        }
                    } else {
                        while p < line_end && input[p] != 0x2c && input[p] != 0x7d {
                            p += 1;
                        }
                    }

                    while p < line_end && (input[p] == 0x20 || input[p] == 0x09 || input[p] == 0x0d) {
                        p += 1;
                    }
                    if p < line_end && input[p] == 0x2c {
                        p += 1;
                    } else if p < line_end && input[p] == 0x7d {
                        break;
                    } else {
                        parse_ok = false;
                        break;
                    }
                }
            }

            let mut auth_ok = false;
            if parse_ok && seen_mask == 15 && sig_valid {
                let mut mlen: usize = 0;
                mlen = write_uint(&mut msg_buf, mlen, req_id);
                msg_buf[mlen] = 0x3a;
                mlen += 1;
                mlen = write_uint(&mut msg_buf, mlen, sku);
                msg_buf[mlen] = 0x3a;
                mlen += 1;
                mlen = write_uint(&mut msg_buf, mlen, qty);

                hmac_sha256(&msg_buf, mlen, &mut mac_out);
                let mut diff: u32 = 0;
                let mut i: usize = 0;
                while i < 32 {
                    diff |= (mac_out[i] ^ sig_bytes[i]) as u32;
                    i += 1;
                }
                if diff == 0 {
                    auth_ok = true;
                }
            }

            let mut rlen: usize = 0;
            if !auth_ok {
                auth_fail_count += 1;
                rlen = write_bytes(&mut resp_buf, rlen, b"{\"id\":");
                rlen = write_uint(&mut resp_buf, rlen, req_id);
                rlen = write_bytes(&mut resp_buf, rlen, b",\"status\":401,\"error\":\"unauthorized\"}\n");
            } else if (sku as usize) < SKU_COUNT && qty > 0 && inv_stock[sku as usize] >= qty {
                let su = sku as usize;
                inv_stock[su] -= qty;
                let remaining = inv_stock[su];
                let total = inv_price[su].wrapping_mul(qty);
                revenue_cents_lo = revenue_cents_lo.wrapping_add(total);
                ok_count += 1;
                rlen = write_bytes(&mut resp_buf, rlen, b"{\"id\":");
                rlen = write_uint(&mut resp_buf, rlen, req_id);
                rlen = write_bytes(&mut resp_buf, rlen, b",\"status\":200,\"sku\":");
                rlen = write_uint(&mut resp_buf, rlen, sku);
                rlen = write_bytes(&mut resp_buf, rlen, b",\"qty\":");
                rlen = write_uint(&mut resp_buf, rlen, qty);
                rlen = write_bytes(&mut resp_buf, rlen, b",\"total\":");
                rlen = write_uint(&mut resp_buf, rlen, total);
                rlen = write_bytes(&mut resp_buf, rlen, b",\"stock\":");
                rlen = write_uint(&mut resp_buf, rlen, remaining);
                resp_buf[rlen] = 0x7d;
                rlen += 1;
                resp_buf[rlen] = 0x0a;
                rlen += 1;
            } else {
                oos_count += 1;
                let remaining = if (sku as usize) < SKU_COUNT {
                    inv_stock[sku as usize]
                } else {
                    0
                };
                rlen = write_bytes(&mut resp_buf, rlen, b"{\"id\":");
                rlen = write_uint(&mut resp_buf, rlen, req_id);
                rlen = write_bytes(&mut resp_buf, rlen, b",\"status\":409,\"sku\":");
                rlen = write_uint(&mut resp_buf, rlen, sku);
                rlen = write_bytes(&mut resp_buf, rlen, b",\"error\":\"out_of_stock\",\"stock\":");
                rlen = write_uint(&mut resp_buf, rlen, remaining);
                resp_buf[rlen] = 0x7d;
                rlen += 1;
                resp_buf[rlen] = 0x0a;
                rlen += 1;
            }

            let mut ri: usize = 0;
            while ri < rlen {
                response_hash = (response_hash ^ (resp_buf[ri] as u32)).wrapping_mul(0x01000193);
                ri += 1;
            }
        }

        result[0] = total_reqs;
        result[1] = ok_count;
        result[2] = auth_fail_count;
        result[3] = oos_count;
        result[4] = revenue_cents_lo;
        result[5] = response_hash;
        response_hash
    }
}
