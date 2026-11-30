#![no_std]
#![allow(static_mut_refs)]

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const MAX_INPUT: usize = 786_432;
const MAX_OUTPUT: usize = 786_432;
const KIND_JS: u32 = 0;
const KIND_CSS: u32 = 1;
const KIND_HTML: u32 = 2;

static mut INPUT_BUFFER: [u8; MAX_INPUT] = [0; MAX_INPUT];
static mut OUTPUT_BUFFER: [u8; MAX_OUTPUT] = [0; MAX_OUTPUT];
static mut RESULT_BUFFER: [u32; 5] = [0; 5];

struct State {
    out_pos: usize,
    comments_stripped: u32,
    token_count: u32,
}

impl State {
    #[inline(always)]
    fn emit(&mut self, out: &mut [u8], b: u8) {
        if self.out_pos < MAX_OUTPUT {
            out[self.out_pos] = b;
            self.out_pos += 1;
        }
    }
}

#[inline(always)]
fn read_le32(buf: &[u8], off: usize) -> u32 {
    (buf[off] as u32)
        | ((buf[off + 1] as u32) << 8)
        | ((buf[off + 2] as u32) << 16)
        | ((buf[off + 3] as u32) << 24)
}

#[inline(always)]
fn is_ws(b: u8) -> bool {
    b == 32 || b == 9 || b == 10 || b == 13 || b == 12
}

#[inline(always)]
fn is_ident(b: u8) -> bool {
    (b >= 97 && b <= 122)
        || (b >= 65 && b <= 90)
        || (b >= 48 && b <= 57)
        || b == 95
        || b == 36
        || b >= 128
}

#[inline(always)]
fn to_lower(b: u8) -> u8 {
    if b >= 65 && b <= 90 { b + 32 } else { b }
}

#[inline(always)]
fn is_css_punct(b: u8) -> bool {
    b == 123 || b == 125 || b == 58 || b == 59 || b == 44 || b == 62 || b == 43 || b == 126
}

#[inline(always)]
fn match_ci_pre_open(src: &[u8], pos: usize, end: usize) -> bool {
    if pos + 4 > end {
        return false;
    }
    if src[pos] != 60
        || to_lower(src[pos + 1]) != 112
        || to_lower(src[pos + 2]) != 114
        || to_lower(src[pos + 3]) != 101
    {
        return false;
    }
    if pos + 4 == end {
        return true;
    }
    let next = src[pos + 4];
    next == 62 || is_ws(next) || next == 47
}

#[inline(always)]
fn match_ci_pre_close(src: &[u8], pos: usize, end: usize) -> bool {
    if pos + 6 > end {
        return false;
    }
    src[pos] == 60
        && src[pos + 1] == 47
        && to_lower(src[pos + 2]) == 112
        && to_lower(src[pos + 3]) == 114
        && to_lower(src[pos + 4]) == 101
        && src[pos + 5] == 62
}

fn minify_js(st: &mut State, src: &[u8], out: &mut [u8], start: usize, end: usize) {
    let mut i = start;
    let mut last_byte: u8 = 0;
    let mut pending_space = false;

    while i < end {
        let b = src[i];
        if is_ws(b) {
            while i < end && is_ws(src[i]) {
                i += 1;
            }
            pending_space = true;
        } else if b == 47 && i + 1 < end && src[i + 1] == 47 {
            st.comments_stripped += 1;
            i += 2;
            while i < end && src[i] != 10 && src[i] != 13 {
                i += 1;
            }
            pending_space = true;
        } else if b == 47 && i + 1 < end && src[i + 1] == 42 {
            st.comments_stripped += 1;
            i += 2;
            while i + 1 < end && !(src[i] == 42 && src[i + 1] == 47) {
                i += 1;
            }
            if i + 1 < end {
                i += 2;
            } else {
                i = end;
            }
            pending_space = true;
        } else if b == 39 || b == 34 || b == 96 {
            let q = b;
            if pending_space && last_byte != 0 {
                if (is_ident(last_byte) && is_ident(q))
                    || (last_byte == 43 && q == 43)
                    || (last_byte == 45 && q == 45)
                    || (last_byte == 47 && q == 47)
                {
                    st.emit(out, 32);
                }
            }
            st.token_count += 1;
            st.emit(out, q);
            i += 1;
            while i < end {
                let c = src[i];
                i += 1;
                st.emit(out, c);
                if c == 92 && i < end {
                    st.emit(out, src[i]);
                    i += 1;
                } else if c == q {
                    break;
                }
            }
            last_byte = q;
            pending_space = false;
        } else if is_ident(b) {
            if pending_space && last_byte != 0 {
                if (is_ident(last_byte) && is_ident(b))
                    || (last_byte == 43 && b == 43)
                    || (last_byte == 45 && b == 45)
                    || (last_byte == 47 && b == 47)
                {
                    st.emit(out, 32);
                }
            }
            st.token_count += 1;
            while i < end && is_ident(src[i]) {
                let c = src[i];
                i += 1;
                st.emit(out, c);
                last_byte = c;
            }
            pending_space = false;
        } else {
            if pending_space && last_byte != 0 {
                if (is_ident(last_byte) && is_ident(b))
                    || (last_byte == 43 && b == 43)
                    || (last_byte == 45 && b == 45)
                    || (last_byte == 47 && b == 47)
                {
                    st.emit(out, 32);
                }
            }
            st.token_count += 1;
            st.emit(out, b);
            last_byte = b;
            i += 1;
            pending_space = false;
        }
    }
}

fn minify_css(st: &mut State, src: &[u8], out: &mut [u8], start: usize, end: usize) {
    let mut i = start;
    let mut last_byte: u8 = 0;
    let mut pending_space = false;

    while i < end {
        let b = src[i];
        if is_ws(b) {
            while i < end && is_ws(src[i]) {
                i += 1;
            }
            pending_space = true;
        } else if b == 47 && i + 1 < end && src[i + 1] == 42 {
            st.comments_stripped += 1;
            i += 2;
            while i + 1 < end && !(src[i] == 42 && src[i + 1] == 47) {
                i += 1;
            }
            if i + 1 < end {
                i += 2;
            } else {
                i = end;
            }
            pending_space = true;
        } else if b == 39 || b == 34 {
            let q = b;
            if pending_space && last_byte != 0 && !is_css_punct(last_byte) && !is_css_punct(q) {
                st.emit(out, 32);
            }
            st.token_count += 1;
            st.emit(out, q);
            i += 1;
            while i < end {
                let c = src[i];
                i += 1;
                st.emit(out, c);
                if c == 92 && i < end {
                    st.emit(out, src[i]);
                    i += 1;
                } else if c == q {
                    break;
                }
            }
            last_byte = q;
            pending_space = false;
        } else if is_css_punct(b) {
            pending_space = false;
            st.token_count += 1;
            st.emit(out, b);
            last_byte = b;
            i += 1;
        } else {
            if pending_space && last_byte != 0 && !is_css_punct(last_byte) && !is_css_punct(b) {
                st.emit(out, 32);
            }
            st.token_count += 1;
            while i < end
                && !is_ws(src[i])
                && !is_css_punct(src[i])
                && src[i] != 39
                && src[i] != 34
                && !(src[i] == 47 && i + 1 < end && src[i + 1] == 42)
            {
                let c = src[i];
                i += 1;
                st.emit(out, c);
                last_byte = c;
            }
            pending_space = false;
        }
    }
}

fn minify_html(st: &mut State, src: &[u8], out: &mut [u8], start: usize, end: usize) {
    let mut i = start;
    while i < end {
        if i + 4 <= end && src[i] == 60 && src[i + 1] == 33 && src[i + 2] == 45 && src[i + 3] == 45
        {
            st.comments_stripped += 1;
            i += 4;
            while i + 2 < end && !(src[i] == 45 && src[i + 1] == 45 && src[i + 2] == 62) {
                i += 1;
            }
            if i + 2 < end {
                i += 3;
            } else {
                i = end;
            }
        } else if match_ci_pre_open(src, i, end) {
            st.token_count += 1;
            st.emit(out, src[i]);
            i += 1;
            while i < end {
                if match_ci_pre_close(src, i, end) {
                    for _ in 0..6 {
                        st.emit(out, src[i]);
                        i += 1;
                    }
                    st.token_count += 1;
                    break;
                }
                st.emit(out, src[i]);
                i += 1;
            }
        } else if src[i] == 60 {
            st.token_count += 1;
            st.emit(out, 60);
            i += 1;
            let mut last_tag_byte: u8 = 60;
            let mut tag_pending_space = false;
            while i < end {
                let c = src[i];
                if c == 62 {
                    st.emit(out, 62);
                    i += 1;
                    break;
                } else if is_ws(c) {
                    while i < end && is_ws(src[i]) {
                        i += 1;
                    }
                    tag_pending_space = true;
                } else if c == 61 {
                    tag_pending_space = false;
                    st.emit(out, 61);
                    last_tag_byte = 61;
                    i += 1;
                } else if c == 34 || c == 39 {
                    let q = c;
                    if tag_pending_space && last_tag_byte != 60 && last_tag_byte != 61 {
                        st.emit(out, 32);
                    }
                    tag_pending_space = false;
                    st.emit(out, q);
                    i += 1;
                    while i < end {
                        let sc = src[i];
                        i += 1;
                        st.emit(out, sc);
                        if sc == q {
                            break;
                        }
                    }
                    last_tag_byte = q;
                } else {
                    if tag_pending_space && last_tag_byte != 60 && last_tag_byte != 61 {
                        st.emit(out, 32);
                    }
                    tag_pending_space = false;
                    st.emit(out, c);
                    last_tag_byte = c;
                    i += 1;
                }
            }
        } else {
            let text_start = i;
            let mut text_end = i;
            while text_end < end && src[text_end] != 60 {
                text_end += 1;
            }
            let mut p = text_start;
            let mut lead_has_nl = false;
            while p < text_end && is_ws(src[p]) {
                if src[p] == 10 || src[p] == 13 {
                    lead_has_nl = true;
                }
                p += 1;
            }
            if p < text_end {
                let mut q = text_end;
                let mut trail_has_nl = false;
                while q > p && is_ws(src[q - 1]) {
                    if src[q - 1] == 10 || src[q - 1] == 13 {
                        trail_has_nl = true;
                    }
                    q -= 1;
                }
                st.token_count += 1;
                if p > text_start && !lead_has_nl {
                    st.emit(out, 32);
                }
                let mut in_ws = false;
                let mut k = p;
                while k < q {
                    let c = src[k];
                    if is_ws(c) {
                        if !in_ws {
                            st.emit(out, 32);
                            in_ws = true;
                        }
                    } else {
                        st.emit(out, c);
                        in_ws = false;
                    }
                    k += 1;
                }
                if q < text_end && !trail_has_nl {
                    st.emit(out, 32);
                }
            }
            i = text_end;
        }
    }
}

#[no_mangle]
pub extern "C" fn get_input_ptr() -> u32 {
    unsafe { INPUT_BUFFER.as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn get_output_ptr() -> u32 {
    unsafe { OUTPUT_BUFFER.as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn get_result_ptr() -> u32 {
    unsafe { RESULT_BUFFER.as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn minify_source(input_len: u32) -> u32 {
    unsafe {
        let in_len = input_len as usize;
        if in_len < 4 || in_len > MAX_INPUT {
            RESULT_BUFFER = [0; 5];
            return 0;
        }

        let src = &INPUT_BUFFER[..in_len];
        let out = &mut OUTPUT_BUFFER[..];
        let num_files = read_le32(src, 0) as usize;
        if num_files > (in_len - 4) / 12 {
            RESULT_BUFFER = [0; 5];
            return 0;
        }

        let mut st = State {
            out_pos: 0,
            comments_stripped: 0,
            token_count: 0,
        };

        for f in 0..num_files {
            let hdr = 4 + f * 12;
            let kind = read_le32(src, hdr);
            let off = read_le32(src, hdr + 4) as usize;
            let len = read_le32(src, hdr + 8) as usize;
            if off > in_len || len > in_len - off {
                break;
            }
            if f > 0 {
                st.emit(out, 10);
            }
            let end = off + len;
            if kind == KIND_JS {
                minify_js(&mut st, src, out, off, end);
            } else if kind == KIND_CSS {
                minify_css(&mut st, src, out, off, end);
            } else if kind == KIND_HTML {
                minify_html(&mut st, src, out, off, end);
            }
        }

        let mut hash: u32 = 0x811c9dc5;
        let mut i = 0;
        while i < st.out_pos {
            hash ^= out[i] as u32;
            hash = hash.wrapping_mul(0x01000193);
            i += 1;
        }

        RESULT_BUFFER[0] = input_len;
        RESULT_BUFFER[1] = st.out_pos as u32;
        RESULT_BUFFER[2] = st.comments_stripped;
        RESULT_BUFFER[3] = st.token_count;
        RESULT_BUFFER[4] = hash;
        st.out_pos as u32
    }
}
