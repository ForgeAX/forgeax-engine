//! Full-contract rectangular CSR sparse solver (CG, Jacobi-PCG, CGLS, and RCM envelope Cholesky)
//! matching `packages/modeling/src/compute/sparse.ts` bit-for-bit, with exact work-budget metering.

use crate::ops::bevel_full::BevelError;

pub const DEFAULT_SOLVE_TOLERANCE: f64 = 1e-10;
const CSR_MAGIC: i32 = 0x5343_5846; // "FXCS" little-endian
const CSR_HEADER: usize = 16;
const ENVELOPE_LIMIT: usize = 16_000_000;
const PIVOT_FLOOR: f64 = 1e-14;

/// Work-unit budget tracker matching `WorkMeter` in `compute/job.ts`.
#[derive(Debug, Clone)]
pub struct WorkBudget {
    pub budget: f64,
    pub units: f64,
    pub failed: Option<BevelError>,
}

impl WorkBudget {
    pub fn new(budget: f64) -> Self {
        Self {
            budget,
            units: 0.0,
            failed: None,
        }
    }

    pub fn unlimited() -> Self {
        Self::new(f64::INFINITY)
    }

    #[inline]
    pub fn spend(&mut self, amount: f64) -> Result<(), BevelError> {
        if let Some(ref e) = self.failed {
            return Err(e.clone());
        }
        self.units += amount;
        if self.units > self.budget {
            let err = BevelError {
                code: "model-work-budget",
                message: format!(
                    "the job finishes within its work budget ({} > {})",
                    self.units, self.budget
                ),
                detail_json: format!("{{\"spent\":{},\"budget\":{}}}", self.units, self.budget),
                hint: Some(
                    "raise budget, lower resolution or iterations, or simplify the input"
                        .to_string(),
                ),
            };
            self.failed = Some(err.clone());
            return Err(err);
        }
        Ok(())
    }

    pub fn remaining(&self) -> f64 {
        (self.budget - self.units).max(0.0)
    }

    pub fn slice(&self, cap: f64) -> Self {
        Self::new(cap.min(self.remaining()))
    }

    pub fn absorb(&mut self, child: &Self) {
        self.units += child.units;
    }
}

#[derive(Debug, Clone)]
pub struct RectCsr {
    pub rows: usize,
    pub cols: usize,
    pub row_ptr: Vec<i32>,
    pub col_idx: Vec<i32>,
    pub values: Vec<f64>,
}

/// Coordinate triplets compressed to CSR with stable `(col, insertion_order)` duplicate summation.
pub struct TripletBuilder {
    pub rows: usize,
    pub cols: usize,
    rows_of: Vec<usize>,
    cols_of: Vec<usize>,
    values_of: Vec<f64>,
}

impl TripletBuilder {
    pub fn new(rows: usize, cols: usize) -> Self {
        Self {
            rows,
            cols,
            rows_of: Vec::new(),
            cols_of: Vec::new(),
            values_of: Vec::new(),
        }
    }

    #[inline]
    pub fn add(&mut self, row: usize, col: usize, value: f64) {
        if value == 0.0 {
            return;
        }
        self.rows_of.push(row);
        self.cols_of.push(col);
        self.values_of.push(value);
    }

    pub fn to_csr(&self) -> RectCsr {
        let n = self.values_of.len();
        let mut counts = vec![0usize; self.rows + 1];
        for &r in &self.rows_of {
            counts[r + 1] += 1;
        }
        let mut start = vec![0usize; self.rows + 1];
        for i in 0..self.rows {
            start[i + 1] = start[i] + counts[i + 1];
        }
        let mut order = vec![0usize; n];
        let mut fill = start[..self.rows].to_vec();
        for (k, &r) in self.rows_of.iter().enumerate() {
            order[fill[r]] = k;
            fill[r] += 1;
        }
        let mut row_ptr = vec![0i32; self.rows + 1];
        let mut col_idx = Vec::with_capacity(n);
        let mut values = Vec::with_capacity(n);
        for i in 0..self.rows {
            let slice = &mut order[start[i]..start[i + 1]];
            slice.sort_unstable_by(|&a, &b| self.cols_of[a].cmp(&self.cols_of[b]).then(a.cmp(&b)));
            for &k in slice.iter() {
                let c = self.cols_of[k] as i32;
                let v = self.values_of[k];
                if col_idx.len() > row_ptr[i] as usize && *col_idx.last().unwrap() == c {
                    *values.last_mut().unwrap() += v;
                } else {
                    col_idx.push(c);
                    values.push(v);
                }
            }
            row_ptr[i + 1] = col_idx.len() as i32;
        }
        RectCsr {
            rows: self.rows,
            cols: self.cols,
            row_ptr,
            col_idx,
            values,
        }
    }
}

pub fn multiply(a: &RectCsr, x: &[f64], y: &mut [f64]) {
    for i in 0..a.rows {
        let mut sum = 0.0;
        let from = a.row_ptr[i] as usize;
        let to = a.row_ptr[i + 1] as usize;
        for k in from..to {
            sum += a.values[k] * x[a.col_idx[k] as usize];
        }
        y[i] = sum;
    }
}

pub fn multiply_transposed(a: &RectCsr, x: &[f64], y: &mut [f64]) {
    y.fill(0.0);
    for i in 0..a.rows {
        let xi = x[i];
        if xi == 0.0 {
            continue;
        }
        let from = a.row_ptr[i] as usize;
        let to = a.row_ptr[i + 1] as usize;
        for k in from..to {
            let c = a.col_idx[k] as usize;
            y[c] += a.values[k] * xi;
        }
    }
}

#[inline]
fn dot_of(a: &[f64], b: &[f64]) -> f64 {
    let mut sum = 0.0;
    for i in 0..a.len() {
        sum += a[i] * b[i];
    }
    sum
}

fn invalid(expected: &str, detail_json: String) -> BevelError {
    BevelError {
        code: "model-invalid-argument",
        message: expected.to_string(),
        detail_json,
        hint: None,
    }
}

fn fmt_f64_json(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

fn diverged(
    method: &str,
    iterations: usize,
    residual: f64,
    why: &str,
    hint: &str,
) -> BevelError {
    BevelError {
        code: "model-solver-diverged",
        message: format!("the {method} iteration converges ({why})"),
        detail_json: format!(
            "{{\"method\":\"{method}\",\"iterations\":{iterations},\"residual\":{}}}",
            fmt_f64_json(residual)
        ),
        hint: Some(hint.to_string()),
    }
}

pub fn decode_fxcs(bytes: &[u8]) -> Result<RectCsr, BevelError> {
    if bytes.len() < CSR_HEADER {
        return Err(invalid("a CSR input of at least 16 bytes", "{}".to_string()));
    }
    let r_i32 = |o: usize| i32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]);
    let magic = r_i32(0);
    let rows_i = r_i32(4);
    let cols_i = r_i32(8);
    let nnz_i = r_i32(12);
    if magic != CSR_MAGIC || rows_i < 0 || cols_i < 0 || nnz_i < 0 {
        return Err(invalid(
            "the input starts with the FXCS header",
            format!("{{\"rows\":{rows_i},\"cols\":{cols_i},\"nnz\":{nnz_i}}}"),
        ));
    }
    let rows = rows_i as usize;
    let cols = cols_i as usize;
    let nnz = nnz_i as usize;
    let expected_bytes = CSR_HEADER + (rows + 1 + nnz) * 4 + nnz * 8;
    if bytes.len() != expected_bytes {
        return Err(invalid(
            "the CSR byte length matches its header",
            format!("{{\"rows\":{rows},\"cols\":{cols},\"nnz\":{nnz}}}"),
        ));
    }
    let mut row_ptr = Vec::with_capacity(rows + 1);
    let mut col_idx = Vec::with_capacity(nnz);
    let mut values = Vec::with_capacity(nnz);
    let mut o = CSR_HEADER;
    for _ in 0..=rows {
        row_ptr.push(r_i32(o));
        o += 4;
    }
    for _ in 0..nnz {
        col_idx.push(r_i32(o));
        o += 4;
    }
    for _ in 0..nnz {
        let v = f64::from_le_bytes([
            bytes[o],
            bytes[o + 1],
            bytes[o + 2],
            bytes[o + 3],
            bytes[o + 4],
            bytes[o + 5],
            bytes[o + 6],
            bytes[o + 7],
        ]);
        values.push(v);
        o += 8;
    }
    if row_ptr[0] != 0 || row_ptr[rows] as usize != nnz {
        return Err(invalid(
            "rowPtr runs from 0 to nnz",
            format!("{{\"rows\":{rows},\"nnz\":{nnz}}}"),
        ));
    }
    for i in 0..rows {
        if row_ptr[i + 1] < row_ptr[i] {
            return Err(invalid(
                "rowPtr does not decrease",
                format!("{{\"row\":{i}}}"),
            ));
        }
    }
    for k in 0..nnz {
        let c = col_idx[k];
        if c < 0 || c as usize >= cols || !values[k].is_finite() {
            return Err(invalid(
                "column indices are in range and values are finite",
                format!("{{\"entry\":{k}}}"),
            ));
        }
    }
    Ok(RectCsr {
        rows,
        cols,
        row_ptr,
        col_idx,
        values,
    })
}

pub fn decode_vec_f64(bytes: &[u8]) -> Vec<f64> {
    let n = bytes.len() >> 3;
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let o = i * 8;
        out.push(f64::from_le_bytes([
            bytes[o],
            bytes[o + 1],
            bytes[o + 2],
            bytes[o + 3],
            bytes[o + 4],
            bytes[o + 5],
            bytes[o + 6],
            bytes[o + 7],
        ]));
    }
    out
}

pub fn encode_vec_f64(v: &[f64]) -> Vec<u8> {
    let mut out = Vec::with_capacity(v.len() * 8);
    for &x in v {
        out.extend_from_slice(&x.to_le_bytes());
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SolveMethod {
    Cg,
    PcgJacobi,
    Cgls,
}

#[derive(Debug, Clone)]
pub struct SolveParams {
    pub method: SolveMethod,
    pub tolerance: Option<f64>,
    pub max_iterations: Option<usize>,
    pub jacobi_precondition: bool,
}

#[derive(Debug, Clone)]
pub struct SolveOutcome {
    pub x: Vec<f64>,
    pub iterations: usize,
    pub residual: f64,
}

pub fn solve_sparse_full(
    a: &RectCsr,
    b: &[f64],
    params: &SolveParams,
    work: &mut WorkBudget,
    initial: Option<&[f64]>,
) -> Result<SolveOutcome, BevelError> {
    let tolerance = params.tolerance.unwrap_or(DEFAULT_SOLVE_TOLERANCE);
    if !(tolerance > 0.0 && tolerance < 1.0) {
        return Err(invalid(
            "tolerance is in (0, 1)",
            format!("{{\"tolerance\":{}}}", fmt_f64_json(tolerance)),
        ));
    }
    if b.len() != a.rows {
        return Err(invalid(
            "the right-hand side has one value per row",
            format!("{{\"rows\":{},\"rhs\":{}}}", a.rows, b.len()),
        ));
    }
    let square = params.method != SolveMethod::Cgls;
    let method_name = match params.method {
        SolveMethod::Cg => "cg",
        SolveMethod::PcgJacobi => "pcg-jacobi",
        SolveMethod::Cgls => "cgls",
    };
    if square && a.rows != a.cols {
        return Err(invalid(
            &format!("{method_name} takes a square matrix"),
            format!("{{\"rows\":{},\"cols\":{}}}", a.rows, a.cols),
        ));
    }
    if let Some(init) = initial {
        if init.len() != a.cols {
            return Err(invalid(
                "the initial guess has one value per column",
                format!("{{\"cols\":{}}}", a.cols),
            ));
        }
    }
    if !a.values.iter().all(|v| v.is_finite()) {
        return Err(invalid(
            "the matrix holds only finite values",
            "{\"input\":\"the matrix\"}".to_string(),
        ));
    }
    if !b.iter().all(|v| v.is_finite()) {
        return Err(invalid(
            "the right-hand side holds only finite values",
            "{\"input\":\"the right-hand side\"}".to_string(),
        ));
    }
    if let Some(init) = initial {
        if !init.iter().all(|v| v.is_finite()) {
            return Err(invalid(
                "the initial guess holds only finite values",
                "{\"input\":\"the initial guess\"}".to_string(),
            ));
        }
    }
    let max_iterations = params.max_iterations.unwrap_or_else(|| 100.max(4 * a.cols));
    if max_iterations < 1 {
        return Err(invalid(
            "maxIterations is an integer >= 1",
            format!("{{\"maxIterations\":{max_iterations}}}"),
        ));
    }
    if square {
        conjugate_gradient(
            a,
            b,
            params.method == SolveMethod::PcgJacobi,
            tolerance,
            max_iterations,
            work,
            initial,
        )
    } else {
        cgls(
            a,
            b,
            params.jacobi_precondition,
            tolerance,
            max_iterations,
            work,
            initial,
        )
    }
}

fn conjugate_gradient(
    a: &RectCsr,
    b: &[f64],
    jacobi: bool,
    tolerance: f64,
    max_iterations: usize,
    work: &mut WorkBudget,
    initial: Option<&[f64]>,
) -> Result<SolveOutcome, BevelError> {
    let n = a.rows;
    let method = if jacobi { "pcg-jacobi" } else { "cg" };
    let mut inverse = vec![1.0; n];
    if jacobi {
        for i in 0..n {
            let mut d = 0.0;
            let from = a.row_ptr[i] as usize;
            let to = a.row_ptr[i + 1] as usize;
            for k in from..to {
                if a.col_idx[k] as usize == i {
                    d += a.values[k];
                }
            }
            if !(d > 0.0) {
                return Err(diverged(
                    method,
                    0,
                    f64::NAN,
                    &format!("diagonal {i} is positive"),
                    "the matrix is not positive definite; check the assembly",
                ));
            }
            inverse[i] = 1.0 / d;
        }
    }
    let mut x = match initial {
        Some(init) => init.to_vec(),
        None => vec![0.0; n],
    };
    let mut r = vec![0.0; n];
    let mut q = vec![0.0; n];
    multiply(a, &x, &mut q);
    for i in 0..n {
        r[i] = b[i] - q[i];
    }
    let norm = dot_of(b, b).sqrt();
    if norm == 0.0 {
        return Ok(SolveOutcome {
            x: vec![0.0; n],
            iterations: 0,
            residual: 0.0,
        });
    }
    let mut z = vec![0.0; n];
    for i in 0..n {
        z[i] = r[i] * inverse[i];
    }
    let mut p = z.clone();
    let mut rz = dot_of(&r, &z);
    let mut residual = dot_of(&r, &r).sqrt() / norm;
    let mut iterations = 0usize;
    while !(residual <= tolerance) {
        if iterations >= max_iterations {
            return Err(diverged(
                method,
                iterations,
                residual,
                &format!("relative residual <= {tolerance} within {max_iterations} iterations"),
                "raise maxIterations or loosen tolerance; an ill-conditioned system may need the native backend",
            ));
        }
        work.spend((a.values.len() + 4 * n) as f64)?;
        multiply(a, &p, &mut q);
        let pq = dot_of(&p, &q);
        if !(pq > 0.0) {
            return Err(diverged(
                method,
                iterations,
                residual,
                "p^T A p stays positive",
                "the matrix is not positive definite (or is singular); check the assembly and constraints",
            ));
        }
        let alpha = rz / pq;
        for i in 0..n {
            x[i] += alpha * p[i];
            r[i] -= alpha * q[i];
            z[i] = r[i] * inverse[i];
        }
        let next = dot_of(&r, &z);
        let beta = next / rz;
        rz = next;
        for i in 0..n {
            p[i] = z[i] + beta * p[i];
        }
        residual = dot_of(&r, &r).sqrt() / norm;
        iterations += 1;
        if !residual.is_finite() {
            return Err(diverged(
                method,
                iterations,
                residual,
                "the residual stays finite",
                "check the assembly for NaN or huge values",
            ));
        }
    }
    Ok(SolveOutcome {
        x,
        iterations,
        residual,
    })
}

fn cgls(
    a: &RectCsr,
    b: &[f64],
    jacobi: bool,
    tolerance: f64,
    max_iterations: usize,
    work: &mut WorkBudget,
    initial: Option<&[f64]>,
) -> Result<SolveOutcome, BevelError> {
    let method = "cgls";
    let n = a.cols;
    let m = a.rows;
    let mut scale = vec![1.0; n];
    if jacobi {
        let mut squares = vec![0.0; n];
        for k in 0..a.values.len() {
            let c = a.col_idx[k] as usize;
            squares[c] += a.values[k] * a.values[k];
        }
        for c in 0..n {
            let s = squares[c];
            if !(s > 0.0) {
                return Err(diverged(
                    method,
                    0,
                    f64::NAN,
                    &format!("column {c} is not empty"),
                    "an unknown appears in no equation; the system is singular",
                ));
            }
            scale[c] = 1.0 / s.sqrt();
        }
    }
    let mut y = vec![0.0; n];
    if let Some(init) = initial {
        for c in 0..n {
            y[c] = init[c] / scale[c];
        }
    }
    let mut scaled = vec![0.0; n];
    let mut r = vec![0.0; m];
    let mut q = vec![0.0; m];
    let apply = |v: &[f64], scaled: &mut [f64], out: &mut [f64]| {
        for c in 0..n {
            scaled[c] = v[c] * scale[c];
        }
        multiply(a, scaled, out);
    };
    let apply_t = |v: &[f64], out: &mut [f64]| {
        multiply_transposed(a, v, out);
        for c in 0..n {
            out[c] *= scale[c];
        }
    };
    apply(&y, &mut scaled, &mut q);
    for i in 0..m {
        r[i] = b[i] - q[i];
    }
    let mut s = vec![0.0; n];
    apply_t(b, &mut s);
    let norm = dot_of(&s, &s).sqrt();
    if norm == 0.0 {
        return Ok(SolveOutcome {
            x: vec![0.0; n],
            iterations: 0,
            residual: 0.0,
        });
    }
    apply_t(&r, &mut s);
    let mut p = s.clone();
    let mut gamma = dot_of(&s, &s);
    let mut residual = gamma.sqrt() / norm;
    let mut iterations = 0usize;
    while !(residual <= tolerance) {
        if iterations >= max_iterations {
            return Err(diverged(
                method,
                iterations,
                residual,
                &format!(
                    "relative normal residual <= {tolerance} within {max_iterations} iterations"
                ),
                "raise maxIterations or loosen tolerance; an ill-conditioned system may need the native backend",
            ));
        }
        work.spend((2 * a.values.len() + 4 * (n + m)) as f64)?;
        apply(&p, &mut scaled, &mut q);
        let qq = dot_of(&q, &q);
        if !(qq > 0.0) {
            return Err(diverged(
                method,
                iterations,
                residual,
                "||A p|| stays positive",
                "the least-squares system is rank deficient; add constraints (pins)",
            ));
        }
        let alpha = gamma / qq;
        for c in 0..n {
            y[c] += alpha * p[c];
        }
        for i in 0..m {
            r[i] -= alpha * q[i];
        }
        apply_t(&r, &mut s);
        let next = dot_of(&s, &s);
        let beta = next / gamma;
        gamma = next;
        for c in 0..n {
            p[c] = s[c] + beta * p[c];
        }
        residual = gamma.sqrt() / norm;
        iterations += 1;
        if !residual.is_finite() {
            return Err(diverged(
                method,
                iterations,
                residual,
                "the residual stays finite",
                "check the assembly for NaN or huge values",
            ));
        }
    }
    let mut x = vec![0.0; n];
    for c in 0..n {
        x[c] = y[c] * scale[c];
    }
    Ok(SolveOutcome {
        x,
        iterations,
        residual,
    })
}

/// Direct least-squares Cholesky of A^T A in envelope storage under RCM column order.
/// Returns `Ok(None)` when envelope exceeds `ENVELOPE_LIMIT` or a pivot falls below `PIVOT_FLOOR`.
pub fn least_squares_cholesky(
    a: &RectCsr,
    b: &[f64],
    work: &mut WorkBudget,
) -> Result<Option<SolveOutcome>, BevelError> {
    let n = a.cols;
    if n == 0 {
        return Ok(None);
    }
    work.spend((a.values.len() * 4) as f64)?;
    let mut neighbors: Vec<Vec<usize>> = vec![Vec::new(); n];
    for r in 0..a.rows {
        let from = a.row_ptr[r] as usize;
        let to = a.row_ptr[r + 1] as usize;
        for p in from..to {
            let cp = a.col_idx[p] as usize;
            for q in (p + 1)..to {
                let cq = a.col_idx[q] as usize;
                neighbors[cp].push(cq);
                neighbors[cq].push(cp);
            }
        }
    }
    for list in &mut neighbors {
        list.sort_unstable();
        list.dedup();
    }
    let order = reverse_cuthill_mckee(&neighbors);
    let mut position = vec![0usize; n];
    for (i, &c) in order.iter().enumerate() {
        position[c] = i;
    }
    let mut first = vec![0usize; n];
    let mut offset = vec![0usize; n + 1];
    for i in 0..n {
        let mut f = i;
        for &c in &neighbors[order[i]] {
            f = f.min(position[c]);
        }
        first[i] = f;
        let next = offset[i].saturating_add(i - f + 1);
        offset[i + 1] = next;
        if next > ENVELOPE_LIMIT {
            return Ok(None);
        }
    }
    let size = offset[n];
    if size > ENVELOPE_LIMIT {
        return Ok(None);
    }
    let mut env = vec![0.0f64; size];
    let mut rhs = vec![0.0f64; n];
    for r in 0..a.rows {
        let from = a.row_ptr[r] as usize;
        let to = a.row_ptr[r + 1] as usize;
        let br = b[r];
        for p in from..to {
            let i = position[a.col_idx[p] as usize];
            let vp = a.values[p];
            rhs[i] += vp * br;
            let oi = offset[i] - first[i];
            for q in from..to {
                let j = position[a.col_idx[q] as usize];
                if j > i {
                    continue;
                }
                env[oi + j] += vp * a.values[q];
            }
        }
    }
    let norm = dot_of(&rhs, &rhs).sqrt();
    for i in 0..n {
        let fi = first[i];
        let oi = offset[i] - fi;
        let span = i - fi;
        work.spend(1.0 + ((span * (span + 1)) as f64) * 0.5)?;
        for j in fi..i {
            let fj = first[j];
            let oj = offset[j] - fj;
            let mut s = env[oi + j];
            for k in fi.max(fj)..j {
                s -= env[oi + k] * env[oj + k];
            }
            env[oi + j] = s / env[oj + j];
        }
        let diagonal = env[oi + i];
        let mut d = diagonal;
        for k in fi..i {
            d -= env[oi + k] * env[oi + k];
        }
        if !(d > PIVOT_FLOOR * diagonal) || !d.is_finite() {
            return Ok(None);
        }
        env[oi + i] = d.sqrt();
    }
    let mut y = rhs;
    for i in 0..n {
        let fi = first[i];
        let oi = offset[i] - fi;
        let mut s = y[i];
        for k in fi..i {
            s -= env[oi + k] * y[k];
        }
        y[i] = s / env[oi + i];
    }
    for i in (0..n).rev() {
        let fi = first[i];
        let oi = offset[i] - fi;
        let v = y[i] / env[oi + i];
        y[i] = v;
        for k in fi..i {
            y[k] -= env[oi + k] * v;
        }
    }
    let mut x = vec![0.0; n];
    for i in 0..n {
        x[order[i]] = y[i];
    }
    work.spend((2 * size + 4 * a.values.len()) as f64)?;
    let mut r = vec![0.0; a.rows];
    multiply(a, &x, &mut r);
    for i in 0..a.rows {
        r[i] = b[i] - r[i];
    }
    let mut g = vec![0.0; n];
    multiply_transposed(a, &r, &mut g);
    let residual = if norm > 0.0 {
        dot_of(&g, &g).sqrt() / norm
    } else {
        0.0
    };
    Ok(Some(SolveOutcome {
        x,
        iterations: 0,
        residual,
    }))
}

fn reverse_cuthill_mckee(neighbors: &[Vec<usize>]) -> Vec<usize> {
    let n = neighbors.len();
    let mut placed = vec![0u8; n];
    let mut order = Vec::with_capacity(n);
    let mut seen = vec![-1i32; n];
    let mut stamp = 0i32;

    let levels = |start: usize, seen: &mut [i32], stamp: i32, placed: &[u8]| -> usize {
        let mut frontier = vec![start];
        seen[start] = stamp;
        let mut last = frontier.clone();
        while !frontier.is_empty() {
            last = frontier.clone();
            let mut next = Vec::new();
            for &v in &frontier {
                for &w in &neighbors[v] {
                    if seen[w] == stamp || placed[w] == 1 {
                        continue;
                    }
                    seen[w] = stamp;
                    next.push(w);
                }
            }
            frontier = next;
        }
        let mut best = last[0];
        for &v in &last {
            let dv = neighbors[v].len();
            let db = neighbors[best].len();
            if dv < db || (dv == db && v < best) {
                best = v;
            }
        }
        best
    };

    for s in 0..n {
        if placed[s] == 1 {
            continue;
        }
        let s1 = levels(s, &mut seen, stamp, &placed);
        stamp += 1;
        let start = levels(s1, &mut seen, stamp, &placed);
        stamp += 1;
        let mut queue = vec![start];
        placed[start] = 1;
        let mut head = 0usize;
        while head < queue.len() {
            let v = queue[head];
            head += 1;
            order.push(v);
            let mut next: Vec<usize> = neighbors[v]
                .iter()
                .copied()
                .filter(|&w| placed[w] == 0)
                .collect();
            next.sort_unstable_by(|&x, &y| neighbors[x].len().cmp(&neighbors[y].len()).then(x.cmp(&y)));
            for w in next {
                placed[w] = 1;
                queue.push(w);
            }
        }
    }
    order.reverse();
    order
}
