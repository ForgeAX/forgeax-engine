//! Exact B-Rep primitive builders (`build_box`, `build_cylinder`, `build_cone`, `build_sphere`,
//! `build_torus`, `build_extrude`, `build_revolve`), matching `@forgeax/engine-modeling`'s
//! `src/brep/build.ts` verbatim.

use std::collections::BTreeMap;

use crate::brep::assembler::{LoopEdge, ShapeAssembler};
use crate::brep::profile::{area2, is_point_list, ring_defect, wind_polygon, RingDefect};
use crate::brep::surfaces::frame_defect;
use crate::brep::tolerance::ToleranceOptions;
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, Curve, Frame, Surface,
};
use crate::brep::vec::{cross3, dot3, madd3, scale3, HALF_PI, P2, P3, TWO_PI};
use crate::dmath::{atan2, hypot2};
use crate::ops::bevel_full::BevelError;

/// Rounding of a coordinate relative to its magnitude, with margin for a few additions.
const ORIGIN_EPS: f64 = 1e-15;

/// Default right-handed world frame (`z` up).
pub const WORLD_FRAME: Frame = Frame {
    o: [0.0, 0.0, 0.0],
    x: [1.0, 0.0, 0.0],
    y: [0.0, 1.0, 0.0],
    z: [0.0, 0.0, 1.0],
};

/// Placement, naming, and tolerance shared by every builder. Shapes are built in the local frame `z` up.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct BuildOptions {
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub frame: Option<Frame>,
    /// Face labels are `<label>.<face>`; the default is the builder name.
    pub label: Option<String>,
    pub role: Option<String>,
}

/// Options for [`build_box`]. Edge lengths along frame x, y, and z; centered on the frame origin.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct BoxOptions {
    pub size: P3,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub frame: Option<Frame>,
    pub label: Option<String>,
    pub role: Option<String>,
}

/// Options for [`build_cylinder`]. Centered on the frame origin along the frame z.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CylinderOptions {
    pub radius: f64,
    pub height: f64,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub frame: Option<Frame>,
    pub label: Option<String>,
    pub role: Option<String>,
}

/// Options for [`build_cone`]. Base circle at `-height / 2`, apex at `+height / 2`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ConeOptions {
    pub radius: f64,
    pub height: f64,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub frame: Option<Frame>,
    pub label: Option<String>,
    pub role: Option<String>,
}

/// Options for [`build_sphere`]. Centered on the frame origin.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SphereOptions {
    pub radius: f64,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub frame: Option<Frame>,
    pub label: Option<String>,
    pub role: Option<String>,
}

/// Options for [`build_torus`]. Centered on the frame origin about the frame z.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TorusOptions {
    pub major: f64,
    pub minor: f64,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub frame: Option<Frame>,
    pub label: Option<String>,
    pub role: Option<String>,
}

/// Options for [`build_extrude`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ExtrudeOptions {
    /// Outline in the frame xy plane, either winding.
    pub profile: Vec<P2>,
    /// Through holes strictly inside the outline, either winding.
    pub holes: Vec<Vec<P2>>,
    /// Extent along the frame +z from the xy plane.
    pub depth: f64,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub frame: Option<Frame>,
    pub label: Option<String>,
    pub role: Option<String>,
}

/// Options for [`build_revolve`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RevolveOptions {
    /// `[radius, z]` polyline, counter-clockwise in the `(radius, z)` plane, revolved a full turn
    /// about the frame z. Open profiles start and end on the axis (`radius == 0`); closed ones
    /// repeat the first point and keep every radius positive.
    pub profile: Vec<P2>,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub frame: Option<Frame>,
    pub label: Option<String>,
    pub role: Option<String>,
}

#[inline]
fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

fn bad<T>(why: impl Into<String>, extra_detail_json: Option<&str>) -> Result<T, BevelError> {
    brep_fail(BrepDetailCode::BadArgument, why, extra_detail_json)
}

fn bad_ring_defect<T>(defect: &RingDefect) -> Result<T, BevelError> {
    let ids = defect.ids_json_fields();
    let extra = if ids.is_empty() {
        format!("\"reason\":{}", json_quote(&defect.reason))
    } else {
        format!("\"reason\":{},{ids}", json_quote(&defect.reason))
    };
    bad(defect.expected.clone(), Some(&extra))
}

fn positive(name: &str, value: f64) -> Result<f64, BevelError> {
    if value.is_finite() && value > 0.0 {
        Ok(value)
    } else {
        bad(
            format!("{name} is a finite number greater than 0"),
            Some(&format!("{}:{}", json_quote(name), fmt_json_f64(value))),
        )
    }
}

/// Assembler plus frame placement, deduplicated line and circle edges, and the face naming policy.
struct Builder {
    asm: ShapeAssembler,
    label_base: String,
    role: String,
    f: Frame,
}

impl Builder {
    fn create(name: &str, diag: f64, options: &BuildOptions) -> Result<Self, BevelError> {
        let frame = options.frame.unwrap_or(WORLD_FRAME);
        if let Some(defect) = frame_defect(&frame) {
            return bad(
                "an orthonormal right-handed frame",
                Some(&format!("\"reason\":{}", json_quote(defect))),
            );
        }
        let asm = ShapeAssembler::create(
            diag,
            ToleranceOptions {
                tol: options.tol,
                max_tol: options.max_tol,
            },
        )?;
        let reach = frame.o[0]
            .abs()
            .max(frame.o[1].abs())
            .max(frame.o[2].abs());
        if reach * ORIGIN_EPS > asm.tol {
            return bad(
                "a frame origin close enough to the part that f64 positions resolve the tolerance",
                Some(&format!(
                    "\"reason\":\"origin-too-far\",\"origin\":{},\"tol\":{}",
                    fmt_json_f64(reach),
                    fmt_json_f64(asm.tol)
                )),
            );
        }
        Ok(Self {
            asm,
            f: frame,
            label_base: options
                .label
                .clone()
                .unwrap_or_else(|| name.to_string()),
            role: options.role.clone().unwrap_or_default(),
        })
    }

    /// A magnitude must exceed twice the tolerance, or distinct features collapse into one vertex.
    fn at_least_tol(&self, name: &str, value: f64) -> Result<f64, BevelError> {
        if value > 2.0 * self.asm.tol {
            Ok(value)
        } else {
            bad(
                format!("{name} greater than twice the tolerance (pass a smaller tol for tiny parts)"),
                Some(&format!(
                    "\"reason\":\"size-below-tolerance\",{}:{},\"tol\":{}",
                    json_quote(name),
                    fmt_json_f64(value),
                    fmt_json_f64(self.asm.tol)
                )),
            )
        }
    }

    #[inline]
    fn pt(&self, p: P3) -> P3 {
        let f = &self.f;
        madd3(madd3(madd3(f.o, f.x, p[0]), f.y, p[1]), f.z, p[2])
    }

    #[inline]
    fn dir(&self, d: P3) -> P3 {
        let f = &self.f;
        madd3(madd3(scale3(f.x, d[0]), f.y, d[1]), f.z, d[2])
    }

    /// A frame whose origin, axis, and x are given in the local frame.
    fn local(&self, o: P3, z: P3, x: P3) -> Frame {
        let zz = self.dir(z);
        let xx = self.dir(x);
        Frame {
            o: self.pt(o),
            x: xx,
            y: cross3(zz, xx),
            z: zz,
        }
    }

    /// The straight edge between two local points, shared by every face that asks for it.
    fn line(&mut self, a: P3, b: P3) -> LoopEdge {
        let pa = self.pt(a);
        let pb = self.pt(b);
        self.asm.line(pa, pb)
    }

    /// A full circle of local radius `r` at local height `z` about the local axis, starting on local +x.
    fn circle(&mut self, r: f64, z: f64) -> LoopEdge {
        let f = self.local([0.0, 0.0, z], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);
        let curve = self.asm.curve(Curve::Circle {
            frame: f,
            radius: r,
        });
        LoopEdge::new(self.asm.edge(curve, 0.0, TWO_PI))
    }

    fn name(&self, face: &str) -> String {
        format!("{}.{face}", self.label_base)
    }

    fn add<L: AsRef<[LoopEdge]>>(
        &mut self,
        surface: usize,
        loops: &[L],
        reversed: bool,
        face: &str,
    ) -> Result<usize, BevelError> {
        let label = self.name(face);
        let role = self.role.clone();
        self.asm.bounded_face(surface, loops, reversed, label, role)
    }

    /// A planar face from closed polylines of local points (first = outline); `frame` carries the outward normal.
    fn polygon<P: AsRef<[P3]>>(
        &mut self,
        frame: Frame,
        loops: &[P],
        face: &str,
    ) -> Result<usize, BevelError> {
        let surface = self.asm.surface(Surface::Plane { frame });
        let mut edges: Vec<Vec<LoopEdge>> = Vec::with_capacity(loops.len());
        for pts in loops {
            let pts = pts.as_ref();
            let n = pts.len();
            let mut loop_edges = Vec::with_capacity(n);
            for i in 0..n {
                loop_edges.push(self.line(pts[i], pts[(i + 1) % n]));
            }
            edges.push(loop_edges);
        }
        self.add(surface, &edges, false, face)
    }

    fn finish(mut self, faces: Vec<usize>) -> Result<BrepShape, BevelError> {
        self.asm.shell(faces);
        self.asm.finish()
    }
}

/// Build an exact axis-aligned box centered on the frame origin.
pub fn build_box(options: &BoxOptions) -> Result<BrepShape, BevelError> {
    let size = options.size;
    for (i, &v) in size.iter().enumerate() {
        positive(&format!("size[{i}]"), v)?;
    }
    let h: P3 = [size[0] / 2.0, size[1] / 2.0, size[2] / 2.0];
    let common = BuildOptions {
        tol: options.tol,
        max_tol: options.max_tol,
        frame: options.frame,
        label: options.label.clone(),
        role: options.role.clone(),
    };
    let mut b = Builder::create("box", hypot2(hypot2(size[0], size[1]), size[2]), &common)?;
    for (i, &v) in size.iter().enumerate() {
        b.at_least_tol(&format!("size[{i}]"), v)?;
    }
    let mut faces = Vec::with_capacity(6);
    let names = ["x", "y", "z"];
    let basis = |i: usize| -> P3 {
        [
            if i == 0 { 1.0 } else { 0.0 },
            if i == 1 { 1.0 } else { 0.0 },
            if i == 2 { 1.0 } else { 0.0 },
        ]
    };
    for k in 0..3 {
        for s in [1.0_f64, -1.0_f64] {
            let n = scale3(basis(k), s);
            let ta = if s > 0.0 {
                basis((k + 1) % 3)
            } else {
                basis((k + 2) % 3)
            };
            let tb = if s > 0.0 {
                basis((k + 2) % 3)
            } else {
                basis((k + 1) % 3)
            };
            let ha = dot3(ta, h).abs();
            let hb = dot3(tb, h).abs();
            let c = scale3(n, h[k]);
            let corner = |sa: f64, sb: f64| -> P3 { madd3(madd3(c, ta, sa * ha), tb, sb * hb) };
            let face_name = format!("{}{}", if s > 0.0 { "p" } else { "n" }, names[k]);
            let frame = b.local(c, n, ta);
            let quad = [
                corner(-1.0, -1.0),
                corner(1.0, -1.0),
                corner(1.0, 1.0),
                corner(-1.0, 1.0),
            ];
            faces.push(b.polygon(frame, &[quad], &face_name)?);
        }
    }
    b.finish(faces)
}

/// Build an exact sphere centered on the frame origin with a single periodic face and two degenerate poles.
pub fn build_sphere(options: &SphereOptions) -> Result<BrepShape, BevelError> {
    positive("radius", options.radius)?;
    let common = BuildOptions {
        tol: options.tol,
        max_tol: options.max_tol,
        frame: options.frame,
        label: options.label.clone(),
        role: options.role.clone(),
    };
    let mut b = Builder::create("sphere", 2.0 * options.radius, &common)?;
    b.at_least_tol("radius", options.radius)?;
    let f = b.local([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);
    let surface = b.asm.surface(Surface::Sphere {
        frame: f,
        radius: options.radius,
    });
    let meridian_frame = Frame {
        o: f.o,
        x: f.x,
        y: f.z,
        z: cross3(f.x, f.z),
    };
    let meridian_curve = b.asm.curve(Curve::Circle {
        frame: meridian_frame,
        radius: options.radius,
    });
    let meridian = b.asm.edge(meridian_curve, -HALF_PI, HALF_PI);
    let south_v = b.asm.vertex(madd3(f.o, f.z, -options.radius));
    let south = b.asm.degenerate_edge(south_v);
    let north_v = b.asm.vertex(madd3(f.o, f.z, options.radius));
    let north = b.asm.degenerate_edge(north_v);
    let loop_edges = [
        LoopEdge::new(meridian),
        LoopEdge::with_span(north, [-TWO_PI, 0.0]),
        LoopEdge::new(meridian),
        LoopEdge::with_span(south, [TWO_PI, 0.0]),
    ];
    let face = b.add(surface, &[loop_edges], false, "face")?;
    b.finish(vec![face])
}

/// Build an exact torus centered on the frame origin about the frame z axis.
pub fn build_torus(options: &TorusOptions) -> Result<BrepShape, BevelError> {
    positive("major", options.major)?;
    positive("minor", options.minor)?;
    if !(options.minor < options.major) {
        return bad(
            "minor is less than major",
            Some(&format!(
                "\"major\":{},\"minor\":{}",
                fmt_json_f64(options.major),
                fmt_json_f64(options.minor)
            )),
        );
    }
    let common = BuildOptions {
        tol: options.tol,
        max_tol: options.max_tol,
        frame: options.frame,
        label: options.label.clone(),
        role: options.role.clone(),
    };
    let mut b = Builder::create("torus", 2.0 * (options.major + options.minor), &common)?;
    b.at_least_tol("minor", options.minor)?;
    b.at_least_tol("major - minor", options.major - options.minor)?;
    let f = b.local([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);
    let surface = b.asm.surface(Surface::Torus {
        frame: f,
        major: options.major,
        minor: options.minor,
    });
    let equator_curve = b.asm.curve(Curve::Circle {
        frame: f,
        radius: options.major + options.minor,
    });
    let equator = b.asm.edge(equator_curve, 0.0, TWO_PI);
    let tube = Frame {
        o: madd3(f.o, f.x, options.major),
        x: f.x,
        y: f.z,
        z: cross3(f.x, f.z),
    };
    let meridian_curve = b.asm.curve(Curve::Circle {
        frame: tube,
        radius: options.minor,
    });
    let meridian = b.asm.edge(meridian_curve, 0.0, TWO_PI);
    let loop_edges = [
        LoopEdge::new(equator),
        LoopEdge::new(meridian),
        LoopEdge::new(equator),
        LoopEdge::new(meridian),
    ];
    let face = b.add(surface, &[loop_edges], false, "face")?;
    b.finish(vec![face])
}

/// Build an exact prism by extruding a 2D polygon outline (and optional through-holes) along `+z`.
pub fn build_extrude(options: &ExtrudeOptions) -> Result<BrepShape, BevelError> {
    positive("depth", options.depth)?;
    for ring in std::iter::once(&options.profile).chain(options.holes.iter()) {
        if !is_point_list(ring, 3) {
            return bad("an outline of at least 3 finite points", None);
        }
        if area2(ring) == 0.0 {
            return bad("an outline with non-zero area", None);
        }
    }
    let outline = wind_polygon(&options.profile, true);
    let mut rings: Vec<Vec<P2>> = Vec::with_capacity(1 + options.holes.len());
    rings.push(outline);
    for h in &options.holes {
        rings.push(wind_polygon(h, false));
    }
    let mut lo = rings[0][0];
    let mut hi = lo;
    for &p in &rings[0] {
        lo = [lo[0].min(p[0]), lo[1].min(p[1])];
        hi = [hi[0].max(p[0]), hi[1].max(p[1])];
    }
    let common = BuildOptions {
        tol: options.tol,
        max_tol: options.max_tol,
        frame: options.frame,
        label: options.label.clone(),
        role: options.role.clone(),
    };
    let mut b = Builder::create(
        "extrude",
        hypot2(hypot2(hi[0] - lo[0], hi[1] - lo[1]), options.depth),
        &common,
    )?;
    b.at_least_tol("depth", options.depth)?;
    if let Some(defect) = ring_defect(&rings, b.asm.tol, "outline") {
        return bad_ring_defect(&defect);
    }

    let at = |p: P2, z: f64| -> P3 { [p[0], p[1], z] };
    let ring_at = |z: f64| -> Vec<Vec<P3>> {
        rings
            .iter()
            .map(|r| r.iter().map(|&p| at(p, z)).collect())
            .collect()
    };
    let mut faces = Vec::new();
    let bot_frame = b.local([0.0, 0.0, 0.0], [0.0, 0.0, -1.0], [1.0, 0.0, 0.0]);
    faces.push(b.polygon(bot_frame, &ring_at(0.0), "bottom")?);
    let top_frame = b.local([0.0, 0.0, options.depth], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);
    faces.push(b.polygon(top_frame, &ring_at(options.depth), "top")?);

    let mut side: usize = 0;
    for r in &rings {
        let n = r.len();
        for i in 0..n {
            let p = r[i];
            let q = r[(i + 1) % n];
            let length = hypot2(q[0] - p[0], q[1] - p[1]);
            let x: P3 = [(q[0] - p[0]) / length, (q[1] - p[1]) / length, 0.0];
            let normal: P3 = [x[1], -x[0], 0.0];
            let frame = b.local(at(p, 0.0), normal, x);
            let quad = [
                at(p, 0.0),
                at(q, 0.0),
                at(q, options.depth),
                at(p, options.depth),
            ];
            let name = format!("side{side}");
            side += 1;
            faces.push(b.polygon(frame, &[quad], &name)?);
        }
    }
    b.finish(faces)
}

/// Build a full-turn solid of revolution from a CCW `[radius, z]` profile polyline about frame `z`.
///
/// Open profiles start and end on the axis (`radius == 0`, touching the axis nowhere in between);
/// closed profiles repeat the first point and keep every radius strictly positive.
pub fn build_revolve(options: &RevolveOptions) -> Result<BrepShape, BevelError> {
    let pts = &options.profile;
    if !is_point_list(pts, 3) || pts.iter().any(|p| p[0] < 0.0) {
        return bad(
            "a profile of at least 3 finite points with radius >= 0",
            None,
        );
    }
    let first = pts[0];
    let last = pts[pts.len() - 1];
    let closed = first[0] == last[0] && first[1] == last[1];
    let ring: &[P2] = if closed { &pts[..pts.len() - 1] } else { pts };
    let endpoints_bad = if closed {
        ring.iter().any(|p| p[0] <= 0.0)
    } else {
        first[0] != 0.0 || last[0] != 0.0
    };
    if endpoints_bad {
        return bad(
            if closed {
                "a closed profile with positive radii"
            } else {
                "an open profile starting and ending on the axis"
            },
            None,
        );
    }
    if !closed && ring[1..ring.len() - 1].iter().any(|p| p[0] == 0.0) {
        return bad(
            "an open profile that meets the axis only at its two ends",
            Some("\"reason\":\"profile-touches-axis\""),
        );
    }
    let n = ring.len();
    let segments = if closed { n } else { n - 1 };
    let mut rmax: f64 = 0.0;
    let mut zmin = f64::INFINITY;
    let mut zmax = f64::NEG_INFINITY;
    for &p in ring {
        if p[0] > rmax {
            rmax = p[0];
        }
        if p[1] < zmin {
            zmin = p[1];
        }
        if p[1] > zmax {
            zmax = p[1];
        }
    }
    let common = BuildOptions {
        tol: options.tol,
        max_tol: options.max_tol,
        frame: options.frame,
        label: options.label.clone(),
        role: options.role.clone(),
    };
    let mut b = Builder::create("revolve", hypot2(2.0 * rmax, zmax - zmin), &common)?;
    if let Some(defect) = ring_defect(&[ring], b.asm.tol, "profile") {
        return bad_ring_defect(&defect);
    }
    if !(area2(ring) > 0.0) {
        return bad(
            "a profile counter-clockwise in the (radius, z) plane",
            None,
        );
    }

    let mut circles: BTreeMap<usize, LoopEdge> = BTreeMap::new();
    let mut circle_at = |b: &mut Builder, i: usize| -> Option<LoopEdge> {
        let p = ring[i];
        if p[0] == 0.0 {
            return None;
        }
        if let Some(c) = circles.get(&i) {
            return Some(c.clone());
        }
        let c = b.circle(p[0], p[1]);
        circles.insert(i, c.clone());
        Some(c)
    };

    let mut faces = Vec::with_capacity(segments);
    for i in 0..segments {
        let p = ring[i];
        let next = (i + 1) % n;
        let q = ring[next];
        let name = format!("s{i}");
        let dr = q[0] - p[0];
        let dz = q[1] - p[1];
        if dr == 0.0 && dz == 0.0 {
            return bad(
                "a profile without repeated points",
                Some(&format!("\"index\":{i}")),
            );
        }
        if dz == 0.0 {
            let down = dr > 0.0;
            let frame = b.local(
                [0.0, 0.0, p[1]],
                [0.0, 0.0, if down { -1.0 } else { 1.0 }],
                [1.0, 0.0, 0.0],
            );
            let surface = b.asm.surface(Surface::Plane { frame });
            let (big_idx, small_idx) = if p[0] > q[0] { (i, next) } else { (next, i) };
            let big = circle_at(&mut b, big_idx).expect("outer radius > 0");
            let small = circle_at(&mut b, small_idx);
            let face_id = match small {
                None => b.add(surface, &[vec![big]], false, &name)?,
                Some(sm) => b.add(surface, &[vec![big], vec![sm]], false, &name)?,
            };
            faces.push(face_id);
            continue;
        }

        let up = dz > 0.0;
        let low_index = if up { i } else { next };
        let high_index = if up { next } else { i };
        let lo = ring[low_index];
        let hi = ring[high_index];
        let low_edge = circle_at(&mut b, low_index);
        let high_edge = circle_at(&mut b, high_index);
        let low_pt = b.pt([lo[0], 0.0, lo[1]]);
        let high_pt = b.pt([hi[0], 0.0, hi[1]]);
        let low_v = b.asm.vertex(low_pt);
        let high_v = b.asm.vertex(high_pt);
        let surface = if dr == 0.0 {
            let frame = b.local([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);
            b.asm.surface(Surface::Cylinder {
                frame,
                radius: lo[0],
            })
        } else {
            let frame = b.local([0.0, 0.0, lo[1]], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);
            b.asm.surface(Surface::Cone {
                frame,
                radius: lo[0],
                half_angle: atan2(hi[0] - lo[0], hi[1] - lo[1]),
            })
        };
        let seam_line = b.line([lo[0], 0.0, lo[1]], [hi[0], 0.0, hi[1]]);
        let low_loop = match &low_edge {
            Some(e) => e.clone(),
            None => LoopEdge::with_span(b.asm.degenerate_edge(low_v), [TWO_PI, 0.0]),
        };
        let high_loop = match &high_edge {
            Some(e) => e.clone(),
            None => LoopEdge::with_span(b.asm.degenerate_edge(high_v), [-TWO_PI, 0.0]),
        };
        let loop_edges = if low_edge.is_none() {
            [seam_line.clone(), high_loop, seam_line, low_loop]
        } else {
            [low_loop, seam_line.clone(), high_loop, seam_line]
        };
        faces.push(b.add(surface, &[loop_edges], !up, &name)?);
    }
    b.finish(faces)
}

/// Build an exact circular cylinder centered on the frame origin along frame `z`.
pub fn build_cylinder(options: &CylinderOptions) -> Result<BrepShape, BevelError> {
    positive("radius", options.radius)?;
    positive("height", options.height)?;
    let r = options.radius;
    let half_h = options.height / 2.0;
    build_revolve(&RevolveOptions {
        profile: vec![
            [0.0, -half_h],
            [r, -half_h],
            [r, half_h],
            [0.0, half_h],
        ],
        tol: options.tol,
        max_tol: options.max_tol,
        frame: options.frame,
        label: Some(
            options
                .label
                .clone()
                .unwrap_or_else(|| "cylinder".to_string()),
        ),
        role: options.role.clone(),
    })
}

/// Build an exact circular cone with base at `-height / 2` and apex at `+height / 2`.
pub fn build_cone(options: &ConeOptions) -> Result<BrepShape, BevelError> {
    positive("radius", options.radius)?;
    positive("height", options.height)?;
    let r = options.radius;
    let half_h = options.height / 2.0;
    build_revolve(&RevolveOptions {
        profile: vec![[0.0, -half_h], [r, -half_h], [0.0, half_h]],
        tol: options.tol,
        max_tol: options.max_tol,
        frame: options.frame,
        label: Some(options.label.clone().unwrap_or_else(|| "cone".to_string())),
        role: options.role.clone(),
    })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;
    use crate::brep::measure::measure;
    use crate::brep::surfaces::make_frame;
    use crate::brep::types::PCurve;
    use crate::brep::validate::validate;
    use crate::brep::vec::PI;

    struct PrimCase {
        name: &'static str,
        shape: BrepShape,
        area: f64,
        volume: f64,
        euler: i64,
        genus: f64,
    }

    fn all_primitives() -> Vec<PrimCase> {
        vec![
            PrimCase {
                name: "box",
                shape: build_box(&BoxOptions {
                    size: [2.0, 3.0, 4.0],
                    ..Default::default()
                })
                .unwrap(),
                area: 2.0 * (2.0 * 3.0 + 2.0 * 4.0 + 3.0 * 4.0),
                volume: 24.0,
                euler: 2,
                genus: 0.0,
            },
            PrimCase {
                name: "cylinder",
                shape: build_cylinder(&CylinderOptions {
                    radius: 1.5,
                    height: 3.0,
                    ..Default::default()
                })
                .unwrap(),
                area: 2.0 * PI * 1.5 * 3.0 + 2.0 * PI * 2.25,
                volume: PI * 2.25 * 3.0,
                euler: 2,
                genus: 0.0,
            },
            PrimCase {
                name: "cone",
                shape: build_cone(&ConeOptions {
                    radius: 2.0,
                    height: 3.0,
                    ..Default::default()
                })
                .unwrap(),
                area: 2.0 * PI * 13.0_f64.sqrt() + 4.0 * PI,
                volume: (PI * 4.0 * 3.0) / 3.0,
                euler: 2,
                genus: 0.0,
            },
            PrimCase {
                name: "sphere",
                shape: build_sphere(&SphereOptions {
                    radius: 2.0,
                    ..Default::default()
                })
                .unwrap(),
                area: 16.0 * PI,
                volume: (32.0 * PI) / 3.0,
                euler: 2,
                genus: 0.0,
            },
            PrimCase {
                name: "torus",
                shape: build_torus(&TorusOptions {
                    major: 3.0,
                    minor: 1.0,
                    ..Default::default()
                })
                .unwrap(),
                area: 4.0 * PI * PI * 3.0,
                volume: 2.0 * PI * PI * 3.0,
                euler: 0,
                genus: 1.0,
            },
            PrimCase {
                name: "extrude-holed",
                shape: build_extrude(&ExtrudeOptions {
                    profile: vec![[0.0, 0.0], [4.0, 0.0], [4.0, 3.0], [0.0, 3.0]],
                    holes: vec![vec![[1.0, 1.0], [2.0, 1.0], [2.0, 2.0], [1.0, 2.0]]],
                    depth: 2.0,
                    ..Default::default()
                })
                .unwrap(),
                area: 2.0 * 11.0 + (14.0 + 4.0) * 2.0,
                volume: 22.0,
                euler: 0,
                genus: 1.0,
            },
            PrimCase {
                name: "revolve-open",
                shape: build_revolve(&RevolveOptions {
                    profile: vec![
                        [0.0, 0.0],
                        [2.0, 0.0],
                        [2.0, 1.0],
                        [1.0, 2.0],
                        [0.0, 2.0],
                    ],
                    ..Default::default()
                })
                .unwrap(),
                area: 4.0 * PI + 4.0 * PI + 3.0 * 2.0_f64.sqrt() * PI + PI,
                volume: 4.0 * PI + (7.0 * PI) / 3.0,
                euler: 2,
                genus: 0.0,
            },
            PrimCase {
                name: "revolve-closed-ring",
                shape: build_revolve(&RevolveOptions {
                    profile: vec![
                        [1.0, 0.0],
                        [3.0, 0.0],
                        [3.0, 2.0],
                        [1.0, 2.0],
                        [1.0, 0.0],
                    ],
                    ..Default::default()
                })
                .unwrap(),
                // Annular cylinder R=3, r=1, h=2:
                // area = 2 * pi*(9 - 1) + 2*pi*3*2 + 2*pi*1*2 = 16*pi + 12*pi + 4*pi = 32*pi
                // volume = pi*(9 - 1)*2 = 16*pi
                area: 32.0 * PI,
                volume: 16.0 * PI,
                euler: 0,
                genus: 1.0,
            },
        ]
    }

    #[test]
    fn all_seven_builders_validate_and_match_exact_analytic_area_volume_and_topology() {
        for c in all_primitives() {
            let report = validate(&c.shape);
            assert!(report.ok, "{}: issues {:?}", c.name, report.issues);
            assert!(report.issues.is_empty());
            assert_eq!(report.shells.len(), 1);
            assert_eq!(report.shells[0].euler, c.euler, "{} euler", c.name);
            assert_eq!(report.shells[0].genus, c.genus, "{} genus", c.name);

            let m = measure(&c.shape).unwrap();
            assert!(
                (m.area - c.area).abs() < 1e-8 * c.area.max(1.0),
                "{}: area {} != {}",
                c.name,
                m.area,
                c.area
            );
            assert!(
                (m.volume - c.volume).abs() < 1e-8 * c.volume.max(1.0),
                "{}: volume {} != {}",
                c.name,
                m.volume,
                c.volume
            );
        }
    }

    #[test]
    fn labels_roles_frames_and_determinism() {
        let s1 = build_sphere(&SphereOptions {
            radius: 2.0,
            ..Default::default()
        })
        .unwrap();
        let s2 = build_sphere(&SphereOptions {
            radius: 2.0,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(s1, s2);

        let crate_box = build_box(&BoxOptions {
            size: [1.0, 1.0, 1.0],
            label: Some("crate".into()),
            role: Some("detail".into()),
            ..Default::default()
        })
        .unwrap();
        let labels: BTreeSet<&str> = crate_box.faces.iter().map(|f| f.label.as_str()).collect();
        assert_eq!(labels.len(), 6);
        for f in &crate_box.faces {
            assert!(f.label.starts_with("crate."));
            assert_eq!(f.role, "detail");
        }
        assert_eq!(
            crate_box.faces.iter().map(|f| f.label.as_str()).collect::<Vec<_>>(),
            vec!["crate.px", "crate.nx", "crate.py", "crate.ny", "crate.pz", "crate.nz"]
        );

        let moved = build_box(&BoxOptions {
            size: [1.0, 2.0, 3.0],
            frame: Some(make_frame([5.0, 6.0, 7.0], [1.0, 2.0, 3.0], Some([0.0, 1.0, 0.0]))),
            ..Default::default()
        })
        .unwrap();
        assert!(validate(&moved).ok);
        let m = measure(&moved).unwrap();
        assert!((m.volume - 6.0).abs() < 1e-11);
        let c = m.centroid.unwrap();
        assert!((c[0] - 5.0).abs() < 1e-11);
        assert!((c[1] - 6.0).abs() < 1e-11);
        assert!((c[2] - 7.0).abs() < 1e-11);
    }

    #[test]
    fn falsifiers_on_all_primitives_trigger_expected_validation_codes() {
        for c in all_primitives() {
            // 1. Move a vertex
            let mut m = c.shape.clone();
            m.vertices[0].p[0] += 0.05;
            let codes: BTreeSet<BrepDetailCode> =
                validate(&m).issues.iter().map(|i| i.code).collect();
            assert!(
                codes.contains(&BrepDetailCode::VertexMismatch)
                    || codes.contains(&BrepDetailCode::PCurveMismatch),
                "{} vertex move",
                c.name
            );

            // 2. Flip every face -> negative volume (Orientation)
            let mut m = c.shape.clone();
            for f in &mut m.faces {
                f.reversed = !f.reversed;
            }
            let codes: BTreeSet<BrepDetailCode> =
                validate(&m).issues.iter().map(|i| i.code).collect();
            assert!(codes.contains(&BrepDetailCode::Orientation), "{} flip all", c.name);

            // 3. Distort a pcurve
            let mut m = c.shape.clone();
            match &mut m.coedges[0].pcurve {
                PCurve::Line { o, .. } => o[1] += 0.1,
                PCurve::Circle { r, .. } => *r += 0.1,
                PCurve::Nurbs(_) => {}
            }
            let codes: BTreeSet<BrepDetailCode> =
                validate(&m).issues.iter().map(|i| i.code).collect();
            assert!(
                codes.contains(&BrepDetailCode::PCurveMismatch),
                "{} distort pcurve",
                c.name
            );
        }
    }

    #[test]
    fn bad_arguments_and_profile_preconditions_return_structured_errors() {
        let cases: Vec<(&str, Result<BrepShape, BevelError>)> = vec![
            (
                "box zero size",
                build_box(&BoxOptions {
                    size: [1.0, 0.0, 1.0],
                    ..Default::default()
                }),
            ),
            (
                "box NaN size",
                build_box(&BoxOptions {
                    size: [1.0, f64::NAN, 1.0],
                    ..Default::default()
                }),
            ),
            (
                "cylinder negative radius",
                build_cylinder(&CylinderOptions {
                    radius: -1.0,
                    height: 1.0,
                    ..Default::default()
                }),
            ),
            (
                "cone zero height",
                build_cone(&ConeOptions {
                    radius: 1.0,
                    height: 0.0,
                    ..Default::default()
                }),
            ),
            (
                "sphere infinite radius",
                build_sphere(&SphereOptions {
                    radius: f64::INFINITY,
                    ..Default::default()
                }),
            ),
            (
                "torus minor >= major",
                build_torus(&TorusOptions {
                    major: 1.0,
                    minor: 1.0,
                    ..Default::default()
                }),
            ),
            (
                "extrude two points",
                build_extrude(&ExtrudeOptions {
                    profile: vec![[0.0, 0.0], [1.0, 0.0]],
                    depth: 1.0,
                    ..Default::default()
                }),
            ),
            (
                "extrude zero depth",
                build_extrude(&ExtrudeOptions {
                    profile: vec![[0.0, 0.0], [1.0, 0.0], [0.0, 1.0]],
                    depth: 0.0,
                    ..Default::default()
                }),
            ),
            (
                "revolve empty profile",
                build_revolve(&RevolveOptions {
                    profile: vec![],
                    ..Default::default()
                }),
            ),
            (
                "tol below floor",
                build_box(&BoxOptions {
                    size: [1.0, 1.0, 1.0],
                    tol: Some(1e-12),
                    ..Default::default()
                }),
            ),
            (
                "maxTol below tol",
                build_box(&BoxOptions {
                    size: [1.0, 1.0, 1.0],
                    tol: Some(1e-3),
                    max_tol: Some(1e-4),
                    ..Default::default()
                }),
            ),
            (
                "origin too far",
                build_box(&BoxOptions {
                    size: [1.0, 1.0, 1.0],
                    frame: Some(Frame {
                        o: [1e10, 0.0, 0.0],
                        x: [1.0, 0.0, 0.0],
                        y: [0.0, 1.0, 0.0],
                        z: [0.0, 0.0, 1.0],
                    }),
                    ..Default::default()
                }),
            ),
            (
                "size below tolerance",
                build_box(&BoxOptions {
                    size: [1e-6, 1.0, 1.0],
                    ..Default::default()
                }),
            ),
            (
                "left-handed frame",
                build_box(&BoxOptions {
                    size: [1.0, 1.0, 1.0],
                    frame: Some(Frame {
                        o: [0.0, 0.0, 0.0],
                        x: [1.0, 0.0, 0.0],
                        y: [0.0, 1.0, 0.0],
                        z: [0.0, 0.0, -1.0],
                    }),
                    ..Default::default()
                }),
            ),
        ];
        for (name, r) in cases {
            let err = r.expect_err(name);
            assert_eq!(err.code, "model-invalid-argument", "{name}");
            assert!(
                err.detail_json.contains("\"brep\":\"brep-bad-argument\""),
                "{name}: {}",
                err.detail_json
            );
        }

        // Extrude clockwise outline normalizes cleanly
        let cw = build_extrude(&ExtrudeOptions {
            profile: vec![[0.0, 0.0], [0.0, 1.0], [1.0, 1.0], [1.0, 0.0]],
            depth: 1.0,
            ..Default::default()
        })
        .unwrap();
        assert!(validate(&cw).ok);

        // Extrude bowtie -> self-intersecting-outline
        let bowtie = build_extrude(&ExtrudeOptions {
            profile: vec![[0.0, 0.0], [3.0, 2.0], [3.0, 0.0], [0.0, 3.0]],
            depth: 1.0,
            ..Default::default()
        })
        .unwrap_err();
        assert!(bowtie.detail_json.contains("\"reason\":\"self-intersecting-outline\""));

        // Extrude hole outside outline & nested holes
        let outline = vec![[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]];
        let sq = |x: f64, y: f64, s: f64| vec![[x, y], [x + s, y], [x + s, y + s], [x, y + s]];
        let out_hole = build_extrude(&ExtrudeOptions {
            profile: outline.clone(),
            holes: vec![sq(20.0, 2.0, 2.0)],
            depth: 1.0,
            ..Default::default()
        })
        .unwrap_err();
        assert!(out_hole.detail_json.contains("\"reason\":\"hole-outside-outline\""));

        let nested_hole = build_extrude(&ExtrudeOptions {
            profile: outline,
            holes: vec![sq(2.0, 2.0, 6.0), sq(3.0, 3.0, 2.0)],
            depth: 1.0,
            ..Default::default()
        })
        .unwrap_err();
        assert!(nested_hole.detail_json.contains("\"reason\":\"hole-inside-hole\""));

        // Revolve touching axis mid-way -> profile-touches-axis
        let touch = build_revolve(&RevolveOptions {
            profile: vec![[0.0, 0.0], [1.0, 1.0], [0.0, 2.0], [1.0, 3.0], [0.0, 4.0]],
            ..Default::default()
        })
        .unwrap_err();
        assert!(touch.detail_json.contains("\"reason\":\"profile-touches-axis\""));

        // Revolve clockwise rejected
        let rev_cw = build_revolve(&RevolveOptions {
            profile: vec![[0.0, 0.0], [0.0, 2.0], [1.0, 2.0], [1.0, 0.0]],
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(rev_cw.code, "model-invalid-argument");
    }
}
