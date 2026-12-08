//! Small dense Gaussian elimination and SPD banded Cholesky solvers for SSI Newton correction
//! and least-squares B-spline fitting, matching `src/brep/ssi/linalg.ts`.

/// Solve the dense `n x n` system `a x = b` (row-major rows, copied) by Gaussian elimination with
/// partial pivoting; returns `None` when a pivot is not strictly greater than `1e-14` relative
/// to the largest row entry (or non-finite).
pub fn solve_small<R: AsRef<[f64]>>(a: &[R], b: &[f64]) -> Option<Vec<f64>> {
    let n = b.len();
    let mut m: Vec<Vec<f64>> = a
        .iter()
        .enumerate()
        .map(|(i, row)| {
            let mut r = Vec::with_capacity(n + 1);
            r.extend_from_slice(&row.as_ref()[..n]);
            r.push(b[i]);
            r
        })
        .collect();

    for col in 0..n {
        let mut pivot = col;
        let mut best = m[col][col].abs();
        for (r, row) in m.iter().enumerate().skip(col + 1) {
            let v = row[col].abs();
            if v > best {
                best = v;
                pivot = r;
            }
        }
        let mut scale = 0.0_f64;
        for &val in m[pivot].iter().take(n) {
            if !val.is_finite() {
                return None;
            }
            let av = val.abs();
            if av > scale {
                scale = av;
            }
        }
        if !(best > 1e-14 * scale) || !best.is_finite() {
            return None;
        }
        if pivot != col {
            m.swap(col, pivot);
        }
        let diag = m[col][col];
        let row_c = m[col].clone();
        for row in m.iter_mut().skip(col + 1) {
            let f = row[col] / diag;
            if f == 0.0 {
                continue;
            }
            for c in col..=n {
                row[c] -= f * row_c[c];
            }
        }
    }

    let mut x = vec![0.0; n];
    for r in (0..n).rev() {
        let row = &m[r];
        let mut s = row[n];
        for k in (r + 1)..n {
            s -= row[k] * x[k];
        }
        x[r] = s / row[r];
    }
    Some(x)
}

/// Solve the symmetric positive definite banded system `A x = B` for `d` right-hand sides by
/// Cholesky: `band[i][k]` holds `A[i][i - k]` for `k = 0..=w` (lower half-bandwidth `w`),
/// `rhs[i]` a row of `d` values. Returns `None` when the matrix is not positive definite.
pub fn solve_band<R1: AsRef<[f64]>, R2: AsRef<[f64]>>(
    band: &[R1],
    rhs: &[R2],
    w: usize,
) -> Option<Vec<Vec<f64>>> {
    let n = band.len();
    if n == 0 {
        return Some(Vec::new());
    }
    let mut l: Vec<Vec<f64>> = band.iter().map(|row| row.as_ref().to_vec()).collect();
    for i in 0..n {
        let k_max = w.min(i);
        for k in (0..=k_max).rev() {
            let j = i - k;
            let mut s = l[i][k];
            for t in 1..=w {
                if j < t {
                    continue;
                }
                let c = j - t;
                if i - c > w {
                    continue;
                }
                s -= l[i][i - c] * l[j][t];
            }
            if k == 0 {
                if !(s > 0.0) || !s.is_finite() {
                    return None;
                }
                l[i][0] = s.sqrt();
            } else {
                l[i][k] = s / l[j][0];
            }
        }
    }

    let d = rhs[0].as_ref().len();
    let mut y: Vec<Vec<f64>> = rhs.iter().map(|row| row.as_ref().to_vec()).collect();
    for i in 0..n {
        let k_max = w.min(i);
        for k in 1..=k_max {
            let lik = l[i][k];
            let j = i - k;
            for c in 0..d {
                let yjc = y[j][c];
                y[i][c] -= lik * yjc;
            }
        }
        let li0 = l[i][0];
        for c in 0..d {
            y[i][c] /= li0;
        }
    }
    for i in (0..n).rev() {
        let k_max = w.min(n - 1 - i);
        for k in 1..=k_max {
            let lik = l[i + k][k];
            let j = i + k;
            for c in 0..d {
                let yjc = y[j][c];
                y[i][c] -= lik * yjc;
            }
        }
        let li0 = l[i][0];
        for c in 0..d {
            y[i][c] /= li0;
        }
    }
    Some(y)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn solve_small_handles_regular_and_singular_systems() {
        let a = [[2.0, 1.0], [5.0, 7.0]];
        let b = [11.0, 13.0];
        let x = solve_small(&a, &b).expect("solvable");
        assert!((2.0 * x[0] + x[1] - 11.0).abs() < 1e-12);
        assert!((5.0 * x[0] + 7.0 * x[1] - 13.0).abs() < 1e-12);

        let singular = [[1.0, 2.0], [2.0, 4.0]];
        assert!(solve_small(&singular, &[1.0, 2.0]).is_none());
    }

    #[test]
    fn solve_band_cholesky_matches_dense_spd_solution() {
        // 4x4 symmetric tridiagonal matrix with diagonal 4, off-diagonal -1.
        let band = vec![
            vec![4.0, 0.0],
            vec![4.0, -1.0],
            vec![4.0, -1.0],
            vec![4.0, -1.0],
        ];
        let rhs = vec![
            vec![3.0, 1.0],
            vec![2.0, 0.0],
            vec![2.0, 0.0],
            vec![3.0, 1.0],
        ];
        let sol = solve_band(&band, &rhs, 1).expect("SPD");
        for row in &sol {
            assert!((row[0] - 1.0).abs() < 1e-12);
        }
        // Not positive definite
        let bad = vec![vec![1.0, 0.0], vec![1.0, 2.0]];
        assert!(solve_band(&bad, &[vec![1.0], vec![1.0]], 1).is_none());
    }
}
