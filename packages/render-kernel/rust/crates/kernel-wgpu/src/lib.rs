//! Native Rust wgpu 30 backend and dedicated OS render thread for ForgeAX RenderKernel.
//! Consumes the exact same `PHYS_*` resolved command stream produced by `kernel-core`.

pub mod android_policy;
pub mod env_pmrem;
pub mod executor;
pub mod hzb_occlusion;
pub mod pass_timing;
pub mod platform_log;
#[cfg(not(target_arch = "wasm32"))]
pub mod pipeline_cache;
#[cfg(not(target_arch = "wasm32"))]
pub mod present_mode;
#[cfg(not(target_arch = "wasm32"))]
pub mod spirv_cache;
pub mod rt_skinning;
pub mod scene_accel;
pub mod scene_accel_cull;
pub mod scene_gpu;
#[cfg(not(target_arch = "wasm32"))]
pub mod surface_cache;
#[cfg(not(target_arch = "wasm32"))]
pub mod surface_cache_card_build;
#[cfg(not(target_arch = "wasm32"))]
pub(crate) mod surface_cache_protocol;
pub(crate) mod shader_label;
pub(crate) mod staging_ring;
#[cfg(not(target_arch = "wasm32"))]
pub mod thread;
pub mod types;
#[cfg(feature = "vello-gpu")]
pub mod ui_backdrop_blur;
#[cfg(feature = "vello-gpu")]
pub mod ui_compositor;
#[cfg(feature = "vello-gpu")]
pub mod ui_oracle;
pub mod xr_presentation;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod xr_calibration_tests;

pub use android_policy::{
    evaluate_android_vulkan_policy, is_conservative_android_vulkan_gpu,
    is_known_broken_android_vulkan_gpu, query_android_api_level, AndroidBackendPolicy,
    AndroidDeviceProfile, AndroidVulkanDecision, AndroidVulkanWatchdog, WatchdogState,
};
#[cfg(not(target_arch = "wasm32"))]
pub use android_policy::{probe_adapter_info, run_one_frame_selftest};
pub use executor::{SPLIT_STREAM_MASK_TAG_BIT, WgpuKernelExecutor};
#[cfg(feature = "vello-gpu")]
pub use executor::PendingVelloGpuUi;
#[cfg(not(target_arch = "wasm32"))]
pub use executor::set_wgsl_harvest_dir;
#[cfg(not(target_arch = "wasm32"))]
pub use pipeline_cache::{resolve_pipeline_cache_dir, set_pipeline_cache_dir};
#[cfg(not(target_arch = "wasm32"))]
pub use present_mode::{
    parse_present_mode, resolve_preferred_present_mode, select_surface_present_mode,
    set_preferred_present_mode, set_preferred_present_mode_str,
};
#[cfg(not(target_arch = "wasm32"))]
pub use spirv_cache::{
    clear_aot_spirv_packs, register_aot_spirv_pack_bytes, set_aot_spirv_pack_path,
    set_aot_spirv_pack_path_opt,
    CachedSpirvPair, SpirvCacheKey, SpirvCacheStats, SpirvPackArchive, SpirvPackBuilder,
    SpirvPackError, SpirvPackHeader, SpirvTargetProfile,
};
#[cfg(all(
    not(target_arch = "wasm32"),
    any(target_os = "android", target_os = "linux", feature = "aot-spv-bake")
))]
pub use spirv_cache::compile_wgsl_to_separate_spirv;
pub use rt_skinning::SkinnedRtStats;
pub use scene_accel::{
    RayQueryCaps, SceneAccelStats, SceneRtCullConfig, RT_INSTANCE_MASK_MASKED,
    RT_INSTANCE_MASK_OPAQUE, RT_INSTANCE_MASK_TRANSPARENT, SCENE_RT_INSTANCE_STRIDE_BYTES,
};
pub use scene_gpu::{Scene4BglState, SceneSyncStats};
#[cfg(not(target_arch = "wasm32"))]
pub use surface_cache::SurfaceCacheStats;
#[cfg(not(target_arch = "wasm32"))]
pub use thread::DedicatedNativeRenderThread;
#[cfg(feature = "vello-gpu")]
pub use ui_backdrop_blur::UiBackdropBlurRect;
#[cfg(feature = "vello-gpu")]
pub use ui_compositor::{
    PendingUiCompositorRaster, UiActiveTile, UiActiveVectorLayer, UiClipNode, UiCompositorOp,
    UiCompositorPlan, UiEffectNode, UiPropertyTrees, UiRasterAtlasCopy, UiRasterBatchPlan,
    UiRasterTarget, UiScrollNode, UiTileKey, UiTransformNode, UI_TILE_SIZE,
};
#[cfg(not(target_arch = "wasm32"))]
pub use types::{NativeMeshCardBounds, NativeMeshCardLayout, NativeMeshCardProjection};
pub use types::{
    format_to_webgpu_str, NativeBufferDesc, NativeColorTargetDesc, NativeCullRequest,
    NativeCullSummary, NativeDepthStencilDesc, NativeFrameReceipt, NativeKernelError,
    NativeMaterialDesc, NativeMeshDesc, NativeSamplerDesc, NativeShaderProgramDesc,
    NativeSubmeshDesc, NativeTextureDesc, NativeThreadStats, NativeVertexAttribute,
    NativeVertexBufferLayout,
};
pub use xr_presentation::{
    FakeOpenXrDriver, OpenXrError, OpenXrExecutedFrame, OpenXrFrameDriver, OpenXrFrameSubmitDesc,
    OpenXrPresentationState, OpenXrSessionState, OpenXrSwapchainImage, OpenXrUiLayerSwapchain,
    OpenXrWaitedFrame,
};

use forgeax_render_kernel_core::RenderKernelCore;

/// Convenience helper pairing `RenderKernelCore` with `WgpuKernelExecutor`.
pub fn run_core_frame_on_wgpu(
    core: &mut RenderKernelCore,
    executor: &mut WgpuKernelExecutor,
    input_cmds: &[u32],
    uniform_bytes: &[u8],
) -> Result<u32, NativeKernelError> {
    core.submit_frame(input_cmds)
        .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))?;
    executor.set_occlusion_plan(core.occlusion_slots, &core.occlusion_draws);
    executor.sync_scene_gpu_buffers(&mut core.scene, &core.draw_instance_rows);
    executor.prepare_scene_acceleration(&core.scene, &core.resolved_phys_cmds, 0xFFFF_FFFF)?;
    executor.execute_physical_stream(&core.resolved_phys_cmds, uniform_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use forgeax_render_kernel_core::planner::{
        cmd_header, CMD_ACQUIRE_TEMP_TEX, CMD_BEGIN_COMPUTE_PASS, CMD_BEGIN_RENDER_PASS,
        CMD_DEF_BINDING_SET, CMD_DISPATCH, CMD_DRAW_FULLSCREEN, CMD_DRAW_RENDERERS,
        CMD_END_COMPUTE_PASS, CMD_END_RENDER_PASS, TEMP_TEXTURE_TAG_BIT,
    };
    use forgeax_render_kernel_core::scene::{
        DELTA_FLAG_BASELINE, OBJ_FLAG_FRUSTUM_CULLED, OBJ_FLAG_VISIBLE, OP_SET_TRANSFORMS,
        OP_UPSERT_OBJECTS, SCENE_DELTA_MAGIC, SCENE_DELTA_VERSION,
    };

    const WGSL_TRI: &str = r#"
@vertex
fn vs_main(@location(0) pos: vec3<f32>) -> @builtin(position) vec4<f32> {
  return vec4<f32>(pos, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.2, 0.8, 0.4, 1.0);
}
"#;

    const WGSL_FULLSCREEN_SWIZZLE: &str = r#"
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var srcSampler: sampler;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c = textureSample(srcTex, srcSampler, in.uv);
  return vec4<f32>(c.g, c.r, c.b, 1.0);
}
"#;

    const WGSL_COMPUTE_DOUBLE: &str = r#"
@group(0) @binding(0) var<storage, read_write> data: array<u32>;
@compute @workgroup_size(4)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  data[gid.x] = data[gid.x] * 2u + 7u;
}
"#;

    fn build_single_object_delta(mesh_id: u32, mat_id: u32) -> Vec<u8> {
        let mut payload = Vec::new();
        // Op 1: OP_UPSERT_OBJECTS (1 object, 56 bytes)
        payload.extend_from_slice(&(OP_UPSERT_OBJECTS as u32).to_le_bytes());
        payload.extend_from_slice(&1u32.to_le_bytes());
        payload.extend_from_slice(&1u32.to_le_bytes()); // object_id
        payload.extend_from_slice(&mesh_id.to_le_bytes());
        payload.extend_from_slice(&1u32.to_le_bytes()); // sub_start=0, sub_count=1
        payload.extend_from_slice(&mat_id.to_le_bytes());
        payload.extend_from_slice(&1u32.to_le_bytes()); // layer_mask
        payload.extend_from_slice(&(OBJ_FLAG_VISIBLE | OBJ_FLAG_FRUSTUM_CULLED).to_le_bytes());
        payload.extend_from_slice(&0u32.to_le_bytes()); // skin_slot
        payload.extend_from_slice(&((1000u32 << 16) | 1u32).to_le_bytes()); // queue=1000, entity_order=1
        for f in [-1.0f32, -1.0, -1.0, 1.0, 1.0, 1.0] {
            payload.extend_from_slice(&f.to_le_bytes());
        }

        // Op 2: OP_SET_TRANSFORMS (1 object: 4-byte id + 64-byte mat4)
        payload.extend_from_slice(&(OP_SET_TRANSFORMS as u32).to_le_bytes());
        payload.extend_from_slice(&1u32.to_le_bytes());
        payload.extend_from_slice(&1u32.to_le_bytes());
        let mat: [f32; 16] = [
            1.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            0.0, 0.0, 0.5, 1.0,
        ];
        for f in mat {
            payload.extend_from_slice(&f.to_le_bytes());
        }

        // 64-byte FXK1 header
        let mut out = Vec::with_capacity(64 + payload.len());
        out.extend_from_slice(&SCENE_DELTA_MAGIC.to_le_bytes()); // 0
        out.extend_from_slice(&SCENE_DELTA_VERSION.to_le_bytes()); // 4
        out.extend_from_slice(&1u32.to_le_bytes()); // 8: epoch
        out.extend_from_slice(&1u32.to_le_bytes()); // 12: revision
        out.extend_from_slice(&0u32.to_le_bytes()); // 16: base_revision
        out.extend_from_slice(&DELTA_FLAG_BASELINE.to_le_bytes()); // 20: flags
        out.extend_from_slice(&2u32.to_le_bytes()); // 24: op_count
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes()); // 28: payload_bytes
        out.extend_from_slice(&0.0f64.to_le_bytes()); // 32: elapsed
        out.extend_from_slice(&0.016f64.to_le_bytes()); // 40: delta
        out.extend_from_slice(&0.0f64.to_le_bytes()); // 48: sample_time
        out.extend_from_slice(&0u32.to_le_bytes()); // 56: sort_config_bits
        out.extend_from_slice(&0u32.to_le_bytes()); // 60: reserved
        out.extend_from_slice(&payload);
        out
    }

    #[test]
    fn native_thread_two_pass_render_and_pixel_readback_matches_dawn() {
        let Ok(rt) = DedicatedNativeRenderThread::spawn_headless(2) else {
            return;
        };
        let verts: [f32; 9] = [-1.0, -1.0, 0.5, 3.0, -1.0, 0.5, -1.0, 3.0, 0.5];
        let indices: [u16; 3] = [0, 1, 2];
        let vbytes: Vec<u8> = verts.iter().flat_map(|f| f.to_le_bytes()).collect();
        let ibytes: Vec<u8> = indices.iter().flat_map(|i| i.to_le_bytes()).collect();

        let mesh = rt
            .create_mesh(
                NativeMeshDesc {
                    vertex_layout_id: 1,
                    vertex_count: 3,
                    index_count: 3,
                    is_uint32_index: false,
                    topology: 0,
                    submeshes: Vec::new(),
                    vertex_streams: Vec::new(),
                    label: Some("quad-tri".to_owned()),
                    ..Default::default()
                },
                vbytes,
                Some(ibytes),
            )
            .unwrap();
        let tri_shader = rt
            .register_shader_program(NativeShaderProgramDesc {
                code: WGSL_TRI.to_owned(),
                vertex_entry_point: Some("vs_main".to_owned()),
                fragment_entry_point: Some("fs_main".to_owned()),
                compute_entry_point: None,
                layout_family_id: 1,
                vertex_buffer_layouts: vec![NativeVertexBufferLayout {
                    array_stride: 12,
                    step_mode: None,
                    attributes: vec![NativeVertexAttribute {
                        format: "float32x3".to_owned(),
                        offset: 0,
                        shader_location: 0,
                    }],
                }],
                color_formats: vec!["rgba8unorm".to_owned()],
                depth_format: None,
                sample_count: 1,
                blend_mode: None,
                primitive_topology: None,
                label: Some("tri-green".to_owned()),
                ..Default::default()
            })
            .unwrap();
        let post_shader = rt
            .register_shader_program(NativeShaderProgramDesc {
                code: WGSL_FULLSCREEN_SWIZZLE.to_owned(),
                vertex_entry_point: Some("vs_main".to_owned()),
                fragment_entry_point: Some("fs_main".to_owned()),
                compute_entry_point: None,
                layout_family_id: 0,
                vertex_buffer_layouts: vec![],
                color_formats: vec!["rgba8unorm".to_owned()],
                depth_format: None,
                sample_count: 1,
                blend_mode: None,
                primitive_topology: None,
                label: Some("swizzle-post".to_owned()),
                ..Default::default()
            })
            .unwrap();
        let sampler = rt.create_sampler(NativeSamplerDesc::default()).unwrap();
        let mat = rt
            .create_material(
                NativeMaterialDesc {
                    shader_program_id: tri_shader,
                    layout_family_id: 1,
                    render_state_bits: 1,
                    variant_flags: 0,
                    queue: 1000,
                    base_color_texture_id: None,
                    normal_texture_id: None,
                    metallic_roughness_texture_id: None,
                    emissive_texture_id: None,
                    occlusion_texture_id: None,
                    sampler_id: None,
                    dynamic_texture_ids: Vec::new(),
                    custom_bindings: Vec::new(),
                    label: Some("mat0".to_owned()),
                },
                vec![0u8; 16],
            )
            .unwrap();

        let delta = build_single_object_delta(mesh, mat);
        assert_eq!(rt.commit_scene_delta(delta).unwrap(), 1);

        let draw_frame = |frame_id| {
            rt.begin_frame(frame_id, 32, 32).unwrap();
            let cull = rt
                .cull(NativeCullRequest {
                    view_proj: [
                        1.0, 0.0, 0.0, 0.0,
                        0.0, 1.0, 0.0, 0.0,
                        0.0, 0.0, 1.0, 0.0,
                        0.0, 0.0, 0.0, 1.0,
                    ],
                    camera_pos: [0.0, 0.0, 0.0],
                    layer_mask: 0xFFFF_FFFF,
                    flags: 0,
                    lod_bias: 0.0,
                })
                .unwrap();
            assert_eq!(cull.visible_opaque_count, 1);

            let scene_color = TEMP_TEXTURE_TAG_BIT | 1;
            let final_color = TEMP_TEXTURE_TAG_BIT | 2;
            let tex_usage = (wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_SRC)
                .bits();

            let cmds = vec![
                // Temp textures
                cmd_header(CMD_ACQUIRE_TEMP_TEX, 7),
                scene_color,
                1 | (1 << 8),
                32,
                32,
                1 | (1 << 16),
                tex_usage,
                cmd_header(CMD_ACQUIRE_TEMP_TEX, 7),
                final_color,
                1 | (1 << 8),
                32,
                32,
                1 | (1 << 16),
                tex_usage,
                // Pass 1: draw triangle into scene_color
                cmd_header(CMD_BEGIN_RENDER_PASS, 11),
                1,
                1,
                scene_color,
                0,
                0,
                0,
                0.0f32.to_bits(),
                0.0f32.to_bits(),
                0.0f32.to_bits(),
                1.0f32.to_bits(),
                cmd_header(CMD_DRAW_RENDERERS, 11),
                cull.cull_id,
                1 | (1 << 8) | (1 << 16), // PASS_TAG_FORWARD_OPAQUE, SORT_MATERIAL_PSO, INSTANCING
                0 | (2500 << 16),
                0xFFFF_FFFF,
                0,
                0,
                0,
                0,
                0,
                1,
                cmd_header(CMD_END_RENDER_PASS, 1),
                // Binding set 1: binding 0 = scene_color (texture=0), binding 1 = sampler (sampler=4)
                cmd_header(CMD_DEF_BINDING_SET, 9),
                1,
                2,
                0 | (0 << 16),
                scene_color,
                0,
                1 | (4 << 16),
                sampler,
                0,
                // Pass 2: fullscreen swizzle into final_color
                cmd_header(CMD_BEGIN_RENDER_PASS, 11),
                2,
                1,
                final_color,
                0,
                0,
                0,
                0.0f32.to_bits(),
                0.0f32.to_bits(),
                0.0f32.to_bits(),
                1.0f32.to_bits(),
                cmd_header(CMD_DRAW_FULLSCREEN, 5),
                post_shader,
                1,
                0,
                0,
                cmd_header(CMD_END_RENDER_PASS, 1),
            ];

            let receipt = rt.submit_frame_sync(cmds, vec![]).unwrap();
            assert_eq!(receipt.executed_passes, 2);
            assert_eq!(receipt.submitted_draw_count, 2);

            let (w, h, pixels) = rt.readback_pool_texture(2).unwrap();
            assert_eq!((w, h), (32, 32));
            pixels
        };
        let pixels = draw_frame(1);
        let off = (16 * 32 + 16) * 4;
        // Swizzled (0.8, 0.2, 0.4, 1.0) => ~(204, 51, 102, 255) — identical to Dawn GPU test!
        assert!((pixels[off] as i32 - 204).abs() <= 2, "R={}", pixels[off]);
        assert!((pixels[off + 1] as i32 - 51).abs() <= 2, "G={}", pixels[off + 1]);
        assert!((pixels[off + 2] as i32 - 102).abs() <= 2, "B={}", pixels[off + 2]);
        assert_eq!(pixels[off + 3], 255);

        // Keep the mesh and draw list fixed. Only the slot-0 override changes.
        let displaced: Vec<u8> = verts
            .chunks_exact(3)
            .flat_map(|p| [p[0] + 4.0, p[1], p[2]])
            .flat_map(f32::to_le_bytes)
            .collect();
        let output = rt
            .create_buffer(
                NativeBufferDesc {
                    size: displaced.len() as u32,
                    usage: (wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST).bits(),
                    label: Some("deformed-vertices".to_owned()),
                },
                Some(displaced),
            )
            .unwrap();
        rt.set_mesh_external_vertex_buffer(mesh, Some(output)).unwrap();
        let moved = draw_frame(2);
        assert_eq!(&moved[off..off + 4], &[0, 0, 0, 255]);
        rt.set_mesh_external_vertex_buffer(mesh, None).unwrap();
        rt.destroy_buffer(output).unwrap();
        let restored = draw_frame(3);
        assert_eq!(restored, pixels);
    }

    #[test]
    fn native_thread_compute_dispatch_and_async_pipelined_60_frames() {
        let Ok(rt) = DedicatedNativeRenderThread::spawn_headless(2) else {
            return;
        };
        let cs = rt
            .register_shader_program(NativeShaderProgramDesc {
                code: WGSL_COMPUTE_DOUBLE.to_owned(),
                vertex_entry_point: None,
                fragment_entry_point: None,
                compute_entry_point: Some("cs_main".to_owned()),
                layout_family_id: 0,
                vertex_buffer_layouts: vec![],
                color_formats: vec![],
                depth_format: None,
                sample_count: 1,
                blend_mode: None,
                primitive_topology: None,
                label: Some("compute-double".to_owned()),
                ..Default::default()
            })
            .unwrap();
        let initial: Vec<u8> = [1u32, 2, 3, 4]
            .iter()
            .flat_map(|v| v.to_le_bytes())
            .collect();
        let buf = rt
            .create_buffer(
                NativeBufferDesc {
                    size: 16,
                    usage: (wgpu::BufferUsages::STORAGE
                        | wgpu::BufferUsages::COPY_SRC
                        | wgpu::BufferUsages::COPY_DST)
                        .bits(),
                    label: Some("cs-buf".to_owned()),
                },
                Some(initial),
            )
            .unwrap();

        let cmds = vec![
            cmd_header(CMD_DEF_BINDING_SET, 6),
            1,
            1,
            0 | (3 << 16), // binding 0 = buffer (kind=3)
            buf,
            0,
            cmd_header(CMD_BEGIN_COMPUTE_PASS, 2),
            1,
            cmd_header(CMD_DISPATCH, 8),
            cs,
            1,
            0,
            0,
            1,
            1,
            1,
            cmd_header(CMD_END_COMPUTE_PASS, 1),
        ];

        // Run 1 compute pass synchronously and verify GPU results
        rt.begin_frame(1, 16, 16).unwrap();
        let receipt = rt.submit_frame_sync(cmds.clone(), vec![]).unwrap();
        assert_eq!(receipt.executed_passes, 1);
        let out_bytes = rt.readback_buffer(buf, 0, 16).unwrap();
        let out_u32: Vec<u32> = out_bytes
            .chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect();
        assert_eq!(out_u32, vec![9, 11, 13, 15]);

        // Now pipeline 60 frames asynchronously onto the dedicated OS render thread!
        for frame in 2..=61u64 {
            rt.submit_pipelined_frame_async(frame, 16, 16, None, vec![], vec![], vec![])
                .unwrap();
        }
        rt.flush().unwrap();
        let stats = rt.stats();
        assert_eq!(stats.submitted_frames, 61);
        assert_eq!(stats.completed_frames, 61);
        assert_eq!(stats.last_completed_frame_id, 61);
        assert_eq!(stats.in_flight_frames, 0);
    }

    const WGSL_4BGL_LIT: &str = r#"
struct ViewUniform {
  view_proj: mat4x4<f32>,
  ambient: vec4<f32>,
};
struct MaterialUniform {
  albedo: vec4<f32>,
};
struct SceneObjectGpu {
  world: mat4x4<f32>,
  params0: vec4<f32>,
  params1: vec4<f32>,
};
struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
  extra: vec4<f32>,
  source_ext: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_n: vec3<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let row = s_instance_rows[inst];
  let obj = s_objects[row];
  let world_pos = obj.world * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * world_pos;
  out.world_n = normalize((obj.world * vec4<f32>(normal, 0.0)).xyz);
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let light = s_lights[0];
  let ldir = normalize(-light.direction_intensity.xyz);
  let ndotl = max(dot(normalize(in.world_n), ldir), 0.0);
  let lit = u_mat.albedo.rgb * (u_view.ambient.rgb + light.color_outer_cos.rgb * light.direction_intensity.w * ndotl);
  return vec4<f32>(saturate(lit), 1.0);
}
"#;

    fn pack_fxk1(epoch: u32, rev: u32, base_rev: u32, flags: u32, op_count: u32, payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(64 + payload.len());
        out.extend_from_slice(&SCENE_DELTA_MAGIC.to_le_bytes());
        out.extend_from_slice(&SCENE_DELTA_VERSION.to_le_bytes());
        out.extend_from_slice(&epoch.to_le_bytes());
        out.extend_from_slice(&rev.to_le_bytes());
        out.extend_from_slice(&base_rev.to_le_bytes());
        out.extend_from_slice(&flags.to_le_bytes());
        out.extend_from_slice(&op_count.to_le_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&0.0f64.to_le_bytes());
        out.extend_from_slice(&0.016f64.to_le_bytes());
        out.extend_from_slice(&0.0f64.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(payload);
        out
    }

    fn translation_mat4(tx: f32, ty: f32, tz: f32) -> [f32; 16] {
        [
            1.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            tx, ty, tz, 1.0,
        ]
    }

    #[test]
    fn native_thread_4bgl_3d_lit_scene_and_incremental_dirty_sync() {
        use forgeax_render_kernel_core::pso::LAYOUT_FAMILY_SCENE_4BGL;
        use forgeax_render_kernel_core::scene::{OP_SET_LIGHTS, OP_UPDATE_MATERIAL_PARAMS};

        let Ok(rt) = DedicatedNativeRenderThread::spawn_headless(2) else {
            return;
        };

        // Unit quad in XY plane centered at origin (half-extent 0.25), facing +Z (normal = 0,0,1).
        let verts: [f32; 24] = [
            -0.25, -0.25, 0.0, 0.0, 0.0, 1.0,
             0.25, -0.25, 0.0, 0.0, 0.0, 1.0,
             0.25,  0.25, 0.0, 0.0, 0.0, 1.0,
            -0.25,  0.25, 0.0, 0.0, 0.0, 1.0,
        ];
        let indices: [u16; 6] = [0, 1, 2, 0, 2, 3];
        let vbytes: Vec<u8> = verts.iter().flat_map(|f| f.to_le_bytes()).collect();
        let ibytes: Vec<u8> = indices.iter().flat_map(|i| i.to_le_bytes()).collect();

        let mesh = rt
            .create_mesh(
                NativeMeshDesc {
                    vertex_layout_id: 2,
                    vertex_count: 4,
                    index_count: 6,
                    is_uint32_index: false,
                    topology: 0,
                    submeshes: Vec::new(),
                    vertex_streams: Vec::new(),
                    label: Some("lit-quad".to_owned()),
                    ..Default::default()
                },
                vbytes,
                Some(ibytes),
            )
            .unwrap();

        let shader = rt
            .register_shader_program(NativeShaderProgramDesc {
                code: WGSL_4BGL_LIT.to_owned(),
                vertex_entry_point: Some("vs_main".to_owned()),
                fragment_entry_point: Some("fs_main".to_owned()),
                compute_entry_point: None,
                layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
                vertex_buffer_layouts: vec![NativeVertexBufferLayout {
                    array_stride: 24,
                    step_mode: None,
                    attributes: vec![
                        NativeVertexAttribute {
                            format: "float32x3".to_owned(),
                            offset: 0,
                            shader_location: 0,
                        },
                        NativeVertexAttribute {
                            format: "float32x3".to_owned(),
                            offset: 12,
                            shader_location: 1,
                        },
                    ],
                }],
                color_formats: vec!["rgba8unorm".to_owned()],
                depth_format: None,
                sample_count: 1,
                blend_mode: None,
                primitive_topology: None,
                label: Some("lit-4bgl".to_owned()),
                ..Default::default()
            })
            .unwrap();

        let red_bytes: Vec<u8> = [0.8f32, 0.2, 0.2, 1.0]
            .iter()
            .flat_map(|f| f.to_le_bytes())
            .collect();
        let blue_bytes: Vec<u8> = [0.2f32, 0.4, 0.9, 1.0]
            .iter()
            .flat_map(|f| f.to_le_bytes())
            .collect();

        let mat_red = rt
            .create_material(
                NativeMaterialDesc {
                    shader_program_id: shader,
                    layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
                    render_state_bits: 1,
                    variant_flags: 0,
                    queue: 1000,
                    base_color_texture_id: None,
                    normal_texture_id: None,
                    metallic_roughness_texture_id: None,
                    emissive_texture_id: None,
                    occlusion_texture_id: None,
                    sampler_id: None,
                    dynamic_texture_ids: Vec::new(),
                    custom_bindings: Vec::new(),
                    label: Some("mat-red".to_owned()),
                },
                red_bytes,
            )
            .unwrap();
        let mat_blue = rt
            .create_material(
                NativeMaterialDesc {
                    shader_program_id: shader,
                    layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
                    render_state_bits: 1,
                    variant_flags: 0,
                    queue: 1000,
                    base_color_texture_id: None,
                    normal_texture_id: None,
                    metallic_roughness_texture_id: None,
                    emissive_texture_id: None,
                    occlusion_texture_id: None,
                    sampler_id: None,
                    dynamic_texture_ids: Vec::new(),
                    custom_bindings: Vec::new(),
                    label: Some("mat-blue".to_owned()),
                },
                blue_bytes,
            )
            .unwrap();

        // Interleave 4 objects across mat_red and mat_blue so rows [0,2] and [1,3] are
        // non-contiguous, proving Group 3 instance_rows indirection works on real Metal GPU!
        let mut payload = Vec::new();
        payload.extend_from_slice(&(OP_UPSERT_OBJECTS as u32).to_le_bytes());
        payload.extend_from_slice(&4u32.to_le_bytes());
        let objs = [
            (1u32, mat_red, 1u32),
            (2u32, mat_blue, 2u32),
            (3u32, mat_red, 3u32),
            (4u32, mat_blue, 4u32),
        ];
        for (oid, mid, order) in objs {
            payload.extend_from_slice(&oid.to_le_bytes());
            payload.extend_from_slice(&mesh.to_le_bytes());
            payload.extend_from_slice(&1u32.to_le_bytes());
            payload.extend_from_slice(&mid.to_le_bytes());
            payload.extend_from_slice(&1u32.to_le_bytes());
            payload.extend_from_slice(&(OBJ_FLAG_VISIBLE | OBJ_FLAG_FRUSTUM_CULLED).to_le_bytes());
            payload.extend_from_slice(&0u32.to_le_bytes());
            payload.extend_from_slice(&((1000u32 << 16) | order).to_le_bytes());
            for f in [-0.25f32, -0.25, -0.1, 0.25, 0.25, 0.1] {
                payload.extend_from_slice(&f.to_le_bytes());
            }
        }
        payload.extend_from_slice(&(OP_SET_TRANSFORMS as u32).to_le_bytes());
        payload.extend_from_slice(&4u32.to_le_bytes());
        for oid in [1u32, 2, 3, 4] {
            payload.extend_from_slice(&oid.to_le_bytes());
        }
        let mats = [
            translation_mat4(-0.5, 0.0, 0.5),  // obj 1 (red): left center
            translation_mat4(0.5, 0.0, 0.5),   // obj 2 (blue): right center
            translation_mat4(-0.5, 0.6, 0.5),  // obj 3 (red): top left
            translation_mat4(0.5, -0.6, 0.5),  // obj 4 (blue): bottom right
        ];
        for m in mats {
            for f in m {
                payload.extend_from_slice(&f.to_le_bytes());
            }
        }
        // Directional light shining along (0, 0, -1), intensity 1.0, white (1, 1, 1)
        payload.extend_from_slice(&(OP_SET_LIGHTS as u32).to_le_bytes());
        payload.extend_from_slice(&1u32.to_le_bytes());
        payload.extend_from_slice(&1u32.to_le_bytes()); // light_id
        payload.extend_from_slice(&0u32.to_le_bytes()); // kind=0 (dir), cast_shadow=0
        payload.extend_from_slice(&0xFFFF_FFFFu32.to_le_bytes()); // layer_mask
        payload.extend_from_slice(&0.0f32.to_le_bytes()); // range
        for f in [0.0f32, 0.0, 0.0, 1.0] {
            payload.extend_from_slice(&f.to_le_bytes()); // pos + intensity
        }
        for f in [0.0f32, 0.0, -1.0, 0.0] {
            payload.extend_from_slice(&f.to_le_bytes()); // dir + outer_cone_cos
        }
        for f in [1.0f32, 1.0, 1.0, 0.0] {
            payload.extend_from_slice(&f.to_le_bytes()); // color + pad
        }
        for f in [0.0f32; 8] {
            payload.extend_from_slice(&f.to_le_bytes()); // extra + source extent
        }

        let baseline = pack_fxk1(1, 1, 0, DELTA_FLAG_BASELINE, 3, &payload);
        assert_eq!(rt.commit_scene_delta(baseline).unwrap(), 1);

        // Place ViewUniform at dynamic offset 256 bytes to verify Group 0 dynamic offset!
        let mut uniform_bytes = vec![0u8; 256 + 80];
        let view_proj = translation_mat4(0.0, 0.0, 0.0);
        for (i, f) in view_proj.iter().enumerate() {
            uniform_bytes[256 + i * 4..256 + (i + 1) * 4].copy_from_slice(&f.to_le_bytes());
        }
        // ambient = (0, 0, 0, 0) so output comes purely from directional light * albedo.

        let target = TEMP_TEXTURE_TAG_BIT | 1;
        let tex_usage = (wgpu::TextureUsages::RENDER_ATTACHMENT
            | wgpu::TextureUsages::COPY_SRC)
            .bits();

        let make_cmds = |cull_id: u32| {
            vec![
                cmd_header(CMD_ACQUIRE_TEMP_TEX, 7),
                target,
                1 | (1 << 8),
                64,
                64,
                1 | (1 << 16),
                tex_usage,
                cmd_header(CMD_BEGIN_RENDER_PASS, 11),
                1,
                1,
                target,
                0,
                0,
                0,
                0.0f32.to_bits(),
                0.0f32.to_bits(),
                0.0f32.to_bits(),
                1.0f32.to_bits(),
                cmd_header(CMD_DRAW_RENDERERS, 11),
                cull_id,
                0 | (3 << 8) | (1 << 16), // PASS_TAG_FORWARD_OPAQUE, SORT_MATERIAL_PSO, INSTANCING
                0 | (2500 << 16),
                0xFFFF_FFFF,
                256, // view_uniform_off = 256!
                80,  // view_uniform_len
                0,
                0,
                0,
                1,
                cmd_header(CMD_END_RENDER_PASS, 1),
            ]
        };

        // Frame 1: full baseline upload + 2 instanced draw calls (one per material)
        rt.begin_frame(1, 64, 64).unwrap();
        let cull1 = rt
            .cull(NativeCullRequest {
                view_proj,
                camera_pos: [0.0, 0.0, 0.0],
                layer_mask: 0xFFFF_FFFF,
                flags: 0,
                lod_bias: 0.0,
            })
            .unwrap();
        assert_eq!(cull1.visible_opaque_count, 4);
        let r1 = rt
            .submit_frame_sync(make_cmds(cull1.cull_id), uniform_bytes.clone())
            .unwrap();
        assert_eq!(r1.submitted_draw_count, 2); // 4 interleaved objects folded into 2 instanced draws!

        let (w, h, px1) = rt.readback_pool_texture(1).unwrap();
        assert_eq!((w, h), (64, 64));
        let left = (32 * 64 + 16) * 4;
        let center = (32 * 64 + 32) * 4;
        let right = (32 * 64 + 48) * 4;
        assert!((px1[left] as i32 - 204).abs() <= 2, "left R={}", px1[left]);
        assert!((px1[left + 1] as i32 - 51).abs() <= 2, "left G={}", px1[left + 1]);
        assert!((px1[left + 2] as i32 - 51).abs() <= 2, "left B={}", px1[left + 2]);
        assert_eq!(px1[center], 0); // center empty on frame 1
        assert!((px1[right] as i32 - 51).abs() <= 2, "right R={}", px1[right]);
        assert!((px1[right + 1] as i32 - 102).abs() <= 2, "right G={}", px1[right + 1]);
        assert!((px1[right + 2] as i32 - 230).abs() <= 2, "right B={}", px1[right + 2]);

        let s1 = rt.stats();
        assert_eq!(s1.dirty_rows_uploaded, 4);
        assert_eq!(s1.dirty_range_writes, 1);
        assert_eq!(s1.material_uploads, 0);

        // Frame 2: incremental delta moving ONLY obj 1 to center (0, 0, 0.5) and changing ONLY mat_red -> yellow!
        let mut delta2_payload = Vec::new();
        delta2_payload.extend_from_slice(&(OP_SET_TRANSFORMS as u32).to_le_bytes());
        delta2_payload.extend_from_slice(&1u32.to_le_bytes());
        delta2_payload.extend_from_slice(&1u32.to_le_bytes());
        for f in translation_mat4(0.0, 0.0, 0.5) {
            delta2_payload.extend_from_slice(&f.to_le_bytes());
        }
        delta2_payload.extend_from_slice(&(OP_UPDATE_MATERIAL_PARAMS as u32).to_le_bytes());
        delta2_payload.extend_from_slice(&1u32.to_le_bytes());
        delta2_payload.extend_from_slice(&mat_red.to_le_bytes());
        delta2_payload.extend_from_slice(&((16u32 << 16) | 0u32).to_le_bytes());
        for f in [0.9f32, 0.9, 0.1, 1.0] {
            delta2_payload.extend_from_slice(&f.to_le_bytes());
        }
        let delta2 = pack_fxk1(1, 2, 1, 0, 2, &delta2_payload);
        assert_eq!(rt.commit_scene_delta(delta2).unwrap(), 2);

        rt.begin_frame(2, 64, 64).unwrap();
        let cull2 = rt
            .cull(NativeCullRequest {
                view_proj,
                camera_pos: [0.0, 0.0, 0.0],
                layer_mask: 0xFFFF_FFFF,
                flags: 0,
                lod_bias: 0.0,
            })
            .unwrap();
        let _r2 = rt
            .submit_frame_sync(make_cmds(cull2.cull_id), uniform_bytes)
            .unwrap();

        let s2 = rt.stats();
        // Proves incremental dirty-row sync uploaded ONLY 1 row (in 1 write_buffer call) + 1 material UBO!
        assert_eq!(s2.dirty_rows_uploaded - s1.dirty_rows_uploaded, 1);
        assert_eq!(s2.dirty_range_writes - s1.dirty_range_writes, 1);
        assert_eq!(s2.material_uploads - s1.material_uploads, 1);

        let (_w2, _h2, px2) = rt.readback_pool_texture(1).unwrap();
        // Obj 1 moved to center and turned yellow (230, 230, 26), left is now cleared (0), right stayed blue!
        assert_eq!(px2[left], 0);
        assert!((px2[center] as i32 - 230).abs() <= 2, "center R={}", px2[center]);
        assert!((px2[center + 1] as i32 - 230).abs() <= 2, "center G={}", px2[center + 1]);
        assert!((px2[center + 2] as i32 - 26).abs() <= 2, "center B={}", px2[center + 2]);
        assert!((px2[right] as i32 - 51).abs() <= 2, "right R={}", px2[right]);
        assert!((px2[right + 2] as i32 - 230).abs() <= 2, "right B={}", px2[right + 2]);
    }

    #[test]
    fn queued_display_only_retries_unapplied_scene_deltas() {
        let Ok(rt) = DedicatedNativeRenderThread::spawn_headless(2) else {
            return;
        };
        let baseline = pack_fxk1(1, 1, 0, DELTA_FLAG_BASELINE, 0, &[]);
        rt.enqueue_frame(1, 16, 16, Some(baseline), vec![], vec![], vec![]).unwrap();
        assert_eq!(rt.finish_frame(true).unwrap().unwrap().scene_revision, 1);

        let stale = pack_fxk1(1, 2, 9, 0, 0, &[]);
        rt.enqueue_frame(2, 16, 16, Some(stale), vec![], vec![], vec![]).unwrap();
        assert!(matches!(rt.finish_frame(true), Err(crate::NativeKernelError::SceneDeltaRejected(_))));

        let valid = pack_fxk1(1, 2, 1, 0, 0, &[]);
        rt.enqueue_frame(3, 16, 16, Some(valid), vec![], vec![0xffff_ffff], vec![]).unwrap();
        assert!(matches!(rt.finish_frame(true), Err(crate::NativeKernelError::CoreError(_))));
        rt.enqueue_frame(4, 16, 16, None, vec![], vec![], vec![]).unwrap();
        assert_eq!(rt.finish_frame(true).unwrap().unwrap().scene_revision, 2);
    }

    #[test]
    fn queued_display_reply_is_single_use_and_retains_worker_errors() {
        let Ok(rt) = DedicatedNativeRenderThread::spawn_headless(2) else {
            return;
        };
        assert!(rt.finish_frame(false).is_err());
        rt.enqueue_frame(70, 16, 16, None, vec![], Vec::new(), Vec::new())
            .unwrap();
        assert!(rt
            .enqueue_frame(71, 16, 16, None, vec![], Vec::new(), Vec::new())
            .is_err());
        let receipt = rt
            .finish_frame(false)
            .unwrap()
            .unwrap_or_else(|| rt.finish_frame(true).unwrap().unwrap());
        assert_eq!(receipt.frame_id, 70);
        assert_eq!(receipt.executed_passes, 0);
        assert!(rt.finish_frame(true).is_err());

        rt.enqueue_frame(71, 16, 16, None, vec![], vec![0xffff_ffff], Vec::new())
            .unwrap();
        assert!(rt.finish_frame(true).is_err());
        rt.enqueue_frame(72, 16, 16, None, vec![], Vec::new(), Vec::new())
            .unwrap();
        assert_eq!(rt.finish_frame(true).unwrap().unwrap().frame_id, 72);
        rt.begin_frame(73, 16, 16).unwrap();
        assert_eq!(
            rt.submit_frame_sync(Vec::new(), Vec::new())
                .unwrap()
                .frame_id,
            73
        );
    }

    #[test]
    fn detach_surface_suspends_presentation_without_dropping_live_device() {
        let Ok(rt) = DedicatedNativeRenderThread::spawn_headless(2) else {
            return;
        };
        let tex_id = rt.create_dynamic_texture(4, 4, 0).unwrap();
        // Detaching surface while running (mobile background suspend) must keep the device and
        // GPU resources alive while cleanly skipping surface presentation.
        rt.detach_surface().unwrap();
        let recreated = rt
            .upload_dynamic_texture(tex_id, 1, 4, 4, vec![255u8; 4 * 4 * 4])
            .unwrap();
        assert!(!recreated);
        let stats_before = rt.stats();
        rt.begin_frame(1, 64, 64).unwrap();
        let frame_res = rt.submit_frame_sync(Vec::new(), Vec::new()).unwrap();
        assert_eq!(frame_res.frame_id, 1);
        let stats_after = rt.stats();
        assert_eq!(stats_after.surface_presents, stats_before.surface_presents);
        assert!(stats_after.completed_frames > stats_before.completed_frames);
        rt.destroy_dynamic_texture(tex_id).unwrap();
    }

    #[test]
    fn direct_material_params_skin_joints_and_dynamic_texture_revisions_work() {
        use crate::types::{NativeBlendComponent, NativeBlendState};
        use forgeax_render_kernel_core::pso::LAYOUT_FAMILY_SCENE_4BGL;

        let Ok(rt) = DedicatedNativeRenderThread::spawn_headless(2) else {
            return;
        };
        assert!(rt.supports_scene_4bgl().unwrap());
        let shader = rt
            .register_shader_program(NativeShaderProgramDesc {
                code: r#"
                    struct VsOut { @builtin(position) pos: vec4<f32> };
                    @vertex fn vs_main(@location(0) p: vec3<f32>) -> VsOut {
                        var o: VsOut; o.pos = vec4<f32>(p, 1.0); return o;
                    }
                    @fragment fn fs_main() -> @location(0) vec4<f32> {
                        return vec4<f32>(1.0, 0.0, 0.0, 1.0);
                    }
                "#
                .to_owned(),
                vertex_entry_point: Some("vs_main".to_owned()),
                fragment_entry_point: Some("fs_main".to_owned()),
                layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
                vertex_buffer_layouts: vec![NativeVertexBufferLayout {
                    array_stride: 12,
                    step_mode: None,
                    attributes: vec![NativeVertexAttribute {
                        shader_location: 0,
                        format: "float32x3".to_owned(),
                        offset: 0,
                    }],
                }],
                color_targets: vec![NativeColorTargetDesc {
                    format: "rgba8unorm".to_owned(),
                    blend_mode: Some("alpha".to_owned()),
                    blend_state: Some(NativeBlendState {
                        color: NativeBlendComponent {
                            src_factor: Some("one".to_owned()),
                            dst_factor: Some("one".to_owned()),
                            operation: Some("add".to_owned()),
                        },
                        alpha: NativeBlendComponent {
                            src_factor: Some("one".to_owned()),
                            dst_factor: Some("one-minus-src-alpha".to_owned()),
                            operation: Some("add".to_owned()),
                        },
                    }),
                    write_mask: None,
                }],
                ..Default::default()
            })
            .unwrap();
        let dyn_tex = rt.create_dynamic_texture(4, 4, 0).unwrap();
        let mat = rt
            .create_material(
                NativeMaterialDesc {
                    shader_program_id: shader,
                    layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
                    render_state_bits: 1 | (1 << 6),
                    variant_flags: 0,
                    queue: 1000,
                    base_color_texture_id: Some(dyn_tex),
                    normal_texture_id: None,
                    metallic_roughness_texture_id: None,
                    emissive_texture_id: None,
                    occlusion_texture_id: None,
                    sampler_id: None,
                    dynamic_texture_ids: vec![dyn_tex],
                    custom_bindings: Vec::new(),
                    label: Some("mat-parity".to_owned()),
                },
                vec![0u8; 16],
            )
            .unwrap();
        rt.update_material_params(mat, vec![1u8; 16]).unwrap();
        rt.set_skin_joints(
            0,
            vec![
                1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
            ],
        )
        .unwrap();
        // Same revision is a no-op; resize returns reallocated=true and refreshes referencing material BG.
        assert!(!rt.upload_dynamic_texture(dyn_tex, 1, 4, 4, vec![255u8; 64]).unwrap());
        assert!(!rt.upload_dynamic_texture(dyn_tex, 1, 4, 4, vec![128u8; 64]).unwrap());
        assert!(rt.upload_dynamic_texture(dyn_tex, 2, 8, 8, vec![64u8; 256]).unwrap());
        rt.destroy_material(mat).unwrap();
        rt.destroy_dynamic_texture(dyn_tex).unwrap();
    }

    #[test]
    fn native_scene_acceleration_ray_query_end_to_end() {
        use forgeax_render_kernel_core::scene::OP_REMOVE_OBJECTS;

        const WGSL_RAY_QUERY_PROBE: &str = r#"
enable wgpu_ray_query;
enable wgpu_binding_array;

struct SceneRtInstance {
  world: mat4x4<f32>,
  prev_world: mat4x4<f32>,
  ids: vec4<u32>,
  flags: vec4<u32>,
  albedo_roughness: vec4<f32>,
  emissive_metallic: vec4<f32>,
  geom: vec4<u32>,
  tex_slots: vec4<u32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  subsurface: vec4<f32>,
};

struct SceneRtTriangle {
  w0: vec4<u32>,
  w1: vec4<u32>,
  w2: vec4<u32>,
};

fn oct_unpack_snorm2x16(packed: u32) -> vec3<f32> {
  let e = unpack2x16snorm(packed);
  var n = vec3<f32>(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    let sx = select(-1.0, 1.0, n.x >= 0.0);
    let sy = select(-1.0, 1.0, n.y >= 0.0);
    let ox = (1.0 - abs(n.y)) * sx;
    let oy = (1.0 - abs(n.x)) * sy;
    n.x = ox;
    n.y = oy;
  }
  return normalize(n);
}

struct ProbeOut {
  hit_flag: u32,
  object_id: u32,
  mesh_id: u32,
  scene_row: u32,
  hit_t: f32,
  world_z: f32,
  prev_world_z: f32,
  normal_z: f32,
  albedo_r: f32,
  roughness: f32,
  emissive_g: f32,
  metallic: f32,
  mesh_cards: u32,
};

@group(0) @binding(0) var scene_tlas: acceleration_structure;
@group(0) @binding(1) var<storage, read> scene_rt_instances: array<SceneRtInstance>;
@group(0) @binding(2) var<storage, read> scene_rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(3) var<storage, read_write> probes: array<ProbeOut>;
@group(0) @binding(4) var t_rt_textures: binding_array<texture_2d<f32>, 4096>;
@group(0) @binding(5) var s_lin: sampler;

@compute @workgroup_size(1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  var probe: ProbeOut;
  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(0u, 0xFFu, 0.01, 100.0, vec3<f32>(10.0 * f32(gid.x), 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0))
  );
  rayQueryProceed(&rq);
  let inter = rayQueryGetCommittedIntersection(&rq);
  if (inter.kind == RAY_QUERY_INTERSECTION_TRIANGLE) {
    let inst = scene_rt_instances[inter.instance_custom_data];
    let tri = scene_rt_triangles[inst.geom.x + inter.primitive_index];
    let n = oct_unpack_snorm2x16(tri.w2.y);
    let base_slot = inst.tex_slots.x & 0xFFFFu;
    var albedo_r = inst.albedo_roughness.x;
    if (base_slot < 4096u) {
      albedo_r *= textureSampleLevel(t_rt_textures[base_slot], s_lin, vec2<f32>(0.5, 0.5), 0.0).r;
    }
    probe.hit_flag = 1u;
    probe.object_id = inst.ids.y;
    probe.mesh_id = inst.ids.z;
    probe.scene_row = inst.ids.x;
    probe.mesh_cards = inst.tex_slots.w;
    probe.hit_t = inter.t;
    probe.world_z = inst.world[3].z;
    probe.prev_world_z = inst.prev_world[3].z;
    probe.normal_z = n.z;
    probe.albedo_r = albedo_r;
    probe.roughness = inst.albedo_roughness.w;
    probe.emissive_g = inst.emissive_metallic.y;
    probe.metallic = inst.emissive_metallic.w;
  } else {
    probe.hit_flag = 0u;
    probe.object_id = 0u;
    probe.mesh_id = 0u;
    probe.scene_row = 0u;
    probe.hit_t = -1.0;
    probe.world_z = 0.0;
    probe.prev_world_z = 0.0;
    probe.normal_z = 0.0;
    probe.albedo_r = 0.0;
    probe.roughness = 0.0;
    probe.emissive_g = 0.0;
    probe.metallic = 0.0;
  }
  probes[gid.x] = probe;
}
"#;

        fn pack_delta(
            revision: u32,
            base_revision: u32,
            flags: u32,
            op_count: u32,
            payload: &[u8],
        ) -> Vec<u8> {
            let mut out = Vec::with_capacity(64 + payload.len());
            out.extend_from_slice(&SCENE_DELTA_MAGIC.to_le_bytes());
            out.extend_from_slice(&SCENE_DELTA_VERSION.to_le_bytes());
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(&revision.to_le_bytes());
            out.extend_from_slice(&base_revision.to_le_bytes());
            out.extend_from_slice(&flags.to_le_bytes());
            out.extend_from_slice(&op_count.to_le_bytes());
            out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            out.extend_from_slice(&0.0f64.to_le_bytes());
            out.extend_from_slice(&0.016f64.to_le_bytes());
            out.extend_from_slice(&0.0f64.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(payload);
            out
        }

        fn upsert_payload(object_id: u32, mesh_id: u32, mat_id: u32, mat: [f32; 16]) -> Vec<u8> {
            let mut payload = Vec::new();
            payload.extend_from_slice(&(OP_UPSERT_OBJECTS as u32).to_le_bytes());
            payload.extend_from_slice(&1u32.to_le_bytes());
            payload.extend_from_slice(&object_id.to_le_bytes());
            payload.extend_from_slice(&mesh_id.to_le_bytes());
            payload.extend_from_slice(&1u32.to_le_bytes());
            payload.extend_from_slice(&mat_id.to_le_bytes());
            payload.extend_from_slice(&1u32.to_le_bytes());
            payload.extend_from_slice(&OBJ_FLAG_VISIBLE.to_le_bytes());
            payload.extend_from_slice(&0u32.to_le_bytes());
            payload.extend_from_slice(&((1000u32 << 16) | 1u32).to_le_bytes());
            for f in [-2.0f32, -2.0, -0.5, 2.0, 2.0, 0.5] {
                payload.extend_from_slice(&f.to_le_bytes());
            }
            payload.extend_from_slice(&(OP_SET_TRANSFORMS as u32).to_le_bytes());
            payload.extend_from_slice(&1u32.to_le_bytes());
            payload.extend_from_slice(&object_id.to_le_bytes());
            for f in mat {
                payload.extend_from_slice(&f.to_le_bytes());
            }
            payload
        }

        fn translated(tz: f32) -> [f32; 16] {
            [
                1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0,
                0.0, 0.0, 1.0, 0.0, 0.0, 0.0, tz, 1.0,
            ]
        }

        fn build_upsert_and_z_delta(
            revision: u32,
            base_revision: u32,
            flags: u32,
            object_id: u32,
            mesh_id: u32,
            mat_id: u32,
            tz: f32,
        ) -> Vec<u8> {
            let payload = upsert_payload(object_id, mesh_id, mat_id, translated(tz));
            pack_delta(revision, base_revision, flags, 2, &payload)
        }

        fn build_move_z_delta(revision: u32, base_revision: u32, object_id: u32, tz: f32) -> Vec<u8> {
            let mut payload = Vec::new();
            payload.extend_from_slice(&(OP_SET_TRANSFORMS as u32).to_le_bytes());
            payload.extend_from_slice(&1u32.to_le_bytes());
            payload.extend_from_slice(&object_id.to_le_bytes());
            for f in translated(tz) {
                payload.extend_from_slice(&f.to_le_bytes());
            }
            pack_delta(revision, base_revision, 0, 1, &payload)
        }

        fn build_remove_delta(revision: u32, base_revision: u32, object_id: u32) -> Vec<u8> {
            let mut payload = Vec::new();
            payload.extend_from_slice(&(OP_REMOVE_OBJECTS as u32).to_le_bytes());
            payload.extend_from_slice(&1u32.to_le_bytes());
            payload.extend_from_slice(&object_id.to_le_bytes());
            pack_delta(revision, base_revision, 0, 1, &payload)
        }

        let Ok(rt) = DedicatedNativeRenderThread::spawn_headless(2) else {
            return;
        };

        // Create a large triangle centered at (0, 0, 0) in local space covering the +Z ray.
        let verts: [f32; 9] = [-2.0, -2.0, 0.0, 2.0, -2.0, 0.0, 0.0, 2.0, 0.0];
        let indices: [u16; 3] = [0, 1, 2];
        let vbytes: Vec<u8> = verts.iter().flat_map(|f| f.to_le_bytes()).collect();
        let ibytes: Vec<u8> = indices.iter().flat_map(|i| i.to_le_bytes()).collect();
        let mesh = rt
            .create_mesh(
                NativeMeshDesc {
                    vertex_layout_id: 1,
                    vertex_count: 3,
                    index_count: 3,
                    is_uint32_index: false,
                    topology: 0,
                    submeshes: Vec::new(),
                    vertex_streams: Vec::new(),
                    label: Some("rt-tri".to_owned()),
                    ..Default::default()
                },
                vbytes,
                Some(ibytes),
            )
            .unwrap();
        let red_tex = rt
            .create_texture(
                NativeTextureDesc {
                    width: 2,
                    height: 2,
                    array_layer_count: 1,
                    mip_level_count: 1,
                    format_code: 1, // Rgba8Unorm
                    usage: 0x04 | 0x02,
                    dimension: None,
                    update_texture_id: None,
                    sample_count: 1,
                    label: Some("rt-red-tex".to_owned()),
                    ..Default::default()
                },
                Some(vec![204, 0, 0, 255, 204, 0, 0, 255, 204, 0, 0, 255, 204, 0, 0, 255]),
            )
            .unwrap();
        let mat_shader = rt
            .register_shader_program(NativeShaderProgramDesc {
                code: WGSL_TRI.to_owned(),
                vertex_entry_point: Some("vs_main".to_owned()),
                fragment_entry_point: Some("fs_main".to_owned()),
                layout_family_id: 1,
                color_formats: vec!["rgba8unorm".to_owned()],
                label: Some("rt-mat-shader".to_owned()),
                ..Default::default()
            })
            .unwrap();
        let mut pbr_params = Vec::with_capacity(48);
        // Matches KERNEL_STANDARD_MATERIAL_UNIFORM:
        // albedo = [0.5, 1.0, 1.0, 1.0], pbr_params = [0.25 (rough), 0.75 (metal), 0.0 (cutoff), 0.0 (flags)], emissive_occ = [0.0, 0.35, 0.0, 1.0]
        for f in [0.5f32, 1.0, 1.0, 1.0, 0.25, 0.75, 0.0, 0.0, 0.0, 0.35, 0.0, 1.0] {
            pbr_params.extend_from_slice(&f.to_le_bytes());
        }
        let mat_id = rt
            .create_material(
                NativeMaterialDesc {
                    shader_program_id: mat_shader,
                    layout_family_id: 1,
                    render_state_bits: 1,
                    variant_flags: 0,
                    queue: 1000,
                    base_color_texture_id: Some(red_tex),
                    normal_texture_id: None,
                    metallic_roughness_texture_id: None,
                    emissive_texture_id: None,
                    occlusion_texture_id: None,
                    sampler_id: None,
                    dynamic_texture_ids: Vec::new(),
                    custom_bindings: Vec::new(),
                    label: Some("rt-pbr-mat".to_owned()),
                },
                pbr_params,
            )
            .unwrap();
        rt.commit_scene_delta(build_upsert_and_z_delta(
            1,
            0,
            DELTA_FLAG_BASELINE,
            101,
            mesh,
            mat_id,
            5.0,
        ))
        .unwrap();

        // 0. Non-RT frame must allocate ZERO BLAS/TLAS resources.
        rt.begin_frame(1, 16, 16).unwrap();
        rt.submit_frame_sync(Vec::new(), Vec::new()).unwrap();
        let idle_stats = rt.stats();
        assert_eq!(idle_stats.rt_blas_count, 0);
        assert_eq!(idle_stats.rt_tlas_instance_count, 0);

        if !idle_stats.ray_query {
            eprintln!(
                "[kernel-wgpu] adapter '{}' ({}) does not expose EXPERIMENTAL_RAY_QUERY; skipping GPU ray-query assertions",
                idle_stats.adapter_name, idle_stats.backend_name
            );
            return;
        }

        eprintln!("Ray query device: {} ({})", idle_stats.adapter_name, idle_stats.backend_name);
        let rq_shader = rt
            .register_shader_program(NativeShaderProgramDesc {
                code: WGSL_RAY_QUERY_PROBE.to_owned(),
                compute_entry_point: Some("cs_main".to_owned()),
                layout_family_id: 0,
                label: Some("rt-probe".to_owned()),
                ..Default::default()
            })
            .unwrap();
        const RAYS: u32 = 3740;
        const PROBE_BYTES: usize = 52;
        // STORAGE | COPY_SRC | COPY_DST
        let out_buf = rt
            .create_buffer(
                NativeBufferDesc {
                    size: RAYS * PROBE_BYTES as u32,
                    usage: 0x0080 | 0x0004 | 0x0008,
                    label: Some("rt-probe-out".to_owned()),
                },
                None,
            )
            .unwrap();

        let lin_sampler = rt
            .create_sampler(NativeSamplerDesc {
                mag_filter: Some("linear".to_owned()),
                min_filter: Some("linear".to_owned()),
                mipmap_filter: Some("linear".to_owned()),
                ..Default::default()
            })
            .unwrap();

        let dispatch = |frame_id: u64, rays: u32, cards: bool| {
            rt.begin_frame(frame_id, 16, 16).unwrap();
            let mut cmds = Vec::<u32>::new();
            if cards {
                // Request real group publication without a raster capture shader.
                use forgeax_render_kernel_core::planner::CMD_PREPARE_SURFACE_CACHE;
                cmds.extend([
                    cmd_header(CMD_PREPARE_SURFACE_CACHE, 8), 1024, 0, 0, 0, 0, 1.0f32.to_bits(), 0,
                ]);
            }
            // Binding set 1: slot 0 = SCENE_TLAS (6), slot 1 = SCENE_RT_INSTANCES (7),
            // slot 2 = SCENE_RT_TRIANGLES (8), slot 3 = BUFFER (3),
            // slot 4 = SCENE_RT_TEX_TABLE (18), slot 5 = SAMPLER (4)
            cmds.push(cmd_header(CMD_DEF_BINDING_SET, 3 + 6 * 3));
            cmds.push(1); // set_id
            cmds.push(6); // count
            cmds.push((6u32 << 16) | 0);
            cmds.push(0);
            cmds.push(0);
            cmds.push((7u32 << 16) | 1);
            cmds.push(0);
            cmds.push(0);
            cmds.push((8u32 << 16) | 2);
            cmds.push(0);
            cmds.push(0);
            cmds.push((3u32 << 16) | 3);
            cmds.push(out_buf);
            cmds.push(0);
            cmds.push((18u32 << 16) | 4);
            cmds.push(0);
            cmds.push(0);
            cmds.push((4u32 << 16) | 5);
            cmds.push(lin_sampler);
            cmds.push(0);

            cmds.push(cmd_header(CMD_BEGIN_COMPUTE_PASS, 2));
            cmds.push(1);
            cmds.push(cmd_header(CMD_DISPATCH, 8));
            cmds.push(rq_shader);
            cmds.push(1); // set_id
            cmds.push(0);
            cmds.push(0);
            cmds.push(rays);
            cmds.push(1);
            cmds.push(1);
            cmds.push(cmd_header(CMD_END_COMPUTE_PASS, 1));

            rt.submit_frame_sync(cmds, Vec::new()).unwrap();
            rt.readback_buffer(out_buf, 0, u64::from(rays) * PROBE_BYTES as u64).unwrap()
        };
        let dispatch_rays = |frame_id, rays| dispatch(frame_id, rays, false);
        let dispatch_probe = |frame_id: u64| -> (u32, u32, u32, u32, f32, f32, f32, f32, f32, f32, f32, f32) {
            let raw = dispatch_rays(frame_id, 1);
            let u = |i: usize| u32::from_le_bytes(raw[i * 4..i * 4 + 4].try_into().unwrap());
            let f = |i: usize| f32::from_le_bytes(raw[i * 4..i * 4 + 4].try_into().unwrap());
            (
                u(0), u(1), u(2), u(3), f(4), f(5), f(6), f(7), f(8), f(9), f(10), f(11),
            )
        };

        // Frame 2: initial RT hit at z = 5.0 with prev_world_z == 5.0, unit +Z face normal, and PBR + tex albedo.
        let (hit, obj_id, m_id, row, t, wz, pwz, nz, albedo_r, rough, em_g, metal) = dispatch_probe(2);
        assert_eq!(hit, 1, "expected triangle hit on initial RT frame");
        assert_eq!(obj_id, 101);
        assert_eq!(m_id, mesh);
        assert_eq!(row, 0);
        assert!((t - 5.0).abs() < 1e-3, "expected t≈5.0, got {t}");
        assert!((wz - 5.0).abs() < 1e-4);
        assert!((pwz - 5.0).abs() < 1e-4);
        assert!((nz - 1.0).abs() < 1e-4, "expected triangle face normal_z=+1.0, got {nz}");
        // albedo.r (0.5) * tex_avg.r (204/255 = 0.8) = 0.4
        assert!((albedo_r - 0.4).abs() < 1e-2, "expected tinted albedo_r≈0.4, got {albedo_r}");
        assert!((rough - 0.25).abs() < 1e-4);
        assert!((em_g - 0.35).abs() < 1e-4);
        assert!((metal - 0.75).abs() < 1e-4);
        let active_stats = rt.stats();
        assert_eq!(active_stats.rt_blas_count, 1);
        assert_eq!(active_stats.rt_tlas_instance_count, 1);
        assert_eq!(active_stats.rt_triangle_count, 1);

        // Frame 3: move object to z = 2.5 -> t == 2.5, world_z == 2.5, prev_world_z == 5.0.
        // Also flush GPU so static BLAS async compaction preparation completes cleanly by Frame 4.
        rt.flush().unwrap();
        rt.commit_scene_delta(build_move_z_delta(2, 1, 101, 2.5)).unwrap();
        let (hit, _, _, _, t, wz, pwz, _, _, _, _, _) = dispatch_probe(3);
        assert_eq!(hit, 1);
        assert!((t - 2.5).abs() < 1e-3, "expected moved t≈2.5, got {t}");
        assert!((wz - 2.5).abs() < 1e-4);
        assert!((pwz - 5.0).abs() < 1e-4, "expected prev_world_z=5.0, got {pwz}");
        assert_eq!(rt.stats().rt_compacted_blas_count, 1, "expected static BLAS to compact asynchronously");

        // Frame 4: object stops moving (no scene delta) -> prev_world_z settles to 2.5.
        let (hit, _, _, _, t, wz, pwz, _, _, _, _, _) = dispatch_probe(4);
        assert_eq!(hit, 1);
        assert!((t - 2.5).abs() < 1e-3);
        assert!((wz - 2.5).abs() < 1e-4);
        assert!((pwz - 2.5).abs() < 1e-4, "expected settled prev_world_z=2.5, got {pwz}");

        // Frame 4b: distance TLAS culling (camera at z = -10, object center at z = 2.5 with radius ≈ 2.87 -> dist - r ≈ 9.63 > 5.0) -> culled -> miss!
        rt.set_rt_cull_config(SceneRtCullConfig {
            camera_pos: [0.0, 0.0, -10.0],
            max_distance: 5.0,
            min_solid_angle_rad: 0.0,
            ..SceneRtCullConfig::default()
        })
        .unwrap();
        let (hit, _, _, _, _, _, _, _, _, _, _, _) = dispatch_probe(5);
        assert_eq!(hit, 0, "expected miss when object exceeds max_distance TLAS cull");
        assert_eq!(rt.stats().rt_tlas_instance_count, 0);
        // Disable cull again -> object returns to TLAS.
        rt.set_rt_cull_config(SceneRtCullConfig::default()).unwrap();

        // Frame 6: remove object -> empty TLAS -> ray miss.
        rt.commit_scene_delta(build_remove_delta(3, 2, 101)).unwrap();
        let (hit, _, _, _, _, _, _, _, _, _, _, _) = dispatch_probe(6);
        assert_eq!(hit, 0, "expected miss after removing sole occluder");
        assert_eq!(rt.stats().rt_tlas_instance_count, 0);

        // Frame 7: respawn at z = 3.25 AND mutate mesh vertices (+0.5 in local Z, flipped winding) -> hit at t = 3.75 with normal_z = -1.0!
        let moved_verts: [f32; 9] = [-2.0, -2.0, 0.5, 0.0, 2.0, 0.5, 2.0, -2.0, 0.5];
        let moved_vbytes: Vec<u8> = moved_verts.iter().flat_map(|f| f.to_le_bytes()).collect();
        rt.update_mesh_vertices(mesh, moved_vbytes).unwrap();
        rt.commit_scene_delta(build_upsert_and_z_delta(4, 3, 0, 101, mesh, mat_id, 3.25))
            .unwrap();
        let (hit, obj_id, _, _, t, wz, pwz, nz, _, _, _, _) = dispatch_probe(7);
        assert_eq!(hit, 1, "expected hit after respawn + BLAS rebuild");
        assert_eq!(obj_id, 101);
        assert!((t - 3.75).abs() < 1e-3, "expected BLAS-rebuilt t≈3.75, got {t}");
        assert!((wz - 3.25).abs() < 1e-4);
        assert!((pwz - 3.25).abs() < 1e-4, "expected fresh respawn prev_world_z=3.25, got {pwz}");
        assert!((nz + 1.0).abs() < 1e-4, "expected updated face normal_z=-1.0 after vertex mutation, got {nz}");

        // Exercise the bridge's expanded rows (<=32), a single GPU batch and two
        // spatial partitions. Only one member per batch covers the ray. The updated
        // triangle is at local z=0.5, so Z scale must affect the intersection.
        use forgeax_render_kernel_core::scene::{INSTANCE_FLAG_WORLD_SPACE, OP_SET_INSTANCES};
        // Rotate +90 degrees about Z and scale non-uniformly. At x=3
        // only the rotated, widened triangle reaches the ray.
        let member = |i: u32, hit: bool, z: f32| {
            let x = if hit { 3.0 } else { 10.0 + i as f32 };
            let z = if hit { z } else { z + 20.0 };
            [
                0.0, 1.0, 0.0, 0.0, -2.0, 0.0, 0.0, 0.0,
                0.0, 0.0, 4.0, 0.0, x, 0.0, z, 1.0,
            ]
        };
        let encode_batch = |id: u32, count: u32, world_space: bool, matrix: &dyn Fn(u32) -> [f32; 16]| {
            let mut bytes = Vec::new();
            let flags = if world_space { INSTANCE_FLAG_WORLD_SPACE } else { 0 };
            for word in [OP_SET_INSTANCES as u32 | ((flags as u32) << 16), 16 + count * 64, id, count, 0, 0] {
                bytes.extend_from_slice(&word.to_le_bytes());
            }
            for i in 0..count {
                for f in matrix(i) {
                    bytes.extend_from_slice(&f.to_le_bytes());
                }
            }
            bytes
        };
        let batch = |id: u32, count: u32, world_space: bool, z: f32, cover: bool| {
            // Probe different ordinals so sharing history by row fails.
            let target = if world_space { 0 } else { count - 1 };
            encode_batch(id, count, world_space, &|i| member(i, cover && i == target, z))
        };
        for count in [31, 32] {
            let mut payload = Vec::new();
            for i in 0..count {
                payload.extend(upsert_payload(200 + i, mesh, mat_id, member(i, i + 1 == count, 8.0)));
            }
            rt.commit_scene_delta(pack_delta(count, 0, DELTA_FLAG_BASELINE, 2 * count, &payload)).unwrap();
            let result = dispatch_probe(count as u64);
            assert_eq!(result.1, 200 + count - 1);
            assert!((result.4 - 10.0).abs() < 1e-3);
            assert_eq!(rt.stats().rt_tlas_instance_count, count);
        }

        let mut payload = upsert_payload(101, mesh, mat_id, translated(5.0));
        payload.extend(batch(101, 33, false, 3.0, true));
        rt.commit_scene_delta(pack_delta(33, 32, DELTA_FLAG_BASELINE, 3, &payload)).unwrap();
        let result = dispatch_probe(33);
        assert!((result.4 - 10.0).abs() < 1e-3, "expected last local member, got {result:?}");
        assert_eq!((result.1, result.5, result.6), (101, 8.0, 8.0));
        assert_eq!(rt.stats().rt_tlas_instance_count, 33);

        let mut payload = upsert_payload(102, mesh, mat_id, translated(1.0));
        payload.extend(batch(102, 64, true, 4.0, true));
        rt.commit_scene_delta(pack_delta(34, 33, 0, 3, &payload)).unwrap();
        let result = dispatch_probe(34);
        assert_eq!((result.1, result.3, result.5, result.6), (102, 1, 4.0, 4.0));
        assert!((result.4 - 6.0).abs() < 1e-3);
        assert_eq!(rt.stats().rt_tlas_instance_count, 97);
        assert_eq!(rt.stats().rt_blas_count, 1);
        assert_eq!(rt.stats().rt_triangle_count, 1);

        rt.commit_scene_delta(build_remove_delta(35, 34, 102)).unwrap();
        let result = dispatch_probe(35);
        assert_eq!((result.1, result.5, result.6), (101, 8.0, 8.0));
        assert_eq!(rt.stats().rt_tlas_instance_count, 33);
        let mut payload = upsert_payload(102, mesh, mat_id, translated(1.0));
        payload.extend(batch(102, 64, true, 2.0, true));
        rt.commit_scene_delta(pack_delta(36, 35, 0, 3, &payload)).unwrap();
        let result = dispatch_probe(36);
        assert_eq!((result.1, result.5, result.6), (102, 2.0, 2.0));
        rt.commit_scene_delta(pack_delta(37, 36, 0, 1, &batch(102, 64, true, 3.0, true))).unwrap();
        let result = dispatch_probe(37);
        assert_eq!((result.1, result.5, result.6), (102, 3.0, 2.0));
        rt.commit_scene_delta(pack_delta(38, 37, 0, 1, &batch(102, 64, true, 3.0, false))).unwrap();
        assert_eq!(dispatch_probe(38).1, 101, "no phantom hit at the partition root");

        // One disjoint ray per member, including both ends of every partition.
        // Distinct heights check that the custom-data slot matches the hit transform.
        const ROWS: u32 = 19;
        let mut payload = Vec::new();
        for row in 0..ROWS {
            let start = row * RAYS / ROWS;
            let count = (row + 1) * RAYS / ROWS - start;
            let id = 300 + row;
            payload.extend(upsert_payload(id, mesh, mat_id, translated(5.0)));
            payload.extend(encode_batch(id, count, false, &|i| {
                let mut m = member(i, true, (i % 61) as f32);
                m[12] += 10.0 * (start + i) as f32;
                m
            }));
        }
        rt.commit_scene_delta(pack_delta(39, 38, DELTA_FLAG_BASELINE, ROWS * 3, &payload)).unwrap();
        let hits = dispatch_rays(39, RAYS);
        assert_eq!(hits.len(), RAYS as usize * PROBE_BYTES);
        for (ray, hit) in hits.chunks_exact(PROBE_BYTES).enumerate() {
            let ray = ray as u32;
            let row = ((ray + 1) * ROWS - 1) / RAYS;
            let z = 5.0 + ((ray - row * RAYS / ROWS) % 61) as f32;
            let word = |i: usize| u32::from_le_bytes(hit[4 * i..4 * i + 4].try_into().unwrap());
            assert_eq!((word(0), word(1), word(2), word(3)), (1, 300 + row, mesh, row), "ray {ray}");
            assert!((f32::from_bits(word(4)) - (z + 2.0)).abs() < 1e-3, "ray {ray}");
            assert_eq!((f32::from_bits(word(5)), f32::from_bits(word(6))), (z, z), "ray {ray}");
        }
        assert_eq!(rt.stats().rt_tlas_instance_count, RAYS);
        assert_eq!(rt.stats().rt_blas_count, 1);
        assert_eq!(rt.stats().rt_triangle_count, 1);

        // Drop the first partition back to an ordinary row without changing its ID.
        // Its former members must miss, and later partitions must survive slot compaction.
        let first_count = RAYS / ROWS;
        let tail = first_count as usize * PROBE_BYTES;
        let clear = encode_batch(300, 0, false, &|_| unreachable!());
        rt.commit_scene_delta(pack_delta(40, 39, 0, 1, &clear)).unwrap();
        let single = dispatch_rays(40, RAYS);
        assert_eq!(rt.stats().rt_tlas_instance_count, RAYS - first_count + 1);
        assert!(single[tail..] == hits[tail..], "surviving partitions changed on shrink");
        for miss in single[PROBE_BYTES..tail].chunks_exact(PROBE_BYTES) {
            assert_eq!(&miss[..4], &0u32.to_le_bytes());
        }
        let root = |i: usize| u32::from_le_bytes(single[4 * i..4 * i + 4].try_into().unwrap());
        assert_eq!((root(0), root(1), root(2), root(3)), (1, 300, mesh, 0));
        assert_eq!((f32::from_bits(root(5)), f32::from_bits(root(6))), (5.0, 5.0));

        // Reuse the same member ordinals at new depths. No removed history can survive.
        let replacement = encode_batch(300, first_count, true, &|i| {
            let mut m = member(i, true, 8.0);
            m[12] += 10.0 * i as f32;
            m
        });
        rt.commit_scene_delta(pack_delta(41, 40, 0, 1, &replacement)).unwrap();
        let restored = dispatch_rays(41, RAYS);
        assert_eq!(rt.stats().rt_tlas_instance_count, RAYS);
        assert!(restored[tail..] == hits[tail..], "surviving partitions changed on reuse");
        for hit in restored[..tail].chunks_exact(PROBE_BYTES) {
            let word = |i: usize| u32::from_le_bytes(hit[4 * i..4 * i + 4].try_into().unwrap());
            assert_eq!((word(0), word(1), word(2), word(3)), (1, 300, mesh, 0));
            assert_eq!((f32::from_bits(word(5)), f32::from_bits(word(6))), (8.0, 8.0));
        }

        // Two near members have distinct, distance-ordered groups. The third
        // remains ray-visible beyond the cache radius and must never alias one.
        let mut payload = upsert_payload(300, mesh, mat_id, translated(5.0));
        payload.extend(encode_batch(300, 3, true, &|i| {
            let mut m = member(i, true, 8.0);
            m[12] += [10.0, 0.0, 250.0][i as usize];
            m
        }));
        rt.commit_scene_delta(pack_delta(42, 41, DELTA_FLAG_BASELINE, 3, &payload)).unwrap();
        for (frame, enabled) in [(42, true), (43, false), (44, true)] {
            let results = dispatch(frame, 26, enabled);
            for ray in [0usize, 1, 25] {
                let hit = &results[ray * PROBE_BYTES..];
                let word = |i: usize| u32::from_le_bytes(hit[4 * i..4 * i + 4].try_into().unwrap());
                assert_eq!((word(0), word(1)), (1, 300));
                let expected = if enabled && ray < 2 { ray as u32 } else { u32::MAX };
                assert_eq!(word(12), expected, "frame {frame}, ray {ray}");
            }
        }
    }

    #[test]
    fn native_hwrt_gi_bounce_color_bleeding_and_shadow_occlusion() {
        const WGSL_GI_BOUNCE_TEST: &str = r#"
enable wgpu_ray_query;

struct SceneRtInstance {
  world: mat4x4<f32>,
  prev_world: mat4x4<f32>,
  ids: vec4<u32>,
  flags: vec4<u32>,
  albedo_roughness: vec4<f32>,
  emissive_metallic: vec4<f32>,
  geom: vec4<u32>,
  tex_slots: vec4<u32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  subsurface: vec4<f32>,
};

struct SceneRtTriangle {
  w0: vec4<u32>,
  w1: vec4<u32>,
  w2: vec4<u32>,
};

fn oct_unpack_snorm2x16(packed: u32) -> vec3<f32> {
  let e = unpack2x16snorm(packed);
  var n = vec3<f32>(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    let sx = select(-1.0, 1.0, n.x >= 0.0);
    let sy = select(-1.0, 1.0, n.y >= 0.0);
    let ox = (1.0 - abs(n.y)) * sx;
    let oy = (1.0 - abs(n.x)) * sy;
    n.x = ox;
    n.y = oy;
  }
  return normalize(n);
}

@group(0) @binding(0) var scene_tlas: acceleration_structure;
@group(0) @binding(1) var<storage, read> scene_rt_instances: array<SceneRtInstance>;
@group(0) @binding(2) var<storage, read> scene_rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(3) var<storage, read_write> out_radiance: vec4<f32>;

@compute @workgroup_size(1)
fn cs_main() {
  // Receiver probe at origin looking along +Z toward a large sun-lit red bounce wall at z = 3.0.
  let origin = vec3<f32>(0.0, 0.0, 0.0);
  let ray_dir = vec3<f32>(0.0, 0.0, 1.0);
  let sun_to_light = normalize(vec3<f32>(1.0, 0.0, -1.0));
  var rq: ray_query;
  rayQueryInitialize(&rq, scene_tlas, RayDesc(0u, 0x03u, 0.01, 50.0, origin, ray_dir));
  rayQueryProceed(&rq);
  let inter = rayQueryGetCommittedIntersection(&rq);
  if (inter.kind != RAY_QUERY_INTERSECTION_TRIANGLE) {
    out_radiance = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    return;
  }
  let inst = scene_rt_instances[inter.instance_custom_data];
  let tri_n = oct_unpack_snorm2x16(scene_rt_triangles[inst.geom.x + inter.primitive_index].w2.y);
  var hit_n = normalize((inst.world * vec4<f32>(tri_n, 0.0)).xyz);
  if (dot(hit_n, ray_dir) > 0.0) {
    hit_n = -hit_n;
  }
  let hit_pos = origin + ray_dir * inter.t;
  let ndotl = max(dot(hit_n, sun_to_light), 0.0);
  // Secondary 1-hit HWRT shadow ray toward the sun.
  var sq: ray_query;
  rayQueryInitialize(
    &sq,
    scene_tlas,
    RayDesc(RAY_FLAG_TERMINATE_ON_FIRST_HIT, 0x03u, 0.04, 50.0, hit_pos + hit_n * 0.05, sun_to_light)
  );
  rayQueryProceed(&sq);
  let vis = select(1.0, 0.0, rayQueryGetCommittedIntersection(&sq).kind == RAY_QUERY_INTERSECTION_TRIANGLE);
  let direct = inst.albedo_roughness.rgb * (1.0 / 3.14159265) * (10.0 * ndotl * vis);
  let bounce = inst.emissive_metallic.rgb + direct;
  out_radiance = vec4<f32>(bounce, vis);
}
"#;

        fn pack_delta(rev: u32, base_rev: u32, flags: u32, op_count: u32, payload: &[u8]) -> Vec<u8> {
            let mut out = Vec::with_capacity(64 + payload.len());
            out.extend_from_slice(&SCENE_DELTA_MAGIC.to_le_bytes());
            out.extend_from_slice(&SCENE_DELTA_VERSION.to_le_bytes());
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(&rev.to_le_bytes());
            out.extend_from_slice(&base_rev.to_le_bytes());
            out.extend_from_slice(&flags.to_le_bytes());
            out.extend_from_slice(&op_count.to_le_bytes());
            out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            out.extend_from_slice(&0.0f64.to_le_bytes());
            out.extend_from_slice(&0.016f64.to_le_bytes());
            out.extend_from_slice(&0.0f64.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(payload);
            out
        }

        fn build_wall_delta(
            rev: u32,
            base_rev: u32,
            flags: u32,
            object_id: u32,
            mesh_id: u32,
            mat_id: u32,
            tx: f32,
            tz: f32,
        ) -> Vec<u8> {
            let mut payload = Vec::new();
            payload.extend_from_slice(&(OP_UPSERT_OBJECTS as u32).to_le_bytes());
            payload.extend_from_slice(&1u32.to_le_bytes());
            payload.extend_from_slice(&object_id.to_le_bytes());
            payload.extend_from_slice(&mesh_id.to_le_bytes());
            payload.extend_from_slice(&1u32.to_le_bytes());
            payload.extend_from_slice(&mat_id.to_le_bytes());
            payload.extend_from_slice(&1u32.to_le_bytes());
            payload.extend_from_slice(&OBJ_FLAG_VISIBLE.to_le_bytes());
            payload.extend_from_slice(&0u32.to_le_bytes());
            payload.extend_from_slice(&((1000u32 << 16) | 1u32).to_le_bytes());
            for f in [-3.0f32, -3.0, -0.5, 3.0, 3.0, 0.5] {
                payload.extend_from_slice(&f.to_le_bytes());
            }
            payload.extend_from_slice(&(OP_SET_TRANSFORMS as u32).to_le_bytes());
            payload.extend_from_slice(&1u32.to_le_bytes());
            payload.extend_from_slice(&object_id.to_le_bytes());
            let mat: [f32; 16] = [
                1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, tx, 0.0, tz, 1.0,
            ];
            for f in mat {
                payload.extend_from_slice(&f.to_le_bytes());
            }
            pack_delta(rev, base_rev, flags, 2, &payload)
        }

        let Ok(rt) = DedicatedNativeRenderThread::spawn_headless(2) else {
            return;
        };
        if !rt.stats().ray_query {
            return;
        }

        // Quad wall in XY plane (2 triangles, 6 indices)
        let verts: [f32; 12] = [
            -3.0, -3.0, 0.0, 3.0, -3.0, 0.0, 3.0, 3.0, 0.0, -3.0, 3.0, 0.0,
        ];
        let indices: [u16; 6] = [0, 1, 2, 0, 2, 3];
        let mesh = rt
            .create_mesh(
                NativeMeshDesc {
                    vertex_layout_id: 1,
                    vertex_count: 4,
                    index_count: 6,
                    is_uint32_index: false,
                    topology: 0,
                    submeshes: Vec::new(),
                    vertex_streams: Vec::new(),
                    label: Some("gi-wall".to_owned()),
                    ..Default::default()
                },
                verts.iter().flat_map(|f| f.to_le_bytes()).collect(),
                Some(indices.iter().flat_map(|i| i.to_le_bytes()).collect()),
            )
            .unwrap();

        let dummy_shader = rt
            .register_shader_program(NativeShaderProgramDesc {
                code: WGSL_TRI.to_owned(),
                vertex_entry_point: Some("vs_main".to_owned()),
                fragment_entry_point: Some("fs_main".to_owned()),
                layout_family_id: 1,
                color_formats: vec!["rgba8unorm".to_owned()],
                label: Some("gi-mat-shader".to_owned()),
                ..Default::default()
            })
            .unwrap();
        // Matches MaterialUniform: albedo(0..16), pbr_params[roughness,metallic,cutoff,flags](16..32), emissive_occ(32..48)
        let red_params: Vec<u8> = [0.95f32, 0.05, 0.05, 1.0, 0.8, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0]
            .iter()
            .flat_map(|f| f.to_le_bytes())
            .collect();
        let red_mat = rt
            .create_material(
                NativeMaterialDesc {
                    shader_program_id: dummy_shader,
                    layout_family_id: 1,
                    render_state_bits: 1,
                    variant_flags: 0,
                    queue: 1000,
                    base_color_texture_id: None,
                    normal_texture_id: None,
                    metallic_roughness_texture_id: None,
                    emissive_texture_id: None,
                    occlusion_texture_id: None,
                    sampler_id: None,
                    dynamic_texture_ids: Vec::new(),
                    custom_bindings: Vec::new(),
                    label: Some("gi-red-wall".to_owned()),
                },
                red_params,
            )
            .unwrap();

        let gi_shader = rt
            .register_shader_program(NativeShaderProgramDesc {
                code: WGSL_GI_BOUNCE_TEST.to_owned(),
                compute_entry_point: Some("cs_main".to_owned()),
                layout_family_id: 0,
                label: Some("gi-bounce-probe".to_owned()),
                ..Default::default()
            })
            .unwrap();
        let out_buf = rt
            .create_buffer(
                NativeBufferDesc {
                    size: 16,
                    usage: 0x0080 | 0x0004 | 0x0008,
                    label: Some("gi-bounce-out".to_owned()),
                },
                Some(vec![0u8; 16]),
            )
            .unwrap();

        let run_probe = |frame_id: u64| -> [f32; 4] {
            rt.begin_frame(frame_id, 16, 16).unwrap();
            let mut cmds = Vec::new();
            cmds.push(cmd_header(CMD_DEF_BINDING_SET, 3 + 4 * 3));
            cmds.push(1);
            cmds.push(4);
            cmds.push((6u32 << 16) | 0);
            cmds.push(0);
            cmds.push(0);
            cmds.push((7u32 << 16) | 1);
            cmds.push(0);
            cmds.push(0);
            cmds.push((8u32 << 16) | 2);
            cmds.push(0);
            cmds.push(0);
            cmds.push((3u32 << 16) | 3);
            cmds.push(out_buf);
            cmds.push(0);
            cmds.push(cmd_header(CMD_BEGIN_COMPUTE_PASS, 2));
            cmds.push(1);
            cmds.push(cmd_header(CMD_DISPATCH, 8));
            cmds.push(gi_shader);
            cmds.push(1);
            cmds.push(0);
            cmds.push(0);
            cmds.push(1);
            cmds.push(1);
            cmds.push(1);
            cmds.push(cmd_header(CMD_END_COMPUTE_PASS, 1));
            rt.submit_frame_sync(cmds, Vec::new()).unwrap();
            let raw = rt.readback_buffer(out_buf, 0, 16).unwrap();
            [
                f32::from_le_bytes(raw[0..4].try_into().unwrap()),
                f32::from_le_bytes(raw[4..8].try_into().unwrap()),
                f32::from_le_bytes(raw[8..12].try_into().unwrap()),
                f32::from_le_bytes(raw[12..16].try_into().unwrap()),
            ]
        };

        // Frame 1: red wall at (0, 0, 3) unobstructed from sun -> strong red indirect color bleed!
        rt.commit_scene_delta(build_wall_delta(
            1,
            0,
            DELTA_FLAG_BASELINE,
            201,
            mesh,
            red_mat,
            0.0,
            3.0,
        ))
        .unwrap();
        let lit = run_probe(1);
        assert!(lit[3] > 0.9, "expected unobstructed sun visibility=1.0, got {}", lit[3]);
        assert!(
            lit[0] > 1.5 && lit[0] > lit[1] * 10.0,
            "expected strong red GI color bleeding, got rgba={lit:?}"
        );

        // Frame 2: spawn blocker wall at (4.0, 0.0, 1.5) (x in [1, 7], so primary ray at x=0 still
        // hits wall 201 at (0,0,3), while secondary shadow ray along (+1,0,-1) hits blocker at (1.45,0,1.5))!
        rt.commit_scene_delta(build_wall_delta(2, 1, 0, 202, mesh, red_mat, 4.0, 1.5))
            .unwrap();
        let shadowed = run_probe(2);
        assert!(
            shadowed[3] < 0.1 && shadowed[0] < 0.05,
            "expected secondary HWRT shadow ray to occlude GI bounce, got rgba={shadowed:?}"
        );
    }

    #[test]
    fn surface_host_wgsl_with_tsl_eval_surface_validates_in_naga_and_msl() {
        use wgpu::naga::front::wgsl as naga_wgsl;
        use wgpu::naga::valid::{Capabilities, ValidationFlags, Validator};

        let host = include_str!("../../../../../shader/src/surface-host.wgsl");
        let hook = "const FORGEAX_SURFACE_EVAL_HOOK_SENTINEL: u32 = 0u;";
        assert!(host.contains(hook), "surface-host.wgsl missing hook sentinel");

        // Real WGSLNodeBuilder-lowered TSL surface snippet (`mix(uTint, texture(tex, uv), sin(time + uv.x))`).
        let tsl_surface = r#"
@binding( 1 ) @group( 1 ) var nodeUniform1 : texture_2d<f32>;

struct objectStruct {
    nodeUniform0 : vec3<f32>,
    nodeUniform3 : f32,
    nodeUniform4 : f32,
    nodeUniform5 : f32,
    nodeUniform8 : vec3<f32>,
    nodeUniform9 : f32,
};
@binding( 0 ) @group( 1 )
var<uniform> object : objectStruct;

struct renderStruct {
    nodeUniform2 : f32,
};
@binding( 0 ) @group( 0 )
var<uniform> render : renderStruct;

var<private> DiffuseColor : vec4<f32>;
var<private> nodeVar0 : vec4<f32>;
var<private> nodeVar1 : vec2<u32>;
var<private> Metalness : f32;
var<private> Roughness : f32;
var<private> normalViewGeometry : vec3<f32>;
var<private> EmissiveColor : vec3<f32>;

fn tsl_clampWrapping_float( coord: f32 ) -> f32 { return clamp( coord, 0.0, 1.0 ); }
fn tsl_coord_clampS_clampT_2d( coord : vec2f ) -> vec2f {
    return vec2f( tsl_clampWrapping_float( coord.x ), tsl_clampWrapping_float( coord.y ) );
}

fn eval_surface(in_v: SurfaceVertexInput) -> SurfaceOutput {
    let v_normalViewGeometry: vec3<f32> = in_v.world_normal;
    let nodeVarying5: vec2<f32> = in_v.uv0;
    nodeVar1 = textureDimensions( nodeUniform1, u32( 0 ) );
    nodeVar0 = textureLoad( nodeUniform1, vec2<u32>( clamp( floor( tsl_coord_clampS_clampT_2d( nodeVarying5 ) * vec2<f32>( nodeVar1 ) ), vec2<f32>( 0 ), vec2<f32>( nodeVar1 - vec2<u32>( 1, 1 ) ) ) ), u32( 0 ) );
    DiffuseColor = vec4<f32>( mix( object.nodeUniform0, nodeVar0.xyz, ( ( sin( ( render.nodeUniform2 + nodeVarying5.x ) ) * 0.5 ) + 0.5 ) ), 1.0 );
    DiffuseColor.w = ( DiffuseColor.w * object.nodeUniform3 );
    Metalness = object.nodeUniform4;
    normalViewGeometry = normalize( v_normalViewGeometry );
    let nodeConst0 = max( abs( dpdx( normalViewGeometry ) ), abs( - dpdy( normalViewGeometry ) ) );
    Roughness = min( ( max( object.nodeUniform5, 0.045 ) + max( max( nodeConst0.x, nodeConst0.y ), nodeConst0.z ) ), 1.0 );
    EmissiveColor = ( object.nodeUniform8 * vec3<f32>( object.nodeUniform9 ) );
    var s = default_surface_output(in_v);
    s.base_color = DiffuseColor.rgb;
    s.alpha = DiffuseColor.a;
    s.roughness = Roughness;
    s.metalness = Metalness;
    s.emissive = EmissiveColor;
    s.normal_ws = normalize(normalViewGeometry);
    return s;
}
"#;
        let entry = r#"
@fragment
fn fs_main(
    @location(0) world_pos: vec3<f32>,
    @location(1) world_normal: vec3<f32>,
    @location(2) uv0: vec2<f32>,
    @builtin(front_facing) front_facing: bool,
) -> @location(0) vec4<f32> {
    var in_v: SurfaceVertexInput;
    in_v.world_pos = world_pos;
    in_v.world_normal = world_normal;
    in_v.world_tangent = vec4<f32>(1.0, 0.0, 0.0, 1.0);
    in_v.uv0 = uv0;
    in_v.uv1 = uv0;
    in_v.vertex_color = vec4<f32>(1.0);
    in_v.front_facing = front_facing;
    let surf = eval_surface(in_v);
    if (surface_should_discard(surf)) {
        discard;
    }
    return shade_surface_direct_ldr(surf, vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(0.4, 0.8, 0.3), vec3<f32>(1.0), vec3<f32>(0.15), 1.0);
}
"#;
        let linked = format!("{}{}", host.replace(hook, tsl_surface), entry);
        let module = naga_wgsl::parse_str(&linked).expect("WGSL parse must succeed");
        let mut validator = Validator::new(ValidationFlags::all(), Capabilities::all());
        let info = validator
            .validate(&module)
            .expect("naga validation must succeed");
        assert_eq!(module.entry_points.len(), 1);

        #[cfg(target_os = "macos")]
        {
            use wgpu::naga::back::msl;
            let (msl_src, _) = msl::write_string(
                &module,
                &info,
                &msl::Options::default(),
                &msl::PipelineOptions::default(),
            )
            .expect("Apple Metal MSL codegen must succeed");
            assert!(msl_src.contains("fs_main"));
        }
    }
}
