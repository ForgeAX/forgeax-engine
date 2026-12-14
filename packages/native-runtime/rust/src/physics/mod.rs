//! Native Rust 3D + 2D Rapier physics runtime (`FXP1` C-ABI & Node-API backend).

pub mod queries3d;
pub mod shapes3d;
pub mod soft3d;
pub mod wire;
pub mod world2d;
pub mod world3d;

#[cfg(test)]
mod tests;

use crate::registry::registry;
use serde::{Deserialize, Serialize};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;
use wire::{
    encode_fxpr_error, encode_fxqr_error, ByteReader, PhysicsErrorCode, PhysicsWireError,
    WireResult, FXP1_MAGIC, FXP1_VERSION, FXPQ_MAGIC,
};
use world2d::World2D;
use world3d::World3D;

#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SimdMode {
    Auto,
    Scalar,
    Simd4,
    Simd8,
}

impl Default for SimdMode {
    fn default() -> Self {
        Self::Auto
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhysicsWorldConfig {
    #[serde(default = "default_gravity")]
    pub gravity: [f32; 3],
    #[serde(default = "default_dt")]
    pub dt: f32,
    #[serde(default = "default_solver_iterations")]
    pub solver_iterations: u32,
    #[serde(default)]
    pub deterministic: bool,
    #[serde(default)]
    pub simd_mode: SimdMode,
    #[serde(default = "default_true")]
    pub soft_simd_quads: bool,
    #[serde(default)]
    pub parallel_threads: u32,
    #[serde(default = "default_parallel_threshold")]
    pub parallel_body_threshold: u32,
}

fn default_gravity() -> [f32; 3] {
    [0.0, -9.81, 0.0]
}
fn default_dt() -> f32 {
    1.0 / 60.0
}
fn default_solver_iterations() -> u32 {
    4
}
fn default_true() -> bool {
    true
}
fn default_parallel_threshold() -> u32 {
    96
}

impl Default for PhysicsWorldConfig {
    fn default() -> Self {
        Self {
            gravity: default_gravity(),
            dt: default_dt(),
            solver_iterations: default_solver_iterations(),
            deterministic: false,
            simd_mode: SimdMode::Auto,
            soft_simd_quads: true,
            parallel_threads: 0,
            parallel_body_threshold: default_parallel_threshold(),
        }
    }
}

impl PhysicsWorldConfig {
    pub fn parse_json(config_json: &str) -> WireResult<Self> {
        let trimmed = config_json.trim();
        let mut cfg: Self = if trimmed.is_empty() {
            Self::default()
        } else {
            serde_json::from_str(trimmed).map_err(|e| {
                PhysicsWireError::new(
                    PhysicsErrorCode::InvalidConfig,
                    "config_json",
                    format!("invalid PhysicsWorldConfig JSON: {e}"),
                )
            })?
        };
        cfg.validate_and_normalize()?;
        Ok(cfg)
    }

    pub fn decode_binary(payload: &[u8]) -> WireResult<Self> {
        let mut r = ByteReader::new(payload);
        let gravity = r.read_vec3("gravity")?;
        let dt = r.read_f32("dt")?;
        let solver_iterations = r.read_u32()?;
        let flags = r.read_u32()?;
        let parallel_threads = r.read_u32()?;
        let parallel_body_threshold = r.read_u32()?;
        let deterministic = (flags & 1) != 0;
        let soft_simd_quads = (flags & 2) != 0;
        let simd_mode = match (flags >> 2) & 3 {
            1 => SimdMode::Scalar,
            2 => SimdMode::Simd4,
            3 => SimdMode::Simd8,
            _ => SimdMode::Auto,
        };
        let mut cfg = Self {
            gravity,
            dt,
            solver_iterations,
            deterministic,
            simd_mode,
            soft_simd_quads,
            parallel_threads,
            parallel_body_threshold,
        };
        cfg.validate_and_normalize()?;
        Ok(cfg)
    }

    pub fn validate_and_normalize(&mut self) -> WireResult<()> {
        if !self.gravity.iter().all(|v| v.is_finite()) || !self.dt.is_finite() || self.dt < 0.0 {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::NonFiniteFloat,
                "config",
                "non-finite or negative gravity/dt in PhysicsWorldConfig",
            ));
        }
        if self.solver_iterations == 0 || self.solver_iterations > 256 {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::InvalidConfig,
                "solverIterations",
                "solverIterations must be in 1..=256",
            ));
        }
        if self.simd_mode == SimdMode::Scalar {
            self.soft_simd_quads = false;
        }
        if self.parallel_body_threshold == 0 {
            self.parallel_body_threshold = 96;
        }
        Ok(())
    }

    pub fn effective_soft_simd(&self) -> bool {
        self.simd_mode != SimdMode::Scalar && self.soft_simd_quads
    }

    pub fn effective_simd_constraints(&self) -> bool {
        self.simd_mode != SimdMode::Scalar
    }
}

pub fn avx2_supported() -> bool {
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    {
        std::arch::is_x86_feature_detected!("avx2") && std::arch::is_x86_feature_detected!("fma")
    }
    #[cfg(not(any(target_arch = "x86", target_arch = "x86_64")))]
    {
        false
    }
}

pub fn resolve_pool_threads_for_target(
    requested: u32,
    deterministic: bool,
    is_mobile: bool,
    avail_parallelism: usize,
) -> usize {
    if deterministic || requested == 1 {
        return 1;
    }
    if requested > 1 {
        return (requested as usize).clamp(1, 16);
    }
    // Automatic platform default (requested == 0 && !deterministic):
    // Heterogeneous big.LITTLE mobile SoCs (Android/iOS) default to 1T NEON SIMD4 (0 Rayon
    // worker threads spawned) so unpinned workers are never scheduled onto efficiency cores.
    // Explicit requested > 1 remains available for opt-in parallel scenes and benchmarks.
    if is_mobile {
        1
    } else {
        avail_parallelism.saturating_sub(1).clamp(1, 4)
    }
}

pub fn resolve_pool_threads(requested: u32, deterministic: bool) -> usize {
    let avail = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2);
    resolve_pool_threads_for_target(
        requested,
        deterministic,
        cfg!(any(target_os = "android", target_os = "ios")),
        avail,
    )
}

pub fn build_dedicated_pool(num_threads: usize) -> WireResult<Option<Arc<rayon::ThreadPool>>> {
    if num_threads <= 1 {
        return Ok(None);
    }
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(num_threads)
        .thread_name(|i| format!("forgeax-phys-{i}"))
        .build()
        .map_err(|e| {
            PhysicsWireError::new(
                PhysicsErrorCode::InvalidConfig,
                "parallelThreads",
                format!("failed to build dedicated physics rayon pool: {e}"),
            )
        })?;
    Ok(Some(Arc::new(pool)))
}

pub enum WorldDim {
    Dim3(Box<World3D>),
    Dim2(Box<World2D>),
}

pub struct PhysicsWorldEntry {
    pub dim: u32,
    pub config: PhysicsWorldConfig,
    pub pool: Option<Arc<rayon::ThreadPool>>,
    pub pool_threads: usize,
    pub last_step_used_parallel: bool,
    pub total_ffi_exec_calls: u64,
    pub total_ffi_query_calls: u64,
    pub exec_out_buf: Vec<u8>,
    pub query_out_buf: Vec<u8>,
    pub inner: WorldDim,
}

impl PhysicsWorldEntry {
    pub fn new(dim: u32, config: PhysicsWorldConfig) -> WireResult<Self> {
        let pool_threads = resolve_pool_threads(config.parallel_threads, config.deterministic);
        let pool = build_dedicated_pool(pool_threads)?;
        let inner = match dim {
            3 => WorldDim::Dim3(Box::new(World3D::new(&config))),
            2 => WorldDim::Dim2(Box::new(World2D::new(&config))),
            _ => {
                return Err(PhysicsWireError::new(
                    PhysicsErrorCode::InvalidDimension,
                    "dim",
                    format!("unsupported physics world dimension {dim}; expected 2 or 3"),
                ))
            }
        };
        Ok(Self {
            dim,
            config,
            pool,
            pool_threads,
            last_step_used_parallel: false,
            total_ffi_exec_calls: 0,
            total_ffi_query_calls: 0,
            exec_out_buf: Vec::with_capacity(64 * 1024),
            query_out_buf: Vec::with_capacity(16 * 1024),
            inner,
        })
    }

    pub fn reconfigure(&mut self, next: PhysicsWorldConfig) -> WireResult<()> {
        let next_threads = resolve_pool_threads(next.parallel_threads, next.deterministic);
        if next_threads != self.pool_threads {
            self.pool = build_dedicated_pool(next_threads)?;
            self.pool_threads = next_threads;
        }
        match &mut self.inner {
            WorldDim::Dim3(w) => w.apply_config(&next),
            WorldDim::Dim2(w) => w.apply_config(&next),
        }
        self.config = next;
        Ok(())
    }

    pub fn should_step_parallel(&self, awake_dynamic_bodies: u32, active_islands: u32) -> bool {
        if self.config.deterministic || self.pool_threads <= 1 || self.pool.is_none() {
            return false;
        }
        awake_dynamic_bodies >= self.config.parallel_body_threshold || active_islands >= 2
    }

    pub fn capabilities_json(&self) -> String {
        let avx2 = avx2_supported();
        let compiled_width: u32 = if cfg!(feature = "physics-simd8") { 8 } else { 4 };
        let (simd_enabled, simd_isa, simd_width) = match self.config.simd_mode {
            SimdMode::Scalar => (false, "scalar", 1u32),
            _ => {
                if cfg!(target_arch = "aarch64") {
                    (true, "neon", compiled_width)
                } else if cfg!(target_arch = "x86_64") {
                    if compiled_width == 8 && avx2 {
                        (true, "avx2", 8)
                    } else {
                        (true, "sse2", 4)
                    }
                } else {
                    (false, "scalar", 1)
                }
            }
        };
        serde_json::json!({
            "backend": "native-rust",
            "dim": self.dim,
            "arch": std::env::consts::ARCH,
            "os": std::env::consts::OS,
            "simdMode": self.config.simd_mode,
            "simdEnabled": simd_enabled,
            "simdIsa": simd_isa,
            "simdWidth": simd_width,
            "softSimdQuads": self.config.effective_soft_simd(),
            "avx2Supported": avx2,
            "parallelCompiled": true,
            "parallelEnabled": !self.config.deterministic && self.pool_threads > 1,
            "poolThreads": self.pool_threads,
            "parallelThreshold": self.config.parallel_body_threshold,
            "deterministic": self.config.deterministic,
            "lastStepUsedParallel": self.last_step_used_parallel,
            "totalFfiExecCalls": self.total_ffi_exec_calls,
            "totalFfiQueryCalls": self.total_ffi_query_calls,
        })
        .to_string()
    }
}

fn catch_ffi<T>(label: &'static str, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(res) => res,
        Err(_) => Err(format!("physics-internal-panic in {label}")),
    }
}

pub fn create_world(dim: u32, config_json: &str) -> Result<u64, String> {
    catch_ffi("physics_create_world", || {
        let cfg = PhysicsWorldConfig::parse_json(config_json)
            .map_err(|e| format!("{}: {}", e.code.as_str(), e.message))?;
        let entry = PhysicsWorldEntry::new(dim, cfg)
            .map_err(|e| format!("{}: {}", e.code.as_str(), e.message))?;
        Ok(registry().physics_worlds.insert(entry))
    })
}

pub fn dispose_world(world: u64) -> Result<(), String> {
    catch_ffi("physics_dispose_world", || {
        registry().physics_worlds.remove(world).map(|_| ())
    })
}

pub fn exec_batch_fxp1(world: u64, cmd_bytes: &[u8]) -> Result<Vec<u8>, String> {
    catch_ffi("physics_exec_batch_fxp1", || {
        let arc = registry().physics_worlds.get(world)?;
        let mut guard = arc.lock();
        let entry = &mut *guard;
        entry.total_ffi_exec_calls += 1;
        let res = catch_unwind(AssertUnwindSafe(|| run_exec_on_entry(entry, cmd_bytes)));
        match res {
            Ok(Ok(())) => {}
            Ok(Err(err)) => encode_fxpr_error(&mut entry.exec_out_buf, &err),
            Err(_) => {
                let err = PhysicsWireError::new(
                    PhysicsErrorCode::InternalPanic,
                    "exec_batch_fxp1",
                    "caught internal panic during FXP1 execution",
                );
                encode_fxpr_error(&mut entry.exec_out_buf, &err);
            }
        }
        Ok(entry.exec_out_buf.clone())
    })
}

fn run_exec_on_entry(entry: &mut PhysicsWorldEntry, cmd_bytes: &[u8]) -> WireResult<()> {
    let mut r = ByteReader::new(cmd_bytes);
    let magic = r.read_u32()?;
    let version = r.read_u16()?;
    if magic != FXP1_MAGIC || version != FXP1_VERSION {
        return Err(PhysicsWireError::new(
            PhysicsErrorCode::InvalidMagicOrVersion,
            "FXP1",
            format!("expected FXP1 v1, got magic=0x{magic:08x} v={version}"),
        ));
    }
    let header_flags = r.read_u16()?;
    let cmd_count = r.read_u32()? as usize;
    let _reserved = r.read_u32()?;

    // Perform world-level operations while permitting SET_WORLD_CONFIG pool resize.
    let mut pending_cfg: Option<PhysicsWorldConfig> = None;
    let pool_clone = entry.pool.clone();
    let pool_threads = entry.pool_threads;
    let deterministic = entry.config.deterministic;
    let threshold = entry.config.parallel_body_threshold;
    let mut used_parallel = entry.last_step_used_parallel;

    match &mut entry.inner {
        WorldDim::Dim3(w) => {
            w.exec_stream(
                &mut r,
                cmd_count,
                header_flags,
                pool_clone.as_ref(),
                pool_threads,
                deterministic,
                threshold,
                &mut pending_cfg,
                &mut used_parallel,
                &mut entry.exec_out_buf,
            )?;
        }
        WorldDim::Dim2(w) => {
            w.exec_stream(
                &mut r,
                cmd_count,
                header_flags,
                pool_clone.as_ref(),
                pool_threads,
                deterministic,
                threshold,
                &mut pending_cfg,
                &mut used_parallel,
                &mut entry.exec_out_buf,
            )?;
        }
    }
    entry.last_step_used_parallel = used_parallel;
    if let Some(cfg) = pending_cfg {
        entry.reconfigure(cfg)?;
    }
    Ok(())
}

pub fn query_fxp1(world: u64, query_bytes: &[u8]) -> Result<Vec<u8>, String> {
    catch_ffi("physics_query_fxp1", || {
        let arc = registry().physics_worlds.get(world)?;
        let mut guard = arc.lock();
        let entry = &mut *guard;
        entry.total_ffi_query_calls += 1;
        let res = catch_unwind(AssertUnwindSafe(|| run_query_on_entry(entry, query_bytes)));
        match res {
            Ok(Ok(())) => {}
            Ok(Err(err)) => encode_fxqr_error(&mut entry.query_out_buf, &err),
            Err(_) => {
                let err = PhysicsWireError::new(
                    PhysicsErrorCode::InternalPanic,
                    "query_fxp1",
                    "caught internal panic during FXPQ query",
                );
                encode_fxqr_error(&mut entry.query_out_buf, &err);
            }
        }
        Ok(entry.query_out_buf.clone())
    })
}

fn run_query_on_entry(entry: &mut PhysicsWorldEntry, query_bytes: &[u8]) -> WireResult<()> {
    let mut r = ByteReader::new(query_bytes);
    let magic = r.read_u32()?;
    let version = r.read_u16()?;
    if magic != FXPQ_MAGIC || version != FXP1_VERSION {
        return Err(PhysicsWireError::new(
            PhysicsErrorCode::InvalidMagicOrVersion,
            "FXPQ",
            format!("expected FXPQ v1, got magic=0x{magic:08x} v={version}"),
        ));
    }
    let _flags = r.read_u16()?;
    let query_count = r.read_u32()? as usize;
    let _reserved = r.read_u32()?;
    match &mut entry.inner {
        WorldDim::Dim3(w) => w.exec_queries(&mut r, query_count, &mut entry.query_out_buf),
        WorldDim::Dim2(w) => w.exec_queries(&mut r, query_count, &mut entry.query_out_buf),
    }
}

pub fn snapshot(world: u64) -> Result<Vec<u8>, String> {
    catch_ffi("physics_snapshot", || {
        let arc = registry().physics_worlds.get(world)?;
        let entry = arc.lock();
        let res = match &entry.inner {
            WorldDim::Dim3(w) => w.take_snapshot(),
            WorldDim::Dim2(w) => w.take_snapshot(),
        };
        res.map_err(|e| format!("{}: {}", e.code.as_str(), e.message))
    })
}

pub fn restore(world: u64, bytes: &[u8]) -> Result<bool, String> {
    catch_ffi("physics_restore", || {
        let arc = registry().physics_worlds.get(world)?;
        let mut entry = arc.lock();
        let ok = match &mut entry.inner {
            WorldDim::Dim3(w) => w.restore_snapshot(bytes).unwrap_or(false),
            WorldDim::Dim2(w) => w.restore_snapshot(bytes).unwrap_or(false),
        };
        Ok(ok)
    })
}

pub fn capabilities_json(world: u64) -> Result<String, String> {
    catch_ffi("physics_capabilities_json", || {
        let arc = registry().physics_worlds.get(world)?;
        let entry = arc.lock();
        Ok(entry.capabilities_json())
    })
}
