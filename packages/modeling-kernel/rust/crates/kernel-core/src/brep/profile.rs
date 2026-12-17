//! 2D polygon profile helpers and planar region preconditions for exact B-Rep construction
//! and validation, matching `@forgeax/engine-modeling`'s `src/brep/profile.ts` and `src/polygon2d.ts`.

use std::collections::BTreeMap;

use crate::brep::ops::{tally_one, OpKind};
use crate::brep::vec::P2;
use crate::dmath::hypot2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RingDefectId {
    Single(usize),
    Pair([usize; 2]),
}

/// Why a set of closed rings is not a valid planar region; `reason` is the stable `detail.reason` value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RingDefect {
    pub reason: String,
    pub expected: String,
    pub ids: BTreeMap<&'static str, RingDefectId>,
}

impl RingDefect {
    /// Formats `ids` as comma-separated JSON key-value pairs (without outer braces).
    pub fn ids_json_fields(&self) -> String {
        let mut out = String::new();
        for (i, (k, v)) in self.ids.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            match v {
                RingDefectId::Single(n) => {
                    out.push_str(&format!("\"{k}\":{n}"));
                }
                RingDefectId::Pair([a, b]) => {
                    out.push_str(&format!("\"{k}\":[{a},{b}]"));
                }
            }
        }
        out
    }
}

/// Unscaled signed shoelace sum, preserving subnormal winding tests.
pub fn twice_signed_area_2d(ring: &[P2]) -> f64 {
    let n = ring.len();
    let mut sum = 0.0;
    for i in 0..n {
        let a = ring[i];
        let b = ring[(i + 1) % n];
        sum += a[0] * b[1] - b[0] * a[1];
    }
    sum
}

/// Signed area of a 2D closed ring (positive for counter-clockwise).
#[inline]
pub fn signed_area_2d(ring: &[P2]) -> f64 {
    twice_signed_area_2d(ring) / 2.0
}

/// Alias matching `src/brep/profile.ts`'s `area2`.
#[inline]
pub fn area2(ring: &[P2]) -> f64 {
    signed_area_2d(ring)
}

/// Even-odd crossings to the right of `p`, using the current to previous edge.
/// Callers that include boundary points must apply their own distance or orientation test.
pub fn contains_point_2d(ring: &[P2], p: P2) -> bool {
    let n = ring.len();
    if n == 0 {
        return false;
    }
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let a = ring[i];
        let b = ring[j];
        if (a[1] > p[1]) != (b[1] > p[1])
            && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]
        {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// `points` has at least `min` finite `[x, y]` pairs.
pub fn is_point_list(points: &[P2], min: usize) -> bool {
    points.len() >= min && points.iter().all(|p| p[0].is_finite() && p[1].is_finite())
}

/// The ring without a repeated closing point, wound as requested.
pub fn wind_polygon(points: &[P2], counter_clockwise: bool) -> Vec<P2> {
    let closed = points.len() > 1
        && points[0][0] == points[points.len() - 1][0]
        && points[0][1] == points[points.len() - 1][1];
    let mut ring = if closed {
        points[..points.len() - 1].to_vec()
    } else {
        points.to_vec()
    };
    if (signed_area_2d(&ring) > 0.0) != counter_clockwise {
        ring.reverse();
    }
    ring
}

fn point_segment(p: P2, a: P2, b: P2) -> f64 {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let len2 = dx * dx + dy * dy;
    let t = if len2 == 0.0 {
        0.0
    } else {
        let raw = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
        if raw < 0.0 {
            0.0
        } else if raw > 1.0 {
            1.0
        } else {
            raw
        }
    };
    hypot2(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy))
}

#[inline]
fn orient(a: P2, b: P2, c: P2) -> f64 {
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

/// Smallest distance between two segments; zero when they cross.
fn segment_gap(a: P2, b: P2, c: P2, d: P2) -> f64 {
    if orient(a, b, c) * orient(a, b, d) < 0.0 && orient(c, d, a) * orient(c, d, b) < 0.0 {
        return 0.0;
    }
    point_segment(a, c, d)
        .min(point_segment(b, c, d))
        .min(point_segment(c, a, b))
        .min(point_segment(d, a, b))
}

struct Seg {
    ring: usize,
    index: usize,
    a: P2,
    b: P2,
}

/// Planar region precondition for closed rings (the first is the outline, the others holes):
/// every ring is simple (no crossing, touching or fold-back), rings do not touch each other,
/// each hole lies inside the outline and outside every other hole.
/// `what` names the ring in the reason (`self-intersecting-<what>`).
pub fn ring_defect<R: AsRef<[P2]>>(rings: &[R], tol: f64, what: &str) -> Option<RingDefect> {
    let mut segs: Vec<Seg> = Vec::new();
    for (ring_idx, r) in rings.iter().enumerate() {
        let r = r.as_ref();
        let n = r.len();
        for index in 0..n {
            segs.push(Seg {
                ring: ring_idx,
                index,
                a: r[index],
                b: r[(index + 1) % n],
            });
        }
    }
    for s in &segs {
        if hypot2(s.b[0] - s.a[0], s.b[1] - s.a[1]) <= tol {
            let mut ids = BTreeMap::new();
            ids.insert("ring", RingDefectId::Single(s.ring));
            ids.insert("edge", RingDefectId::Single(s.index));
            return Some(RingDefect {
                reason: "degenerate-edge".to_string(),
                expected: format!("{what} edges longer than the tolerance"),
                ids,
            });
        }
    }
    for i in 0..segs.len() {
        let s = &segs[i];
        let smin = [s.a[0].min(s.b[0]) - tol, s.a[1].min(s.b[1]) - tol];
        let smax = [s.a[0].max(s.b[0]) + tol, s.a[1].max(s.b[1]) + tol];
        for j in (i + 1)..segs.len() {
            let t = &segs[j];
            tally_one(OpKind::SegmentPairs);
            if t.a[0].max(t.b[0]) < smin[0]
                || t.a[0].min(t.b[0]) > smax[0]
                || t.a[1].max(t.b[1]) < smin[1]
                || t.a[1].min(t.b[1]) > smax[1]
            {
                continue;
            }
            let n = rings[s.ring].as_ref().len();
            let adjacent = s.ring == t.ring
                && (t.index == s.index + 1 || (s.index == 0 && t.index == n - 1));
            if adjacent {
                let (first, second) = if t.index == s.index + 1 {
                    (s, t)
                } else {
                    (t, s)
                };
                let turn = orient(first.a, first.b, second.b);
                let along = (first.b[0] - first.a[0]) * (second.b[0] - second.a[0])
                    + (first.b[1] - first.a[1]) * (second.b[1] - second.a[1]);
                let edge_len = hypot2(first.b[0] - first.a[0], first.b[1] - first.a[1]);
                if turn.abs() <= tol * edge_len.max(1.0) && along < 0.0 {
                    let mut ids = BTreeMap::new();
                    ids.insert("ring", RingDefectId::Single(s.ring));
                    ids.insert("edges", RingDefectId::Pair([first.index, second.index]));
                    return Some(RingDefect {
                        reason: format!("self-intersecting-{what}"),
                        expected: format!("{what} without fold-back edges"),
                        ids,
                    });
                }
                continue;
            }
            tally_one(OpKind::SegmentGaps);
            if segment_gap(s.a, s.b, t.a, t.b) <= tol {
                let mut ids = BTreeMap::new();
                ids.insert("rings", RingDefectId::Pair([s.ring, t.ring]));
                ids.insert("edges", RingDefectId::Pair([s.index, t.index]));
                return Some(RingDefect {
                    reason: format!("self-intersecting-{what}"),
                    expected: format!(
                        "a simple {what} whose edges and holes do not cross or touch"
                    ),
                    ids,
                });
            }
        }
    }
    if rings.is_empty() {
        return None;
    }
    let outline = rings[0].as_ref();
    for h in 1..rings.len() {
        let hole = rings[h].as_ref();
        if hole.is_empty() {
            continue;
        }
        let first = hole[0];
        if !contains_point_2d(outline, first) {
            let mut ids = BTreeMap::new();
            ids.insert("ring", RingDefectId::Single(h));
            return Some(RingDefect {
                reason: "hole-outside-outline".to_string(),
                expected: "each hole strictly inside the outline".to_string(),
                ids,
            });
        }
        for o in 1..rings.len() {
            if o != h && contains_point_2d(rings[o].as_ref(), first) {
                let mut ids = BTreeMap::new();
                ids.insert("rings", RingDefectId::Pair([h, o]));
                return Some(RingDefect {
                    reason: "hole-inside-hole".to_string(),
                    expected: "holes that do not nest".to_string(),
                    ids,
                });
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::ops::count_ops;

    #[test]
    fn signed_area_contains_and_wind_polygon() {
        let ccw = [[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]];
        assert_eq!(signed_area_2d(&ccw), 16.0);
        assert_eq!(area2(&ccw), 16.0);
        assert!(contains_point_2d(&ccw, [2.0, 2.0]));
        assert!(!contains_point_2d(&ccw, [5.0, 2.0]));
        assert!(!contains_point_2d(&[], [0.0, 0.0]));

        let closed = [[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0], [0.0, 0.0]];
        let wound_ccw = wind_polygon(&closed, true);
        assert_eq!(wound_ccw.len(), 4);
        assert!(signed_area_2d(&wound_ccw) > 0.0);

        let wound_cw = wind_polygon(&closed, false);
        assert_eq!(wound_cw.len(), 4);
        assert!(signed_area_2d(&wound_cw) < 0.0);

        assert!(is_point_list(&ccw, 3));
        assert!(!is_point_list(&ccw, 5));
        assert!(!is_point_list(&[[0.0, 0.0], [f64::NAN, 1.0], [1.0, 0.0]], 3));
    }

    #[test]
    fn ring_defect_op_counts_match_brep_ops_unit_test() {
        let square: Vec<P2> = vec![[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]];
        let hole: Vec<P2> = vec![[1.0, 1.0], [1.0, 2.0], [2.0, 2.0], [2.0, 1.0]];

        let (defect, counts) = count_ops(|| ring_defect(&[&square], 1e-9, "x"));
        assert!(defect.is_none());
        assert_eq!(counts.segment_pairs, 6);
        assert_eq!(counts.segment_gaps, 0);

        // Edges 0 and 2 are 0.4 apart, within 0.5 tolerance: early exit after 2 pairs, 1 gap.
        let strip: Vec<P2> = vec![[0.0, 0.0], [4.0, 0.0], [5.0, 0.4], [1.0, 0.4]];
        let (defect, counts) = count_ops(|| ring_defect(&[&strip], 0.5, "x"));
        let d = defect.expect("expected proximity defect");
        assert_eq!(d.reason, "self-intersecting-x");
        assert_eq!(counts.segment_pairs, 2);
        assert_eq!(counts.segment_gaps, 1);

        let (defect, counts) = count_ops(|| ring_defect(&[&square, &hole], 1e-9, "x"));
        assert!(defect.is_none());
        assert_eq!(counts.segment_pairs, 28);
    }

    #[test]
    fn ring_defect_catches_all_precondition_failures() {
        // 1. Degenerate / duplicate vertex edge
        let dup = vec![[0.0, 0.0], [0.0, 0.0], [4.0, 0.0], [0.0, 4.0]];
        let d = ring_defect(&[&dup], 1e-9, "outline").unwrap();
        assert_eq!(d.reason, "degenerate-edge");
        assert_eq!(d.ids.get("ring"), Some(&RingDefectId::Single(0)));
        assert_eq!(d.ids.get("edge"), Some(&RingDefectId::Single(0)));

        // 2. Fold-back spike (adjacent edges doubling back)
        let foldback = vec![[0.0, 0.0], [4.0, 0.0], [2.0, 0.0], [2.0, 4.0]];
        let d = ring_defect(&[&foldback], 1e-9, "outline").unwrap();
        assert_eq!(d.reason, "self-intersecting-outline");
        assert_eq!(d.expected, "outline without fold-back edges");
        assert_eq!(d.ids.get("edges"), Some(&RingDefectId::Pair([0, 1])));

        // 3. Bowtie crossing
        let bowtie = vec![[0.0, 0.0], [4.0, 4.0], [4.0, 0.0], [0.0, 4.0]];
        let d = ring_defect(&[&bowtie], 1e-9, "profile").unwrap();
        assert_eq!(d.reason, "self-intersecting-profile");
        assert_eq!(
            d.expected,
            "a simple profile whose edges and holes do not cross or touch"
        );

        // 4. Hole outside outline
        let outline = vec![[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]];
        let outside_hole = vec![[6.0, 1.0], [6.0, 2.0], [7.0, 2.0], [7.0, 1.0]];
        let d = ring_defect(&[&outline, &outside_hole], 1e-9, "outline").unwrap();
        assert_eq!(d.reason, "hole-outside-outline");
        assert_eq!(d.ids.get("ring"), Some(&RingDefectId::Single(1)));

        // 5. Hole nested inside another hole
        let big_hole = vec![[0.5, 0.5], [0.5, 3.5], [3.5, 3.5], [3.5, 0.5]];
        let nested_hole = vec![[1.0, 1.0], [1.0, 2.0], [2.0, 2.0], [2.0, 1.0]];
        let d = ring_defect(&[&outline, &big_hole, &nested_hole], 1e-9, "outline").unwrap();
        assert_eq!(d.reason, "hole-inside-hole");
        assert_eq!(d.ids.get("rings"), Some(&RingDefectId::Pair([2, 1])));
    }
}
