//! Version-bound selection snapshots, part-name aliasing, and structured diagnostics.

use std::collections::{BTreeMap, BTreeSet};

use crate::error::KernelError;
use crate::mesh::EditMesh;

use super::{eval_node_with_context, validate_node, Cardinality, Domain, SelectorNode};

/// Reserved tag prefix identifying logical assembly part membership on `EditMesh` faces.
pub const PART_TAG_PREFIX: &str = "part:";

/// Maximum number of candidate element IDs included in cardinality error diagnostics.
pub const MAX_SELECTION_CANDIDATES: usize = 16;

/// Maps logical display part names to immutable `EditMesh` tag names (e.g. `"housing_l"` -> `"part:1"`).
pub type PartAliases = BTreeMap<String, String>;

/// Build the default `part:<name>` membership tag string.
pub fn part_tag_name(name: &str) -> String {
    format!("{PART_TAG_PREFIX}{name}")
}

/// Validate a non-empty part name with no ASCII control characters.
pub fn validate_part_name(name: &str) -> Result<(), KernelError> {
    if name.trim().is_empty() || name.chars().any(|c| (c as u32) < 0x20) {
        return Err(KernelError::invalid_value(
            "part",
            "part name must be non-empty and contain no control characters",
        ));
    }
    Ok(())
}

/// Immutable version stamp captured when a selection is bound to an `EditMesh`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SelectionVersionStamp {
    pub model_id: u64,
    pub topology_stamp: u32,
    pub shape_stamp: u32,
    pub face_high_water: i32,
    pub half_high_water: i32,
    pub vertex_high_water: i32,
}

impl SelectionVersionStamp {
    pub fn capture(mesh: &EditMesh, model_id: u64) -> Self {
        Self {
            model_id,
            topology_stamp: mesh.topology_stamp,
            shape_stamp: mesh.shape_stamp,
            face_high_water: mesh.face_high_water,
            half_high_water: mesh.half_high_water,
            vertex_high_water: mesh.vertex_high_water,
        }
    }
}

/// Version- and generation-bound immutable selection result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectionBinding {
    pub version: SelectionVersionStamp,
    pub domain: Domain,
    pub ids: Vec<i32>,
    /// Generation values captured at bind time for face/vertex domains (guards slot reuse).
    pub generations: Vec<u32>,
    pub description: String,
}

/// Summary of evaluated selector state for preview counts and diagnostics.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectionReport {
    pub domain: Domain,
    pub ids: Vec<i32>,
    pub matched: usize,
    pub cardinality: Cardinality,
}

fn domain_name(domain: Domain) -> &'static str {
    match domain {
        Domain::Face => "face",
        Domain::Edge => "edge",
        Domain::Vert => "vert",
    }
}

fn domain_high_water(mesh: &EditMesh, domain: Domain) -> i32 {
    match domain {
        Domain::Face => mesh.face_high_water,
        Domain::Edge => mesh.half_high_water / 2,
        Domain::Vert => mesh.vertex_high_water,
    }
}

fn is_element_alive(mesh: &EditMesh, domain: Domain, id: i32) -> bool {
    match domain {
        Domain::Face => mesh.is_face_alive(id),
        Domain::Edge => mesh.is_edge_alive(id),
        Domain::Vert => mesh.is_vertex_alive(id),
    }
}

fn element_generation(mesh: &EditMesh, domain: Domain, id: i32) -> u32 {
    match domain {
        Domain::Face => mesh.f_gen.get(id as usize).copied().unwrap_or(0),
        Domain::Vert => mesh.v_gen.get(id as usize).copied().unwrap_or(0),
        Domain::Edge => 0,
    }
}

/// Validate a caller-supplied slice of raw element IDs against bounds and liveness.
pub fn validate_element_ids(
    mesh: &EditMesh,
    domain: Domain,
    ids: &[i32],
) -> Result<Vec<i32>, KernelError> {
    let hw = domain_high_water(mesh, domain);
    let dname = domain_name(domain);
    let mut out = Vec::with_capacity(ids.len());
    for &id in ids {
        if id < 0 || id >= hw {
            return Err(KernelError::invalid_value(
                "selection",
                format!("{dname} id {id} is out of range [0, {hw})"),
            ));
        }
        if !is_element_alive(mesh, domain, id) {
            return Err(KernelError::precondition(
                "selection",
                format!("{dname} id {id} is dead or stale"),
            ));
        }
        out.push(id);
    }
    Ok(out)
}

/// Format bounded discovery hints (available parts, tags, labels, roles, materials).
pub fn available_selector_hints(mesh: &EditMesh, aliases: Option<&PartAliases>) -> String {
    let mut parts = BTreeSet::new();
    if let Some(map) = aliases {
        for name in map.keys() {
            parts.insert(name.as_str());
        }
    } else {
        for tag in &mesh.tag_names {
            if let Some(name) = tag.strip_prefix(PART_TAG_PREFIX) {
                if !name.is_empty() {
                    parts.insert(name);
                }
            }
        }
    }
    let labels: Vec<&str> = mesh
        .label_names
        .iter()
        .skip(1)
        .filter(|s| !s.is_empty())
        .map(String::as_str)
        .take(12)
        .collect();
    let roles: Vec<&str> = mesh
        .role_names
        .iter()
        .skip(1)
        .filter(|s| !s.is_empty())
        .map(String::as_str)
        .take(12)
        .collect();
    let tags: Vec<&str> = mesh
        .tag_names
        .iter()
        .filter(|t| !t.starts_with(PART_TAG_PREFIX))
        .map(String::as_str)
        .take(12)
        .collect();
    let materials: Vec<&str> = mesh
        .material_names
        .iter()
        .map(String::as_str)
        .take(12)
        .collect();
    let part_list: Vec<&str> = parts.into_iter().take(12).collect();
    format!(
        "available parts={part_list:?}, tags={tags:?}, labels={labels:?}, roles={roles:?}, materials={materials:?}"
    )
}

/// Check cardinality and produce structured empty / under-selection / over-selection errors.
pub fn check_cardinality(
    mesh: &EditMesh,
    domain: Domain,
    ids: &[i32],
    cardinality: Cardinality,
    aliases: Option<&PartAliases>,
) -> Result<(), KernelError> {
    let count = ids.len();
    let dname = domain_name(domain);
    if count == 0
        && !matches!(
            cardinality,
            Cardinality::Exactly(0) | Cardinality::AtLeast(0) | Cardinality::AtMost(_)
        )
    {
        return Err(KernelError::selection_empty(
            "selector",
            format!(
                "selector matched 0 {dname} elements ({})",
                available_selector_hints(mesh, aliases)
            ),
        ));
    }
    let sample: Vec<i32> = ids.iter().copied().take(MAX_SELECTION_CANDIDATES).collect();
    match cardinality {
        Cardinality::NonEmpty => Ok(()),
        Cardinality::Exactly(n) => {
            if count != n as usize {
                let kind = if count > n as usize {
                    "over-selected"
                } else {
                    "under-selected"
                };
                return Err(KernelError::selection_count(
                    "selector",
                    format!(
                        "{kind} {dname}: expected exactly {n}, matched {count}, candidates={sample:?}"
                    ),
                ));
            }
            Ok(())
        }
        Cardinality::AtLeast(n) => {
            if count < n as usize {
                return Err(KernelError::selection_count(
                    "selector",
                    format!(
                        "under-selected {dname}: expected at least {n}, matched {count}, candidates={sample:?}"
                    ),
                ));
            }
            Ok(())
        }
        Cardinality::AtMost(n) => {
            if count > n as usize {
                return Err(KernelError::selection_count(
                    "selector",
                    format!(
                        "over-selected {dname}: expected at most {n}, matched {count}, candidates={sample:?}"
                    ),
                ));
            }
            Ok(())
        }
        Cardinality::Range { min, max } => {
            if min > max {
                return Err(KernelError::invalid_value(
                    "cardinality",
                    format!("range min ({min}) must be <= max ({max})"),
                ));
            }
            if count < min as usize || count > max as usize {
                let kind = if count > max as usize {
                    "over-selected"
                } else {
                    "under-selected"
                };
                return Err(KernelError::selection_count(
                    "selector",
                    format!(
                        "{kind} {dname}: expected [{min}, {max}], matched {count}, candidates={sample:?}"
                    ),
                ));
            }
            Ok(())
        }
    }
}

/// Evaluate a selector AST for preview counting without raising empty/cardinality errors.
pub fn preview_selector(
    mesh: &EditMesh,
    node: &SelectorNode,
    cardinality: Cardinality,
    aliases: Option<&PartAliases>,
) -> Result<SelectionReport, KernelError> {
    let domain = validate_node(node)?;
    if let Cardinality::Range { min, max } = cardinality {
        if min > max {
            return Err(KernelError::invalid_value(
                "cardinality",
                format!("range min ({min}) must be <= max ({max})"),
            ));
        }
    }
    let ids = eval_node_with_context(mesh, node, aliases)?;
    let matched = ids.len();
    Ok(SelectionReport {
        domain,
        ids,
        matched,
        cardinality,
    })
}

/// Evaluate and bind a selector result to the current `EditMesh` revision.
pub fn bind_selector(
    mesh: &EditMesh,
    model_id: u64,
    node: &SelectorNode,
    cardinality: Cardinality,
    aliases: Option<&PartAliases>,
    description: impl Into<String>,
) -> Result<SelectionBinding, KernelError> {
    let domain = validate_node(node)?;
    let ids = eval_node_with_context(mesh, node, aliases)?;
    check_cardinality(mesh, domain, &ids, cardinality, aliases)?;
    let generations = ids
        .iter()
        .map(|&id| element_generation(mesh, domain, id))
        .collect();
    Ok(SelectionBinding {
        version: SelectionVersionStamp::capture(mesh, model_id),
        domain,
        ids,
        generations,
        description: description.into(),
    })
}

impl SelectionBinding {
    /// Validate that this binding still matches `model_id`, `expected_domain`, exact mesh
    /// revision stamps, element bounds, liveness, and slot generations.
    pub fn validate(
        &self,
        mesh: &EditMesh,
        model_id: u64,
        expected_domain: Domain,
    ) -> Result<&[i32], KernelError> {
        if self.domain != expected_domain {
            return Err(KernelError::invalid_value(
                "binding.domain",
                format!(
                    "binding domain mismatch: expected {}, got {}",
                    domain_name(expected_domain),
                    domain_name(self.domain)
                ),
            ));
        }
        if self.version.model_id != model_id {
            return Err(KernelError::precondition(
                "binding.modelId",
                format!(
                    "selection binding belongs to model {}, not {}",
                    self.version.model_id, model_id
                ),
            ));
        }
        let now = SelectionVersionStamp::capture(mesh, model_id);
        if self.version != now {
            return Err(KernelError::precondition(
                "binding.version",
                format!(
                    "selection binding '{}' is stale: bound (topo={}, shape={}) != current (topo={}, shape={})",
                    self.description,
                    self.version.topology_stamp,
                    self.version.shape_stamp,
                    now.topology_stamp,
                    now.shape_stamp
                ),
            ));
        }
        if self.generations.len() != self.ids.len() {
            return Err(KernelError::invalid_value(
                "binding",
                "selection binding generation table length mismatch",
            ));
        }
        let hw = domain_high_water(mesh, self.domain);
        let dname = domain_name(self.domain);
        for (&id, &gen) in self.ids.iter().zip(&self.generations) {
            if id < 0 || id >= hw {
                return Err(KernelError::invalid_value(
                    "binding",
                    format!("{dname} id {id} is out of range [0, {hw})"),
                ));
            }
            if !is_element_alive(mesh, self.domain, id) {
                return Err(KernelError::precondition(
                    "binding",
                    format!("{dname} id {id} is no longer alive"),
                ));
            }
            if element_generation(mesh, self.domain, id) != gen {
                return Err(KernelError::precondition(
                    "binding",
                    format!("{dname} id {id} generation changed (slot reused)"),
                ));
            }
        }
        Ok(&self.ids)
    }
}
