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
