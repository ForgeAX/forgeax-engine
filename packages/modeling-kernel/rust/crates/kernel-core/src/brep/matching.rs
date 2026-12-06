//! Minimum-cost perfect matching on a general graph (Edmonds' blossom method, primal-dual, `O(n^3)`),
//! matching `@forgeax/engine-modeling`'s `src/brep/matching.ts`.
//!
//! Blossom-Quad pairs triangles across a dual graph that is not bipartite, so odd cycles must be
//! contracted into blossoms. Costs are quantized to integers (`2^-20` resolution) so every dual value
//! stays exact (computed in `i128` with zero floating-point drift or overflow).

use std::collections::BTreeMap;

/// Undirected weighted edge for [`min_cost_perfect_matching`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MatchEdge {
    pub a: usize,
    pub b: usize,
    pub cost: f64,
}

/// Structured failure reason for [`min_cost_perfect_matching`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchingFailure {
    NoPerfectMatching,
    BadEdge,
}

impl MatchingFailure {
    /// Exact kebab-case string matching `MatchingResult.reason` in `src/brep/matching.ts`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NoPerfectMatching => "no-perfect-matching",
            Self::BadEdge => "bad-edge",
        }
    }
}

/// Successful minimum-cost perfect matching: `mate[v]` is the partner of vertex `v`,
/// and `total` is the sum of original edge costs across all matched pairs.
#[derive(Debug, Clone, PartialEq)]
pub struct Matching {
    pub mate: Vec<usize>,
    pub total: f64,
}

pub type MatchingResult = Result<Matching, MatchingFailure>;

/// Cost resolution: `2^-20` of the cost unit.
const COST_SCALE: f64 = 1_048_576.0;
/// Bound on `|quantized cost|`, matching `COST_LIMIT = 2^40` in `src/brep/matching.ts`.
const COST_LIMIT: i64 = 1_099_511_627_776;

/// Exact IEEE-754 equivalent of JavaScript `Math.round` (round half toward `+infinity`).
#[inline]
fn js_round(x: f64) -> f64 {
    if x >= 0.0 {
        x.round()
    } else if x.fract() == -0.5 {
        x.ceil()
    } else {
        x.round()
    }
}

struct BestEdge {
    a: usize,
    b: usize,
    cost: f64,
    q: i64,
}

/// Minimum-cost perfect matching on `0..n`.
///
/// Parallel edges keep the cheapest one; self loops, out-of-range vertices, non-finite or
/// oversized costs fail closed with [`MatchingFailure::BadEdge`]. `mate[v]` is the partner of `v`.
pub fn min_cost_perfect_matching(n: usize, edges: &[MatchEdge]) -> MatchingResult {
    if n % 2 != 0 {
        return Err(MatchingFailure::NoPerfectMatching);
    }
    if n == 0 {
        return Ok(Matching {
            mate: Vec::new(),
            total: 0.0,
        });
    }

    // Preserve deterministic insertion order (matching JS Map) while deduplicating parallel edges.
    let mut best_index: BTreeMap<(usize, usize), usize> = BTreeMap::new();
    let mut best_edges: Vec<BestEdge> = Vec::new();
    let mut max_q: i128 = 0;

    for &e in edges {
        if e.a == e.b || e.a >= n || e.b >= n || !e.cost.is_finite() {
            return Err(MatchingFailure::BadEdge);
        }
        let q_f = js_round(e.cost * COST_SCALE);
        if !q_f.is_finite() || q_f.abs() > COST_LIMIT as f64 {
            return Err(MatchingFailure::BadEdge);
        }
        let q = q_f as i64;
        let (lo, hi) = if e.a < e.b { (e.a, e.b) } else { (e.b, e.a) };
        if let Some(&idx) = best_index.get(&(lo, hi)) {
            if q < best_edges[idx].q {
                best_edges[idx] = BestEdge {
                    a: lo,
                    b: hi,
                    cost: e.cost,
                    q,
                };
            }
        } else {
            let idx = best_edges.len();
            best_index.insert((lo, hi), idx);
            best_edges.push(BestEdge {
                a: lo,
                b: hi,
                cost: e.cost,
                q,
            });
        }
        let abs_q = (q as i128).abs();
        if abs_q > max_q {
            max_q = abs_q;
        }
    }

    // Every perfect matching outweighs every imperfect one, so maximum weight means maximum cardinality.
    let big: i128 = ((n / 2 + 1) as i128) * (2 * max_q + 1);
    let mut solver = MaxWeightMatching::new(n);
    for e in &best_edges {
        solver.add_edge(e.a, e.b, big - (e.q as i128));
    }

    let raw_mate = solver.solve();
    let mut mate = Vec::with_capacity(n);
    let mut total = 0.0;
    for (v, &partner) in raw_mate.iter().enumerate() {
        let Some(u) = partner else {
            return Err(MatchingFailure::NoPerfectMatching);
        };
        mate.push(u);
        if u > v {
            let idx = best_index[&(v, u)];
            total += best_edges[idx].cost;
        }
    }

    Ok(Matching { mate, total })
}

/// Python-style index: negative positions wrap from the end.
#[inline]
fn at(arr: &[usize], i: isize) -> usize {
    let len = arr.len() as isize;
    arr[i.rem_euclid(len) as usize]
}

/// Maximum-weight matching, a direct port of the primal-dual formulation in Van Rantwijk's
/// `mwmatching` (public domain algorithm). Vertices are `0..n`; blossoms are `n..2*n`.
/// Endpoint `p = 2*k` or `2*k + 1` belongs to edge `k`; `endpoint[p]` is the vertex at that end.
struct MaxWeightMatching {
    nv: usize,
    ei: Vec<usize>,
    ej: Vec<usize>,
    ew: Vec<i128>,
    endpoint: Vec<usize>,
    neighbend: Vec<Vec<usize>>,
    mate: Vec<Option<usize>>,
    label: Vec<i8>,
    labelend: Vec<Option<usize>>,
    inblossom: Vec<usize>,
    blossomparent: Vec<Option<usize>>,
    blossomchilds: Vec<Option<Vec<usize>>>,
    blossombase: Vec<Option<usize>>,
    blossomendps: Vec<Option<Vec<usize>>>,
    bestedge: Vec<Option<usize>>,
    blossombestedges: Vec<Option<Vec<usize>>>,
    unusedblossoms: Vec<usize>,
    dualvar: Vec<i128>,
    allowedge: Vec<bool>,
    queue: Vec<usize>,
    maxweight: i128,
}

impl MaxWeightMatching {
    fn new(n: usize) -> Self {
        let mut blossombase = Vec::with_capacity(2 * n);
        for i in 0..n {
            blossombase.push(Some(i));
        }
        blossombase.resize(2 * n, None);

        let mut unusedblossoms = Vec::with_capacity(n);
        for b in (n..(2 * n)).rev() {
            unusedblossoms.push(b);
        }

        Self {
            nv: n,
            ei: Vec::new(),
            ej: Vec::new(),
            ew: Vec::new(),
            endpoint: Vec::new(),
            neighbend: vec![Vec::new(); n],
            mate: vec![None; n],
            label: vec![0; 2 * n],
            labelend: vec![None; 2 * n],
            inblossom: (0..n).collect(),
            blossomparent: vec![None; 2 * n],
            blossomchilds: vec![None; 2 * n],
            blossombase,
            blossomendps: vec![None; 2 * n],
            bestedge: vec![None; 2 * n],
            blossombestedges: vec![None; 2 * n],
            unusedblossoms,
            dualvar: vec![0; 2 * n],
            allowedge: Vec::new(),
            queue: Vec::new(),
            maxweight: 0,
        }
    }

    fn add_edge(&mut self, i: usize, j: usize, w: i128) {
        let k = self.ei.len();
        self.ei.push(i);
        self.ej.push(j);
        self.ew.push(w);
        self.endpoint.push(i);
        self.endpoint.push(j);
        self.neighbend[i].push(2 * k + 1);
        self.neighbend[j].push(2 * k);
        if w > self.maxweight {
            self.maxweight = w;
        }
    }

    /// Partner vertex of each vertex, or `None` when unmatched.
    fn solve(&mut self) -> Vec<Option<usize>> {
        let n = self.nv;
        if n == 0 {
            return Vec::new();
        }
        for v in 0..n {
            self.dualvar[v] = self.maxweight;
        }
        let num_edges = self.ei.len();
        self.allowedge = vec![false; num_edges];

        for _stage in 0..n {
            self.label.fill(0);
            self.bestedge.fill(None);
            for b in n..(2 * n) {
                self.blossombestedges[b] = None;
            }
            self.allowedge.fill(false);
            self.queue.clear();

            for v in 0..n {
                if self.mate[v].is_none() && self.label[self.inblossom[v]] == 0 {
                    self.assign_label(v, 1, None);
                }
            }

            let mut augmented = false;
            loop {
                while !self.queue.is_empty() && !augmented {
                    let v = self.queue.pop().expect("queue non-empty");
                    let deg = self.neighbend[v].len();
                    for idx in 0..deg {
                        let p = self.neighbend[v][idx];
                        let k = p >> 1;
                        let w = self.endpoint[p];
                        if self.inblossom[v] == self.inblossom[w] {
                            continue;
                        }
                        let mut kslack: i128 = 0;
                        if !self.allowedge[k] {
                            kslack = self.slack(k);
                            if kslack <= 0 {
                                self.allowedge[k] = true;
                            }
                        }
                        if self.allowedge[k] {
                            let lw = self.label[self.inblossom[w]];
                            if lw == 0 {
                                self.assign_label(w, 2, Some(p ^ 1));
                            } else if lw == 1 {
                                let base = self.scan_blossom(v, w);
                                if let Some(base_v) = base {
                                    self.add_blossom(base_v, k);
                                } else {
                                    self.augment_matching(k);
                                    augmented = true;
                                    break;
                                }
                            } else if self.label[w] == 0 {
                                self.label[w] = 2;
                                self.labelend[w] = Some(p ^ 1);
                            }
                        } else if self.label[self.inblossom[w]] == 1 {
                            let b = self.inblossom[v];
                            if self.bestedge[b].is_none_or(|be| kslack < self.slack(be)) {
                                self.bestedge[b] = Some(k);
                            }
                        } else if self.label[w] == 0
                            && self.bestedge[w].is_none_or(|be| kslack < self.slack(be))
                        {
                            self.bestedge[w] = Some(k);
                        }
                    }
                }
                if augmented {
                    break;
                }

                // Dual update: pick the smallest of the vertex, edge, and blossom bounds.
                let mut deltatype: u8 = 1;
                let mut delta: i128 = i128::MAX;
                for v in 0..n {
                    if self.dualvar[v] < delta {
                        delta = self.dualvar[v];
                    }
                }
                let mut deltaedge: Option<usize> = None;
                let mut deltablossom: Option<usize> = None;

                for v in 0..n {
                    if self.label[self.inblossom[v]] == 0 {
                        if let Some(be) = self.bestedge[v] {
                            let d = self.slack(be);
                            if d < delta {
                                delta = d;
                                deltatype = 2;
                                deltaedge = Some(be);
                            }
                        }
                    }
                }
                for b in 0..(2 * n) {
                    if self.blossomparent[b].is_none()
                        && self.blossombase[b].is_some()
                        && self.label[b] == 1
                    {
                        if let Some(be) = self.bestedge[b] {
                            let s = self.slack(be);
                            debug_assert_eq!(s & 1, 0, "blossom-to-blossom slack must be even");
                            let d = s / 2;
                            if d < delta {
                                delta = d;
                                deltatype = 3;
                                deltaedge = Some(be);
                            }
                        }
                    }
                }
                for b in n..(2 * n) {
                    if self.blossombase[b].is_some()
                        && self.blossomparent[b].is_none()
                        && self.label[b] == 2
                        && self.dualvar[b] < delta
                    {
                        delta = self.dualvar[b];
                        deltatype = 4;
                        deltablossom = Some(b);
                    }
                }

                for v in 0..n {
                    let lb = self.label[self.inblossom[v]];
                    if lb == 1 {
                        self.dualvar[v] -= delta;
                    } else if lb == 2 {
                        self.dualvar[v] += delta;
                    }
                }
                for b in n..(2 * n) {
                    if self.blossombase[b].is_some() && self.blossomparent[b].is_none() {
                        if self.label[b] == 1 {
                            self.dualvar[b] += delta;
                        } else if self.label[b] == 2 {
                            self.dualvar[b] -= delta;
                        }
                    }
                }

                if deltatype == 1 {
                    break;
                } else if deltatype == 2 {
                    let de = deltaedge.expect("deltatype 2 has deltaedge");
                    self.allowedge[de] = true;
                    let mut i = self.ei[de];
                    let j = self.ej[de];
                    if self.label[self.inblossom[i]] == 0 {
                        i = j;
                    }
                    self.queue.push(i);
                } else if deltatype == 3 {
                    let de = deltaedge.expect("deltatype 3 has deltaedge");
                    self.allowedge[de] = true;
                    self.queue.push(self.ei[de]);
                } else if deltatype == 4 {
                    let db = deltablossom.expect("deltatype 4 has deltablossom");
                    self.expand_blossom(db, false);
                }
            }

            if !augmented {
                break;
            }
            for b in n..(2 * n) {
                if self.blossomparent[b].is_none()
                    && self.blossombase[b].is_some()
                    && self.label[b] == 1
                    && self.dualvar[b] == 0
                {
                    self.expand_blossom(b, true);
                }
            }
        }

        self.mate
            .iter()
            .map(|&p| p.map(|ep| self.endpoint[ep]))
            .collect()
    }

    #[inline]
    fn slack(&self, k: usize) -> i128 {
        self.dualvar[self.ei[k]] + self.dualvar[self.ej[k]] - 2 * self.ew[k]
    }

    fn collect_leaves(&self, b: usize, out: &mut Vec<usize>) {
        if b < self.nv {
            out.push(b);
        } else if let Some(childs) = &self.blossomchilds[b] {
            for &c in childs {
                self.collect_leaves(c, out);
            }
        }
    }

    fn leaves(&self, b: usize) -> Vec<usize> {
        let mut out = Vec::new();
        self.collect_leaves(b, &mut out);
        out
    }

    fn assign_label(&mut self, w: usize, t: i8, p: Option<usize>) {
        let b = self.inblossom[w];
        self.label[w] = t;
        self.label[b] = t;
        self.labelend[w] = p;
        self.labelend[b] = p;
        self.bestedge[w] = None;
        self.bestedge[b] = None;
        if t == 1 {
            let lvs = self.leaves(b);
            self.queue.extend(lvs);
        } else {
            let base = self.blossombase[b].expect("T-blossom has base");
            let mp = self.mate[base].expect("T-blossom base is matched");
            self.assign_label(self.endpoint[mp], 1, Some(mp ^ 1));
        }
    }

    fn scan_blossom(&mut self, v0: usize, w0: usize) -> Option<usize> {
        let mut v = Some(v0);
        let mut w = Some(w0);
        let mut path: Vec<usize> = Vec::new();
        let mut base: Option<usize> = None;

        while let Some(vv) = v {
            let mut b = self.inblossom[vv];
            if (self.label[b] & 4) != 0 {
                base = self.blossombase[b];
                break;
            }
            path.push(b);
            self.label[b] = 5;
            if let Some(le) = self.labelend[b] {
                let next_v = self.endpoint[le];
                b = self.inblossom[next_v];
                let le2 = self.labelend[b].expect("T-blossom has labelend");
                v = Some(self.endpoint[le2]);
            } else {
                v = None;
            }
            if w.is_some() {
                std::mem::swap(&mut v, &mut w);
            }
        }
        for b in path {
            self.label[b] = 1;
        }
        base
    }

    fn add_blossom(&mut self, base: usize, k: usize) {
        let mut v = self.ei[k];
        let mut w = self.ej[k];
        let bb = self.inblossom[base];
        let mut bv = self.inblossom[v];
        let mut bw = self.inblossom[w];
        let b = self
            .unusedblossoms
            .pop()
            .expect("unused blossom available");
        self.blossombase[b] = Some(base);
        self.blossomparent[b] = None;
        self.blossomparent[bb] = Some(b);

        let mut path: Vec<usize> = Vec::new();
        let mut endps: Vec<usize> = Vec::new();
        while bv != bb {
            self.blossomparent[bv] = Some(b);
            path.push(bv);
            let le = self.labelend[bv].expect("blossom child has labelend");
            endps.push(le);
            v = self.endpoint[le];
            bv = self.inblossom[v];
        }
        path.push(bb);
        path.reverse();
        endps.reverse();
        endps.push(2 * k);
        while bw != bb {
            self.blossomparent[bw] = Some(b);
            path.push(bw);
            let le = self.labelend[bw].expect("blossom child has labelend");
            endps.push(le ^ 1);
            w = self.endpoint[le];
            bw = self.inblossom[w];
        }

        let num_children = path.len();
        self.blossomchilds[b] = Some(path);
        self.blossomendps[b] = Some(endps);
        self.label[b] = 1;
        self.labelend[b] = self.labelend[bb];
        self.dualvar[b] = 0;

        let lvs = self.leaves(b);
        for u in lvs {
            if self.label[self.inblossom[u]] == 2 {
                self.queue.push(u);
            }
            self.inblossom[u] = b;
        }

        let mut bestedgeto: Vec<Option<usize>> = vec![None; 2 * self.nv];
        for idx in 0..num_children {
            let sub = self.blossomchilds[b].as_ref().expect("blossom childs")[idx];
            let cached = self.blossombestedges[sub].take();
            if let Some(list) = cached {
                for kk in list {
                    let mut j = self.ej[kk];
                    if self.inblossom[j] == b {
                        j = self.ei[kk];
                    }
                    let bj = self.inblossom[j];
                    if bj != b
                        && self.label[bj] == 1
                        && bestedgeto[bj].is_none_or(|be| self.slack(kk) < self.slack(be))
                    {
                        bestedgeto[bj] = Some(kk);
                    }
                }
            } else {
                let sub_leaves = self.leaves(sub);
                for u in sub_leaves {
                    let deg = self.neighbend[u].len();
                    for ni in 0..deg {
                        let kk = self.neighbend[u][ni] >> 1;
                        let mut j = self.ej[kk];
                        if self.inblossom[j] == b {
                            j = self.ei[kk];
                        }
                        let bj = self.inblossom[j];
                        if bj != b
                            && self.label[bj] == 1
                            && bestedgeto[bj].is_none_or(|be| self.slack(kk) < self.slack(be))
                        {
                            bestedgeto[bj] = Some(kk);
                        }
                    }
                }
            }
            self.bestedge[sub] = None;
        }

        let list: Vec<usize> = bestedgeto.into_iter().flatten().collect();
        self.bestedge[b] = None;
        for &kk in &list {
            if self.bestedge[b].is_none_or(|be| self.slack(kk) < self.slack(be)) {
                self.bestedge[b] = Some(kk);
            }
        }
        self.blossombestedges[b] = Some(list);
    }

    fn expand_blossom(&mut self, b: usize, endstage: bool) {
        let childs = self.blossomchilds[b]
            .take()
            .expect("expanding non-trivial blossom");
        let endps = self.blossomendps[b]
            .take()
            .expect("expanding non-trivial blossom");

        for &s in &childs {
            self.blossomparent[s] = None;
            if s < self.nv {
                self.inblossom[s] = s;
            } else if endstage && self.dualvar[s] == 0 {
                self.expand_blossom(s, endstage);
            } else {
                let lvs = self.leaves(s);
                for u in lvs {
                    self.inblossom[u] = s;
                }
            }
        }

        if !endstage && self.label[b] == 2 {
            let le_b = self.labelend[b].expect("T-blossom has labelend");
            let entry = self.inblossom[self.endpoint[le_b ^ 1]];
            let l = childs.len();
            let mut j = childs
                .iter()
                .position(|&c| c == entry)
                .expect("entry child in blossom") as isize;
            let (jstep, endptrick): (isize, usize) = if (j & 1) != 0 {
                j -= l as isize;
                (1, 0)
            } else {
                (-1, 1)
            };
            let mut p = le_b;
            while j != 0 {
                self.label[self.endpoint[p ^ 1]] = 0;
                let ep_idx = at(&endps, j - (endptrick as isize));
                self.label[self.endpoint[ep_idx ^ endptrick ^ 1]] = 0;
                self.assign_label(self.endpoint[p ^ 1], 2, Some(p));
                self.allowedge[ep_idx >> 1] = true;
                j += jstep;
                p = at(&endps, j - (endptrick as isize)) ^ endptrick;
                self.allowedge[p >> 1] = true;
                j += jstep;
            }
            let mut bv = at(&childs, j);
            let far = self.endpoint[p ^ 1];
            self.label[far] = 2;
            self.label[bv] = 2;
            self.labelend[far] = Some(p);
            self.labelend[bv] = Some(p);
            self.bestedge[bv] = None;
            j += jstep;
            while at(&childs, j) != entry {
                bv = at(&childs, j);
                if self.label[bv] == 1 {
                    j += jstep;
                    continue;
                }
                let mut found: Option<usize> = None;
                for u in self.leaves(bv) {
                    if self.label[u] != 0 {
                        found = Some(u);
                        break;
                    }
                }
                if let Some(v) = found {
                    self.label[v] = 0;
                    let base_bv = self.blossombase[bv].expect("sub-blossom has base");
                    let mate_ep = self.mate[base_bv].expect("sub-blossom base matched");
                    self.label[self.endpoint[mate_ep]] = 0;
                    let le_v = self.labelend[v];
                    self.assign_label(v, 2, le_v);
                }
                j += jstep;
            }
        }

        self.label[b] = -1;
        self.labelend[b] = None;
        self.blossombase[b] = None;
        self.blossombestedges[b] = None;
        self.bestedge[b] = None;
        self.unusedblossoms.push(b);
    }

    fn augment_blossom(&mut self, b: usize, v: usize) {
        let mut childs = self.blossomchilds[b]
            .take()
            .expect("augmenting non-trivial blossom");
        let mut endps = self.blossomendps[b]
            .take()
            .expect("augmenting non-trivial blossom");

        let mut t = v;
        while self.blossomparent[t] != Some(b) {
            t = self.blossomparent[t].expect("vertex belongs to blossom");
        }
        if t >= self.nv {
            self.augment_blossom(t, v);
        }
        let i = childs
            .iter()
            .position(|&c| c == t)
            .expect("child in blossom");
        let mut j = i as isize;
        let l = childs.len();
        let (jstep, endptrick): (isize, usize) = if (i & 1) != 0 {
            j -= l as isize;
            (1, 0)
        } else {
            (-1, 1)
        };
        while j != 0 {
            j += jstep;
            t = at(&childs, j);
            let p = at(&endps, j - (endptrick as isize)) ^ endptrick;
            if t >= self.nv {
                self.augment_blossom(t, self.endpoint[p]);
            }
            j += jstep;
            t = at(&childs, j);
            if t >= self.nv {
                self.augment_blossom(t, self.endpoint[p ^ 1]);
            }
            self.mate[self.endpoint[p]] = Some(p ^ 1);
            self.mate[self.endpoint[p ^ 1]] = Some(p);
        }

        childs.rotate_left(i);
        endps.rotate_left(i);
        let new_base = self.blossombase[childs[0]];
        self.blossomchilds[b] = Some(childs);
        self.blossomendps[b] = Some(endps);
        self.blossombase[b] = new_base;
    }

    fn augment_matching(&mut self, k: usize) {
        let v = self.ei[k];
        let w = self.ej[k];
        for (s0, p0) in [(v, 2 * k + 1), (w, 2 * k)] {
            let mut s = s0;
            let mut p = p0;
            loop {
                let bs = self.inblossom[s];
                if bs >= self.nv {
                    self.augment_blossom(bs, s);
                }
                self.mate[s] = Some(p);
                let Some(le_bs) = self.labelend[bs] else {
                    break;
                };
                let t = self.endpoint[le_bs];
                let bt = self.inblossom[t];
                let le_bt = self.labelend[bt].expect("T-blossom has labelend");
                s = self.endpoint[le_bt];
                let j = self.endpoint[le_bt ^ 1];
                if bt >= self.nv {
                    self.augment_blossom(bt, j);
                }
                self.mate[j] = Some(le_bt);
                p = le_bt ^ 1;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Brute-force minimum perfect matching cost oracle (for small `n <= 10`).
    fn brute_min(n: usize, edges: &[MatchEdge]) -> Option<f64> {
        let mut cost: BTreeMap<(usize, usize), f64> = BTreeMap::new();
        for &e in edges {
            let k = if e.a < e.b { (e.a, e.b) } else { (e.b, e.a) };
            cost.entry(k)
                .and_modify(|prev| {
                    if e.cost < *prev {
                        *prev = e.cost;
                    }
                })
                .or_insert(e.cost);
        }
        fn rec(n: usize, free: u32, cost: &BTreeMap<(usize, usize), f64>) -> Option<f64> {
            if free == 0 {
                return Some(0.0);
            }
            let v = free.trailing_zeros() as usize;
            let mut best: Option<f64> = None;
            for u in (v + 1)..n {
                if (free & (1 << u)) == 0 {
                    continue;
                }
                let Some(&c) = cost.get(&(v, u)) else {
                    continue;
                };
                let Some(rest) = rec(n, free & !(1 << v) & !(1 << u), cost) else {
                    continue;
                };
                let total = c + rest;
                if best.is_none_or(|b| total < b) {
                    best = Some(total);
                }
            }
            best
        }
        rec(n, (1u32 << n) - 1, &cost)
    }

    fn verify_matching(n: usize, edges: &[MatchEdge], m: &Matching) {
        assert_eq!(m.mate.len(), n);
        let mut best_edge: BTreeMap<(usize, usize), f64> = BTreeMap::new();
        for &e in edges {
            let k = if e.a < e.b { (e.a, e.b) } else { (e.b, e.a) };
            best_edge
                .entry(k)
                .and_modify(|prev| {
                    if e.cost < *prev {
                        *prev = e.cost;
                    }
                })
                .or_insert(e.cost);
        }
        let mut sum = 0.0;
        for v in 0..n {
            let u = m.mate[v];
            assert!(u < n && u != v);
            assert_eq!(m.mate[u], v);
            if u > v {
                sum += *best_edge.get(&(v, u)).expect("matched edge exists");
            }
        }
        assert!((sum - m.total).abs() < 1e-12);
    }

    #[test]
    fn empty_small_and_failure_cases() {
        let empty = min_cost_perfect_matching(0, &[]).expect("n=0 succeeds");
        assert!(empty.mate.is_empty());
        assert_eq!(empty.total, 0.0);

        let odd = min_cost_perfect_matching(3, &[MatchEdge { a: 0, b: 1, cost: 1.0 }]);
        assert_eq!(odd, Err(MatchingFailure::NoPerfectMatching));
        assert_eq!(MatchingFailure::NoPerfectMatching.as_str(), "no-perfect-matching");

        let disc = min_cost_perfect_matching(4, &[MatchEdge { a: 0, b: 1, cost: 1.0 }]);
        assert_eq!(disc, Err(MatchingFailure::NoPerfectMatching));

        assert_eq!(
            min_cost_perfect_matching(2, &[MatchEdge { a: 0, b: 0, cost: 1.0 }]),
            Err(MatchingFailure::BadEdge)
        );
        assert_eq!(
            min_cost_perfect_matching(2, &[MatchEdge { a: 0, b: 5, cost: 1.0 }]),
            Err(MatchingFailure::BadEdge)
        );
        assert_eq!(
            min_cost_perfect_matching(2, &[MatchEdge { a: 0, b: 1, cost: f64::NAN }]),
            Err(MatchingFailure::BadEdge)
        );
        assert_eq!(
            min_cost_perfect_matching(2, &[MatchEdge { a: 0, b: 1, cost: f64::INFINITY }]),
            Err(MatchingFailure::BadEdge)
        );
        assert_eq!(
            min_cost_perfect_matching(2, &[MatchEdge { a: 0, b: 1, cost: 1e12 }]),
            Err(MatchingFailure::BadEdge)
        );
        assert_eq!(MatchingFailure::BadEdge.as_str(), "bad-edge");
    }

    #[test]
    fn greedy_trap_parallel_edges_and_negative_costs() {
        let edges = [
            MatchEdge { a: 1, b: 2, cost: 1.0 },
            MatchEdge { a: 0, b: 1, cost: 10.0 },
            MatchEdge { a: 2, b: 3, cost: 10.0 },
            MatchEdge { a: 0, b: 3, cost: 100.0 },
            // Parallel edge cheaper than 100, still suboptimal overall
            MatchEdge { a: 0, b: 3, cost: 50.0 },
        ];
        let got = min_cost_perfect_matching(4, &edges).expect("matching exists");
        verify_matching(4, &edges, &got);
        assert!((got.total - 20.0).abs() < 1e-12);
        assert_eq!(got.mate, vec![1, 0, 3, 2]);

        // Negative costs
        let neg = [
            MatchEdge { a: 0, b: 1, cost: -5.5 },
            MatchEdge { a: 2, b: 3, cost: -2.25 },
            MatchEdge { a: 0, b: 2, cost: -1.0 },
            MatchEdge { a: 1, b: 3, cost: -1.0 },
        ];
        let got_neg = min_cost_perfect_matching(4, &neg).expect("neg matching");
        verify_matching(4, &neg, &got_neg);
        assert!((got_neg.total - (-7.75)).abs() < 1e-12);
    }

    #[test]
    fn odd_cycle_blossoms_and_nested_blossoms() {
        // 6-vertex graph with a 5-cycle (0-1-2-3-4-0) + leaf 5 attached to 2:
        // forces odd-cycle blossom contraction during alternating search.
        let g6 = [
            MatchEdge { a: 0, b: 1, cost: 1.0 },
            MatchEdge { a: 1, b: 2, cost: 1.0 },
            MatchEdge { a: 2, b: 3, cost: 1.0 },
            MatchEdge { a: 3, b: 4, cost: 1.0 },
            MatchEdge { a: 4, b: 0, cost: 1.0 },
            MatchEdge { a: 2, b: 5, cost: 1.0 },
        ];
        let r6 = min_cost_perfect_matching(6, &g6).expect("6-vertex blossom");
        verify_matching(6, &g6, &r6);
        assert!((r6.total - 3.0).abs() < 1e-12);

        // 10-vertex graph with nested triangles inside a 5-cycle structure (forces nested blossoms
        // and T-blossom expansion) verified against brute-force oracle.
        let g10 = [
            MatchEdge { a: 0, b: 1, cost: 1.0 },
            MatchEdge { a: 1, b: 2, cost: 1.0 },
            MatchEdge { a: 2, b: 0, cost: 1.0 },
            MatchEdge { a: 2, b: 3, cost: 2.0 },
            MatchEdge { a: 3, b: 4, cost: 1.0 },
            MatchEdge { a: 4, b: 5, cost: 1.0 },
            MatchEdge { a: 5, b: 3, cost: 1.0 },
            MatchEdge { a: 5, b: 6, cost: 2.0 },
            MatchEdge { a: 6, b: 7, cost: 1.0 },
            MatchEdge { a: 7, b: 8, cost: 1.0 },
            MatchEdge { a: 8, b: 6, cost: 1.0 },
            MatchEdge { a: 8, b: 0, cost: 2.0 },
            MatchEdge { a: 1, b: 9, cost: 3.0 },
            MatchEdge { a: 4, b: 9, cost: 0.5 },
            MatchEdge { a: 7, b: 9, cost: 4.0 },
            MatchEdge { a: 0, b: 5, cost: 6.0 },
            MatchEdge { a: 3, b: 8, cost: 5.0 },
        ];
        let oracle = brute_min(10, &g10).expect("g10 has perfect matching");
        let r10 = min_cost_perfect_matching(10, &g10).expect("nested blossom matching");
        verify_matching(10, &g10, &r10);
        assert!((r10.total - oracle).abs() < 1e-9);
    }

    #[test]
    fn matches_brute_force_oracle_on_300_random_general_graphs() {
        let mut s: u32 = 3;
        let mut next = || -> f64 {
            s = s.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (s as f64) / 4_294_967_296.0
        };

        let mut checked = 0usize;
        for _trial in 0..300 {
            let n = 2 * (1 + (next() * 4.0).floor() as usize); // 2, 4, 6, 8
            let mut edges = Vec::new();
            for a in 0..n {
                for b in (a + 1)..n {
                    if next() < 0.7 {
                        let cost = (next() * 100.0).round() / 10.0;
                        edges.push(MatchEdge { a, b, cost });
                    }
                }
            }
            let oracle = brute_min(n, &edges);
            let got = min_cost_perfect_matching(n, &edges);
            match oracle {
                None => assert_eq!(got, Err(MatchingFailure::NoPerfectMatching)),
                Some(expected) => {
                    let m = got.expect("matching exists");
                    verify_matching(n, &edges, &m);
                    assert!(
                        (m.total - expected).abs() < 1e-9,
                        "mismatch: got={} expected={}",
                        m.total,
                        expected
                    );
                    checked += 1;
                }
            }
        }
        assert!(checked > 150);
    }
}
