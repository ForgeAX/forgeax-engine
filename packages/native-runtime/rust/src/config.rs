//! Host configuration, set once by the Player before it creates a window or a
//! document. It replaces process environment reads: a packaged game has no
//! environment to set, and runtime code must not read ambient state.

use serde::Deserialize;
use std::sync::RwLock;

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum GraphicsBackend {
    #[default]
    Auto,
    Vulkan,
    Gles,
    Metal,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AndroidBackendPolicy {
    Conservative,
    Permissive,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct RuntimeConfig {
    /// Rasterize UI on the CPU instead of the GPU path.
    pub ui_cpu_fallback: bool,
    /// Graphics backend on mobile surfaces. `Auto` applies the platform policy.
    pub graphics_backend: GraphicsBackend,
    /// Android Vulkan admission policy when the window options do not name one.
    pub android_backend_policy: Option<AndroidBackendPolicy>,
    /// Swapchain present mode when the window options do not name one.
    pub present_mode: Option<String>,
    /// Directory for persisted GPU pipeline caches.
    pub pipeline_cache_dir: Option<String>,
    /// A build-time AOT `.spvpack` shader library.
    pub spirv_pack_path: Option<String>,
    /// Development only: directory that receives harvested scene WGSL.
    pub wgsl_harvest_dir: Option<String>,
}

static CONFIG: RwLock<Option<RuntimeConfig>> = RwLock::new(None);

/// Replaces the configuration. An empty document restores the defaults.
pub fn configure(config_json: &str) -> Result<(), String> {
    let config = if config_json.trim().is_empty() {
        RuntimeConfig::default()
    } else {
        serde_json::from_str(config_json).map_err(|error| format!("runtime_configure: {error}"))?
    };
    apply_renderer(&config)?;
    *CONFIG.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(config);
    Ok(())
}

/// The renderer keeps these values itself; this forwards them to its setters.
#[cfg(feature = "render")]
fn apply_renderer(config: &RuntimeConfig) -> Result<(), String> {
    use forgeax_render_kernel_wgpu as renderer;
    use std::path::PathBuf;
    let present_mode = match config.present_mode.as_deref() {
        None => None,
        Some(name) => Some(
            renderer::parse_present_mode(name)
                .ok_or_else(|| format!("runtime_configure: unknown presentMode {name:?}"))?,
        ),
    };
    renderer::set_preferred_present_mode(present_mode);
    renderer::set_pipeline_cache_dir(config.pipeline_cache_dir.as_deref().map(PathBuf::from));
    renderer::set_aot_spirv_pack_path_opt(config.spirv_pack_path.as_deref().map(PathBuf::from));
    renderer::set_wgsl_harvest_dir(config.wgsl_harvest_dir.as_deref().map(PathBuf::from));
    Ok(())
}

#[cfg(not(feature = "render"))]
fn apply_renderer(_config: &RuntimeConfig) -> Result<(), String> {
    Ok(())
}

pub fn current() -> RuntimeConfig {
    CONFIG
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn applies_named_fields_and_rejects_unknown_ones() {
        configure(r#"{"uiCpuFallback":true,"graphicsBackend":"gles","androidBackendPolicy":"conservative"}"#)
            .unwrap();
        assert_eq!(
            current(),
            RuntimeConfig {
                ui_cpu_fallback: true,
                graphics_backend: GraphicsBackend::Gles,
                android_backend_policy: Some(AndroidBackendPolicy::Conservative),
                ..RuntimeConfig::default()
            }
        );
        let before = current();
        assert!(configure(r#"{"vsync":true}"#).is_err());
        assert!(configure(r#"{"graphicsBackend":"direct3d"}"#).is_err());
        assert_eq!(current(), before);
        configure("").unwrap();
        assert_eq!(current(), RuntimeConfig::default());
    }

    #[test]
    fn runtime_sources_do_not_read_the_process_environment() {
        fn scan(dir: &std::path::Path, hits: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    scan(&path, hits);
                } else if path.extension().is_some_and(|ext| ext == "rs")
                    && !path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("ui_golden_oracle") || n.starts_with("ui_oracle_benchmarks"))
                {
                    let text = std::fs::read_to_string(&path).unwrap();
                    let needle = ["std::env::", "var"].concat();
                    if text.contains(&needle) {
                        hits.push(path.display().to_string());
                    }
                }
            }
        }
        let mut hits = Vec::new();
        scan(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut hits);
        assert!(hits.is_empty(), "environment reads remain in: {hits:?}");
    }
}
