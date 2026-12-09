//! Golden Reference Differential Oracle configuration for WGPU UI rasterization,
//! glyph atlas management, backdrop blur clustering, and tile/layer composition.

use serde::{Deserialize, Serialize};

/// High-bit tag in `PendingVelloGpuUi::canvas_textures` distinguishing a `DynamicTextureId`
/// (`WgpuKernelExecutor::dynamic_textures`) from a static `TextureId`.
pub const VELLO_UI_DYNAMIC_TEXTURE_BIT: u32 = 1 << 31;

/// Controls Candidate (optimized production GPU UI pipeline) vs Golden Reference
/// (full-viewport clear, unclustered full-region backdrop blur, uncached glyph resources,
/// and uncached compositor pass) behavior on `WgpuKernelExecutor`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct KernelUiOracleConfig {
    /// Forces every-frame `vello_gpu::TargetInit::Clear(ClearSettings::default())` across
    /// the entire viewport, bypassing retained-UI skipping, L2-A `ClearSettings::Rects`,
    /// and L2-B 512x512 sparse tile reuse.
    pub force_full_viewport_clear: bool,
    /// Disables 2D spatial clustering / tight downsampled scissor rects and partial
    /// `cached_copy_region` copies in `UiBackdropBlurPass`.
    pub disable_clustered_backdrop_blur: bool,
    /// Disables persistent cross-frame glyph atlas caching (`.atlas_cache(false)`).
    pub disable_glyph_atlas_cache: bool,
    /// Disables L3 Property-Tree layer/tile caching, forcing strict per-frame Z-order
    /// composition.
    pub disable_compositor_layer_cache: bool,
}

impl KernelUiOracleConfig {
    /// Default Candidate configuration with all GPU optimizations enabled.
    #[inline]
    pub const fn candidate() -> Self {
        Self {
            force_full_viewport_clear: false,
            disable_clustered_backdrop_blur: false,
            disable_glyph_atlas_cache: false,
            disable_compositor_layer_cache: false,
        }
    }

    /// Golden Reference configuration disabling all incremental/cached GPU shortcuts.
    #[inline]
    pub const fn golden_reference() -> Self {
        Self {
            force_full_viewport_clear: true,
            disable_clustered_backdrop_blur: true,
            disable_glyph_atlas_cache: true,
            disable_compositor_layer_cache: true,
        }
    }

    /// Resolves `FORGEAX_UI_ORACLE_MODE=golden|candidate` from the environment.
    pub fn from_env() -> Self {
        match std::env::var("FORGEAX_UI_ORACLE_MODE") {
            Ok(val) if val.eq_ignore_ascii_case("golden") || val == "1" => Self::golden_reference(),
            _ => Self::candidate(),
        }
    }
}
