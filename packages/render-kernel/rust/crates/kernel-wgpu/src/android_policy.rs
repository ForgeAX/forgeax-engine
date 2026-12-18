//! Android-only dual-policy GPU backend admission (Vulkan vs OpenGL ES 3.2) with
//! persistent crash watchdog and 1-frame offscreen self-test.
//!
//! Two policies mirror the Three.js renderer choice on Android without affecting
//! non-Android platforms (macOS/iOS Metal, Windows DX12, Linux Vulkan):
//! - `Conservative` (`WebGLRenderer` default): requires Android API >= 31, a GPU
//!   in the conservative known-good tier, a clean crash-watchdog record, and a
//!   passing 1-frame offscreen render+readback self-test before admitting Vulkan.
//! - `Permissive` (`WebGPURenderer` default): admits Vulkan by default and falls
//!   back to OpenGL ES 3.2 only when an explicit known-broken condition, a prior
//!   crash-watchdog trip, or Vulkan initialization/self-test failure occurs.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

/// Android Vulkan vs GLES 3.2 admission policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AndroidBackendPolicy {
    /// Strict policy for callers that selected `WebGLRenderer`: admit Vulkan
    /// only when OS API level, GPU tier, watchdog, and self-test all pass.
    Conservative,
    /// Lenient policy for callers that selected `WebGPURenderer`: prefer Vulkan
    /// unless an explicit broken condition or crash watchdog trips.
    #[default]
    Permissive,
}

/// Synchronously requests a high-performance adapter for `surface` and returns its
/// `wgpu::AdapterInfo` without creating a logical device. Used by mobile host crates
/// so they do not need a direct `pollster` dependency.
#[cfg(not(target_arch = "wasm32"))]
pub fn probe_adapter_info(
    instance: &wgpu::Instance,
    surface: &wgpu::Surface<'_>,
) -> Option<wgpu::AdapterInfo> {
    pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
        power_preference: wgpu::PowerPreference::HighPerformance,
        compatible_surface: Some(surface),
        force_fallback_adapter: false,
        ..Default::default()
    }))
    .ok()
    .map(|adapter| adapter.get_info())
}

/// Device and Vulkan adapter facts evaluated by the Android policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AndroidDeviceProfile {
    pub api_level: Option<u32>,
    pub adapter_name: String,
    pub driver: String,
    pub driver_info: String,
    pub is_software: bool,
}

impl AndroidDeviceProfile {
    pub fn from_adapter_info(api_level: Option<u32>, info: &wgpu::AdapterInfo) -> Self {
        Self {
            api_level,
            adapter_name: info.name.clone(),
            driver: info.driver.clone(),
            driver_info: info.driver_info.clone(),
            is_software: info.device_type == wgpu::DeviceType::Cpu,
        }
    }

    /// Stable single-line driver fingerprint; an OS or GPU driver update changes
    /// this key and naturally allows a fresh probe.
    pub fn fingerprint(&self) -> String {
        fn clean(s: &str) -> String {
            s.chars()
                .map(|c| if c == '|' || c == '\n' || c == '\r' { '_' } else { c })
                .collect()
        }
        format!(
            "api={}|name={}|driver={}|info={}",
            self.api_level
                .map(|v| v.to_string())
                .unwrap_or_else(|| "unknown".to_owned()),
            clean(self.adapter_name.trim()),
            clean(self.driver.trim()),
            clean(self.driver_info.trim()),
        )
    }
}

/// Persisted crash-watchdog status for a specific driver fingerprint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchdogState {
    /// No probe record exists for this fingerprint yet.
    Unknown,
    /// A previous process wrote `pending` before initializing Vulkan and never
    /// reached `ok` (SIGSEGV / ANR / process kill inside the Vulkan driver).
    Pending,
    /// Vulkan previously passed initialization and the 1-frame self-test.
    Ok,
    /// Vulkan previously failed initialization or the 1-frame self-test.
    Failed,
}

/// Policy evaluation result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AndroidVulkanDecision {
    AllowVulkan {
        reason: &'static str,
        needs_selftest: bool,
    },
    UseGles {
        reason: &'static str,
    },
}

const CONSERVATIVE_MIN_ANDROID_API: u32 = 31; // Android 12 (Vulkan 1.1 Baseline Profile + CTS)
const PERMISSIVE_MIN_ANDROID_API: u32 = 29; // Android 10

fn extract_first_number_after(haystack_lower: &str, needle: &str) -> Option<u32> {
    let mut search_from = 0usize;
    let mut best: Option<u32> = None;
    while search_from < haystack_lower.len() {
        let Some(rel) = haystack_lower[search_from..].find(needle) else {
            break;
        };
        search_from += rel + needle.len();
        let rest = &haystack_lower[search_from..];
        let mut digits = String::new();
        let mut started = false;
        let mut aborted = false;
        let mut next_ch: Option<char> = None;
        let mut chars = rest.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch.is_ascii_digit() {
                started = true;
                digits.push(ch);
                if digits.len() >= 4 {
                    next_ch = chars.peek().copied();
                    break;
                }
            } else if started {
                next_ch = Some(ch);
                break;
            } else if !matches!(ch, ' ' | '-' | '_' | '(' | ')' | 't' | 'm' | 'g') {
                aborted = true;
                break;
            }
        }
        // Skip architecture wildcards such as "adreno-7xx".
        if !aborted && !digits.is_empty() && next_ch != Some('x') {
            if let Ok(parsed) = digits.parse::<u32>() {
                best = Some(best.map_or(parsed, |b| b.max(parsed)));
            }
        }
    }
    best
}

fn is_software_renderer_text(lower: &str) -> bool {
    lower.contains("swiftshader")
        || lower.contains("llvmpipe")
        || lower.contains("lavapipe")
        || lower.contains("software")
        || lower.contains("subzero")
}

/// Explicit known-broken Android Vulkan GPU families rejected even under `Permissive`.
pub fn is_known_broken_android_vulkan_gpu(profile: &AndroidDeviceProfile) -> bool {
    if profile.is_software {
        return true;
    }
    let combined = format!(
        "{} {} {}",
        profile.adapter_name, profile.driver, profile.driver_info
    )
    .to_ascii_lowercase();

    if is_software_renderer_text(&combined) {
        return true;
    }
    // PowerVR / Imagination Android Vulkan drivers have pervasive CTS/render-pass bugs.
    if combined.contains("powervr") || combined.contains("imagination") {
        return true;
    }
    // Legacy Midgard Mali-T6xx / T7xx / T8xx.
    if combined.contains("mali-t") {
        return true;
    }
    // Legacy Adreno 5xx (505..540) Vulkan 1.0 drivers and entry-level Adreno 610..615
    // (e.g. Snapdragon 4 Gen 2 Adreno 613 `vulkan.adreno.so` 0615.xx, which crashes with
    // SIGSEGV inside `libllvm-qgl.so` `CreateQGLCShader` / `vkCmdPipelineBarrier` and hangs
    // KGSL fences on fullscreen & PBR Vulkan pipelines while running 90 FPS on OpenGL ES 3.2).
    if let Some(model) = extract_first_number_after(&combined, "adreno") {
        if (500..600).contains(&model) || (610..=615).contains(&model) {
            return true;
        }
    }
    false
}

/// Conservative known-good Android Vulkan GPU tier required under `Conservative`.
pub fn is_conservative_android_vulkan_gpu(profile: &AndroidDeviceProfile) -> bool {
    if is_known_broken_android_vulkan_gpu(profile) {
        return false;
    }
    let combined = format!(
        "{} {} {}",
        profile.adapter_name, profile.driver, profile.driver_info
    )
    .to_ascii_lowercase();

    // Qualcomm Adreno 640+ / 7xx / 8xx (excludes budget 610/612/616/618/619/620/630).
    if let Some(model) = extract_first_number_after(&combined, "adreno") {
        return model >= 640;
    }
    // ARM Immortalis (Valhall Gen4/5th Gen flagship) and Mali-G1 Ultra/Premium/Pro (Lumex 2025+).
    if combined.contains("immortalis")
        || combined.contains("mali-g1-ultra")
        || combined.contains("mali-g1-premium")
        || combined.contains("mali-g1-pro")
    {
        return true;
    }
    // ARM Mali Valhall G77+ / G78 / G710 / G715 / G720 / G725.
    if combined.contains("mali-g") {
        if let Some(model) = extract_first_number_after(&combined, "mali-g") {
            return model == 77 || model == 78 || model >= 710;
        }
    }
    // Samsung Xclipse 920+ (AMD RDNA2/3 mobile).
    if let Some(model) = extract_first_number_after(&combined, "xclipse") {
        return model >= 920;
    }
    false
}

/// Pure, deterministic Android Vulkan vs GLES 3.2 policy evaluator.
pub fn evaluate_android_vulkan_policy(
    policy: AndroidBackendPolicy,
    profile: &AndroidDeviceProfile,
    watchdog: WatchdogState,
) -> AndroidVulkanDecision {
    match watchdog {
        WatchdogState::Pending => {
            return AndroidVulkanDecision::UseGles {
                reason: "watchdog-previous-crash",
            };
        }
        WatchdogState::Failed => {
            return AndroidVulkanDecision::UseGles {
                reason: "watchdog-previous-failure",
            };
        }
        WatchdogState::Unknown | WatchdogState::Ok => {}
    }

    if is_known_broken_android_vulkan_gpu(profile) {
        return AndroidVulkanDecision::UseGles {
            reason: "gpu-known-broken-vulkan",
        };
    }

    let needs_selftest = watchdog != WatchdogState::Ok;

    match policy {
        AndroidBackendPolicy::Conservative => {
            match profile.api_level {
                Some(api) if api >= CONSERVATIVE_MIN_ANDROID_API => {}
                _ => {
                    return AndroidVulkanDecision::UseGles {
                        reason: "conservative-android-api-below-31",
                    };
                }
            }
            if !is_conservative_android_vulkan_gpu(profile) {
                return AndroidVulkanDecision::UseGles {
                    reason: "conservative-gpu-not-in-known-good-tier",
                };
            }
            AndroidVulkanDecision::AllowVulkan {
                reason: "conservative-all-checks-passed",
                needs_selftest,
            }
        }
        AndroidBackendPolicy::Permissive => {
            if let Some(api) = profile.api_level {
                if api < PERMISSIVE_MIN_ANDROID_API {
                    return AndroidVulkanDecision::UseGles {
                        reason: "permissive-android-api-below-29",
                    };
                }
            }
            AndroidVulkanDecision::AllowVulkan {
                reason: "permissive-default-vulkan",
                needs_selftest,
            }
        }
    }
}

/// File-backed crash watchdog persisted in the Android app cache directory.
pub struct AndroidVulkanWatchdog {
    path: PathBuf,
}

impl AndroidVulkanWatchdog {
    pub const FILE_NAME: &'static str = "forgeax-android-vulkan-probe.v1";

    pub fn in_dir(dir: &Path) -> Self {
        Self {
            path: dir.join(Self::FILE_NAME),
        }
    }

    pub fn read_state(&self, fingerprint: &str) -> WatchdogState {
        let Ok(raw) = fs::read_to_string(&self.path) else {
            return WatchdogState::Unknown;
        };
        let line = raw.lines().next().unwrap_or("").trim();
        let Some((status, recorded_fp)) = line.split_once('|') else {
            return WatchdogState::Unknown;
        };
        if recorded_fp != fingerprint {
            return WatchdogState::Unknown;
        }
        match status {
            "pending" => WatchdogState::Pending,
            "ok" => WatchdogState::Ok,
            "failed" => WatchdogState::Failed,
            _ => WatchdogState::Unknown,
        }
    }

    pub fn write_state(&self, fingerprint: &str, state: WatchdogState) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let tag = match state {
            WatchdogState::Unknown => "unknown",
            WatchdogState::Pending => "pending",
            WatchdogState::Ok => "ok",
            WatchdogState::Failed => "failed",
        };
        let mut file = fs::File::create(&self.path)?;
        writeln!(file, "{tag}|{fingerprint}")?;
        file.sync_all()?;
        Ok(())
    }
}

/// Reads Android SDK API level (`ro.build.version.sdk`) via Bionic system properties.
#[cfg(target_os = "android")]
pub fn query_android_api_level() -> Option<u32> {
    use std::ffi::{c_char, c_int, CStr};
    extern "C" {
        fn __system_property_get(name: *const c_char, value: *mut c_char) -> c_int;
    }
    const PROP_VALUE_MAX: usize = 92;
    let mut buf = [0u8; PROP_VALUE_MAX];
    let len = unsafe {
        __system_property_get(
            b"ro.build.version.sdk\0".as_ptr() as *const c_char,
            buf.as_mut_ptr() as *mut c_char,
        )
    };
    if len <= 0 {
        return None;
    }
    let cstr = CStr::from_bytes_until_nul(&buf).ok()?;
    cstr.to_str().ok()?.trim().parse::<u32>().ok()
}

#[cfg(not(target_os = "android"))]
pub fn query_android_api_level() -> Option<u32> {
    None
}

const SELFTEST_WGSL: &str = r#"
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  return vec4<f32>(p[idx], 0.0, 1.0);
}

@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.25, 0.75, 0.50, 1.0);
}
"#;

/// Executes a minimal 16x16 offscreen render + readback self-test to verify the
/// Vulkan driver can compile WGSL, run a render pass, and return expected pixels.
#[cfg(not(target_arch = "wasm32"))]
pub fn run_one_frame_selftest(device: &wgpu::Device, queue: &wgpu::Queue) -> Result<(), String> {
    const DIM: u32 = 16;
    const BYTES_PER_ROW: u32 = 256; // WebGPU COPY_BYTES_PER_ROW_ALIGNMENT

    let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("forgeax-android-selftest-wgsl"),
        source: wgpu::ShaderSource::Wgsl(SELFTEST_WGSL.into()),
    });
    let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("forgeax-android-selftest-layout"),
        bind_group_layouts: &[],
        immediate_size: 0,
    });
    let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("forgeax-android-selftest-pipeline"),
        layout: Some(&pipeline_layout),
        vertex: wgpu::VertexState {
            module: &shader,
            entry_point: Some("vs_main"),
            compilation_options: Default::default(),
            buffers: &[],
        },
        fragment: Some(wgpu::FragmentState {
            module: &shader,
            entry_point: Some("fs_main"),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState {
                format: wgpu::TextureFormat::Rgba8Unorm,
                blend: None,
                write_mask: wgpu::ColorWrites::ALL,
            })],
        }),
        primitive: wgpu::PrimitiveState::default(),
        depth_stencil: None,
        multisample: wgpu::MultisampleState::default(),
        multiview_mask: None,
        cache: None,
    });

    let target = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("forgeax-android-selftest-target"),
        size: wgpu::Extent3d {
            width: DIM,
            height: DIM,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let view = target.create_view(&wgpu::TextureViewDescriptor::default());
    let readback = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("forgeax-android-selftest-readback"),
        size: (BYTES_PER_ROW * DIM) as u64,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });

    let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("forgeax-android-selftest-encoder"),
    });
    {
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("forgeax-android-selftest-pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: None,
            occlusion_query_set: None,
            timestamp_writes: None,
            multiview_mask: None,
        });
        pass.set_pipeline(&pipeline);
        pass.draw(0..3, 0..1);
    }
    encoder.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture: &target,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &readback,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(BYTES_PER_ROW),
                rows_per_image: Some(DIM),
            },
        },
        wgpu::Extent3d {
            width: DIM,
            height: DIM,
            depth_or_array_layers: 1,
        },
    );
    queue.submit(Some(encoder.finish()));

    let slice = readback.slice(..);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |res| {
        let _ = tx.send(res);
    });
    let _ = device.poll(wgpu::PollType::wait_indefinitely());
    match rx.recv() {
        Ok(Ok(())) => {}
        Ok(Err(e)) => return Err(format!("selftest map_async failed: {e}")),
        Err(e) => return Err(format!("selftest map_async channel dropped: {e}")),
    }
    let data = slice
        .get_mapped_range()
        .map_err(|e| format!("selftest get_mapped_range failed: {e}"))?;
    let center = (8 * BYTES_PER_ROW + 8 * 4) as usize;
    let rgba = [
        data[center],
        data[center + 1],
        data[center + 2],
        data[center + 3],
    ];
    drop(data);
    readback.unmap();

    let close = |actual: u8, expected: u8| actual.abs_diff(expected) <= 8;
    if close(rgba[0], 64) && close(rgba[1], 191) && close(rgba[2], 128) && close(rgba[3], 255) {
        Ok(())
    } else {
        Err(format!(
            "selftest pixel mismatch: got rgba={rgba:?}, expected ~[64, 191, 128, 255]"
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(api_level: Option<u32>, name: &str, driver: &str, is_software: bool) -> AndroidDeviceProfile {
        AndroidDeviceProfile {
            api_level,
            adapter_name: name.to_owned(),
            driver: driver.to_owned(),
            driver_info: "v1".to_owned(),
            is_software,
        }
    }

    #[test]
    fn conservative_requires_all_conditions() {
        // Flagship Adreno 740 on Android 14 -> AllowVulkan (needs selftest on Unknown).
        let adreno740 = profile(Some(34), "Adreno (TM) 740", "Qualcomm", false);
        assert_eq!(
            evaluate_android_vulkan_policy(
                AndroidBackendPolicy::Conservative,
                &adreno740,
                WatchdogState::Unknown
            ),
            AndroidVulkanDecision::AllowVulkan {
                reason: "conservative-all-checks-passed",
                needs_selftest: true,
            }
        );

        // Same GPU on Android 11 (API 30) -> UseGles.
        let adreno740_old_os = profile(Some(30), "Adreno (TM) 740", "Qualcomm", false);
        assert_eq!(
            evaluate_android_vulkan_policy(
                AndroidBackendPolicy::Conservative,
                &adreno740_old_os,
                WatchdogState::Unknown
            ),
            AndroidVulkanDecision::UseGles {
                reason: "conservative-android-api-below-31",
            }
        );

        // Budget Adreno 619 on Android 13 -> UseGles under Conservative.
        let adreno619 = profile(Some(33), "Adreno (TM) 619", "Qualcomm", false);
        assert_eq!(
            evaluate_android_vulkan_policy(
                AndroidBackendPolicy::Conservative,
                &adreno619,
                WatchdogState::Unknown
            ),
            AndroidVulkanDecision::UseGles {
                reason: "conservative-gpu-not-in-known-good-tier",
            }
        );

        // Mali-G57 on Android 13 -> UseGles under Conservative.
        let mali_g57 = profile(Some(33), "Mali-G57 MC2", "ARM", false);
        assert_eq!(
            evaluate_android_vulkan_policy(
                AndroidBackendPolicy::Conservative,
                &mali_g57,
                WatchdogState::Unknown
            ),
            AndroidVulkanDecision::UseGles {
                reason: "conservative-gpu-not-in-known-good-tier",
            }
        );

        // Immortalis-G715, Mali-G78, Mali-G1-Ultra (Lumex), Xclipse 920 & Adreno 650 on Android 12+ -> AllowVulkan.
        for gpu in [
            "Immortalis-G715",
            "Mali-G78 MP24",
            "Mali-G1-Ultra MC12",
            "Samsung Xclipse 920",
            "Adreno 650",
        ] {
            let p = profile(Some(31), gpu, "vendor", false);
            assert!(
                matches!(
                    evaluate_android_vulkan_policy(
                        AndroidBackendPolicy::Conservative,
                        &p,
                        WatchdogState::Ok
                    ),
                    AndroidVulkanDecision::AllowVulkan {
                        needs_selftest: false,
                        ..
                    }
                ),
                "expected conservative Vulkan allowance for {gpu}"
            );
        }
    }

    #[test]
    fn permissive_allows_unless_known_broken_or_tripped() {
        // Mid-tier Adreno 619 on Android 11 -> AllowVulkan under Permissive.
        let adreno619 = profile(Some(30), "Adreno (TM) 619", "Qualcomm", false);
        assert_eq!(
            evaluate_android_vulkan_policy(
                AndroidBackendPolicy::Permissive,
                &adreno619,
                WatchdogState::Unknown
            ),
            AndroidVulkanDecision::AllowVulkan {
                reason: "permissive-default-vulkan",
                needs_selftest: true,
            }
        );

        // Unknown GPU with unknown API -> AllowVulkan under Permissive, UseGles under Conservative.
        let unknown = profile(None, "CustomGPU 100", "OEM", false);
        assert!(matches!(
            evaluate_android_vulkan_policy(
                AndroidBackendPolicy::Permissive,
                &unknown,
                WatchdogState::Unknown
            ),
            AndroidVulkanDecision::AllowVulkan { .. }
        ));
        assert!(matches!(
            evaluate_android_vulkan_policy(
                AndroidBackendPolicy::Conservative,
                &unknown,
                WatchdogState::Unknown
            ),
            AndroidVulkanDecision::UseGles { .. }
        ));

        // Known-broken GPUs -> UseGles even under Permissive.
        for bad in ["PowerVR Rogue GE8320", "Mali-T880", "Adreno (TM) 540", "Adreno (TM) 613", "SwiftShader Device"] {
            let p = profile(Some(33), bad, "vendor", false);
            assert_eq!(
                evaluate_android_vulkan_policy(
                    AndroidBackendPolicy::Permissive,
                    &p,
                    WatchdogState::Unknown
                ),
                AndroidVulkanDecision::UseGles {
                    reason: "gpu-known-broken-vulkan",
                },
                "expected permissive rejection for {bad}"
            );
        }

        // Pre-Android 10 (API 28) -> UseGles even under Permissive.
        let old_api = profile(Some(28), "Adreno (TM) 640", "Qualcomm", false);
        assert_eq!(
            evaluate_android_vulkan_policy(
                AndroidBackendPolicy::Permissive,
                &old_api,
                WatchdogState::Unknown
            ),
            AndroidVulkanDecision::UseGles {
                reason: "permissive-android-api-below-29",
            }
        );
    }

    #[test]
    fn watchdog_pending_or_failed_forces_gles_for_both_policies() {
        let flagship = profile(Some(34), "Adreno (TM) 750", "Qualcomm", false);
        for policy in [AndroidBackendPolicy::Conservative, AndroidBackendPolicy::Permissive] {
            assert_eq!(
                evaluate_android_vulkan_policy(policy, &flagship, WatchdogState::Pending),
                AndroidVulkanDecision::UseGles {
                    reason: "watchdog-previous-crash",
                }
            );
            assert_eq!(
                evaluate_android_vulkan_policy(policy, &flagship, WatchdogState::Failed),
                AndroidVulkanDecision::UseGles {
                    reason: "watchdog-previous-failure",
                }
            );
        }
    }

    #[test]
    fn watchdog_file_persists_and_invalidates_on_driver_change() {
        let dir = std::env::temp_dir().join(format!(
            "forgeax-android-watchdog-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let wd = AndroidVulkanWatchdog::in_dir(&dir);

        let p1 = profile(Some(34), "Adreno (TM) 740", "Qualcomm", false);
        let fp1 = p1.fingerprint();
        assert_eq!(wd.read_state(&fp1), WatchdogState::Unknown);

        wd.write_state(&fp1, WatchdogState::Pending).unwrap();
        assert_eq!(wd.read_state(&fp1), WatchdogState::Pending);

        wd.write_state(&fp1, WatchdogState::Ok).unwrap();
        assert_eq!(wd.read_state(&fp1), WatchdogState::Ok);

        // Driver update invalidates cached state and triggers fresh probe.
        let mut p2 = p1.clone();
        p2.driver_info = "v2-updated".to_owned();
        assert_eq!(wd.read_state(&p2.fingerprint()), WatchdogState::Unknown);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn one_frame_selftest_passes_on_real_wgpu_device() {
        let executor = crate::WgpuKernelExecutor::new_headless()
            .expect("headless wgpu executor should initialize on host GPU");
        executor
            .run_one_frame_selftest()
            .expect("1-frame offscreen render+readback selftest must pass");
    }
}
