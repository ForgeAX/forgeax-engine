//! Realm-independent transcendental functions using only IEEE-754 exact operations
//! (`+`, `-`, `*`, `/`, `sqrt`, `floor`/`round`), matching `@forgeax/engine-modeling`'s
//! `dmath.ts` bit-for-bit across native CPUs, Node.js, and Chromium WASM.

const S1: f64 = -0.16666666666666632;
const S2: f64 = 0.00833333333332249;
const S3: f64 = -0.0001984126982985795;
const S4: f64 = 2.7557313707070068e-6;
const S5: f64 = -2.5050760253406863e-8;
const S6: f64 = 1.58969099521155e-10;

const C1: f64 = 0.0416666666666666;
const C2: f64 = -0.001388888888887411;
const C3: f64 = 2.480158728947673e-5;
const C4: f64 = -2.7557314351390663e-7;
const C5: f64 = 2.087572321298175e-9;
const C6: f64 = -1.1359647557788195e-11;

const INV_PIO2: f64 = 0.6366197723675814;
const PIO2_1: f64 = 1.5707963267341256;
const PIO2_2: f64 = 6.077100506303966e-11;
const PIO2_2T: f64 = 2.0222662487959506e-21;
const PIO4: f64 = 0.7853981633974483;
const MEDIUM: f64 = 1.0e6;
const TWO_PI: f64 = 6.283185307179586;

const ATAN_HI: [f64; 4] = [
    0.4636476090008061,
    0.7853981633974483,
    0.982793723247329,
    1.5707963267948966,
];
const ATAN_LO: [f64; 4] = [
    2.2698777452961687e-17,
    3.061616997868383e-17,
    1.3903311031230998e-17,
    6.123233995736766e-17,
];
const AT: [f64; 11] = [
    0.3333333333333293,
    -0.19999999999876483,
    0.14285714272503466,
    -0.11111110405462356,
    0.09090887133436507,
    -0.0769187620504483,
    0.06661073137387531,
    -0.058335701337905735,
    0.049768779946159324,
    -0.036531572744216916,
    0.016285820115365782,
];

const PI: f64 = std::f64::consts::PI;
const PI_LO: f64 = 1.2246467991473532e-16;

#[inline]
fn js_round(x: f64) -> f64 {
    // ECMAScript Math.round rounds ties toward +infinity: floor(x + 0.5)
    (x + 0.5).floor()
}

#[inline]
fn kernel_sin(x: f64, y: f64) -> f64 {
    let z = x * x;
    let v = z * x;
    let r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
    x - (z * (0.5 * y - v * r) - y - v * S1)
}

#[inline]
fn kernel_cos(x: f64, y: f64) -> f64 {
    let z = x * x;
    let w = z * z;
    let r = z * (C1 + z * (C2 + z * C3)) + w * w * (C4 + z * (C5 + z * C6));
    let hz = 0.5 * z;
    let one = 1.0 - hz;
    one + (1.0 - one - hz + (z * r - x * y))
}

#[inline]
fn reduce(input: f64) -> (i32, f64, f64) {
    let x = if input.abs() > MEDIUM {
        input % TWO_PI
    } else {
        input
    };
    if x.abs() <= PIO4 {
        return (0, x, 0.0);
    }
    let fn_val = js_round(x * INV_PIO2);
    let t = x - fn_val * PIO2_1;
    let mut w = fn_val * PIO2_2;
    let r = t - w;
    w = fn_val * PIO2_2T - (t - r - w);
    let y0 = r - w;
    let y1 = r - y0 - w;
    let q = (((fn_val as i64) % 4) + 4) % 4;
    (q as i32, y0, y1)
}

pub fn sin(x: f64) -> f64 {
    if !x.is_finite() {
        return f64::NAN;
    }
    let (n, y0, y1) = reduce(x);
    match n {
        0 => kernel_sin(y0, y1),
        1 => kernel_cos(y0, y1),
        2 => -kernel_sin(y0, y1),
        _ => -kernel_cos(y0, y1),
    }
}

pub fn cos(x: f64) -> f64 {
    if !x.is_finite() {
        return f64::NAN;
    }
    let (n, y0, y1) = reduce(x);
    match n {
        0 => kernel_cos(y0, y1),
        1 => -kernel_sin(y0, y1),
        2 => -kernel_cos(y0, y1),
        _ => kernel_sin(y0, y1),
    }
}

pub fn atan(input: f64) -> f64 {
    if input.is_nan() {
        return input;
    }
    let ax = input.abs();
    if ax >= 7.378697629483821e19 {
        return if input > 0.0 {
            ATAN_HI[3] + ATAN_LO[3]
        } else {
            -ATAN_HI[3] - ATAN_LO[3]
        };
    }
    let (id, x): (i32, f64) = if ax < 0.4375 {
        if ax < 7.450580596923828e-9 {
            return input;
        }
        (-1, ax)
    } else if ax < 1.1875 {
        if ax < 0.6875 {
            (0, (2.0 * ax - 1.0) / (2.0 + ax))
        } else {
            (1, (ax - 1.0) / (ax + 1.0))
        }
    } else if ax < 2.4375 {
        (2, (ax - 1.5) / (1.0 + 1.5 * ax))
    } else {
        (3, -1.0 / ax)
    };
    let z = x * x;
    let w = z * z;
    let s1 = z * (AT[0] + w * (AT[2] + w * (AT[4] + w * (AT[6] + w * (AT[8] + w * AT[10])))));
    let s2 = w * (AT[1] + w * (AT[3] + w * (AT[5] + w * (AT[7] + w * AT[9]))));
    if id < 0 {
        let v = x - x * (s1 + s2);
        return if input < 0.0 { -v } else { v };
    }
    let r = ATAN_HI[id as usize] - (x * (s1 + s2) - ATAN_LO[id as usize] - x);
    if input < 0.0 {
        -r
    } else {
        r
    }
}

pub fn atan2(y: f64, x: f64) -> f64 {
    if x.is_nan() || y.is_nan() {
        return f64::NAN;
    }
    let negative_x = x < 0.0 || (x == 0.0 && x.is_sign_negative());
    if y == 0.0 {
        return if negative_x {
            if y.is_sign_negative() {
                -PI
            } else {
                PI
            }
        } else {
            y
        };
    }
    if x == 0.0 {
        return if y > 0.0 { PI / 2.0 } else { -PI / 2.0 };
    }
    if !x.is_finite() {
        if !y.is_finite() {
            let a = if negative_x {
                (3.0 * PI) / 4.0
            } else {
                PI / 4.0
            };
            return if y > 0.0 { a } else { -a };
        }
        return if negative_x {
            if y > 0.0 {
                PI
            } else {
                -PI
            }
        } else if y > 0.0 {
            0.0
        } else {
            -0.0
        };
    }
    if !y.is_finite() {
        return if y > 0.0 { PI / 2.0 } else { -PI / 2.0 };
    }
    let z = atan((y / x).abs());
    if !negative_x {
        return if y > 0.0 { z } else { -z };
    }
    if y > 0.0 {
        PI - (z - PI_LO)
    } else {
        z - PI_LO - PI
    }
}

#[inline]
pub fn hypot3(x: f64, y: f64, z: f64) -> f64 {
    (x * x + y * y + z * z).sqrt()
}

#[inline]
pub fn hypot2(x: f64, y: f64) -> f64 {
    (x * x + y * y).sqrt()
}

/// Deterministic arccosine in `[-1, 1]` via IEEE `sqrt` + fdlibm `atan2`.
pub fn acos(x: f64) -> f64 {
    if !(x >= -1.0 && x <= 1.0) {
        return f64::NAN;
    }
    2.0 * atan2((1.0 - x).sqrt(), (1.0 + x).sqrt())
}

const LN2_HI: f64 = 6.9314718036912382e-1;
const LN2_LO: f64 = 1.9082149292705877e-10;
const LG1: f64 = 6.666666666666735e-1;
const LG2: f64 = 3.999999999940942e-1;
const LG3: f64 = 2.857142874366239e-1;
const LG4: f64 = 2.222219843214978e-1;
const LG5: f64 = 1.818357216161805e-1;
const LG6: f64 = 1.5313837699209373e-1;
const LG7: f64 = 1.4798198605116586e-1;
const INV_LN2: f64 = std::f64::consts::LOG2_E;
const O_THRESHOLD: f64 = 7.09782712893384e2;
const U_THRESHOLD: f64 = -7.451332191019411e2;
const EP1: f64 = 1.6666666666666019e-1;
const EP2: f64 = -2.7777777777015593e-3;
const EP3: f64 = 6.613756321437934e-5;
const EP4: f64 = -1.6533902205465252e-6;
const EP5: f64 = 4.1381367970572385e-8;
const TWO_54: f64 = 18014398509481984.0;

#[inline]
fn pow2(k: i32) -> f64 {
    f64::from_bits(((k + 1023) as u64) << 52)
}

/// Deterministic natural logarithm (FreeBSD msun/fdlibm port).
pub fn log(input: f64) -> f64 {
    let mut x = input;
    if x.is_nan() || x < 0.0 {
        return f64::NAN;
    }
    if x == 0.0 {
        return f64::NEG_INFINITY;
    }
    if x == f64::INFINITY {
        return x;
    }
    let mut k: i32 = 0;
    if x < 2.2250738585072014e-308 {
        k -= 54;
        x *= TWO_54;
    }
    let bits = x.to_bits();
    let hi = (bits >> 32) as u32;
    k += ((hi >> 20) as i32) - 1023;
    let mut f = f64::from_bits((bits & 0x000f_ffff_ffff_ffff) | 0x3ff0_0000_0000_0000);
    if f > std::f64::consts::SQRT_2 {
        f *= 0.5;
        k += 1;
    }
    f -= 1.0;
    let s = f / (2.0 + f);
    let z = s * s;
    let w = z * z;
    let r = z * (LG1 + w * (LG3 + w * (LG5 + w * LG7)))
        + w * (LG2 + w * (LG4 + w * LG6));
    let hfsq = 0.5 * f * f;
    if k == 0 {
        return f - (hfsq - s * (hfsq + r));
    }
    let kf = k as f64;
    kf * LN2_HI - (hfsq - (s * (hfsq + r) + kf * LN2_LO) - f)
}

/// Deterministic `e^x` (FreeBSD msun/fdlibm port).
pub fn exp(x: f64) -> f64 {
    if x.is_nan() {
        return x;
    }
    if x > O_THRESHOLD {
        return f64::INFINITY;
    }
    if x < U_THRESHOLD {
        return 0.0;
    }
    let mut hi = x;
    let mut lo = 0.0;
    let mut k: i32 = 0;
    let ax = x.abs();
    if ax > 0.5 * std::f64::consts::LN_2 {
        k = if ax < 1.5 * std::f64::consts::LN_2 {
            if x > 0.0 {
                1
            } else {
                -1
            }
        } else {
            (INV_LN2 * x + if x < 0.0 { -0.5 } else { 0.5 }).trunc() as i32
        };
        let kf = k as f64;
        hi = x - kf * LN2_HI;
        lo = kf * LN2_LO;
    } else if ax < 3.725290298461914e-9 {
        return 1.0 + x;
    }
    let r = hi - lo;
    let t = r * r;
    let c = r - t * (EP1 + t * (EP2 + t * (EP3 + t * (EP4 + t * EP5))));
    if k == 0 {
        return 1.0 - ((r * c) / (c - 2.0) - r);
    }
    let y = 1.0 - (lo - (r * c) / (2.0 - c) - hi);
    let half = k / 2;
    y * pow2(half) * pow2(k - half)
}

/// Deterministic `tan(x)` as `sin(x) / cos(x)`.
#[inline]
pub fn tan(x: f64) -> f64 {
    sin(x) / cos(x)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ordered_bits(x: f64) -> i64 {
        let b = x.to_bits() as i64;
        if b < 0 {
            -(b & 0x7fff_ffff_ffff_ffff)
        } else {
            b
        }
    }

    fn ulps(a: f64, b: f64) -> u64 {
        ordered_bits(a).abs_diff(ordered_bits(b))
    }

    #[test]
    fn hypot2_matches_ieee_sqrt_sum_sq() {
        assert_eq!(hypot2(3.0, 4.0), 5.0);
        assert_eq!(hypot2(0.0, 0.0), 0.0);
        assert_eq!(hypot2(-0.0, -0.0), 0.0);
        assert!(hypot2(f64::NAN, 1.0).is_nan());
        assert_eq!(hypot2(f64::INFINITY, 1.0), f64::INFINITY);
        assert_eq!(hypot2(1.0, f64::NEG_INFINITY), f64::INFINITY);
    }

    #[test]
    fn acos_stays_within_4_ulps_across_domain() {
        let mut worst = 0u64;
        let mut xs = vec![
            -1.0,
            1.0,
            0.0,
            -0.0,
            0.5,
            -0.5,
            1.0 - f64::EPSILON,
            -1.0 + f64::EPSILON,
            1e-300,
        ];
        for k in 0..=20_000 {
            xs.push(-1.0 + (2.0 * (k as f64)) / 20_000.0);
        }
        for k in 1..=200 {
            let d = (k as f64) * 1e-9;
            xs.push(1.0 - d);
            xs.push(-1.0 + d);
        }
        for x in xs {
            worst = worst.max(ulps(acos(x), x.acos()));
        }
        assert!(worst <= 4, "worst acos ULP error was {worst}");
    }

    #[test]
    fn acos_special_values_and_pinned_bits() {
        assert_eq!(acos(1.0).to_bits(), 0.0_f64.to_bits());
        assert_eq!(acos(-1.0).to_bits(), std::f64::consts::PI.to_bits());
        assert!(acos(1.0000001).is_nan());
        assert!(acos(-2.0).is_nan());
        assert!(acos(f64::INFINITY).is_nan());
        assert!(acos(f64::NEG_INFINITY).is_nan());
        assert!(acos(f64::NAN).is_nan());
        // Exact bits pinned against dmath-acos.unit.test.ts
        assert_eq!(acos(0.3).to_bits(), 1.266103672779499_f64.to_bits());
        assert_eq!(acos(-0.75).to_bits(), 2.4188584057763776_f64.to_bits());
    }

    #[test]
    fn log_and_exp_within_2_ulps_over_wide_range() {
        let mut worst_log = 0u64;
        let mut worst_exp = 0u64;
        for i in 1..=4000 {
            let x = (i as f64) / 40.0;
            worst_log = worst_log.max(ulps(log(x), x.ln()));
            let y = ((i - 2000) as f64) / 50.0;
            worst_exp = worst_exp.max(ulps(exp(y), y.exp()));
        }
        for x in [
            1e-300,
            f64::MIN_POSITIVE * 0.5, // subnormal
            5e-324,                  // smallest subnormal
            1e-12,
            0.5,
            1.0,
            2.0,
            std::f64::consts::E,
            1e12,
            1e300,
        ] {
            let err = ulps(log(x), x.ln());
            assert!(err <= 2, "log({x}) differed by {err} ulps");
        }
        for y in [-700.0, -1e-9, 1e-9, 0.34, 1.0, 10.0, 700.0] {
            let err = ulps(exp(y), y.exp());
            assert!(err <= 2, "exp({y}) differed by {err} ulps");
        }
        assert!(worst_log <= 2, "worst log ULP error was {worst_log}");
        assert!(worst_exp <= 2, "worst exp ULP error was {worst_exp}");
    }

    #[test]
    fn log_and_exp_special_values_roundtrip_and_pinned_bits() {
        assert_eq!(log(1.0).to_bits(), 0.0_f64.to_bits());
        assert_eq!(log(0.0), f64::NEG_INFINITY);
        assert_eq!(log(-0.0), f64::NEG_INFINITY);
        assert!(log(-1.0).is_nan());
        assert!(log(f64::NAN).is_nan());
        assert_eq!(log(f64::INFINITY), f64::INFINITY);
        assert!(log(f64::NEG_INFINITY).is_nan());

        assert_eq!(exp(0.0).to_bits(), 1.0_f64.to_bits());
        assert_eq!(exp(-0.0).to_bits(), 1.0_f64.to_bits());
        assert_eq!(exp(710.0), f64::INFINITY);
        assert_eq!(exp(f64::INFINITY), f64::INFINITY);
        assert_eq!(exp(-800.0).to_bits(), 0.0_f64.to_bits());
        assert_eq!(exp(f64::NEG_INFINITY).to_bits(), 0.0_f64.to_bits());
        assert!(exp(f64::NAN).is_nan());
        // Subnormal output near U_THRESHOLD
        let tiny = exp(-740.0);
        assert!(tiny > 0.0 && tiny < f64::MIN_POSITIVE);

        for x in [0.01, 0.7, 3.0, 250.0] {
            let err = ulps(exp(log(x)), x);
            assert!(err <= 4, "exp(log({x})) differed by {err} ulps");
        }

        // Exact bits pinned against dmath-explog.unit.test.ts
        assert_eq!(log(10.0).to_bits(), 2.302585092994046_f64.to_bits());
        assert_eq!(exp(1.0).to_bits(), 2.7182818284590455_f64.to_bits());
        assert_eq!(log(0.3).to_bits(), (-1.2039728043259361_f64).to_bits());
        assert_eq!(exp(-2.5).to_bits(), 0.0820849986238988_f64.to_bits());
    }

    #[test]
    fn tan_matches_sin_over_cos_and_host() {
        for x in [-1.2, -0.3, 0.0, 0.4, 0.785398163397448, 1.3] {
            assert_eq!(tan(x).to_bits(), (sin(x) / cos(x)).to_bits());
            let err = ulps(tan(x), x.tan());
            assert!(err <= 8, "tan({x}) differed by {err} ulps");
        }
        assert!(tan(f64::NAN).is_nan());
        assert!(tan(f64::INFINITY).is_nan());
        assert!(tan(f64::NEG_INFINITY).is_nan());
    }
}
