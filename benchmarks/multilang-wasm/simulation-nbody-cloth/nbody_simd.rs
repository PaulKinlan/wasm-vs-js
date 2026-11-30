#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

extern "C" {
    fn sqrt(x: f64) -> f64;
}

// Track B SIMD128 simulation-nbody-cloth Rust kernel — bit-identical to Track A & JS oracle.
// - Exploits Newton's 3rd law symmetry (i < j) with 4-outer-i x 2-inner-j f64x2 blocking:
//     * 4x fewer sqrt & div ops, 4x less memory traffic on p[j]/gm[j]/a[j], 16B-aligned v128.
//     * Preserves strict ascending neighbor accumulation order 0..k-1, k+1..n-1 per body k.
// - Precomputes gm[j] = gravity * mass[j] once; vectorized f64x2 leapfrog KDK integration.

#[inline(always)]
unsafe fn pair_scalar(
    i: usize,
    j: usize,
    gm: *const f64,
    px: *const f64,
    py: *const f64,
    pz: *const f64,
    ax: *mut f64,
    ay: *mut f64,
    az: *mut f64,
    soft2: f64,
) {
    let dx = *px.add(j) - *px.add(i);
    let dy = *py.add(j) - *py.add(i);
    let dz = *pz.add(j) - *pz.add(i);
    let inv = 1.0 / sqrt(((dx * dx + dy * dy) + dz * dz) + soft2);
    let sc_ij = ((*gm.add(j) * inv) * inv) * inv;
    let sc_ji = ((*gm.add(i) * inv) * inv) * inv;
    *ax.add(i) += dx * sc_ij;
    *ay.add(i) += dy * sc_ij;
    *az.add(i) += dz * sc_ij;
    *ax.add(j) -= dx * sc_ji;
    *ay.add(j) -= dy * sc_ji;
    *az.add(j) -= dz * sc_ji;
}

#[inline(never)]
unsafe fn compute_accelerations(
    gm: *const f64,
    px: *const f64,
    py: *const f64,
    pz: *const f64,
    ax: *mut f64,
    ay: *mut f64,
    az: *mut f64,
    n: usize,
    soft2: f64,
) {
    let v_one = f64x2_splat(1.0);
    let v_zero = f64x2_splat(0.0);
    let v_soft2 = f64x2_splat(soft2);

    let mut idx = 0usize;
    while idx + 2 <= n {
        v128_store(ax.add(idx) as *mut v128, v_zero);
        v128_store(ay.add(idx) as *mut v128, v_zero);
        v128_store(az.add(idx) as *mut v128, v_zero);
        idx += 2;
    }
    while idx < n {
        *ax.add(idx) = 0.0;
        *ay.add(idx) = 0.0;
        *az.add(idx) = 0.0;
        idx += 1;
    }

    let mut i = 0usize;
    while i + 4 <= n {
        pair_scalar(i, i + 1, gm, px, py, pz, ax, ay, az, soft2);
        pair_scalar(i, i + 2, gm, px, py, pz, ax, ay, az, soft2);
        pair_scalar(i, i + 3, gm, px, py, pz, ax, ay, az, soft2);
        pair_scalar(i + 1, i + 2, gm, px, py, pz, ax, ay, az, soft2);
        pair_scalar(i + 1, i + 3, gm, px, py, pz, ax, ay, az, soft2);
        pair_scalar(i + 2, i + 3, gm, px, py, pz, ax, ay, az, soft2);

        let (mut sx0, mut sy0, mut sz0) = (*ax.add(i), *ay.add(i), *az.add(i));
        let (mut sx1, mut sy1, mut sz1) = (*ax.add(i + 1), *ay.add(i + 1), *az.add(i + 1));
        let (mut sx2, mut sy2, mut sz2) = (*ax.add(i + 2), *ay.add(i + 2), *az.add(i + 2));
        let (mut sx3, mut sy3, mut sz3) = (*ax.add(i + 3), *ay.add(i + 3), *az.add(i + 3));

        let x01 = v128_load(px.add(i) as *const v128);
        let x23 = v128_load(px.add(i + 2) as *const v128);
        let y01 = v128_load(py.add(i) as *const v128);
        let y23 = v128_load(py.add(i + 2) as *const v128);
        let z01 = v128_load(pz.add(i) as *const v128);
        let z23 = v128_load(pz.add(i + 2) as *const v128);
        let g01 = v128_load(gm.add(i) as *const v128);
        let g23 = v128_load(gm.add(i + 2) as *const v128);

        let mut j = i + 4;
        while j + 2 <= n {
            let pxj = v128_load(px.add(j) as *const v128);
            let pyj = v128_load(py.add(j) as *const v128);
            let pzj = v128_load(pz.add(j) as *const v128);
            let gmj = v128_load(gm.add(j) as *const v128);

            let dx0 = f64x2_sub(pxj, i64x2_shuffle::<0, 0>(x01, x01));
            let dy0 = f64x2_sub(pyj, i64x2_shuffle::<0, 0>(y01, y01));
            let dz0 = f64x2_sub(pzj, i64x2_shuffle::<0, 0>(z01, z01));
            let dx1 = f64x2_sub(pxj, i64x2_shuffle::<1, 1>(x01, x01));
            let dy1 = f64x2_sub(pyj, i64x2_shuffle::<1, 1>(y01, y01));
            let dz1 = f64x2_sub(pzj, i64x2_shuffle::<1, 1>(z01, z01));
            let dx2 = f64x2_sub(pxj, i64x2_shuffle::<0, 0>(x23, x23));
            let dy2 = f64x2_sub(pyj, i64x2_shuffle::<0, 0>(y23, y23));
            let dz2 = f64x2_sub(pzj, i64x2_shuffle::<0, 0>(z23, z23));
            let dx3 = f64x2_sub(pxj, i64x2_shuffle::<1, 1>(x23, x23));
            let dy3 = f64x2_sub(pyj, i64x2_shuffle::<1, 1>(y23, y23));
            let dz3 = f64x2_sub(pzj, i64x2_shuffle::<1, 1>(z23, z23));

            let d2_0 = f64x2_add(f64x2_add(f64x2_add(f64x2_mul(dx0, dx0), f64x2_mul(dy0, dy0)), f64x2_mul(dz0, dz0)), v_soft2);
            let d2_1 = f64x2_add(f64x2_add(f64x2_add(f64x2_mul(dx1, dx1), f64x2_mul(dy1, dy1)), f64x2_mul(dz1, dz1)), v_soft2);
            let d2_2 = f64x2_add(f64x2_add(f64x2_add(f64x2_mul(dx2, dx2), f64x2_mul(dy2, dy2)), f64x2_mul(dz2, dz2)), v_soft2);
            let d2_3 = f64x2_add(f64x2_add(f64x2_add(f64x2_mul(dx3, dx3), f64x2_mul(dy3, dy3)), f64x2_mul(dz3, dz3)), v_soft2);

            let inv0 = f64x2_div(v_one, f64x2_sqrt(d2_0));
            let inv1 = f64x2_div(v_one, f64x2_sqrt(d2_1));
            let inv2 = f64x2_div(v_one, f64x2_sqrt(d2_2));
            let inv3 = f64x2_div(v_one, f64x2_sqrt(d2_3));

            let mut ajx = v128_load(ax.add(j) as *const v128);
            let mut ajy = v128_load(ay.add(j) as *const v128);
            let mut ajz = v128_load(az.add(j) as *const v128);

            macro_rules! apply_row {
                ($dx:expr, $dy:expr, $dz:expr, $inv:expr, $gmi:expr, $sx:ident, $sy:ident, $sz:ident) => {{
                    let sc_ij = f64x2_mul(f64x2_mul(f64x2_mul(gmj, $inv), $inv), $inv);
                    let sc_ji = f64x2_mul(f64x2_mul(f64x2_mul($gmi, $inv), $inv), $inv);
                    let fx = f64x2_mul($dx, sc_ij);
                    let fy = f64x2_mul($dy, sc_ij);
                    let fz = f64x2_mul($dz, sc_ij);
                    $sx = ($sx + f64x2_extract_lane::<0>(fx)) + f64x2_extract_lane::<1>(fx);
                    $sy = ($sy + f64x2_extract_lane::<0>(fy)) + f64x2_extract_lane::<1>(fy);
                    $sz = ($sz + f64x2_extract_lane::<0>(fz)) + f64x2_extract_lane::<1>(fz);
                    ajx = f64x2_sub(ajx, f64x2_mul($dx, sc_ji));
                    ajy = f64x2_sub(ajy, f64x2_mul($dy, sc_ji));
                    ajz = f64x2_sub(ajz, f64x2_mul($dz, sc_ji));
                }};
            }

            apply_row!(dx0, dy0, dz0, inv0, i64x2_shuffle::<0, 0>(g01, g01), sx0, sy0, sz0);
            apply_row!(dx1, dy1, dz1, inv1, i64x2_shuffle::<1, 1>(g01, g01), sx1, sy1, sz1);
            apply_row!(dx2, dy2, dz2, inv2, i64x2_shuffle::<0, 0>(g23, g23), sx2, sy2, sz2);
            apply_row!(dx3, dy3, dz3, inv3, i64x2_shuffle::<1, 1>(g23, g23), sx3, sy3, sz3);

            v128_store(ax.add(j) as *mut v128, ajx);
            v128_store(ay.add(j) as *mut v128, ajy);
            v128_store(az.add(j) as *mut v128, ajz);
            j += 2;
        }

        *ax.add(i) = sx0; *ay.add(i) = sy0; *az.add(i) = sz0;
        *ax.add(i + 1) = sx1; *ay.add(i + 1) = sy1; *az.add(i + 1) = sz1;
        *ax.add(i + 2) = sx2; *ay.add(i + 2) = sy2; *az.add(i + 2) = sz2;
        *ax.add(i + 3) = sx3; *ay.add(i + 3) = sy3; *az.add(i + 3) = sz3;

        if j < n {
            pair_scalar(i, j, gm, px, py, pz, ax, ay, az, soft2);
            pair_scalar(i + 1, j, gm, px, py, pz, ax, ay, az, soft2);
            pair_scalar(i + 2, j, gm, px, py, pz, ax, ay, az, soft2);
            pair_scalar(i + 3, j, gm, px, py, pz, ax, ay, az, soft2);
        }
        i += 4;
    }

    while i < n {
        for j in (i + 1)..n {
            pair_scalar(i, j, gm, px, py, pz, ax, ay, az, soft2);
        }
        i += 1;
    }
}

#[no_mangle]
pub extern "C" fn nbody_step(
    mass: *const f64,
    px: *mut f64,
    py: *mut f64,
    pz: *mut f64,
    vx: *mut f64,
    vy: *mut f64,
    vz: *mut f64,
    ax: *mut f64,
    ay: *mut f64,
    az: *mut f64,
    out: *mut f64,
    count: u32,
    steps: u32,
    dt: f64,
    gravity: f64,
    soft2: f64,
) {
    let n = count as usize;
    unsafe {
        let v_dt = f64x2_splat(dt);
        let v_half = f64x2_splat(0.5);
        let v_grav = f64x2_splat(gravity);

        let gm = out;
        let mut i = 0usize;
        while i + 2 <= n {
            v128_store(gm.add(i) as *mut v128, f64x2_mul(v_grav, v128_load(mass.add(i) as *const v128)));
            i += 2;
        }
        while i < n {
            *gm.add(i) = gravity * *mass.add(i);
            i += 1;
        }

        compute_accelerations(gm, px, py, pz, ax, ay, az, n, soft2);

        for _step in 1..=steps {
            let mut k = 0usize;
            while k + 2 <= n {
                let nvx = f64x2_add(v128_load(vx.add(k) as *const v128), f64x2_mul(f64x2_mul(v128_load(ax.add(k) as *const v128), v_dt), v_half));
                let nvy = f64x2_add(v128_load(vy.add(k) as *const v128), f64x2_mul(f64x2_mul(v128_load(ay.add(k) as *const v128), v_dt), v_half));
                let nvz = f64x2_add(v128_load(vz.add(k) as *const v128), f64x2_mul(f64x2_mul(v128_load(az.add(k) as *const v128), v_dt), v_half));
                v128_store(vx.add(k) as *mut v128, nvx);
                v128_store(vy.add(k) as *mut v128, nvy);
                v128_store(vz.add(k) as *mut v128, nvz);
                v128_store(px.add(k) as *mut v128, f64x2_add(v128_load(px.add(k) as *const v128), f64x2_mul(nvx, v_dt)));
                v128_store(py.add(k) as *mut v128, f64x2_add(v128_load(py.add(k) as *const v128), f64x2_mul(nvy, v_dt)));
                v128_store(pz.add(k) as *mut v128, f64x2_add(v128_load(pz.add(k) as *const v128), f64x2_mul(nvz, v_dt)));
                k += 2;
            }
            while k < n {
                *vx.add(k) += *ax.add(k) * dt * 0.5;
                *vy.add(k) += *ay.add(k) * dt * 0.5;
                *vz.add(k) += *az.add(k) * dt * 0.5;
                *px.add(k) += *vx.add(k) * dt;
                *py.add(k) += *vy.add(k) * dt;
                *pz.add(k) += *vz.add(k) * dt;
                k += 1;
            }

            compute_accelerations(gm, px, py, pz, ax, ay, az, n, soft2);

            k = 0;
            while k + 2 <= n {
                v128_store(vx.add(k) as *mut v128, f64x2_add(v128_load(vx.add(k) as *const v128), f64x2_mul(f64x2_mul(v128_load(ax.add(k) as *const v128), v_dt), v_half)));
                v128_store(vy.add(k) as *mut v128, f64x2_add(v128_load(vy.add(k) as *const v128), f64x2_mul(f64x2_mul(v128_load(ay.add(k) as *const v128), v_dt), v_half)));
                v128_store(vz.add(k) as *mut v128, f64x2_add(v128_load(vz.add(k) as *const v128), f64x2_mul(f64x2_mul(v128_load(az.add(k) as *const v128), v_dt), v_half)));
                k += 2;
            }
            while k < n {
                *vx.add(k) += *ax.add(k) * dt * 0.5;
                *vy.add(k) += *ay.add(k) * dt * 0.5;
                *vz.add(k) += *az.add(k) * dt * 0.5;
                k += 1;
            }
        }

        let parts: [*const f64; 6] = [px, py, pz, vx, vy, vz];
        let mut cursor = 0usize;
        for part in parts {
            let mut k = 0usize;
            while k + 2 <= n {
                v128_store(out.add(cursor) as *mut v128, v128_load(part.add(k) as *const v128));
                k += 2;
                cursor += 2;
            }
            while k < n {
                *out.add(cursor) = *part.add(k);
                k += 1;
                cursor += 1;
            }
        }
    }
}
