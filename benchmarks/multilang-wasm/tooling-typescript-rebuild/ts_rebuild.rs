#![no_std]
#![allow(static_mut_refs)]

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const MAX_INPUT: usize = 1_572_864;
const MAX_OUTPUT: usize = 524_288;
const MAX_MODULES: usize = 1024;
const MAX_EDGES: usize = 8192;
const MAX_TOKENS: usize = 1024;
const SYM_CAP: usize = 4096;
const SYM_MASK: usize = 4095;

const TOK_IDENT: u8 = 1;
const TOK_NUMBER: u8 = 2;
const TOK_STRING: u8 = 3;
const TOK_PUNCT: u8 = 4;

static mut INPUT_BUFFER: [u8; MAX_INPUT] = [0; MAX_INPUT];
static mut OUTPUT_BUFFER: [u8; MAX_OUTPUT] = [0; MAX_OUTPUT];
static mut RESULT_BUFFER: [u32; 6] = [0; 6];

static mut MOD_IMP_START: [u32; MAX_MODULES] = [0; MAX_MODULES];
static mut MOD_IMP_COUNT: [u32; MAX_MODULES] = [0; MAX_MODULES];
static mut MOD_IMP_IDS: [u32; MAX_EDGES] = [0; MAX_EDGES];
static mut MOD_SRC_OFF: [u32; MAX_MODULES] = [0; MAX_MODULES];
static mut MOD_SRC_LEN: [u32; MAX_MODULES] = [0; MAX_MODULES];

static mut REV_DEG: [u32; MAX_MODULES] = [0; MAX_MODULES];
static mut REV_HEAD: [u32; MAX_MODULES + 1] = [0; MAX_MODULES + 1];
static mut REV_CURSOR: [u32; MAX_MODULES] = [0; MAX_MODULES];
static mut REV_EDGES: [u32; MAX_EDGES] = [0; MAX_EDGES];

static mut VISITED: [u8; MAX_MODULES] = [0; MAX_MODULES];
static mut QUEUE_BUF: [u32; MAX_MODULES] = [0; MAX_MODULES];

static mut SYM_HASH: [u32; SYM_CAP] = [0; SYM_CAP];
static mut SYM_ARITY: [u16; SYM_CAP] = [0; SYM_CAP];
static mut SYM_KIND: [u8; SYM_CAP] = [0; SYM_CAP];
static mut SYM_USED: [u8; SYM_CAP] = [0; SYM_CAP];

static mut TOK_KIND: [u8; MAX_TOKENS] = [0; MAX_TOKENS];
static mut TOK_OFF: [u32; MAX_TOKENS] = [0; MAX_TOKENS];
static mut TOK_LEN: [u32; MAX_TOKENS] = [0; MAX_TOKENS];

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
fn is_ident_start(b: u8) -> bool {
    (b >= 97 && b <= 122) || (b >= 65 && b <= 90) || b == 95 || b == 36
}

#[inline(always)]
fn is_ident_cont(b: u8) -> bool {
    is_ident_start(b) || (b >= 48 && b <= 57)
}

#[inline(always)]
fn is_digit(b: u8) -> bool {
    b >= 48 && b <= 57
}

#[inline(always)]
fn is_word_tok(kind: u8) -> bool {
    kind == TOK_IDENT || kind == TOK_NUMBER
}

#[inline(always)]
fn fnv1a_slice(buf: &[u8], off: usize, len: usize) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    let mut i = 0;
    while i < len {
        h ^= buf[off + i] as u32;
        h = h.wrapping_mul(0x01000193);
        i += 1;
    }
    h
}

unsafe fn sym_insert(h: u32, arity: u16, kind: u8) {
    let mut slot = (h as usize) & SYM_MASK;
    let mut step = 0;
    while step < SYM_CAP {
        if SYM_USED[slot] == 0 || SYM_HASH[slot] == h {
            SYM_USED[slot] = 1;
            SYM_HASH[slot] = h;
            SYM_ARITY[slot] = arity;
            SYM_KIND[slot] = kind;
            return;
        }
        slot = (slot + 1) & SYM_MASK;
        step += 1;
    }
}

unsafe fn sym_lookup(h: u32) -> i32 {
    let mut slot = (h as usize) & SYM_MASK;
    let mut step = 0;
    while step < SYM_CAP {
        if SYM_USED[slot] == 0 {
            return -1;
        }
        if SYM_HASH[slot] == h {
            return slot as i32;
        }
        slot = (slot + 1) & SYM_MASK;
        step += 1;
    }
    -1
}

#[inline(always)]
fn emit_byte(out: &mut [u8], out_pos: &mut usize, b: u8) {
    if *out_pos < MAX_OUTPUT {
        out[*out_pos] = b;
        *out_pos += 1;
    }
}

fn emit_banner(out: &mut [u8], out_pos: &mut usize, mod_id: u32) {
    emit_byte(out, out_pos, 47);
    emit_byte(out, out_pos, 42);
    emit_byte(out, out_pos, 109);
    let mut digits = [0u8; 10];
    let mut dlen = 0usize;
    let mut v = mod_id;
    if v == 0 {
        digits[0] = 48;
        dlen = 1;
    } else {
        while v > 0 {
            digits[dlen] = (48 + (v % 10)) as u8;
            dlen += 1;
            v /= 10;
        }
    }
    let mut i = dlen;
    while i > 0 {
        i -= 1;
        emit_byte(out, out_pos, digits[i]);
    }
    emit_byte(out, out_pos, 42);
    emit_byte(out, out_pos, 47);
    emit_byte(out, out_pos, 10);
}

unsafe fn tok_eq(src: &[u8], ti: usize, kw: &[u8]) -> bool {
    if TOK_KIND[ti] != TOK_IDENT || TOK_LEN[ti] as usize != kw.len() {
        return false;
    }
    let off = TOK_OFF[ti] as usize;
    let mut i = 0;
    while i < kw.len() {
        if src[off + i] != kw[i] {
            return false;
        }
        i += 1;
    }
    true
}

#[inline(always)]
unsafe fn tok_is_punct(src: &[u8], ti: usize, ch: u8) -> bool {
    TOK_KIND[ti] == TOK_PUNCT && src[TOK_OFF[ti] as usize] == ch
}

unsafe fn skip_type_until(src: &[u8], start_ti: usize, ntok: usize, mode: u32) -> usize {
    let mut ti = start_ti;
    let mut d_paren: u32 = 0;
    let mut d_brace: u32 = 0;
    let mut d_brack: u32 = 0;
    let mut d_angle: u32 = 0;
    while ti < ntok {
        if TOK_KIND[ti] == TOK_PUNCT {
            let c = src[TOK_OFF[ti] as usize];
            if d_paren == 0 && d_brace == 0 && d_brack == 0 && d_angle == 0 {
                if mode == 0 && (c == 44 || c == 41 || c == 61) {
                    break;
                }
                if mode == 1 && (c == 123 || c == 59) {
                    break;
                }
                if mode == 2 && (c == 61 || c == 59 || c == 44) {
                    break;
                }
                if mode == 3 && c == 59 {
                    break;
                }
            }
            if c == 40 {
                d_paren += 1;
            } else if c == 41 && d_paren > 0 {
                d_paren -= 1;
            } else if c == 123 {
                d_brace += 1;
            } else if c == 125 && d_brace > 0 {
                d_brace -= 1;
            } else if c == 91 {
                d_brack += 1;
            } else if c == 93 && d_brack > 0 {
                d_brack -= 1;
            } else if c == 60 {
                d_angle += 1;
            } else if c == 62 && d_angle > 0 {
                d_angle -= 1;
            }
        }
        ti += 1;
    }
    ti
}

unsafe fn emit_token(
    src: &[u8],
    out: &mut [u8],
    out_pos: &mut usize,
    ti: usize,
    last_kind: &mut u8,
    last_byte: &mut u8,
) {
    let k = TOK_KIND[ti];
    let off = TOK_OFF[ti] as usize;
    let len = TOK_LEN[ti] as usize;
    let first_b = src[off];
    if *last_byte != 0 {
        if (is_word_tok(*last_kind) && is_word_tok(k))
            || (*last_byte == 43 && first_b == 43)
            || (*last_byte == 45 && first_b == 45)
        {
            emit_byte(out, out_pos, 32);
        }
    }
    let mut p = 0;
    while p < len {
        emit_byte(out, out_pos, src[off + p]);
        p += 1;
    }
    *last_kind = k;
    *last_byte = src[off + len - 1];
    if k == TOK_PUNCT && (first_b == 59 || first_b == 123 || first_b == 125) {
        emit_byte(out, out_pos, 10);
        *last_kind = 0;
        *last_byte = 0;
    }
}

unsafe fn fail_zero() -> u32 {
    RESULT_BUFFER = [0; 6];
    0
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
pub extern "C" fn ts_rebuild(input_len: u32) -> u32 {
    unsafe {
        let in_len = input_len as usize;
        if in_len < 8 || in_len > MAX_INPUT {
            return fail_zero();
        }
        let src = &INPUT_BUFFER[..in_len];
        let out = &mut OUTPUT_BUFFER[..];

        let module_count = read_le32(src, 0) as usize;
        let edited_id = read_le32(src, 4) as usize;
        if module_count == 0 || module_count > MAX_MODULES || edited_id >= module_count {
            return fail_zero();
        }

        let mut m = 0;
        while m < module_count {
            REV_DEG[m] = 0;
            VISITED[m] = 0;
            m += 1;
        }

        let mut pos = 8usize;
        let mut total_edges = 0usize;
        m = 0;
        while m < module_count {
            if pos + 4 > in_len {
                return fail_zero();
            }
            let imp_count = read_le32(src, pos) as usize;
            pos += 4;
            if imp_count > 16 || pos + imp_count * 4 + 8 > in_len || total_edges + imp_count > MAX_EDGES {
                return fail_zero();
            }
            MOD_IMP_START[m] = total_edges as u32;
            MOD_IMP_COUNT[m] = imp_count as u32;
            let mut k = 0;
            while k < imp_count {
                let dep = read_le32(src, pos) as usize;
                pos += 4;
                if dep >= module_count {
                    return fail_zero();
                }
                MOD_IMP_IDS[total_edges] = dep as u32;
                total_edges += 1;
                REV_DEG[dep] += 1;
                k += 1;
            }
            let src_off = read_le32(src, pos) as usize;
            pos += 4;
            let src_len = read_le32(src, pos) as usize;
            pos += 4;
            if src_off > in_len || src_len > in_len - src_off {
                return fail_zero();
            }
            MOD_SRC_OFF[m] = src_off as u32;
            MOD_SRC_LEN[m] = src_len as u32;
            m += 1;
        }

        // Build CSR reverse-dependency adjacency graph
        let mut sum: u32 = 0;
        m = 0;
        while m < module_count {
            REV_HEAD[m] = sum;
            REV_CURSOR[m] = sum;
            sum += REV_DEG[m];
            m += 1;
        }
        REV_HEAD[module_count] = sum;

        m = 0;
        while m < module_count {
            let start = MOD_IMP_START[m] as usize;
            let cnt = MOD_IMP_COUNT[m] as usize;
            let mut k = 0;
            while k < cnt {
                let dep = MOD_IMP_IDS[start + k] as usize;
                let idx = REV_CURSOR[dep] as usize;
                REV_EDGES[idx] = m as u32;
                REV_CURSOR[dep] += 1;
                k += 1;
            }
            m += 1;
        }

        // BFS from edited_id
        let mut q_head = 0usize;
        let mut q_tail = 0usize;
        VISITED[edited_id] = 1;
        QUEUE_BUF[q_tail] = edited_id as u32;
        q_tail += 1;

        while q_head < q_tail {
            let cur = QUEUE_BUF[q_head] as usize;
            q_head += 1;
            let e_start = REV_HEAD[cur] as usize;
            let e_end = REV_HEAD[cur + 1] as usize;
            let mut e = e_start;
            while e < e_end {
                let nxt = REV_EDGES[e] as usize;
                if VISITED[nxt] == 0 {
                    VISITED[nxt] = 1;
                    QUEUE_BUF[q_tail] = nxt as u32;
                    q_tail += 1;
                }
                e += 1;
            }
        }
        let rebuilt_modules = q_tail as u32;

        let mut si = 0;
        while si < SYM_CAP {
            SYM_USED[si] = 0;
            si += 1;
        }

        let mut out_pos = 0usize;
        let mut stripped_decls: u32 = 0;
        let mut exported_symbols: u32 = 0;
        let mut validation_errors: u32 = 0;

        m = 0;
        while m < module_count {
            if VISITED[m] == 0 {
                m += 1;
                continue;
            }

            let start = MOD_SRC_OFF[m] as usize;
            let end = start + MOD_SRC_LEN[m] as usize;
            let mut ntok = 0usize;
            let mut i = start;

            while i < end && ntok < MAX_TOKENS {
                let b = src[i];
                if is_ws(b) {
                    i += 1;
                } else if b == 47 && i + 1 < end && src[i + 1] == 47 {
                    i += 2;
                    while i < end && src[i] != 10 && src[i] != 13 {
                        i += 1;
                    }
                } else if b == 47 && i + 1 < end && src[i + 1] == 42 {
                    i += 2;
                    while i + 1 < end && !(src[i] == 42 && src[i + 1] == 47) {
                        i += 1;
                    }
                    if i + 1 < end {
                        i += 2;
                    } else {
                        i = end;
                    }
                } else if b == 34 || b == 39 {
                    let q = b;
                    let s0 = i;
                    i += 1;
                    while i < end {
                        let c = src[i];
                        i += 1;
                        if c == 92 && i < end {
                            i += 1;
                        } else if c == q {
                            break;
                        }
                    }
                    TOK_KIND[ntok] = TOK_STRING;
                    TOK_OFF[ntok] = s0 as u32;
                    TOK_LEN[ntok] = (i - s0) as u32;
                    ntok += 1;
                } else if is_ident_start(b) {
                    let s0 = i;
                    i += 1;
                    while i < end && is_ident_cont(src[i]) {
                        i += 1;
                    }
                    TOK_KIND[ntok] = TOK_IDENT;
                    TOK_OFF[ntok] = s0 as u32;
                    TOK_LEN[ntok] = (i - s0) as u32;
                    ntok += 1;
                } else if is_digit(b) {
                    let s0 = i;
                    i += 1;
                    while i < end && (is_ident_cont(src[i]) || src[i] == 46) {
                        i += 1;
                    }
                    TOK_KIND[ntok] = TOK_NUMBER;
                    TOK_OFF[ntok] = s0 as u32;
                    TOK_LEN[ntok] = (i - s0) as u32;
                    ntok += 1;
                } else {
                    TOK_KIND[ntok] = TOK_PUNCT;
                    TOK_OFF[ntok] = i as u32;
                    TOK_LEN[ntok] = 1;
                    ntok += 1;
                    i += 1;
                }
            }

            emit_banner(out, &mut out_pos, m as u32);

            let mut last_kind: u8 = 0;
            let mut last_byte: u8 = 0;
            let mut brace_depth: u32 = 0;
            let mut ti = 0usize;

            while ti < ntok {
                if brace_depth == 0
                    && tok_eq(src, ti, b"import")
                    && ti + 1 < ntok
                    && tok_eq(src, ti + 1, b"type")
                {
                    stripped_decls += 1;
                    ti += 2;
                    while ti < ntok && !tok_is_punct(src, ti, 59) {
                        ti += 1;
                    }
                    if ti < ntok {
                        ti += 1;
                    }
                    continue;
                }

                if brace_depth == 0
                    && (tok_eq(src, ti, b"interface")
                        || (tok_eq(src, ti, b"export")
                            && ti + 1 < ntok
                            && tok_eq(src, ti + 1, b"interface")))
                {
                    stripped_decls += 1;
                    if tok_eq(src, ti, b"export") {
                        ti += 1;
                    }
                    ti += 1;
                    while ti < ntok && !tok_is_punct(src, ti, 123) {
                        ti += 1;
                    }
                    if ti < ntok {
                        let mut depth: u32 = 1;
                        ti += 1;
                        while ti < ntok && depth > 0 {
                            if tok_is_punct(src, ti, 123) {
                                depth += 1;
                            } else if tok_is_punct(src, ti, 125) {
                                depth -= 1;
                            }
                            ti += 1;
                        }
                    }
                    continue;
                }

                if brace_depth == 0
                    && (tok_eq(src, ti, b"type")
                        || (tok_eq(src, ti, b"export")
                            && ti + 1 < ntok
                            && tok_eq(src, ti + 1, b"type")))
                {
                    stripped_decls += 1;
                    if tok_eq(src, ti, b"export") {
                        ti += 1;
                    }
                    ti += 1;
                    ti = skip_type_until(src, ti, ntok, 3);
                    if ti < ntok && tok_is_punct(src, ti, 59) {
                        ti += 1;
                    }
                    continue;
                }

                if tok_eq(src, ti, b"function")
                    || (tok_eq(src, ti, b"export")
                        && ti + 1 < ntok
                        && tok_eq(src, ti + 1, b"function"))
                {
                    let is_export = tok_eq(src, ti, b"export");
                    if is_export {
                        exported_symbols += 1;
                        emit_token(src, out, &mut out_pos, ti, &mut last_kind, &mut last_byte);
                        ti += 1;
                    }
                    emit_token(src, out, &mut out_pos, ti, &mut last_kind, &mut last_byte);
                    ti += 1;
                    let fn_hash;
                    if ti < ntok && TOK_KIND[ti] == TOK_IDENT {
                        fn_hash = fnv1a_slice(src, TOK_OFF[ti] as usize, TOK_LEN[ti] as usize);
                        emit_token(src, out, &mut out_pos, ti, &mut last_kind, &mut last_byte);
                        ti += 1;
                    } else {
                        validation_errors += 1;
                        continue;
                    }
                    if ti < ntok && tok_is_punct(src, ti, 40) {
                        emit_token(src, out, &mut out_pos, ti, &mut last_kind, &mut last_byte);
                        ti += 1;
                        let mut param_count: u16 = 0;
                        while ti < ntok && !tok_is_punct(src, ti, 41) {
                            if TOK_KIND[ti] == TOK_IDENT {
                                param_count += 1;
                                emit_token(
                                    src,
                                    out,
                                    &mut out_pos,
                                    ti,
                                    &mut last_kind,
                                    &mut last_byte,
                                );
                                ti += 1;
                                if ti < ntok && tok_is_punct(src, ti, 63) {
                                    ti += 1;
                                }
                                if ti < ntok && tok_is_punct(src, ti, 58) {
                                    stripped_decls += 1;
                                    ti = skip_type_until(src, ti + 1, ntok, 0);
                                }
                                if ti < ntok && tok_is_punct(src, ti, 61) {
                                    emit_token(
                                        src,
                                        out,
                                        &mut out_pos,
                                        ti,
                                        &mut last_kind,
                                        &mut last_byte,
                                    );
                                    ti += 1;
                                    let mut dp: u32 = 0;
                                    while ti < ntok {
                                        if TOK_KIND[ti] == TOK_PUNCT {
                                            let c = src[TOK_OFF[ti] as usize];
                                            if dp == 0 && (c == 44 || c == 41) {
                                                break;
                                            }
                                            if c == 40 || c == 123 || c == 91 {
                                                dp += 1;
                                            } else if (c == 41 || c == 125 || c == 93) && dp > 0 {
                                                dp -= 1;
                                            }
                                        }
                                        emit_token(
                                            src,
                                            out,
                                            &mut out_pos,
                                            ti,
                                            &mut last_kind,
                                            &mut last_byte,
                                        );
                                        ti += 1;
                                    }
                                }
                                if ti < ntok && tok_is_punct(src, ti, 44) {
                                    emit_token(
                                        src,
                                        out,
                                        &mut out_pos,
                                        ti,
                                        &mut last_kind,
                                        &mut last_byte,
                                    );
                                    ti += 1;
                                }
                            } else {
                                validation_errors += 1;
                                emit_token(
                                    src,
                                    out,
                                    &mut out_pos,
                                    ti,
                                    &mut last_kind,
                                    &mut last_byte,
                                );
                                ti += 1;
                            }
                        }
                        if ti < ntok && tok_is_punct(src, ti, 41) {
                            emit_token(src, out, &mut out_pos, ti, &mut last_kind, &mut last_byte);
                            ti += 1;
                        } else {
                            validation_errors += 1;
                        }
                        if is_export {
                            sym_insert(fn_hash, param_count, 1);
                        }
                    }
                    if ti < ntok && tok_is_punct(src, ti, 58) {
                        stripped_decls += 1;
                        ti = skip_type_until(src, ti + 1, ntok, 1);
                    }
                    continue;
                }

                let is_var_decl = tok_eq(src, ti, b"const")
                    || tok_eq(src, ti, b"let")
                    || tok_eq(src, ti, b"var");
                let is_export_var = tok_eq(src, ti, b"export")
                    && ti + 1 < ntok
                    && (tok_eq(src, ti + 1, b"const")
                        || tok_eq(src, ti + 1, b"let")
                        || tok_eq(src, ti + 1, b"var"));
                if is_var_decl || is_export_var {
                    if is_export_var {
                        exported_symbols += 1;
                        emit_token(src, out, &mut out_pos, ti, &mut last_kind, &mut last_byte);
                        ti += 1;
                    }
                    emit_token(src, out, &mut out_pos, ti, &mut last_kind, &mut last_byte);
                    ti += 1;
                    if ti < ntok && TOK_KIND[ti] == TOK_IDENT {
                        if is_export_var {
                            sym_insert(
                                fnv1a_slice(src, TOK_OFF[ti] as usize, TOK_LEN[ti] as usize),
                                0,
                                2,
                            );
                        }
                        emit_token(src, out, &mut out_pos, ti, &mut last_kind, &mut last_byte);
                        ti += 1;
                        if ti < ntok && tok_is_punct(src, ti, 58) {
                            stripped_decls += 1;
                            ti = skip_type_until(src, ti + 1, ntok, 2);
                        }
                    }
                    continue;
                }

                if TOK_KIND[ti] == TOK_IDENT
                    && ti + 1 < ntok
                    && tok_is_punct(src, ti + 1, 40)
                    && !(ti > 0 && tok_is_punct(src, ti - 1, 46))
                {
                    let slot =
                        sym_lookup(fnv1a_slice(src, TOK_OFF[ti] as usize, TOK_LEN[ti] as usize));
                    if slot >= 0 && SYM_KIND[slot as usize] == 1 {
                        let mut p = ti + 2;
                        let mut arg_count: u16 = 0;
                        if p < ntok && !tok_is_punct(src, p, 41) {
                            arg_count = 1;
                            let mut dp: u32 = 0;
                            while p < ntok {
                                if TOK_KIND[p] == TOK_PUNCT {
                                    let c = src[TOK_OFF[p] as usize];
                                    if dp == 0 && c == 41 {
                                        break;
                                    }
                                    if dp == 0 && c == 44 {
                                        arg_count += 1;
                                    } else if c == 40 || c == 123 || c == 91 {
                                        dp += 1;
                                    } else if (c == 41 || c == 125 || c == 93) && dp > 0 {
                                        dp -= 1;
                                    }
                                }
                                p += 1;
                            }
                        }
                        if arg_count != SYM_ARITY[slot as usize] {
                            validation_errors += 1;
                        }
                    }
                }

                if tok_is_punct(src, ti, 123) {
                    brace_depth += 1;
                } else if tok_is_punct(src, ti, 125) && brace_depth > 0 {
                    brace_depth -= 1;
                }

                emit_token(src, out, &mut out_pos, ti, &mut last_kind, &mut last_byte);
                ti += 1;
            }

            m += 1;
        }

        if validation_errors != 0 {
            return fail_zero();
        }

        let mut bundle_hash: u32 = 0x811c9dc5;
        let mut i = 0;
        while i < out_pos {
            bundle_hash ^= out[i] as u32;
            bundle_hash = bundle_hash.wrapping_mul(0x01000193);
            i += 1;
        }

        RESULT_BUFFER[0] = module_count as u32;
        RESULT_BUFFER[1] = rebuilt_modules;
        RESULT_BUFFER[2] = stripped_decls;
        RESULT_BUFFER[3] = exported_symbols;
        RESULT_BUFFER[4] = out_pos as u32;
        RESULT_BUFFER[5] = bundle_hash;
        out_pos as u32
    }
}
