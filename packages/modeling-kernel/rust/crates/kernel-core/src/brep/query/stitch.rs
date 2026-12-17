//! Endpoint stitching for face contours and intersection branches,
//! matching `@forgeax/engine-modeling`'s `src/brep/query/stitch.ts`.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::query::contour::FaceCurve;
use crate::brep::vec::{dist3, P3};
use crate::dmath::hypot3;

/// A curve of one or more faces joined end to end where their endpoints coincide.
#[derive(Debug, Clone, PartialEq)]
pub struct JoinedCurve {
    pub points: Vec<P3>,
    pub closed: bool,
    /// Faces the curve passes through, in order (consecutive repeats removed).
    pub faces: Vec<usize>,
}

#[derive(Debug, Clone, Copy)]
struct End {
    curve: usize,
    at_start: bool,
    p: P3,
}

/// Joins open face curves whose endpoints lie within `eps`. An endpoint with more than one candidate
/// partner (a branch point, for example a plane through a vertex) is left unjoined, never guessed.
pub fn stitch(curves: &[FaceCurve], eps: f64) -> Vec<JoinedCurve> {
    let mut ends: Vec<End> = Vec::new();
    let mut curve_end_idx: Vec<Option<[usize; 2]>> = vec![None; curves.len()];
    for (i, c) in curves.iter().enumerate() {
        if c.closed || c.points.is_empty() {
            continue;
        }
        let s_idx = ends.len();
        ends.push(End {
            curve: i,
            at_start: true,
            p: c.points[0],
        });
        let e_idx = ends.len();
        ends.push(End {
            curve: i,
            at_start: false,
            p: c.points[c.points.len() - 1],
        });
        curve_end_idx[i] = Some([s_idx, e_idx]);
    }

    let mut partner: Vec<Option<usize>> = vec![None; ends.len()];
    for (ai, a) in ends.iter().enumerate() {
        let mut found: Option<usize> = None;
        let mut count = 0usize;
        for (bi, b) in ends.iter().enumerate() {
            if bi != ai && dist3(a.p, b.p) <= eps {
                found = Some(bi);
                count += 1;
                if count > 1 {
                    break;
                }
            }
        }
        if count == 1 {
            partner[ai] = found;
        }
    }

    let mutual = |ai: usize| -> Option<End> {
        let bi = partner[ai]?;
        if partner[bi] == Some(ai) {
            Some(ends[bi])
        } else {
            None
        }
    };
    let end_idx_of = |curve: usize, at_start: bool| -> usize {
        let pair = curve_end_idx[curve].expect("open curve has ends");
        if at_start {
            pair[0]
        } else {
            pair[1]
        }
    };

    let mut used = vec![0u8; curves.len()];
    let mut out: Vec<JoinedCurve> = Vec::new();

    let emit = |first: usize, forward: bool, used: &mut [u8], out: &mut Vec<JoinedCurve>| {
        let mut points: Vec<P3> = Vec::new();
        let mut faces: Vec<usize> = Vec::new();
        let mut i = first;
        let mut fwd = forward;
        let mut closed = false;
        loop {
            used[i] = 1;
            let c = &curves[i];
            let start_skip = usize::from(!points.is_empty());
            if fwd {
                if start_skip < c.points.len() {
                    points.extend_from_slice(&c.points[start_skip..]);
                }
            } else {
                let mut rev = c.points.clone();
                rev.reverse();
                if start_skip < rev.len() {
                    points.extend_from_slice(&rev[start_skip..]);
                }
            }
            if faces.last().copied() != Some(c.face) {
                faces.push(c.face);
            }
            let Some(next) = mutual(end_idx_of(i, !fwd)) else {
                break;
            };
            if next.curve == first {
                closed = true;
                break;
            }
            if used[next.curve] != 0 {
                break;
            }
            i = next.curve;
            fwd = next.at_start;
        }
        if closed {
            points.pop();
        }
        out.push(JoinedCurve {
            points,
            closed,
            faces,
        });
    };

    // Open chains start at an unjoined end; what remains are cycles.
    for (i, c) in curves.iter().enumerate() {
        if c.closed || used[i] != 0 || curve_end_idx[i].is_none() {
            continue;
        }
        if mutual(end_idx_of(i, true)).is_none() {
            emit(i, true, &mut used, &mut out);
        } else if mutual(end_idx_of(i, false)).is_none() {
            emit(i, false, &mut used, &mut out);
        }
    }
    for (i, c) in curves.iter().enumerate() {
        if used[i] != 0 {
            continue;
        }
        if c.closed {
            used[i] = 1;
            out.push(JoinedCurve {
                points: c.points.clone(),
                closed: true,
                faces: vec![c.face],
            });
        } else if curve_end_idx[i].is_some() {
            emit(i, true, &mut used, &mut out);
        }
    }
    out
}

/// Why an open chain end was not joined; `Junction` means three or more ends met within tolerance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChainEndReason {
    GapOverTol,
    Junction,
    Boundary,
    Open,
}

impl ChainEndReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::GapOverTol => "gap-over-tol",
            Self::Junction => "junction",
            Self::Boundary => "boundary",
            Self::Open => "open",
        }
    }
}

/// Unmatched endpoint diagnostics for an open [`JoinedChain`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChainEnd {
    pub point: P3,
    /// Measured distance to the nearest end of another branch; `None` when no other branch exists.
    pub gap: Option<f64>,
    pub reason: ChainEndReason,
}

/// A branch reduced to what joining needs: its two end points and whether it is closed.
#[derive(Debug, Clone, PartialEq)]
pub struct JoinBranch {
    pub closed: bool,
    pub ends: [P3; 2],
    /// The marcher's stop reason at each end, when known (`SsiBranch.ends`).
    pub stops: Option<[String; 2]>,
}

/// A maximal chain of joined branch indices.
#[derive(Debug, Clone, PartialEq)]
pub struct JoinedChain {
    pub branches: Vec<usize>,
    pub closed: bool,
    pub ends: Vec<ChainEnd>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Ref {
    branch: usize,
    end: usize,
}

impl Ref {
    #[inline]
    const fn key(self) -> usize {
        self.branch * 2 + self.end
    }
}

/// Join branch end points within `eps`. A point with exactly one partner is joined only when that
/// partner also points back at it; a point with two or more candidates is a `Junction` and is never
/// paired. Open ends carry their measured gap and reason, so a caller can report unmatched ends
/// instead of guessing. Closed input branches are returned as their own loops.
pub fn join_branches(branches: &[JoinBranch], eps: f64) -> Vec<JoinedChain> {
    let dist = |a: P3, b: P3| hypot3(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    let mut refs: Vec<Ref> = Vec::new();
    for (i, b) in branches.iter().enumerate() {
        if b.closed {
            continue;
        }
        refs.push(Ref { branch: i, end: 0 });
        refs.push(Ref { branch: i, end: 1 });
    }
    let point_of = |r: Ref| branches[r.branch].ends[r.end];
    let nearest_gap = |r: Ref| -> Option<f64> {
        let mut best: Option<f64> = None;
        for &s in &refs {
            if s.branch == r.branch {
                continue;
            }
            let d = dist(point_of(r), point_of(s));
            if best.map_or(true, |b| d < b) {
                best = Some(d);
            }
        }
        best
    };

    let mut partner: BTreeMap<usize, Ref> = BTreeMap::new();
    let mut reason: BTreeMap<usize, ChainEndReason> = BTreeMap::new();

    for &r in &refs {
        let mut cands: Vec<Ref> = Vec::new();
        for &s in &refs {
            if s.branch != r.branch && dist(point_of(r), point_of(s)) <= eps {
                cands.push(s);
            }
        }
        if cands.is_empty() {
            let is_boundary = branches[r.branch]
                .stops
                .as_ref()
                .is_some_and(|st| st[r.end] == "boundary");
            reason.insert(
                r.key(),
                if is_boundary {
                    ChainEndReason::Boundary
                } else {
                    ChainEndReason::GapOverTol
                },
            );
        } else if cands.len() >= 2 {
            reason.insert(r.key(), ChainEndReason::Junction);
        } else {
            partner.insert(r.key(), cands[0]);
        }
    }

    // Keep a pairing only when both sides agree and neither side is a junction.
    for &r in &refs {
        let Some(&p) = partner.get(&r.key()) else {
            continue;
        };
        let back = partner.get(&p.key()).copied();
        if back.map_or(true, |b| b.key() != r.key()) {
            partner.remove(&r.key());
            reason.insert(r.key(), ChainEndReason::Junction);
        }
    }

    let mut used: BTreeSet<usize> = BTreeSet::new();
    let mut out: Vec<JoinedChain> = Vec::new();
    for (i, b) in branches.iter().enumerate() {
        if b.closed {
            out.push(JoinedChain {
                branches: vec![i],
                closed: true,
                ends: Vec::new(),
            });
        }
    }

    let walk = |start: Ref, used: &mut BTreeSet<usize>, out: &mut Vec<JoinedChain>| {
        let mut seq = vec![start.branch];
        used.insert(start.branch);
        let mut exit = Ref {
            branch: start.branch,
            end: if start.end == 0 { 1 } else { 0 },
        };
        let mut closed = false;
        loop {
            let Some(&p) = partner.get(&exit.key()) else {
                break;
            };
            if p.branch == start.branch {
                closed = true;
                break;
            }
            if used.contains(&p.branch) {
                break;
            }
            used.insert(p.branch);
            seq.push(p.branch);
            exit = Ref {
                branch: p.branch,
                end: if p.end == 0 { 1 } else { 0 },
            };
        }
        let ends = if closed {
            Vec::new()
        } else {
            [start, exit]
                .into_iter()
                .map(|r| ChainEnd {
                    point: point_of(r),
                    gap: nearest_gap(r),
                    reason: reason
                        .get(&r.key())
                        .copied()
                        .unwrap_or(ChainEndReason::Open),
                })
                .collect()
        };
        out.push(JoinedChain {
            branches: seq,
            closed,
            ends,
        });
    };

    for &r in &refs {
        if used.contains(&r.branch) || partner.contains_key(&r.key()) {
            continue;
        }
        walk(r, &mut used, &mut out);
    }
    for &r in &refs {
        if !used.contains(&r.branch) {
            walk(r, &mut used, &mut out);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stitch_joins_open_loop_and_leaves_branch_points_unjoined() {
        // Closed triangle across 3 faces
        let tri = vec![
            FaceCurve {
                face: 0,
                uv: vec![],
                points: vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]],
                closed: false,
            },
            FaceCurve {
                face: 1,
                uv: vec![],
                points: vec![[0.5, 1.0, 0.0], [1.0, 0.0, 0.0]], // reversed
                closed: false,
            },
            FaceCurve {
                face: 2,
                uv: vec![],
                points: vec![[0.5, 1.0, 0.0], [0.0, 0.0, 0.0]],
                closed: false,
            },
        ];
        let joined = stitch(&tri, 1e-6);
        assert_eq!(joined.len(), 1);
        assert!(joined[0].closed);
        assert_eq!(joined[0].points.len(), 3);
        assert_eq!(joined[0].faces, vec![0, 1, 2]);

        // T-junction: 3 curves meet at [0, 0, 0], none may guess a partner there
        let tee = vec![
            FaceCurve {
                face: 0,
                uv: vec![],
                points: vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]],
                closed: false,
            },
            FaceCurve {
                face: 1,
                uv: vec![],
                points: vec![[0.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
                closed: false,
            },
            FaceCurve {
                face: 2,
                uv: vec![],
                points: vec![[0.0, 0.0, 0.0], [-1.0, 0.0, 0.0]],
                closed: false,
            },
        ];
        let j_tee = stitch(&tee, 1e-6);
        assert_eq!(j_tee.len(), 3);
        assert!(j_tee.iter().all(|c| !c.closed));
    }

    #[test]
    fn join_branches_reports_loops_gaps_boundaries_and_junctions() {
        // Closed loop of two branches + one isolated boundary branch
        let branches = vec![
            JoinBranch {
                closed: false,
                ends: [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]],
                stops: None,
            },
            JoinBranch {
                closed: false,
                ends: [[1.0, 0.0, 0.0], [0.0, 0.0, 0.0]],
                stops: None,
            },
            JoinBranch {
                closed: false,
                ends: [[5.0, 0.0, 0.0], [6.0, 0.0, 0.0]],
                stops: Some(["boundary".to_string(), "step".to_string()]),
            },
            JoinBranch {
                closed: true,
                ends: [[9.0, 0.0, 0.0], [9.0, 0.0, 0.0]],
                stops: None,
            },
        ];
        let chains = join_branches(&branches, 1e-6);
        assert_eq!(chains.len(), 3);
        // Closed input branch emitted first
        assert_eq!(chains[0].branches, vec![3]);
        assert!(chains[0].closed);
        // Open branch emitted next with boundary & gap-over-tol reasons
        assert_eq!(chains[1].branches, vec![2]);
        assert!(!chains[1].closed);
        assert_eq!(chains[1].ends.len(), 2);
        assert_eq!(chains[1].ends[0].reason, ChainEndReason::Boundary);
        assert_eq!(chains[1].ends[1].reason, ChainEndReason::GapOverTol);
        assert!((chains[1].ends[0].gap.unwrap() - 4.0).abs() < 1e-12);
        // 2-branch cycle emitted last
        assert_eq!(chains[2].branches, vec![0, 1]);
        assert!(chains[2].closed);

        // 3-way junction leaves all three branches open with Junction reason
        let j_branches = vec![
            JoinBranch { closed: false, ends: [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]], stops: None },
            JoinBranch { closed: false, ends: [[0.0, 0.0, 0.0], [0.0, 1.0, 0.0]], stops: None },
            JoinBranch { closed: false, ends: [[0.0, 0.0, 0.0], [0.0, 0.0, 1.0]], stops: None },
        ];
        let j_chains = join_branches(&j_branches, 1e-6);
        assert_eq!(j_chains.len(), 3);
        for c in &j_chains {
            assert!(!c.closed);
            assert!(c.ends.iter().any(|e| e.reason == ChainEndReason::Junction));
        }
    }
}
