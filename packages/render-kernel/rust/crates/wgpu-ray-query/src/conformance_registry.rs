use serde::Serialize;
use std::collections::BTreeSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CaseProfile {
    Contract,
    Core,
    Extended,
    Stability,
    Performance,
    Upstream,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CaseStage {
    Capability,
    Create,
    Blas,
    Tlas,
    Build,
    RayQuery,
    Aabb,
    Lifecycle,
    Benchmark,
    Upstream,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum BackendPolicy {
    Native,
    Metal,
    Vulkan,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RequiredFeature {
    ExperimentalRayQuery,
    ExperimentalRayHitVertexReturn,
    ExtendedAccelerationStructureVertexFormats,
    AccelerationStructureBindingArray,
    TimestampQuery,
}

impl RequiredFeature {
    pub const fn wgpu_name(self) -> &'static str {
        match self {
            Self::ExperimentalRayQuery => "EXPERIMENTAL_RAY_QUERY",
            Self::ExperimentalRayHitVertexReturn => "EXPERIMENTAL_RAY_HIT_VERTEX_RETURN",
            Self::ExtendedAccelerationStructureVertexFormats => {
                "EXTENDED_ACCELERATION_STRUCTURE_VERTEX_FORMATS"
            }
            Self::AccelerationStructureBindingArray => "ACCELERATION_STRUCTURE_BINDING_ARRAY",
            Self::TimestampQuery => "TIMESTAMP_QUERY",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownIssue {
    pub url: &'static str,
    pub affected_version: &'static str,
    pub removal_condition: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaseDefinition {
    pub id: &'static str,
    pub name: &'static str,
    pub profile: CaseProfile,
    pub stage: CaseStage,
    pub required_features: &'static [RequiredFeature],
    pub backend_policy: BackendPolicy,
    pub oracle: &'static str,
    pub timeout_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub known_issue: Option<KnownIssue>,
}

const RAY_QUERY: &[RequiredFeature] = &[RequiredFeature::ExperimentalRayQuery];
const VERTEX_RETURN: &[RequiredFeature] = &[
    RequiredFeature::ExperimentalRayQuery,
    RequiredFeature::ExperimentalRayHitVertexReturn,
];
const EXTENDED_FORMATS: &[RequiredFeature] = &[
    RequiredFeature::ExperimentalRayQuery,
    RequiredFeature::ExtendedAccelerationStructureVertexFormats,
];
const BINDING_ARRAY: &[RequiredFeature] = &[
    RequiredFeature::ExperimentalRayQuery,
    RequiredFeature::AccelerationStructureBindingArray,
];
const TIMESTAMP_QUERY: &[RequiredFeature] = &[
    RequiredFeature::ExperimentalRayQuery,
    RequiredFeature::TimestampQuery,
];

const METAL_EXAMPLE_ISSUE: KnownIssue = KnownIssue {
    url: "https://github.com/gfx-rs/wgpu/issues/9100",
    affected_version: "30.0.1",
    removal_condition: "remove after the pinned wgpu version passes all Ray Tracing examples across supported Metal hardware",
};

const fn case(
    id: &'static str,
    name: &'static str,
    profile: CaseProfile,
    stage: CaseStage,
    required_features: &'static [RequiredFeature],
    oracle: &'static str,
    known_issue: Option<KnownIssue>,
) -> CaseDefinition {
    CaseDefinition {
        id,
        name,
        profile,
        stage,
        required_features,
        backend_policy: BackendPolicy::Native,
        oracle,
        timeout_ms: 30_000,
        known_issue,
    }
}

macro_rules! registry_cases {
    ($(($id:literal, $name:literal, $profile:ident, $stage:ident, $feats:expr, $oracle:literal $(, $issue:expr)?)),* $(,)?) => {
        &[$(registry_cases!(@one $id, $name, $profile, $stage, $feats, $oracle $(, $issue)?)),*]
    };
    (@one $id:literal, $name:literal, $profile:ident, $stage:ident, $feats:expr, $oracle:literal) => {
        case($id, $name, CaseProfile::$profile, CaseStage::$stage, $feats, $oracle, None)
    };
    (@one $id:literal, $name:literal, $profile:ident, $stage:ident, $feats:expr, $oracle:literal, $issue:expr) => {
        case($id, $name, CaseProfile::$profile, CaseStage::$stage, $feats, $oracle, Some($issue))
    };
}

pub static CASE_REGISTRY: &[CaseDefinition] = registry_cases![
    (
        "CAP-01",
        "strict native backend selection",
        Contract,
        Capability,
        &[],
        "selected backend equals the target policy and is not a fallback"
    ),
    (
        "CAP-02",
        "Ray Query features and limits",
        Contract,
        Capability,
        &[],
        "adapter features and acceleration-structure limits are recorded exactly"
    ),
    (
        "CAP-03",
        "resource creation without Ray Query feature",
        Contract,
        Capability,
        &[],
        "validation is captured and the device remains healthy"
    ),
    (
        "CREATE-01",
        "legal BLAS and TLAS creation",
        Core,
        Create,
        RAY_QUERY,
        "legal descriptors create and build successfully"
    ),
    (
        "CREATE-02",
        "descriptor and geometry mismatch",
        Core,
        Create,
        RAY_QUERY,
        "validation rejects a mismatched build and the device remains healthy"
    ),
    (
        "CREATE-03",
        "acceleration-structure limit overflow",
        Core,
        Create,
        RAY_QUERY,
        "creation above the reported limit is rejected"
    ),
    (
        "TRI-01",
        "non-indexed triangle",
        Core,
        Blas,
        RAY_QUERY,
        "CPU and GPU t, primitive, and barycentrics agree"
    ),
    (
        "TRI-02",
        "Uint16 and Uint32 indexed triangles",
        Core,
        Blas,
        RAY_QUERY,
        "both index formats produce the reference intersection"
    ),
    (
        "TRI-03",
        "first vertex and first index",
        Core,
        Blas,
        RAY_QUERY,
        "prefixed geometry is skipped without changing the hit"
    ),
    (
        "TRI-04",
        "stride padding and multiple geometries",
        Core,
        Blas,
        RAY_QUERY,
        "geometry and primitive indices identify the reference primitive"
    ),
    (
        "TRI-05",
        "BLAS transform",
        Core,
        Blas,
        RAY_QUERY,
        "GPU object/world transforms and t match the CPU oracle"
    ),
    (
        "TRI-06",
        "opaque and non-opaque triangles",
        Core,
        Blas,
        RAY_QUERY,
        "committed and candidate behavior matches the geometry flags"
    ),
    (
        "TRI-07",
        "extended acceleration-structure vertex format",
        Extended,
        Blas,
        EXTENDED_FORMATS,
        "extended-format output matches Float32x3"
    ),
    (
        "TLAS-01",
        "multiple BLAS and instances",
        Core,
        Tlas,
        RAY_QUERY,
        "the nearest expected instance is committed"
    ),
    (
        "TLAS-02",
        "compound instance transform",
        Core,
        Tlas,
        RAY_QUERY,
        "instance transform, inverse transform, and t match the CPU oracle"
    ),
    (
        "TLAS-03",
        "24-bit instance custom data",
        Core,
        Tlas,
        RAY_QUERY,
        "custom data boundary values round-trip exactly"
    ),
    (
        "TLAS-04",
        "instance and ray masks",
        Core,
        Tlas,
        RAY_QUERY,
        "only instances with a non-zero mask intersection are visible"
    ),
    (
        "TLAS-05",
        "replace BLAS and rebuild TLAS",
        Core,
        Tlas,
        RAY_QUERY,
        "only the replacement BLAS is visible after rebuild"
    ),
    (
        "TLAS-06",
        "empty and sparse TLAS slots",
        Core,
        Tlas,
        RAY_QUERY,
        "empty slots miss while populated slots remain queryable"
    ),
    (
        "BUILD-01",
        "build and query in one command buffer",
        Core,
        Build,
        RAY_QUERY,
        "the reference observation is stable"
    ),
    (
        "BUILD-02",
        "build and query in ordered command buffers",
        Core,
        Build,
        RAY_QUERY,
        "the reference observation is stable"
    ),
    (
        "BUILD-03",
        "build and query across submit and poll",
        Core,
        Build,
        RAY_QUERY,
        "the reference observation is stable"
    ),
    (
        "BUILD-04",
        "BLAS and TLAS synchronized rebuild",
        Core,
        Build,
        RAY_QUERY,
        "the rebuilt geometry is visible"
    ),
    (
        "BUILD-05",
        "BLAS rebuild without TLAS rebuild",
        Core,
        Build,
        RAY_QUERY,
        "validation is captured and the device remains healthy"
    ),
    (
        "BUILD-06",
        "PreferUpdate equivalence",
        Core,
        Build,
        RAY_QUERY,
        "PreferUpdate output equals a full Build"
    ),
    (
        "COMPACT-01",
        "legal BLAS compaction lifecycle",
        Extended,
        Build,
        RAY_QUERY,
        "compacted and source BLAS observations agree"
    ),
    (
        "COMPACT-02",
        "invalid BLAS compaction order",
        Extended,
        Build,
        RAY_QUERY,
        "validation is captured and the device remains healthy"
    ),
    (
        "RQ-01",
        "miss and committed triangle",
        Core,
        RayQuery,
        RAY_QUERY,
        "miss is NONE and hit fields match the CPU oracle"
    ),
    (
        "RQ-02",
        "candidate confirmation",
        Core,
        RayQuery,
        RAY_QUERY,
        "a confirmed non-opaque candidate becomes committed"
    ),
    (
        "RQ-03",
        "terminate traversal",
        Core,
        RayQuery,
        RAY_QUERY,
        "the committed hit belongs to the allowed set"
    ),
    (
        "RQ-04",
        "cull and opaque flags",
        Core,
        RayQuery,
        RAY_QUERY,
        "the hit set matches flag semantics"
    ),
    (
        "RQ-05",
        "skip and first-hit flags",
        Core,
        RayQuery,
        RAY_QUERY,
        "skip flags exclude geometry and first-hit stays in the allowed set"
    ),
    (
        "RQ-06",
        "all committed and candidate fields",
        Core,
        RayQuery,
        RAY_QUERY,
        "all meaningful fields match the CPU scene facts"
    ),
    (
        "RQ-07",
        "compute and fragment parity",
        Core,
        RayQuery,
        RAY_QUERY,
        "the same rays produce the same observation hash"
    ),
    (
        "RQ-08",
        "hit vertex return",
        Extended,
        RayQuery,
        VERTEX_RETURN,
        "returned vertices match the source triangle"
    ),
    (
        "RQ-09",
        "TLAS binding array",
        Extended,
        RayQuery,
        BINDING_ARRAY,
        "the selected binding resolves the expected TLAS"
    ),
    (
        "RQ-10",
        "invalid ray descriptor robustness",
        Extended,
        RayQuery,
        RAY_QUERY,
        "no device loss or uncaptured error occurs"
    ),
    (
        "AABB-01",
        "AABB candidate",
        Extended,
        Aabb,
        RAY_QUERY,
        "candidate kind and primitive match the CPU AABB"
    ),
    (
        "AABB-02",
        "generated AABB intersection",
        Extended,
        Aabb,
        RAY_QUERY,
        "generated kind and t match the CPU oracle"
    ),
    (
        "AABB-03",
        "multiple AABBs with offset and stride",
        Extended,
        Aabb,
        RAY_QUERY,
        "the expected primitive is selected"
    ),
    (
        "AABB-04",
        "invalid AABB input",
        Extended,
        Aabb,
        RAY_QUERY,
        "validation is captured and the device remains healthy"
    ),
    (
        "AABB-05",
        "SKIP_AABBS mixed scene",
        Extended,
        Aabb,
        RAY_QUERY,
        "AABBs are excluded while the triangle remains visible"
    ),
    (
        "STAB-01",
        "renderer create and drop",
        Stability,
        Lifecycle,
        RAY_QUERY,
        "100 create/drop rounds have no device loss or hang"
    ),
    (
        "STAB-02",
        "BLAS replacement lifecycle",
        Stability,
        Lifecycle,
        RAY_QUERY,
        "100 replacements reference only the current BLAS"
    ),
    (
        "STAB-03",
        "offscreen resize stability",
        Stability,
        Lifecycle,
        RAY_QUERY,
        "100 resizes preserve the core oracle"
    ),
    (
        "STAB-04",
        "packaged Tauri lifecycle",
        Stability,
        Lifecycle,
        RAY_QUERY,
        "focus, minimize, restore, resize, and close terminate with evidence"
    ),
    (
        "SOAK-01",
        "core scene soak",
        Stability,
        Lifecycle,
        RAY_QUERY,
        "10000 frames or 10 minutes have zero mismatch and zero device loss"
    ),
    (
        "PERF-01",
        "micro Ray Query and software BVH",
        Performance,
        Benchmark,
        TIMESTAMP_QUERY,
        "same-input build and steady-state GPU timings are recorded"
    ),
    (
        "PERF-02",
        "scene Ray Query and software BVH",
        Performance,
        Benchmark,
        TIMESTAMP_QUERY,
        "same-input build and steady-state GPU timings are recorded"
    ),
    (
        "PERF-03",
        "stress Ray Query and software BVH",
        Performance,
        Benchmark,
        TIMESTAMP_QUERY,
        "same-input build and steady-state GPU timings are recorded or limit-probed unsupported"
    ),
    (
        "PERF-04",
        "compaction timing delta",
        Performance,
        Benchmark,
        TIMESTAMP_QUERY,
        "source and compacted timing distributions are recorded"
    ),
    (
        "UPSTREAM-01",
        "wgpu-gpu ray_tracing suite",
        Upstream,
        Upstream,
        RAY_QUERY,
        "each upstream test retains its original name and terminal result"
    ),
    (
        "UPSTREAM-02",
        "wgpu Ray Tracing examples",
        Upstream,
        Upstream,
        RAY_QUERY,
        "each of the seven examples retains its original name and terminal result",
        METAL_EXAMPLE_ISSUE
    ),
    (
        "UPSTREAM-03",
        "Naga Ray Query validation",
        Upstream,
        Upstream,
        &[],
        "pinned MSL and SPIR-V validation/snapshots pass"
    ),
];

pub fn validate_registry() -> Result<(), String> {
    let mut ids = BTreeSet::new();
    for definition in CASE_REGISTRY {
        if definition.id.is_empty()
            || definition.name.is_empty()
            || definition.oracle.is_empty()
            || definition.timeout_ms == 0
        {
            return Err(format!("case {} has an incomplete contract", definition.id));
        }
        if !ids.insert(definition.id) {
            return Err(format!("duplicate case id {}", definition.id));
        }
        if let Some(issue) = definition.known_issue {
            if issue.affected_version != crate::WGPU_VERSION {
                return Err(format!(
                    "case {} has a stale known issue for wgpu {}",
                    definition.id, issue.affected_version
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_is_complete_and_unique() {
        validate_registry().unwrap();
        assert_eq!(CASE_REGISTRY.len(), 54);
    }

    #[test]
    fn optional_cases_are_feature_probed() {
        for id in ["TRI-07", "RQ-08", "RQ-09", "PERF-01"] {
            let definition = CASE_REGISTRY.iter().find(|case| case.id == id).unwrap();
            assert!(definition.required_features.len() >= 2);
        }
    }
}
