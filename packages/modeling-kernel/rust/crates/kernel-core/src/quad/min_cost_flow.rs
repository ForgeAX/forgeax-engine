//! Min-cost flow with integer capacities and nonnegative integer costs.
//!
//! Primal-dual successive shortest paths: Dijkstra on reduced costs updates potentials,
//! then Dinic-style blocking flows saturate every zero-reduced-cost augmenting path before
//! the next Dijkstra round (Ahuja, Magnanti, Orlin, Network Flows, ch. 9).
//! Deterministic: arcs are visited in input order and heap ties prefer the lower node id.

use crate::ops::bevel_full::BevelError;

use super::trimesh::quad_err;

/// Largest capacity, cost, or supply magnitude accepted (`2^30`).
pub const FLOW_VALUE_LIMIT: i32 = 1 << 30;

const INF: i64 = i64::MAX / 4;

#[derive(Debug, Clone, Copy)]
pub struct FlowProblem<'a> {
    pub node_count: usize,
    /// Arc `k` runs from `from[k]` to `to[k]`.
    pub from: &'a [i32],
    pub to: &'a [i32],
    pub capacity: &'a [i32],
    pub cost: &'a [i32],
    /// Positive = supplies flow, negative = demands flow.
    pub supply: &'a [i32],
}

#[derive(Debug, Clone, Copy)]
pub struct FlowOptions {
    /// Cap on Dijkstra rounds plus blocking-flow phases (default `10_000_000`).
    pub max_phases: usize,
}

impl Default for FlowOptions {
    fn default() -> Self {
        Self {
            max_phases: 10_000_000,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlowSolution {
    /// True when every supply was shipped and every demand met (supplies must sum to zero).
    pub feasible: bool,
    /// Flow on each input arc.
    pub flow: Vec<i32>,
    /// Sum of `cost * flow` over the input arcs.
    pub cost: i64,
    pub shipped: i64,
    /// Total positive supply.
    pub required: i64,
    pub dijkstra_rounds: usize,
}

/// Numeric min-heap matching `DistanceQueue` in `distance-queue.ts`.
/// Equal keys visit the lower node id first.
struct DistanceQueue {
    keys: Vec<i64>,
    ids: Vec<usize>,
}

impl DistanceQueue {
    fn new() -> Self {
        Self {
            keys: Vec::new(),
            ids: Vec::new(),
        }
    }

    #[inline]
    fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    #[inline]
    fn minimum(&self) -> i64 {
        self.keys[0]
    }

    #[inline]
    fn clear(&mut self) {
        self.keys.clear();
        self.ids.clear();
    }

    #[inline]
    fn precedes(a: i64, a_id: usize, b: i64, b_id: usize) -> bool {
        a < b || (a == b && a_id < b_id)
    }

    fn push(&mut self, key: i64, id: usize) {
        let mut i = self.keys.len();
        self.keys.push(key);
        self.ids.push(id);
        while i > 0 {
            let parent = (i - 1) >> 1;
            let pk = self.keys[parent];
            let pid = self.ids[parent];
            if !Self::precedes(key, id, pk, pid) {
                break;
            }
            self.keys[i] = pk;
            self.ids[i] = pid;
            i = parent;
        }
        self.keys[i] = key;
        self.ids[i] = id;
    }

    fn pop(&mut self) -> usize {
        let first = self.ids[0];
        let key = self.keys.pop().unwrap();
        let id = self.ids.pop().unwrap();
        if self.keys.is_empty() {
            return first;
        }
        let len = self.keys.len();
        let mut i = 0;
        loop {
            let left = 2 * i + 1;
            if left >= len {
                break;
            }
            let right = left + 1;
            let child = if right < len
                && Self::precedes(self.keys[right], self.ids[right], self.keys[left], self.ids[left])
            {
                right
            } else {
                left
            };
            let ck = self.keys[child];
            let cid = self.ids[child];
            if !Self::precedes(ck, cid, key, id) {
                break;
            }
            self.keys[i] = ck;
            self.ids[i] = cid;
            i = child;
        }
        self.keys[i] = key;
        self.ids[i] = id;
        first
    }
}

fn bad(detail_json: String) -> BevelError {
    quad_err(
        "model-invalid-argument",
        "a well-formed flow problem",
        detail_json,
    )
}

fn validate(p: &FlowProblem<'_>) -> Result<(), BevelError> {
    let n = p.node_count;
    if n > FLOW_VALUE_LIMIT as usize {
        return Err(bad(format!("{{\"reason\":\"flow-node-count\",\"n\":{n}}}")));
    }
    let m = p.from.len();
    if p.to.len() != m || p.capacity.len() != m || p.cost.len() != m {
        return Err(bad("{\"reason\":\"flow-arc-arrays-differ\"}".to_string()));
    }
    if p.supply.len() != n {
        return Err(bad(format!(
            "{{\"reason\":\"flow-supply-length\",\"n\":{n},\"got\":{}}}",
            p.supply.len()
        )));
    }
    for k in 0..m {
        let a = p.from[k];
        let b = p.to[k];
        if a < 0 || b < 0 || a as usize >= n || b as usize >= n {
            return Err(bad(format!(
                "{{\"reason\":\"flow-arc-endpoint\",\"arc\":{k}}}"
            )));
        }
        let c = p.capacity[k];
        if !(0..=FLOW_VALUE_LIMIT).contains(&c) {
            return Err(bad(format!(
                "{{\"reason\":\"flow-arc-capacity\",\"arc\":{k}}}"
            )));
        }
        let w = p.cost[k];
        if !(0..=FLOW_VALUE_LIMIT).contains(&w) {
            return Err(bad(format!(
                "{{\"reason\":\"flow-arc-cost\",\"arc\":{k}}}"
            )));
        }
    }
    for v in 0..n {
        let s = p.supply[v];
        if !(-FLOW_VALUE_LIMIT..=FLOW_VALUE_LIMIT).contains(&s) {
            return Err(bad(format!(
                "{{\"reason\":\"flow-supply-value\",\"node\":{v}}}"
            )));
        }
    }
    Ok(())
}

/// Ships every positive supply to the demands at minimum cost.
/// An infeasible instance is a normal outcome (`feasible: false`, maximum flow of minimum cost).
pub fn min_cost_flow(
    problem: &FlowProblem<'_>,
    options: &FlowOptions,
) -> Result<FlowSolution, BevelError> {
    validate(problem)?;
    let n0 = problem.node_count;
    let m0 = problem.from.len();
    let source = n0;
    let sink = n0 + 1;
    let n = n0 + 2;

    let mut supply_arcs = 0usize;
    let mut required: i64 = 0;
    let mut demand: i64 = 0;
    for &s in problem.supply {
        if s != 0 {
            supply_arcs += 1;
        }
        if s > 0 {
            required += s as i64;
        } else {
            demand -= s as i64;
        }
    }
    let m = m0 + supply_arcs;
    // Arc 2k is forward and 2k+1 its reverse; arcs 0..m0-1 are the caller's.
    let mut tail = vec![0usize; 2 * m];
    let mut head = vec![0usize; 2 * m];
    let mut cap = vec![0i32; 2 * m];
    let mut cost = vec![0i64; 2 * m];
    for k in 0..m0 {
        let a = problem.from[k] as usize;
        let b = problem.to[k] as usize;
        let w = problem.cost[k] as i64;
        tail[2 * k] = a;
        head[2 * k] = b;
        cap[2 * k] = problem.capacity[k];
        cost[2 * k] = w;
        tail[2 * k + 1] = b;
        head[2 * k + 1] = a;
        cost[2 * k + 1] = -w;
    }
    let mut next = m0;
    for (v, &s) in problem.supply.iter().enumerate() {
        if s == 0 {
            continue;
        }
        let (a, b) = if s > 0 { (source, v) } else { (v, sink) };
        tail[2 * next] = a;
        head[2 * next] = b;
        cap[2 * next] = s.abs();
        tail[2 * next + 1] = b;
        head[2 * next + 1] = a;
        next += 1;
    }

    let mut adj_start = vec![0usize; n + 1];
    for &t in &tail {
        adj_start[t + 1] += 1;
    }
    for v in 0..n {
        adj_start[v + 1] += adj_start[v];
    }
    let mut adj = vec![0usize; 2 * m];
    let mut fill = adj_start[..n].to_vec();
    for (a, &t) in tail.iter().enumerate() {
        adj[fill[t]] = a;
        fill[t] += 1;
    }

    let mut pot = vec![0i64; n];
    let mut dist = vec![0i64; n];
    let mut level = vec![-1i32; n];
    let mut cursor = vec![0usize; n];
    let mut queue = vec![0usize; n];
    let mut stack_arc = vec![0usize; n];
    let mut heap = DistanceQueue::new();
    let max_phases = options.max_phases;
    let mut phases = 0usize;
    let mut rounds = 0usize;
    let mut shipped: i64 = 0;

    while shipped < required {
        phases += 1;
        if phases > max_phases {
            return Err(quad_err(
                "model-work-budget",
                "a flow solve within maxPhases",
                format!("{{\"reason\":\"flow-phase-budget\",\"maxPhases\":{max_phases}}}"),
            ));
        }
        dist.fill(INF);
        dist[source] = 0;
        heap.clear();
        heap.push(0, source);
        while !heap.is_empty() {
            let d_top = heap.minimum();
            let u = heap.pop();
            if d_top > dist[u] {
                continue;
            }
            for i in adj_start[u]..adj_start[u + 1] {
                let a = adj[i];
                if cap[a] <= 0 {
                    continue;
                }
                let v = head[a];
                let nd = d_top + (cost[a] + pot[tail[a]] - pot[v]);
                if nd < dist[v] {
                    dist[v] = nd;
                    heap.push(nd, v);
                }
            }
        }
        let d_sink = dist[sink];
        if d_sink == INF {
            break;
        }
        rounds += 1;
        for v in 0..n {
            pot[v] += dist[v].min(d_sink);
        }

        // Blocking flows over admissible (zero reduced cost) residual arcs, level by level.
        loop {
            phases += 1;
            if phases > max_phases {
                return Err(quad_err(
                    "model-work-budget",
                    "a flow solve within maxPhases",
                    format!("{{\"reason\":\"flow-phase-budget\",\"maxPhases\":{max_phases}}}"),
                ));
            }
            level.fill(-1);
            level[source] = 0;
            let mut qh = 0usize;
            let mut qt = 0usize;
            queue[qt] = source;
            qt += 1;
            while qh < qt {
                let u = queue[qh];
                qh += 1;
                let next_level = level[u] + 1;
                for i in adj_start[u]..adj_start[u + 1] {
                    let a = adj[i];
                    let v = head[a];
                    if cap[a] > 0 && level[v] < 0 && (cost[a] + pot[tail[a]] - pot[v]) == 0 {
                        level[v] = next_level;
                        queue[qt] = v;
                        qt += 1;
                    }
                }
            }
            if level[sink] < 0 {
                break;
            }
            cursor.copy_from_slice(&adj_start[..n]);
            let mut depth = 0usize;
            let mut node = source;
            loop {
                if node == sink {
                    let mut push = required - shipped;
                    for &a in &stack_arc[..depth] {
                        push = push.min(cap[a] as i64);
                    }
                    let push_i32 = push as i32;
                    for &a in &stack_arc[..depth] {
                        cap[a] -= push_i32;
                        cap[a ^ 1] += push_i32;
                    }
                    shipped += push;
                    let mut cut = 0usize;
                    while cut < depth && cap[stack_arc[cut]] > 0 {
                        cut += 1;
                    }
                    depth = cut;
                    node = if depth == 0 {
                        source
                    } else {
                        head[stack_arc[depth - 1]]
                    };
                    if shipped >= required {
                        break;
                    }
                    continue;
                }
                let mut advanced = false;
                let end = adj_start[node + 1];
                let want_level = level[node] + 1;
                while cursor[node] < end {
                    let a = adj[cursor[node]];
                    let v = head[a];
                    if cap[a] > 0
                        && level[v] == want_level
                        && (cost[a] + pot[tail[a]] - pot[v]) == 0
                    {
                        stack_arc[depth] = a;
                        depth += 1;
                        node = v;
                        advanced = true;
                        break;
                    }
                    cursor[node] += 1;
                }
                if advanced {
                    continue;
                }
                if depth == 0 {
                    break;
                }
                level[node] = -1;
                depth -= 1;
                node = tail[stack_arc[depth]];
                cursor[node] += 1;
            }
            if shipped >= required {
                break;
            }
        }
    }

    let mut flow = vec![0i32; m0];
    let mut total: i64 = 0;
    for k in 0..m0 {
        let f = cap[2 * k + 1];
        flow[k] = f;
        total += (f as i64) * (problem.cost[k] as i64);
    }
    Ok(FlowSolution {
        feasible: shipped == required && shipped == demand,
        flow,
        cost: total,
        shipped,
        required,
        dijkstra_rounds: rounds,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Lcg(u32);
    impl Lcg {
        fn next_f64(&mut self) -> f64 {
            self.0 = self.0.wrapping_mul(1664525).wrapping_add(1013904223);
            (self.0 as f64) / 4294967296.0
        }
        fn next_usize(&mut self, bound: usize) -> usize {
            (self.next_f64() * (bound as f64)).floor() as usize
        }
    }

    fn brute(p: &FlowProblem<'_>) -> (bool, i64) {
        fn rec(
            p: &FlowProblem<'_>,
            k: usize,
            cost: i64,
            balance: &mut [i64],
            best: &mut i64,
        ) {
            if cost >= *best {
                return;
            }
            if k == p.from.len() {
                if balance.iter().all(|&b| b == 0) {
                    *best = cost;
                }
                return;
            }
            let cap = p.capacity[k] as i64;
            let a = p.from[k] as usize;
            let b = p.to[k] as usize;
            let w = p.cost[k] as i64;
            for f in 0..=cap {
                balance[a] -= f;
                balance[b] += f;
                rec(p, k + 1, cost + f * w, balance, best);
                balance[a] += f;
                balance[b] -= f;
            }
        }
        let mut balance: Vec<i64> = p.supply.iter().map(|&s| s as i64).collect();
        let mut best = i64::MAX;
        rec(p, 0, 0, &mut balance, &mut best);
        (best != i64::MAX, best)
    }

    #[test]
    fn matches_exhaustive_search_on_random_networks() {
        let mut rng = Lcg(12345);
        let mut feasible_cases = 0;
        let mut infeasible_cases = 0;
        for c in 0..1000 {
            let n = 2 + rng.next_usize(5);
            let m = 1 + rng.next_usize(8);
            let mut from = Vec::with_capacity(m);
            let mut to = Vec::with_capacity(m);
            let mut capacity = Vec::with_capacity(m);
            let mut cost = Vec::with_capacity(m);
            for _ in 0..m {
                from.push(rng.next_usize(n) as i32);
                to.push(rng.next_usize(n) as i32);
                capacity.push(rng.next_usize(4) as i32);
                cost.push(rng.next_usize(6) as i32);
            }
            let mut supply = vec![0i32; n];
            let units = rng.next_usize(4);
            for _ in 0..units {
                let up = rng.next_usize(n);
                supply[up] += 1;
                let down = rng.next_usize(n);
                supply[down] -= 1;
            }
            let prob = FlowProblem {
                node_count: n,
                from: &from,
                to: &to,
                capacity: &capacity,
                cost: &cost,
                supply: &supply,
            };
            let sol = min_cost_flow(&prob, &FlowOptions::default()).unwrap();
            let (want_feas, want_cost) = brute(&prob);
            assert_eq!(sol.feasible, want_feas, "case {c}");
            if want_feas {
                feasible_cases += 1;
                assert_eq!(sol.cost, want_cost, "case {c}");
                let mut bal: Vec<i64> = supply.iter().map(|&s| s as i64).collect();
                let mut check_cost = 0i64;
                for k in 0..m {
                    let f = sol.flow[k];
                    assert!(f >= 0 && f <= capacity[k]);
                    bal[from[k] as usize] -= f as i64;
                    bal[to[k] as usize] += f as i64;
                    check_cost += (f as i64) * (cost[k] as i64);
                }
                assert!(bal.iter().all(|&b| b == 0));
                assert_eq!(check_cost, want_cost);
            } else {
                infeasible_cases += 1;
            }
        }
        assert!(feasible_cases > 200);
        assert!(infeasible_cases > 30);
    }

    #[test]
    fn cheap_route_spills_to_expensive_and_budget_fails_closed() {
        let from = [0, 0, 1];
        let to = [2, 1, 2];
        let capacity = [2, 5, 5];
        let cost = [1, 2, 2];
        let supply = [3, 0, -3];
        let p = FlowProblem {
            node_count: 3,
            from: &from,
            to: &to,
            capacity: &capacity,
            cost: &cost,
            supply: &supply,
        };
        let sol = min_cost_flow(&p, &FlowOptions::default()).unwrap();
        assert!(sol.feasible);
        assert_eq!(sol.flow, vec![2, 1, 1]);
        assert_eq!(sol.cost, 6);

        let err = min_cost_flow(&p, &FlowOptions { max_phases: 1 }).unwrap_err();
        assert_eq!(err.code, "model-work-budget");
        assert!(err.detail_json.contains("\"flow-phase-budget\""));
    }

    #[test]
    fn rejects_malformed_inputs_with_reasons() {
        let check = |p: FlowProblem<'_>, want: &str| {
            let err = min_cost_flow(&p, &FlowOptions::default()).unwrap_err();
            assert_eq!(err.code, "model-invalid-argument");
            assert!(err.detail_json.contains(want), "got {}", err.detail_json);
        };
        check(
            FlowProblem {
                node_count: 2,
                from: &[0],
                to: &[1],
                capacity: &[1],
                cost: &[-1],
                supply: &[0, 0],
            },
            "\"flow-arc-cost\"",
        );
        check(
            FlowProblem {
                node_count: 2,
                from: &[0],
                to: &[1],
                capacity: &[-2],
                cost: &[1],
                supply: &[0, 0],
            },
            "\"flow-arc-capacity\"",
        );
        check(
            FlowProblem {
                node_count: 2,
                from: &[0],
                to: &[7],
                capacity: &[1],
                cost: &[1],
                supply: &[0, 0],
            },
            "\"flow-arc-endpoint\"",
        );
        check(
            FlowProblem {
                node_count: 2,
                from: &[0],
                to: &[1],
                capacity: &[1],
                cost: &[1],
                supply: &[0],
            },
            "\"flow-supply-length\"",
        );
    }

    #[test]
    fn solves_large_chain_deterministically() {
        let n = 20_000usize;
        let from: Vec<i32> = (0..(n - 1) as i32).collect();
        let to: Vec<i32> = (1..n as i32).collect();
        let capacity = vec![50i32; n - 1];
        let cost = vec![1i32; n - 1];
        let mut supply = vec![0i32; n];
        supply[0] = 50;
        supply[n - 1] = -50;
        let p = FlowProblem {
            node_count: n,
            from: &from,
            to: &to,
            capacity: &capacity,
            cost: &cost,
            supply: &supply,
        };
        let a = min_cost_flow(&p, &FlowOptions::default()).unwrap();
        let b = min_cost_flow(&p, &FlowOptions::default()).unwrap();
        assert!(a.feasible);
        assert_eq!(a.cost, 50 * ((n - 1) as i64));
        assert_eq!(a.flow, b.flow);
    }
}
