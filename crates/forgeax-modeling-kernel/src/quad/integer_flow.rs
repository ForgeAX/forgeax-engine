//! QuadriFlow integer consistency (Huang et al. 2018, Sections 3.1-3.2):
//! edge offsets are adjusted by minimum-L1 flow until every triangle's oriented
//! integer offset sum is zero.

use std::collections::{BTreeMap, HashMap};

use crate::ops::bevel_full::BevelError;

use super::field::{match_extrinsic, match_position, FieldSite, PositionField};
use super::min_cost_flow::{min_cost_flow, FlowOptions, FlowProblem, FLOW_VALUE_LIMIT};
use super::trimesh::{quad_err, tri_topology};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IntegerEdgeOffset {
    pub vertices: [u32; 2],
    pub offset: [i32; 2],
}

#[derive(Debug, Clone, Copy, Default)]
pub struct IntegerFlowOptions {
    /// Skip the flow adjustment (falsifier test).
    pub flow_disabled: bool,
    /// Maximum absolute corrected edge offset. Default `max(8, largest input offset)`.
    pub max_capacity: Option<i32>,
    /// Maximum phases for the underlying min-cost flow.
    pub max_phases: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IntegerFlowReport {
    pub faces: usize,
    pub edges: usize,
    pub boundary_edges: usize,
    pub initial_singularities: usize,
    pub final_singularities: usize,
    pub initial_charge_l1: i64,
    pub final_charge_l1: i64,
    pub changed_edges: usize,
    pub change_l1: i64,
    pub capacity: i32,
    pub flow_disabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntegerFlowResult {
    pub offsets: Vec<IntegerEdgeOffset>,
    pub report: IntegerFlowReport,
}

#[derive(Debug, Clone, Copy)]
struct Incidence {
    face: usize,
    /// Face-equation coordinate (`0` or `1`) for each of this edge's two offset coordinates.
    equation: [usize; 2],
    coefficient: [i32; 2],
}

struct Edge {
    lo: usize,
    hi: usize,
    faces: [i32; 2],
    incidence: [Option<Incidence>; 2],
    initial: [i32; 2],
}

struct EdgeTable {
    edges: Vec<Edge>,
    face_edges: Vec<usize>,
    face_incidence: Vec<Option<Incidence>>,
    face_count: usize,
    boundary_edges: usize,
}

#[derive(Debug, Clone, Copy)]
struct VarEnd {
    node: usize,
    sign: i32,
}

#[derive(Debug, Clone, Copy)]
struct Variable {
    edge: usize,
    coordinate: usize,
    first: VarEnd,
    second: Option<VarEnd>,
}

#[derive(Debug, Clone, Copy)]
struct FlowArc {
    edge: usize,
    coordinate: usize,
    sign: i32,
    forward: usize,
    reverse: usize,
}

fn failure(code: &'static str, expected: &str, reason: &str, extra_fields: &str) -> BevelError {
    let detail_json = if extra_fields.is_empty() {
        format!("{{\"reason\":\"integer-flow-{reason}\"}}")
    } else {
        format!("{{\"reason\":\"integer-flow-{reason}\",{extra_fields}}}")
    };
    quad_err(code, expected, detail_json)
}

fn incidence_map(turn: i32, direction: i32) -> ([usize; 2], [i32; 2]) {
    match turn.rem_euclid(4) {
        0 => ([0, 1], [direction, direction]),
        1 => ([1, 0], [direction, -direction]),
        2 => ([0, 1], [-direction, -direction]),
        _ => ([1, 0], [-direction, direction]),
    }
}

#[inline]
fn is_exact_i32(v: f64) -> bool {
    v.is_finite() && v.fract() == 0.0 && v >= (i32::MIN as f64) && v <= (i32::MAX as f64)
}

fn build_edge_table(field: &PositionField) -> Result<EdgeTable, BevelError> {
    let mesh = &field.orientation.mesh;
    let topology = tri_topology(mesh)?;
    let vertex_count = topology.vertex_count;
    let face_count = topology.face_count;
    if field.orientation.site != FieldSite::Vertex
        || field.origin.len() != 3 * vertex_count
        || field.orientation.normal.len() != 3 * vertex_count
        || field.orientation.direction.len() != 3 * vertex_count
        || field.vertex_source.len() != vertex_count
    {
        return Err(failure(
            "model-invalid-argument",
            "a vertex-site position field matching its mesh",
            "field-array-shape",
            "",
        ));
    }
    if !(field.scale > 0.0) || !field.scale.is_finite() {
        return Err(failure(
            "model-invalid-argument",
            "a positive finite position-field scale",
            "field-scale",
            "",
        ));
    }
    for values in [
        &field.origin,
        &field.orientation.normal,
        &field.orientation.direction,
    ] {
        for (i, &v) in values.iter().enumerate() {
            if !v.is_finite() {
                return Err(failure(
                    "model-invalid-argument",
                    "finite position-field vectors",
                    "non-finite-field-value",
                    &format!("\"component\":{i}"),
                ));
            }
        }
    }

    let mut edges: Vec<Edge> = Vec::new();
    let mut by_key: HashMap<(usize, usize), usize> = HashMap::new();
    let mut face_edges = vec![0usize; 3 * face_count];
    let mut face_incidence: Vec<Option<Incidence>> = vec![None; 3 * face_count];
    let tri = &mesh.triangles;

    for f in 0..face_count {
        let anchor = tri[3 * f] as usize;
        let mut face_turn = [0i32; 3];
        for k in 0..3 {
            let v = tri[3 * f + k] as usize;
            let matched = match_extrinsic(&field.orientation, anchor, v);
            face_turn[k] = ((matched.a as i32) - (matched.b as i32) + 4) % 4;
        }
        for k in 0..3 {
            let a = tri[3 * f + k] as usize;
            let b = tri[3 * f + ((k + 1) % 3)] as usize;
            let lo = a.min(b);
            let hi = a.max(b);
            let id = match by_key.get(&(lo, hi)) {
                Some(&existing) => existing,
                None => {
                    if edges.len() >= FLOW_VALUE_LIMIT as usize {
                        return Err(failure(
                            "model-work-budget",
                            "an edge table within the integer-flow range",
                            "edge-count-limit",
                            "",
                        ));
                    }
                    let offset = match_position(field, lo, hi).offset;
                    if !is_exact_i32(offset[0]) || !is_exact_i32(offset[1]) {
                        return Err(failure(
                            "model-partial",
                            "integral position-field edge offsets",
                            "non-integral-offset",
                            &format!("\"edge\":\"{lo}:{hi}\""),
                        ));
                    }
                    let new_id = edges.len();
                    edges.push(Edge {
                        lo,
                        hi,
                        faces: [f as i32, -1],
                        incidence: [None, None],
                        initial: [offset[0] as i32, offset[1] as i32],
                    });
                    by_key.insert((lo, hi), new_id);
                    new_id
                }
            };
            let edge = &mut edges[id];
            let side = if edge.faces[0] == f as i32 { 0 } else { 1 };
            if side == 1 {
                if edge.faces[1] != -1 {
                    return Err(failure(
                        "model-precondition",
                        "at most two incident triangles per edge",
                        "non-manifold-edge",
                        &format!("\"edge\":\"{lo}:{hi}\""),
                    ));
                }
                edge.faces[1] = f as i32;
            }
            let lo_corner = if a == lo { k } else { (k + 1) % 3 };
            let (equation, coefficient) =
                incidence_map(face_turn[lo_corner], if a == lo { 1 } else { -1 });
            let incidence = Incidence {
                face: f,
                equation,
                coefficient,
            };
            edge.incidence[side] = Some(incidence);
            face_edges[3 * f + k] = id;
            face_incidence[3 * f + k] = Some(incidence);
        }
    }
    for edge in &edges {
        if edge.faces[1] != -1 && (edge.incidence[0].is_none() || edge.incidence[1].is_none()) {
            return Err(failure(
                "model-internal",
                "both equation incidences on every interior edge",
                "missing-incidence",
                &format!("\"edge\":\"{}:{}\"", edge.lo, edge.hi),
            ));
        }
    }
    let boundary_edges = edges.iter().filter(|e| e.faces[1] == -1).count();
    Ok(EdgeTable {
        edges,
        face_edges,
        face_incidence,
        face_count,
        boundary_edges,
    })
}

fn equation_charges(table: &EdgeTable, offsets: &[i32]) -> Vec<i64> {
    let mut charge = vec![0i64; 2 * table.face_count];
    for (i, inc_opt) in table.face_incidence.iter().enumerate() {
        let Some(incidence) = inc_opt else {
            continue;
        };
        let edge = table.face_edges[i];
        for c in 0..2 {
            let row = 2 * incidence.face + incidence.equation[c];
            charge[row] += (incidence.coefficient[c] as i64) * (offsets[2 * edge + c] as i64);
        }
    }
    charge
}

fn find(parent: &mut [usize], mut value: usize) -> usize {
    let mut root = value;
    while parent[root] != root {
        root = parent[root];
    }
    while parent[value] != value {
        let next = parent[value];
        parent[value] = root;
        value = next;
    }
    root
}

fn join(parent: &mut [usize], a: usize, b: usize) {
    let ra = find(parent, a);
    let rb = find(parent, b);
    if ra != rb {
        parent[ra.max(rb)] = ra.min(rb);
    }
}

fn variables_of(table: &EdgeTable) -> Vec<Variable> {
    let mut variables = Vec::with_capacity(2 * table.edges.len());
    for (e, edge) in table.edges.iter().enumerate() {
        let Some(first) = edge.incidence[0] else {
            continue;
        };
        let second = edge.incidence[1];
        for c in 0..2 {
            variables.push(Variable {
                edge: e,
                coordinate: c,
                first: VarEnd {
                    node: 2 * first.face + first.equation[c],
                    sign: first.coefficient[c],
                },
                second: second.map(|s| VarEnd {
                    node: 2 * s.face + s.equation[c],
                    sign: s.coefficient[c],
                }),
            });
        }
    }
    variables
}

fn solve_at_capacity(
    table: &EdgeTable,
    bound: i32,
    options: &IntegerFlowOptions,
) -> Result<Vec<i32>, BevelError> {
    let reservoir = 2 * table.face_count;
    let node_count = reservoir + 1;
    let mut adjusted = vec![0i32; 2 * table.edges.len()];
    for (e, edge) in table.edges.iter().enumerate() {
        adjusted[2 * e] = edge.initial[0];
        adjusted[2 * e + 1] = edge.initial[1];
    }
    let variables = variables_of(table);
    let mut parent: Vec<usize> = (0..node_count).collect();
    for v in &variables {
        match v.second {
            Some(sec) => join(&mut parent, v.first.node, sec.node),
            None => join(&mut parent, v.first.node, reservoir),
        }
    }

    let mut charge = equation_charges(table, &adjusted);
    let mut comp_charge: BTreeMap<usize, i64> = BTreeMap::new();
    for (n, &ch) in charge.iter().enumerate() {
        let root = find(&mut parent, n);
        *comp_charge.entry(root).or_insert(0) += ch;
    }
    let reservoir_root = find(&mut parent, reservoir);
    let mut by_root: BTreeMap<usize, Vec<Variable>> = BTreeMap::new();
    for &v in &variables {
        if let Some(sec) = v.second {
            if v.first.sign == sec.sign {
                let root = find(&mut parent, v.first.node);
                by_root.entry(root).or_default().push(v);
            }
        }
    }

    for (&root, &start) in &comp_charge {
        if root == reservoir_root || start == 0 {
            continue;
        }
        let mut remaining = start;
        if remaining.abs() % 2 != 0 {
            return Err(failure(
                "model-partial",
                "even flow-component charge for same-sign variables",
                "odd-component-charge",
                &format!("\"component\":{root},\"charge\":{remaining}"),
            ));
        }
        if let Some(list) = by_root.get(&root) {
            for &v in list {
                if remaining == 0 {
                    break;
                }
                let index = 2 * v.edge + v.coordinate;
                let current = adjusted[index] as i64;
                let coeff_sum = (v.first.sign + v.second.unwrap().sign) as i64;
                let delta = -remaining.signum() * coeff_sum.signum();
                let room = if delta > 0 {
                    (bound as i64) - current
                } else {
                    (bound as i64) + current
                };
                let steps = (remaining.abs() / coeff_sum.abs()).min(room);
                if steps < 1 {
                    continue;
                }
                adjusted[index] = (current + delta * steps) as i32;
                for inc_opt in table.edges[v.edge].incidence {
                    let Some(incidence) = inc_opt else {
                        continue;
                    };
                    let row = 2 * incidence.face + incidence.equation[v.coordinate];
                    charge[row] += (incidence.coefficient[v.coordinate] as i64) * delta * steps;
                }
                remaining += coeff_sum * delta * steps;
            }
        }
        if remaining != 0 {
            return Err(failure(
                "model-partial",
                "same-sign variables balance each flow component within capacity",
                "unbalanced-component",
                &format!("\"component\":{root},\"charge\":{remaining},\"bound\":{bound}"),
            ));
        }
    }

    let mut supply = vec![0i32; node_count];
    let mut total: i64 = 0;
    for n in 0..reservoir {
        let ch = charge[n];
        if ch.abs() > FLOW_VALUE_LIMIT as i64 {
            return Err(quad_err(
                "model-invalid-argument",
                "a well-formed flow problem",
                format!("{{\"reason\":\"flow-supply-value\",\"node\":{n}}}"),
            ));
        }
        supply[n] = ch as i32;
        total += ch;
    }
    if total.abs() > FLOW_VALUE_LIMIT as i64 {
        return Err(quad_err(
            "model-invalid-argument",
            "a well-formed flow problem",
            format!("{{\"reason\":\"flow-supply-value\",\"node\":{reservoir}}}"),
        ));
    }
    supply[reservoir] = (-total) as i32;

    let mut from: Vec<i32> = Vec::with_capacity(2 * variables.len());
    let mut to: Vec<i32> = Vec::with_capacity(2 * variables.len());
    let mut capacity: Vec<i32> = Vec::with_capacity(2 * variables.len());
    let mut cost: Vec<i32> = Vec::with_capacity(2 * variables.len());
    let mut arcs: Vec<FlowArc> = Vec::with_capacity(variables.len());

    for &v in &variables {
        if let Some(sec) = v.second {
            if v.first.sign != -sec.sign {
                continue;
            }
        }
        let value = adjusted[2 * v.edge + v.coordinate];
        if value.abs() > bound {
            return Err(failure(
                "model-partial",
                "adjusted edge offsets within maxCapacity",
                "offset-outside-capacity",
                &format!("\"edge\":{},\"value\":{value},\"bound\":{bound}", v.edge),
            ));
        }
        let (a, b, sign) = match v.second {
            None => {
                if v.first.sign > 0 {
                    (v.first.node, reservoir, 1)
                } else {
                    (reservoir, v.first.node, 1)
                }
            }
            Some(sec) => {
                let (pos, neg) = if v.first.sign > 0 {
                    (v.first, sec)
                } else {
                    (sec, v.first)
                };
                (pos.node, neg.node, 1)
            }
        };
        let forward = from.len();
        from.push(a as i32);
        from.push(b as i32);
        to.push(b as i32);
        to.push(a as i32);
        let cap_fwd = (bound as i64) + (sign as i64) * (value as i64);
        let cap_rev = (bound as i64) - (sign as i64) * (value as i64);
        capacity.push(cap_fwd.min(i32::MAX as i64) as i32);
        capacity.push(cap_rev.min(i32::MAX as i64) as i32);
        cost.push(1);
        cost.push(1);
        arcs.push(FlowArc {
            edge: v.edge,
            coordinate: v.coordinate,
            sign,
            forward,
            reverse: forward + 1,
        });
    }

    let flow_opts = match options.max_phases {
        Some(mp) => FlowOptions { max_phases: mp },
        None => FlowOptions::default(),
    };
    let result = min_cost_flow(
        &FlowProblem {
            node_count,
            from: &from,
            to: &to,
            capacity: &capacity,
            cost: &cost,
            supply: &supply,
        },
        &flow_opts,
    )?;
    if !result.feasible {
        return Err(failure(
            "model-partial",
            "a feasible integer flow within maxCapacity",
            "flow-infeasible",
            &format!(
                "\"shipped\":{},\"required\":{},\"bound\":{bound}",
                result.shipped, result.required
            ),
        ));
    }
    for arc in &arcs {
        let flow = result.flow[arc.forward] - result.flow[arc.reverse];
        let index = 2 * arc.edge + arc.coordinate;
        adjusted[index] -= arc.sign * flow;
        if adjusted[index].abs() > bound {
            return Err(failure(
                "model-internal",
                "flow output within maxCapacity",
                "corrected-offset-outside-capacity",
                &format!("\"edge\":{}", arc.edge),
            ));
        }
    }
    let final_charge = equation_charges(table, &adjusted);
    for (n, &ch) in final_charge.iter().enumerate() {
        if ch != 0 {
            return Err(failure(
                "model-internal",
                "zero charge in every face equation after flow",
                "flow-left-charge",
                &format!("\"equation\":{n},\"charge\":{ch}"),
            ));
        }
    }
    Ok(adjusted)
}

fn charge_stats(table: &EdgeTable, offsets: &[i32]) -> (i64, usize) {
    let charge = equation_charges(table, offsets);
    let mut l1: i64 = 0;
    let mut singularities = 0usize;
    for f in 0..table.face_count {
        let x = charge[2 * f];
        let y = charge[2 * f + 1];
        l1 += x.abs() + y.abs();
        if x != 0 || y != 0 {
            singularities += 1;
        }
    }
    (l1, singularities)
}

fn is_retryable_capacity_error(err: &BevelError) -> bool {
    err.detail_json.contains("\"integer-flow-flow-infeasible\"")
        || err.detail_json.contains("\"integer-flow-unbalanced-component\"")
        || err.detail_json.contains("\"integer-flow-odd-component-charge\"")
}

/// Minimum-L1 offset correction; invalid or bounded-infeasible fields return a structured error.
pub fn solve_integer_offsets(
    field: &PositionField,
    options: &IntegerFlowOptions,
) -> Result<IntegerFlowResult, BevelError> {
    let table = build_edge_table(field)?;
    let mut initial = vec![0i32; 2 * table.edges.len()];
    let mut max_initial = 0i32;
    for (e, edge) in table.edges.iter().enumerate() {
        initial[2 * e] = edge.initial[0];
        initial[2 * e + 1] = edge.initial[1];
        max_initial = max_initial
            .max(edge.initial[0].abs())
            .max(edge.initial[1].abs());
    }
    let (initial_l1, initial_singularities) = charge_stats(&table, &initial);
    let max_capacity = options.max_capacity.unwrap_or_else(|| 8.max(max_initial));
    if max_capacity < 2.max(max_initial) || max_capacity > FLOW_VALUE_LIMIT {
        return Err(failure(
            "model-invalid-argument",
            "maxCapacity >= 2 and >= every initial offset",
            "capacity-range",
            &format!("\"maxCapacity\":{max_capacity},\"maxInitial\":{max_initial}"),
        ));
    }
    let mut output = initial;
    let mut capacity = 2.max(max_initial);
    if !options.flow_disabled {
        let mut solved = false;
        while capacity <= max_capacity {
            match solve_at_capacity(&table, capacity, options) {
                Ok(sol) => {
                    output = sol;
                    solved = true;
                    break;
                }
                Err(err) if is_retryable_capacity_error(&err) => {
                    capacity += 1;
                }
                Err(err) => return Err(err),
            }
        }
        if !solved {
            return Err(failure(
                "model-partial",
                "integer consistency within maxCapacity",
                "capacity-limit",
                &format!("\"maxCapacity\":{max_capacity}"),
            ));
        }
    }
    let (final_l1, final_singularities) = charge_stats(&table, &output);
    if !options.flow_disabled && final_l1 != 0 {
        return Err(failure(
            "model-internal",
            "all triangle charges vanish after flow",
            "flow-left-charge",
            &format!("\"finalChargeL1\":{final_l1}"),
        ));
    }
    let mut offsets = Vec::with_capacity(table.edges.len());
    let mut changed_edges = 0usize;
    let mut change_l1: i64 = 0;
    for (e, edge) in table.edges.iter().enumerate() {
        let x = output[2 * e];
        let y = output[2 * e + 1];
        if x != edge.initial[0] || y != edge.initial[1] {
            changed_edges += 1;
        }
        change_l1 += ((x - edge.initial[0]).abs() + (y - edge.initial[1]).abs()) as i64;
        offsets.push(IntegerEdgeOffset {
            vertices: [edge.lo as u32, edge.hi as u32],
            offset: [x, y],
        });
    }
    Ok(IntegerFlowResult {
        offsets,
        report: IntegerFlowReport {
            faces: table.face_count,
            edges: table.edges.len(),
            boundary_edges: table.boundary_edges,
            initial_singularities,
            final_singularities,
            initial_charge_l1: initial_l1,
            final_charge_l1: final_l1,
            changed_edges,
            change_l1,
            capacity,
            flow_disabled: options.flow_disabled,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dmath::{cos, sin};
    use crate::quad::field::CrossField;
    use crate::quad::trimesh::{js_round, TriMesh};

    fn uv_sphere(stacks: usize, slices: usize) -> TriMesh {
        let mut positions = Vec::new();
        let mut triangles = Vec::new();
        // North pole (0)
        positions.extend_from_slice(&[0.0, 0.0, 1.0]);
        for i in 1..stacks {
            let phi = std::f64::consts::PI * (i as f64) / (stacks as f64);
            let sp = sin(phi);
            let cp = cos(phi);
            for j in 0..slices {
                let theta = 2.0 * std::f64::consts::PI * (j as f64) / (slices as f64);
                positions.extend_from_slice(&[sp * cos(theta), sp * sin(theta), cp]);
            }
        }
        // South pole
        let south = (positions.len() / 3) as u32;
        positions.extend_from_slice(&[0.0, 0.0, -1.0]);

        for j in 0..slices {
            let a = (1 + j) as u32;
            let b = (1 + (j + 1) % slices) as u32;
            triangles.extend_from_slice(&[0, a, b]);
        }
        for i in 0..(stacks - 2) {
            let r0 = 1 + i * slices;
            let r1 = 1 + (i + 1) * slices;
            for j in 0..slices {
                let jn = (j + 1) % slices;
                let a = (r0 + j) as u32;
                let b = (r1 + j) as u32;
                let c = (r1 + jn) as u32;
                let d = (r0 + jn) as u32;
                triangles.extend_from_slice(&[a, b, c, a, c, d]);
            }
        }
        let last_ring = 1 + (stacks - 2) * slices;
        for j in 0..slices {
            let a = (last_ring + j) as u32;
            let b = (last_ring + (j + 1) % slices) as u32;
            triangles.extend_from_slice(&[a, south, b]);
        }
        TriMesh {
            positions,
            triangles,
        }
    }

    fn uv_torus(major: f64, minor: f64, nu: usize, nv: usize) -> TriMesh {
        let mut positions = Vec::with_capacity(3 * nu * nv);
        for i in 0..nu {
            let u = 2.0 * std::f64::consts::PI * (i as f64) / (nu as f64);
            let cu = cos(u);
            let su = sin(u);
            for j in 0..nv {
                let v = 2.0 * std::f64::consts::PI * (j as f64) / (nv as f64);
                let r = major + minor * cos(v);
                positions.extend_from_slice(&[r * cu, r * su, minor * sin(v)]);
            }
        }
        let mut triangles = Vec::with_capacity(6 * nu * nv);
        for i in 0..nu {
            let i1 = (i + 1) % nu;
            for j in 0..nv {
                let j1 = (j + 1) % nv;
                let a = (i * nv + j) as u32;
                let b = (i1 * nv + j) as u32;
                let c = (i1 * nv + j1) as u32;
                let d = (i * nv + j1) as u32;
                triangles.extend_from_slice(&[a, b, c, a, c, d]);
            }
        }
        TriMesh {
            positions,
            triangles,
        }
    }

    fn aligned_position_field(mesh: TriMesh, scale: f64, perturb: f64) -> PositionField {
        let vc = mesh.positions.len() / 3;
        let mut normal = vec![0.0; 3 * vc];
        let mut direction = vec![0.0; 3 * vc];
        let mut origin = vec![0.0; 3 * vc];
        for v in 0..vc {
            normal[3 * v + 2] = 1.0;
            direction[3 * v] = 1.0;
            for axis in 0..3 {
                let coord = mesh.positions[3 * v + axis];
                let ripple = perturb * sin(1.7 * (v as f64) + (axis as f64));
                origin[3 * v + axis] = js_round(coord / scale) * scale + ripple;
            }
        }
        PositionField {
            orientation: CrossField {
                site: FieldSite::Vertex,
                mesh,
                normal,
                direction,
                fixed: vec![0u8; vc],
                singularities: vec![],
            },
            scale,
            origin,
            vertex_source: (0..vc as u32).collect(),
        }
    }

    #[test]
    fn sphere_and_torus_converge_to_zero_charge() {
        for mesh in [uv_sphere(10, 16), uv_torus(1.0, 0.3, 16, 12)] {
            let pf = aligned_position_field(mesh, 0.1, 0.0);
            let res = solve_integer_offsets(
                &pf,
                &IntegerFlowOptions {
                    flow_disabled: false,
                    max_capacity: Some(64),
                    max_phases: None,
                },
            )
            .unwrap();
            assert_eq!(res.offsets.len(), res.report.edges);
            assert_eq!(res.report.final_charge_l1, 0);
            assert_eq!(res.report.final_singularities, 0);
            assert_eq!(res.report.boundary_edges, 0);
        }
    }

    #[test]
    fn flow_disabled_falsifier_preserves_nonzero_charge() {
        let pf = aligned_position_field(uv_sphere(10, 16), 0.1, 0.037);
        let raw = solve_integer_offsets(
            &pf,
            &IntegerFlowOptions {
                flow_disabled: true,
                max_capacity: None,
                max_phases: None,
            },
        )
        .unwrap();
        let fixed = solve_integer_offsets(
            &pf,
            &IntegerFlowOptions {
                flow_disabled: false,
                max_capacity: Some(64),
                max_phases: None,
            },
        )
        .unwrap();
        assert!(raw.report.initial_charge_l1 > 0);
        assert_eq!(raw.report.final_charge_l1, raw.report.initial_charge_l1);
        assert!(raw.report.flow_disabled);
        assert_eq!(fixed.report.final_charge_l1, 0);
        assert_eq!(fixed.report.final_singularities, 0);
        assert!(fixed.report.final_singularities < raw.report.initial_singularities);
    }

    #[test]
    fn rejects_insufficient_capacity_and_bad_field() {
        let pf = aligned_position_field(uv_torus(1.0, 0.3, 12, 8), 0.1, 0.0);
        let err = solve_integer_offsets(
            &pf,
            &IntegerFlowOptions {
                flow_disabled: false,
                max_capacity: Some(1),
                max_phases: None,
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"integer-flow-capacity-range\""));

        let mut bad_scale = pf.clone();
        bad_scale.scale = 0.0;
        let err = solve_integer_offsets(&bad_scale, &IntegerFlowOptions::default()).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"integer-flow-field-scale\""));

        let mut bad_site = pf;
        bad_site.orientation.site = FieldSite::Face;
        let err = solve_integer_offsets(&bad_site, &IntegerFlowOptions::default()).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"integer-flow-field-array-shape\""));
    }

    #[test]
    fn rotated_vertex_frames_and_open_mesh_boundary_reservoir() {
        // Open 4x4 grid with vertex representatives rotated across all 4 quarter turns
        // plus origin perturbations, exercising incidence_map turns 0..3 and reservoir arcs.
        let nx = 4usize;
        let ny = 4usize;
        let mut positions = Vec::new();
        for iy in 0..=ny {
            for ix in 0..=nx {
                positions.extend_from_slice(&[ix as f64 * 0.25, iy as f64 * 0.25, 0.0]);
            }
        }
        let mut triangles = Vec::new();
        for iy in 0..ny {
            for ix in 0..nx {
                let a = (iy * (nx + 1) + ix) as u32;
                let b = a + 1;
                let c = ((iy + 1) * (nx + 1) + ix + 1) as u32;
                let d = c - 1;
                triangles.extend_from_slice(&[a, b, c, a, c, d]);
            }
        }
        let mesh = TriMesh {
            positions,
            triangles,
        };
        let mut pf = aligned_position_field(mesh, 0.1, 0.041);
        let vc = pf.vertex_source.len();
        let dirs = [
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [-1.0, 0.0, 0.0],
            [0.0, -1.0, 0.0],
        ];
        for v in 0..vc {
            let d = dirs[v % 4];
            pf.orientation.direction[3 * v..3 * v + 3].copy_from_slice(&d);
        }
        let res = solve_integer_offsets(
            &pf,
            &IntegerFlowOptions {
                flow_disabled: false,
                max_capacity: Some(32),
                max_phases: None,
            },
        )
        .unwrap();
        assert!(res.report.boundary_edges > 0);
        assert_eq!(res.report.final_charge_l1, 0);
        assert_eq!(res.report.final_singularities, 0);
    }
}
