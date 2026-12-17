//! Branch-and-bound minimum distance search between two sets of [`Piece`]s,
//! matching `@forgeax/engine-modeling`'s `src/brep/query/pair-search.ts` and `src/distance-queue.ts`.

use crate::brep::query::obb::{obb_distance, obb_size};
use crate::brep::query::pieces::{Foot, Piece, Stationarity, StationarityKind};
use crate::brep::types::{brep_fail, BrepDetailCode};
use crate::brep::vec::{cross3, dist3, dot3, len3, sub3, P3};
use crate::ops::bevel_full::BevelError;

/// A binary min-heap for work records matching `WorkQueue<T>` in `src/distance-queue.ts`.
/// The caller owns the ordering of equal costs via `before`.
pub struct WorkQueue<T, F>
where
    F: Fn(&T, &T) -> bool,
{
    items: Vec<T>,
    before: F,
}

impl<T, F> WorkQueue<T, F>
where
    F: Fn(&T, &T) -> bool,
{
    pub fn new(before: F) -> Self {
        Self {
            items: Vec::new(),
            before,
        }
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.items.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn push(&mut self, value: T) {
        let mut i = self.items.len();
        self.items.push(value);
        while i > 0 {
            let parent = (i - 1) >> 1;
            if !(self.before)(&self.items[i], &self.items[parent]) {
                break;
            }
            self.items.swap(i, parent);
            i = parent;
        }
    }

    pub fn pop(&mut self) -> Option<T> {
        if self.items.is_empty() {
            return None;
        }
        let first = self.items.swap_remove(0);
        let len = self.items.len();
        if len <= 1 {
            return Some(first);
        }
        let mut i = 0;
        loop {
            let left = i * 2 + 1;
            if left >= len {
                break;
            }
            let right = left + 1;
            let child = if right < len && (self.before)(&self.items[right], &self.items[left]) {
                right
            } else {
                left
            };
            if !(self.before)(&self.items[child], &self.items[i]) {
                break;
            }
            self.items.swap(i, child);
            i = child;
        }
        Some(first)
    }
}

/// Options controlling precision, early-stop threshold, and expansion budget for [`search_pairs`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct SearchOptions {
    /// Stop once the proven gap `upper - lower` is at most this (default `1e-9 * scale`).
    pub tol: Option<f64>,
    /// The widest gap accepted as a result when the work budget runs out (default `1e-5 * scale`).
    pub max_error: Option<f64>,
    /// Stop as soon as an actual pair of points at most this far apart is known.
    pub stop_below: Option<f64>,
    /// Pair expansions before giving up (default `200_000`).
    pub budget: Option<usize>,
}

/// Result of a branch-and-bound distance search between two piece sets.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PairResult {
    pub distance: f64,
    /// `distance` is within `[distance - error_bound, distance]` of the true minimum.
    pub error_bound: f64,
    pub point_a: P3,
    pub point_b: P3,
    pub foot_a: Foot,
    pub foot_b: Foot,
    pub expansions: usize,
}

struct Pair {
    priority: f64,
    a: Piece,
    b: Piece,
    lb: f64,
    polished: bool,
}

pub const PING_PONG: usize = 40;

/// Margin that absorbs the rounding of the direction and spread estimates.
pub const SAFETY: f64 = 1e-9;

fn violated(s: Option<Stationarity>, w: P3, w_spread: f64) -> bool {
    let Some(s) = s else {
        return false;
    };
    if !s.spread.is_finite() {
        return false;
    }
    let measure = match s.kind {
        StationarityKind::Normal => len3(cross3(w, s.dir)),
        StationarityKind::Tangent => dot3(w, s.dir).abs(),
    };
    measure > w_spread + s.spread + SAFETY
}

/// True when no stationary (locally closest) pair can lie in `a x b`: the connecting direction
/// stays off the face normal or off the edge-normal plane by more than every bound on its variation.
/// A minimum on a trim rim is a stationary pair of the rim edge, so rim-straddling face pieces are
/// dropped here instead of being refined to the tolerance.
fn no_stationary_pair(a: &Piece, b: &Piece, lb: f64) -> bool {
    if lb <= 0.0 {
        return false;
    }
    let d = sub3(a.point, b.point);
    let n = len3(d);
    if n == 0.0 {
        return false;
    }
    let w: P3 = [d[0] / n, d[1] / n, d[2] / n];
    let w_spread = (2.0 * (a.radius + b.radius)) / lb;
    violated(a.stationarity, w, w_spread) || violated(b.stationarity, w, w_spread)
}

fn scale_of(pieces: &[Piece]) -> f64 {
    let mut s = 0.0_f64;
    for p in pieces {
        let c = p.bound.c;
        let r = p.bound.r;
        let v = c[0].abs() + c[1].abs() + c[2].abs() + r[0].max(r[1]).max(r[2]);
        if v > s {
            s = v;
        }
    }
    s
}

/// Minimum distance between two sets of pieces by branch and bound: a pair is dropped only when its
/// box lower bound shows it cannot beat the best actual pair of points found so far. Pieces split
/// until the proven gap is within `tol`; that is also the error bound reported.
pub fn search_pairs(
    set_a: &[Piece],
    set_b: &[Piece],
    options: SearchOptions,
) -> Result<PairResult, BevelError> {
    if set_a.is_empty() || set_b.is_empty() {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "non-empty piece sets",
            Some("\"reason\":\"distance-empty\""),
        );
    }
    let scale = scale_of(set_a).max(scale_of(set_b)).max(1e-300);
    let tol = options.tol.unwrap_or(1e-9 * scale);
    let max_error = options.max_error.unwrap_or(1e-5 * scale);
    let budget = options.budget.unwrap_or(200_000);
    let stop_below = options.stop_below.unwrap_or(-1.0);

    let mut ub = f64::INFINITY;
    let mut best: Option<(P3, P3, Foot, Foot)> = None;
    let mut lowest = f64::INFINITY;
    let mut heap = WorkQueue::new(|left: &Pair, right: &Pair| left.priority < right.priority);

    let offer = |pa: P3,
                 pb: P3,
                 fa: Foot,
                 fb: Foot,
                 ub: &mut f64,
                 best: &mut Option<(P3, P3, Foot, Foot)>| {
        let d = dist3(pa, pb);
        if d < *ub {
            *ub = d;
            *best = Some((pa, pb, fa, fb));
        }
    };

    let push = |a: Piece,
                b: Piece,
                ub: &mut f64,
                best: &mut Option<(P3, P3, Foot, Foot)>,
                lowest: &mut f64,
                heap: &mut WorkQueue<Pair, _>| {
        let lb = obb_distance(&a.bound, &b.bound);
        if lb >= *ub - tol {
            if lb < *lowest {
                *lowest = lb;
            }
            return;
        }
        if no_stationary_pair(&a, &b, lb) {
            return;
        }
        let centres = dist3(a.point, b.point);
        if a.valid && b.valid {
            offer(a.point, b.point, a.foot(), b.foot(), ub, best);
        }
        let spread = if a.valid && b.valid {
            (centres - lb).max(0.0)
        } else {
            2.0 * (obb_size(&a.bound) + obb_size(&b.bound))
        };
        heap.push(Pair {
            a,
            b,
            lb,
            polished: false,
            priority: lb + 0.1 * spread,
        });
    };

    for a in set_a {
        for b in set_b {
            push(
                a.clone(),
                b.clone(),
                &mut ub,
                &mut best,
                &mut lowest,
                &mut heap,
            );
        }
    }

    let mut expansions = 0usize;
    while !heap.is_empty() && ub > stop_below {
        let mut pair = heap.pop().expect("heap non-empty");
        if pair.lb >= ub - tol {
            if pair.lb < lowest {
                lowest = pair.lb;
            }
            continue;
        }
        expansions += 1;
        if expansions > budget {
            if pair.lb < lowest {
                lowest = pair.lb;
            }
            break;
        }
        if !pair.polished {
            pair.polished = true;
            let mut pa = pair.a.point;
            let mut pb = pair.b.point;
            let mut fa = pair.a.foot();
            let mut fb = pair.b.foot();
            let mut prev = ub;
            for _ in 0..PING_PONG {
                let qb = pair.b.polish(pa);
                if let Some((pt, foot)) = qb {
                    pb = pt;
                    fb = foot;
                    offer(pa, pb, fa, fb, &mut ub, &mut best);
                }
                let qa = pair.a.polish(pb);
                if let Some((pt, foot)) = qa {
                    pa = pt;
                    fa = foot;
                    offer(pa, pb, fa, fb, &mut ub, &mut best);
                }
                if qa.is_none() && qb.is_none() {
                    break;
                }
                if prev - ub <= 1e-15 * scale {
                    break;
                }
                prev = ub;
            }
            if pair.lb >= ub - tol {
                if pair.lb < lowest {
                    lowest = pair.lb;
                }
                continue;
            }
        }
        let sa = obb_size(&pair.a.bound);
        let sb = obb_size(&pair.b.bound);
        let split_a_first = sa >= sb;
        let first_kids = if split_a_first {
            pair.a.split()
        } else {
            pair.b.split()
        };
        match first_kids {
            Some(kids) => {
                if split_a_first {
                    for k in kids {
                        push(
                            k,
                            pair.b.clone(),
                            &mut ub,
                            &mut best,
                            &mut lowest,
                            &mut heap,
                        );
                    }
                } else {
                    for k in kids {
                        push(
                            pair.a.clone(),
                            k,
                            &mut ub,
                            &mut best,
                            &mut lowest,
                            &mut heap,
                        );
                    }
                }
            }
            None => {
                let second_kids = if split_a_first {
                    pair.b.split()
                } else {
                    pair.a.split()
                };
                match second_kids {
                    None => {
                        if pair.lb < lowest {
                            lowest = pair.lb;
                        }
                        continue;
                    }
                    Some(kids2) => {
                        if split_a_first {
                            for k in kids2 {
                                push(
                                    pair.a.clone(),
                                    k,
                                    &mut ub,
                                    &mut best,
                                    &mut lowest,
                                    &mut heap,
                                );
                            }
                        } else {
                            for k in kids2 {
                                push(
                                    k,
                                    pair.b.clone(),
                                    &mut ub,
                                    &mut best,
                                    &mut lowest,
                                    &mut heap,
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    while let Some(rest) = heap.pop() {
        if rest.lb < lowest {
            lowest = rest.lb;
        }
    }

    let Some((point_a, point_b, foot_a, foot_b)) = best else {
        return brep_fail(
            BrepDetailCode::TolExceeded,
            "a pair of valid points",
            Some("\"reason\":\"distance-no-candidate\""),
        );
    };
    let gap = (ub - lowest.min(ub)).max(0.0);
    if gap > max_error && ub > stop_below {
        return brep_fail(
            BrepDetailCode::TolExceeded,
            format!("a distance gap of at most {max_error}"),
            Some(&format!(
                "\"reason\":\"distance-budget\",\"upper\":{ub},\"gap\":{gap},\"expansions\":{expansions}"
            )),
        );
    }
    Ok(PairResult {
        distance: ub,
        error_bound: gap,
        point_a,
        point_b,
        foot_a,
        foot_b,
        expansions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn work_queue_pops_in_ascending_order() {
        let mut q = WorkQueue::new(|a: &i32, b: &i32| a < b);
        for v in [7, 2, 9, 1, 5, 3, 2, 8] {
            q.push(v);
        }
        let mut out = Vec::new();
        while let Some(v) = q.pop() {
            out.push(v);
        }
        assert_eq!(out, vec![1, 2, 2, 3, 5, 7, 8, 9]);
    }
}
