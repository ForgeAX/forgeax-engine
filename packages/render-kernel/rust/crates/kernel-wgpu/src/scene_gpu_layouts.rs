//! Layout binding tables, capability gates, `bgl_mesh_scene` layout builder, and extra layout
//! families (`deferred_lighting`, `depth_pos_only`, `forward_shadow_project`,
//! `forward_screen_shadow`, `visible_surface`) for `Scene4BglState`.

use super::{as_byte_slice, retire_buffer, Scene4BglState, VIEW_BINDING_SIZE};
use crate::types::NativeCustomMaterialLayoutEntry;
use forgeax_render_kernel_core::light_bvh::LIGHT_GPU_BYTES;
use std::num::NonZeroU64;

pub const SCENE_OBJECT_STRIDE_BYTES: usize = 96; // mat4x4<f32> (64B) + params0 vec4 (16B) + params1 vec4 (16B)
pub const SCENE_LIGHT_STRIDE_BYTES: usize = LIGHT_GPU_BYTES;
/// Single-source-of-truth Group 2 (`bgl_mesh_scene`) descriptor set and canonical WGSL binding tables.
/// Shared by `Scene4BglState::new` and `spirv_cache::compile_wgsl_to_separate_spirv` so Vulkan
/// `PASSTHROUGH_SHADERS` SPIR-V `OpDecorate Binding` always matches `wgpu-hal/vulkan` slot packing:
/// - `MESH_SCENE_BGL_BINDINGS`: full dense `0..=27` layout when `extended_lighting` is enabled.
/// - `MESH_SCENE_GROUP2_WGSL_BINDINGS`: sparse non-extended-lighting layout with `forward_extras`
///   (`0..=7, 14, 16, 17..=27`) compacted densely into sequential Vulkan bindings `0..len`.
/// - `MESH_SCENE_GROUP2_BASE_WGSL_BINDINGS`: minimal layout (`0..=7, 14, 16, 22..=27`) when both
///   `extended_lighting` and `forward_extras` are disabled (`max_sampled_textures < 20`).
pub const MESH_SCENE_GROUP_INDEX: u32 = 2;
// Appending this sampler keeps all previous Vulkan descriptor indices stable.
pub const MESH_SCENE_RAW_SHADOW_BINDING: u32 = 28;
pub const MESH_SCENE_LIGHT_TREE_BINDING: u32 = 14;
pub const MESH_SCENE_CLUSTER_DATA_BINDING: u32 = 16;
pub const MESH_SCENE_HZB_BINDING: u32 = 17;
pub const MESH_SCENE_SSR_HISTORY_BINDING: u32 = 18;
pub const MESH_SCENE_SSAO_MASK_BINDING: u32 = 19;
pub const MESH_SCENE_PROBE_PMREM_ARRAY_BINDING: u32 = 20;
pub const MESH_SCENE_PROBE_TABLE_BINDING: u32 = 21;
pub const MESH_SCENE_SHADOW_SPOT_BINDING: u32 = 22;
pub const MESH_SCENE_SHADOW_POINT_BINDING: u32 = 23;
pub const MESH_SCENE_LTC_LAMBERT_BINDING: u32 = 24;
pub const MESH_SCENE_LTC_GGX_BINDING: u32 = 25;
pub const MESH_SCENE_PLANAR_REFLECTION_TEX_BINDING: u32 = 26;
pub const MESH_SCENE_PLANAR_REFLECTION_UBO_BINDING: u32 = 27;
/// UE 5.9 `FInstanceSceneData` / `InstancePayloadData` read-only storage buffer (`RandomID` + `PerInstanceCustomData`).
pub const MESH_SCENE_INSTANCE_PAYLOAD_BINDING: u32 = 29;
/// UE 5.9 3D `IntegratedLightScattering` volumetric fog texture (`forward_extras`, `texture_3d<f32>`).
pub const MESH_SCENE_VOLUMETRIC_FOG_BINDING: u32 = 30;
pub const REFLECTION_PROBE_TABLE_UNIFORM_BYTES: u64 = 800;
/// Byte size of `PlanarReflectionUniform` (`mat4x4<f32>` 64B + 3 × `vec4<f32>` 48B = 112B).
pub const PLANAR_REFLECTION_UNIFORM_BYTES: u64 = 112;
/// Minimum vertex-stage storage buffers required by `LAYOUT_FAMILY_SCENE_4BGL`
/// (`s_objects`, `s_skin_joints`, `s_instance_payload`, `s_instance_rows`; `s_lights` is fragment-only).
pub const SCENE_4BGL_MIN_VERTEX_SSBOS: u32 = 4;
/// Minimum fragment-stage storage buffers required by base `LAYOUT_FAMILY_SCENE_4BGL`
/// (`s_objects`, `s_lights`, `s_light_tree`, `s_cluster_data`, `s_instance_payload`, `s_instance_rows`).
pub const SCENE_4BGL_MIN_FRAGMENT_SSBOS: u32 = 6;
/// Thresholds for `extended_lighting` (adds bindings `8..=13, 15`: +2 fragment SSBOs, +4 textures).
/// Combined sampled texture count: PBR (5 + 16 = 21) / Deferred (7 + 16 = 23) <= 28.
/// Combined fragment SSBOs: 6 base + 2 extended = 8 <= WebGPU minimum spec floor.
pub const EXTENDED_LIGHTING_MIN_SAMPLED_TEXTURES: u32 = 28;
pub const EXTENDED_LIGHTING_MIN_STORAGE_BUFFERS: u32 = 8;
pub const EXTENDED_LIGHTING_MIN_ARRAY_LAYERS: u32 = 32;
/// Threshold for `forward_extras` (adds bindings `17..=21`: HZB, SSR history, SSAO mask, probes).
/// Base Wave D Group 2 uses 8 textures (7 w/o point); PBR=13, Deferred=15 <= 16 WebGPU floor.
/// Adding `forward_extras` (+4 textures) raises PBR to 17 and Deferred to 19, requiring >= 20.
pub const FORWARD_EXTRAS_MIN_SAMPLED_TEXTURES: u32 = 20;
/// Byte offset of `env_sky_sh: array<vec4<f32>, 7>` inside canonical `ViewUniform` (float index 376).
pub const VIEW_UNIFORM_ENV_SKY_SH_OFFSET: usize = 376 * 4;
/// Byte size of `SkyShPolynomial` (`7 * vec4<f32>`).
pub const SKY_SH_UNIFORM_BYTES: usize = 112;
/// Byte size of `ViewSkylightScreenShadow` (`flags: vec4<f32>` + `channels: array<vec4<u32>, 4>`).
pub const SKYLIGHT_UNIFORM_BYTES: usize = 80;
pub const MESH_SCENE_BGL_BINDINGS: &[u32] = &[
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25,
    26, 27, MESH_SCENE_INSTANCE_PAYLOAD_BINDING, MESH_SCENE_VOLUMETRIC_FOG_BINDING,
];
pub const MESH_SCENE_GROUP2_WGSL_BINDINGS: &[u32] = &[
    0,
    1,
    2,
    3,
    4,
    5,
    6,
    7,
    MESH_SCENE_LIGHT_TREE_BINDING,
    MESH_SCENE_CLUSTER_DATA_BINDING,
    MESH_SCENE_HZB_BINDING,
    MESH_SCENE_SSR_HISTORY_BINDING,
    MESH_SCENE_SSAO_MASK_BINDING,
    MESH_SCENE_PROBE_PMREM_ARRAY_BINDING,
    MESH_SCENE_PROBE_TABLE_BINDING,
    MESH_SCENE_SHADOW_SPOT_BINDING,
    MESH_SCENE_SHADOW_POINT_BINDING,
    MESH_SCENE_LTC_LAMBERT_BINDING,
    MESH_SCENE_LTC_GGX_BINDING,
    MESH_SCENE_PLANAR_REFLECTION_TEX_BINDING,
    MESH_SCENE_PLANAR_REFLECTION_UBO_BINDING,
    MESH_SCENE_INSTANCE_PAYLOAD_BINDING,
    MESH_SCENE_VOLUMETRIC_FOG_BINDING,
];
pub const MESH_SCENE_GROUP2_BASE_WGSL_BINDINGS: &[u32] = &[
    0,
    1,
    2,
    3,
    4,
    5,
    6,
    7,
    MESH_SCENE_LIGHT_TREE_BINDING,
    MESH_SCENE_CLUSTER_DATA_BINDING,
    MESH_SCENE_SHADOW_SPOT_BINDING,
    MESH_SCENE_SHADOW_POINT_BINDING,
    MESH_SCENE_LTC_LAMBERT_BINDING,
    MESH_SCENE_LTC_GGX_BINDING,
    MESH_SCENE_PLANAR_REFLECTION_TEX_BINDING,
    MESH_SCENE_PLANAR_REFLECTION_UBO_BINDING,
    MESH_SCENE_INSTANCE_PAYLOAD_BINDING,
];

/// Returns the ordered list of Group 2 (`bgl_mesh_scene`) WGSL binding indices active for the
/// given capability tiers. Shared as SSOT between `mesh_scene_layout_entries` and `spirv_cache`.
pub fn mesh_scene_group2_bindings(
    extended_lighting: bool,
    forward_extras: bool,
    point_shadow: bool,
    raw_shadow: bool,
) -> Vec<u32> {
    let mut out = Vec::with_capacity(29);
    out.extend_from_slice(&[0, 1, 2, 3, 4, 5, 6, 7]);
    if extended_lighting {
        out.extend_from_slice(&[8, 9, 10, 11, 12, 13]);
    }
    out.push(MESH_SCENE_LIGHT_TREE_BINDING);
    if extended_lighting {
        out.push(15);
    }
    out.push(MESH_SCENE_CLUSTER_DATA_BINDING);
    if forward_extras {
        out.extend_from_slice(&[
            MESH_SCENE_HZB_BINDING,
            MESH_SCENE_SSR_HISTORY_BINDING,
            MESH_SCENE_SSAO_MASK_BINDING,
            MESH_SCENE_PROBE_PMREM_ARRAY_BINDING,
            MESH_SCENE_PROBE_TABLE_BINDING,
        ]);
    }
    out.push(MESH_SCENE_SHADOW_SPOT_BINDING);
    if point_shadow {
        out.push(MESH_SCENE_SHADOW_POINT_BINDING);
    }
    out.extend_from_slice(&[
        MESH_SCENE_LTC_LAMBERT_BINDING,
        MESH_SCENE_LTC_GGX_BINDING,
        MESH_SCENE_PLANAR_REFLECTION_TEX_BINDING,
        MESH_SCENE_PLANAR_REFLECTION_UBO_BINDING,
        MESH_SCENE_INSTANCE_PAYLOAD_BINDING,
    ]);
    if forward_extras {
        out.push(MESH_SCENE_VOLUMETRIC_FOG_BINDING);
    }
    if raw_shadow {
        out.push(MESH_SCENE_RAW_SHADOW_BINDING);
    }
    out
}

/// Single-source-of-truth gate for `extended_lighting`, shared identically by
/// `WgpuKernelExecutor::init_scene_4bgl` and `PersistentSpirvCache::new_for_adapter`.
#[inline]
pub const fn supports_extended_lighting_for_limits(is_gl: bool, limits: &wgpu::Limits) -> bool {
    !is_gl
        && limits.max_sampled_textures_per_shader_stage >= EXTENDED_LIGHTING_MIN_SAMPLED_TEXTURES
        && limits.max_storage_buffers_per_shader_stage >= EXTENDED_LIGHTING_MIN_STORAGE_BUFFERS
        && limits.max_texture_array_layers >= EXTENDED_LIGHTING_MIN_ARRAY_LAYERS
}

/// Single-source-of-truth gate for `forward_extras`, shared identically by
/// `WgpuKernelExecutor::init_scene_4bgl` and `PersistentSpirvCache::new_for_adapter`.
#[inline]
pub const fn supports_forward_extras_for_limits(limits: &wgpu::Limits) -> bool {
    limits.max_sampled_textures_per_shader_stage >= FORWARD_EXTRAS_MIN_SAMPLED_TEXTURES
}

pub(super) fn extended_lighting_layout_entries() -> [wgpu::BindGroupLayoutEntry; 7] {
    let texture = |binding, view_dimension| wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable: true },
            view_dimension,
            multisampled: false,
        },
        count: None,
    };
    let storage = |binding| wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Storage { read_only: true },
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        count: None,
    };
    [
        texture(8, wgpu::TextureViewDimension::D2),
        storage(9),
        texture(10, wgpu::TextureViewDimension::D2Array),
        texture(11, wgpu::TextureViewDimension::D2Array),
        storage(12),
        wgpu::BindGroupLayoutEntry {
            binding: 13,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
            count: None,
        },
        texture(15, wgpu::TextureViewDimension::D2),
    ]
}

/// Builds the exact `bgl_mesh_scene` (`@group(2)`) layout entries for the given capability tiers.
/// Kept as a standalone builder so `Scene4BglState::new` and unit tests share one authority.
pub(crate) fn mesh_scene_layout_entries(
    extended_lighting: bool,
    forward_extras: bool,
    point_shadow: bool,
    filterable_f16: bool,
    raw_shadow: bool,
) -> Vec<wgpu::BindGroupLayoutEntry> {
    let mut entries = vec![
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[0],
            visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Storage { read_only: true },
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[1],
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Storage { read_only: true },
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[2],
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Depth,
                view_dimension: wgpu::TextureViewDimension::D2Array,
                multisampled: false,
            },
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[3],
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Comparison),
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[4],
            visibility: wgpu::ShaderStages::VERTEX,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Storage { read_only: true },
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[5],
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::Cube,
                multisampled: false,
            },
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[6],
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[7],
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        },
    ];
    if extended_lighting {
        let ext = extended_lighting_layout_entries();
        entries.extend_from_slice(&ext[..6]);
    }
    entries.push(wgpu::BindGroupLayoutEntry {
        binding: MESH_SCENE_LIGHT_TREE_BINDING,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Storage { read_only: true },
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        count: None,
    });
    if extended_lighting {
        let ext = extended_lighting_layout_entries();
        entries.push(ext[6]);
    }
    entries.push(wgpu::BindGroupLayoutEntry {
        binding: MESH_SCENE_CLUSTER_DATA_BINDING,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Storage { read_only: true },
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        count: None,
    });
    if forward_extras {
        entries.extend([
            wgpu::BindGroupLayoutEntry {
                binding: MESH_SCENE_HZB_BINDING,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: false },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: MESH_SCENE_SSR_HISTORY_BINDING,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: MESH_SCENE_SSAO_MASK_BINDING,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: MESH_SCENE_PROBE_PMREM_ARRAY_BINDING,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2Array,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: MESH_SCENE_PROBE_TABLE_BINDING,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: NonZeroU64::new(REFLECTION_PROBE_TABLE_UNIFORM_BYTES),
                },
                count: None,
            },
        ]);
    }
    entries.push(wgpu::BindGroupLayoutEntry {
        binding: MESH_SCENE_SHADOW_SPOT_BINDING,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Depth,
            view_dimension: wgpu::TextureViewDimension::D2Array,
            multisampled: false,
        },
        count: None,
    });
    if point_shadow {
        entries.push(wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_SHADOW_POINT_BINDING,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Depth,
                view_dimension: wgpu::TextureViewDimension::CubeArray,
                multisampled: false,
            },
            count: None,
        });
    }
    entries.extend([
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_LTC_LAMBERT_BINDING,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float {
                    filterable: filterable_f16,
                },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_LTC_GGX_BINDING,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float {
                    filterable: filterable_f16,
                },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_PLANAR_REFLECTION_TEX_BINDING,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_PLANAR_REFLECTION_UBO_BINDING,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: NonZeroU64::new(PLANAR_REFLECTION_UNIFORM_BYTES),
            },
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_INSTANCE_PAYLOAD_BINDING,
            visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Storage { read_only: true },
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        },
    ]);
    if forward_extras {
        entries.push(wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_VOLUMETRIC_FOG_BINDING,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D3,
                multisampled: false,
            },
            count: None,
        });
    }
    if raw_shadow {
        entries.push(wgpu::BindGroupLayoutEntry {
            binding: MESH_SCENE_RAW_SHADOW_BINDING,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::NonFiltering),
            count: None,
        });
    }
    entries
}

pub(super) fn create_raw_shadow_sampler(device: &wgpu::Device) -> wgpu::Sampler {
    // Nearest + clamp-to-edge. Comparison sampling would discard the receiver depths.
    device.create_sampler(&wgpu::SamplerDescriptor {
        label: Some("kernel.shadow.raw-depth"),
        ..Default::default()
    })
}

impl Scene4BglState {
    // -------------------------------------------------------------------------
    // Extra layout families (3, 10, 11, 12, 13)
    // -------------------------------------------------------------------------

    pub fn ensure_deferred_lighting_layout(&mut self, device: &wgpu::Device) {
        if self.deferred_lighting_layout.is_some() {
            return;
        }
        let uint_tex = |binding| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Uint,
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        };
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.4bgl.deferred-gbuffer"),
            entries: &[
                uint_tex(0),
                uint_tex(1),
                uint_tex(2),
                uint_tex(3),
                uint_tex(4),
                wgpu::BindGroupLayoutEntry {
                    binding: 6,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 7,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 8,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Depth,
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
            ],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.4bgl.deferred-lighting-pl"),
            bind_group_layouts: &[
                Some(&self.bgl_view),
                Some(&bgl),
                Some(&self.bgl_mesh_scene),
                Some(&self.bgl_instances),
            ],
            immediate_size: 0,
        });
        self.deferred_lighting_layout = Some((bgl, pl));
    }

    pub fn deferred_lighting_pipeline_layout(&self) -> Option<&wgpu::PipelineLayout> {
        self.deferred_lighting_layout.as_ref().map(|(_, pl)| pl)
    }

    pub fn ensure_depth_pos_only_layout(&mut self, device: &wgpu::Device) {
        if self.depth_pos_only_layout.is_some() {
            return;
        }
        let bgl_mat = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.depth-pos-only.mat"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let bgl_obj = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.depth-pos-only.objects"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.depth-pos-only.pl"),
            bind_group_layouts: &[
                Some(&self.bgl_view),
                Some(&bgl_mat),
                Some(&bgl_obj),
                Some(&self.bgl_instances),
            ],
            immediate_size: 0,
        });
        self.depth_pos_only_layout = Some((bgl_mat, bgl_obj, pl));
    }

    pub fn depth_pos_only_pipeline_layout(&self) -> Option<&wgpu::PipelineLayout> {
        self.depth_pos_only_layout.as_ref().map(|(_, _, pl)| pl)
    }

    pub fn ensure_depth_pos_only_scene_bg(&mut self, device: &wgpu::Device) {
        if self.depth_pos_only_scene_bg.is_some() {
            return;
        }
        self.ensure_depth_pos_only_layout(device);
        if let Some((_, ref bgl_obj, _)) = self.depth_pos_only_layout {
            self.depth_pos_only_scene_bg = Some(device.create_bind_group(
                &wgpu::BindGroupDescriptor {
                    label: Some("kernel.depth-pos-only.objects-bg"),
                    layout: bgl_obj,
                    entries: &[wgpu::BindGroupEntry {
                        binding: 0,
                        resource: self.scene_objects_buf.as_entire_binding(),
                    }],
                },
            ));
        }
    }

    pub fn depth_pos_only_scene_bg(&self) -> Option<&wgpu::BindGroup> {
        self.depth_pos_only_scene_bg.as_ref()
    }

    pub fn ensure_depth_pos_only_mat_bg(
        &mut self,
        device: &wgpu::Device,
        mat_id: u32,
        uniform_buffer: &wgpu::Buffer,
    ) {
        if self.depth_pos_only_mat_bgs.contains_key(&mat_id) {
            return;
        }
        self.ensure_depth_pos_only_layout(device);
        if let Some((ref bgl_mat, _, _)) = self.depth_pos_only_layout {
            let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("kernel.depth-pos-only.mat-bg"),
                layout: bgl_mat,
                entries: &[wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform_buffer.as_entire_binding(),
                }],
            });
            self.depth_pos_only_mat_bgs.insert(mat_id, bg);
        }
    }

    pub fn depth_pos_only_mat_bg(&self, mat_id: u32) -> Option<&wgpu::BindGroup> {
        self.depth_pos_only_mat_bgs.get(&mat_id)
    }

    pub fn invalidate_depth_pos_only_mat_bg(&mut self, mat_id: u32) {
        self.depth_pos_only_mat_bgs.remove(&mat_id);
    }

    pub fn ensure_forward_shadow_project_layout(&mut self, device: &wgpu::Device) {
        if self.forward_shadow_project_layout.is_some() {
            return;
        }
        let mut view_entries = vec![
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: true,
                    min_binding_size: None,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 1,
                // `vs_spot_volume` and `vs_point_volume` index `s_lights` in the vertex stage
                // (this layout only binds 1 storage buffer total).
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 2,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Comparison),
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 3,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Depth,
                    view_dimension: wgpu::TextureViewDimension::D2Array,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 4,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: true,
                    min_binding_size: None,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 5,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::NonFiltering),
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 6,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Depth,
                    view_dimension: wgpu::TextureViewDimension::D2Array,
                    multisampled: false,
                },
                count: None,
            },
        ];
        if self.point_shadow {
            view_entries.push(wgpu::BindGroupLayoutEntry {
                binding: 7,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Depth,
                    view_dimension: wgpu::TextureViewDimension::CubeArray,
                    multisampled: false,
                },
                count: None,
            });
        }
        let bgl_view = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.forward-shadow-proj.view"),
            entries: &view_entries,
        });
        let bgl_depth = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.forward-shadow-proj.depth"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Depth,
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            }],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.forward-shadow-proj.pl"),
            bind_group_layouts: &[Some(&bgl_view), Some(&bgl_depth)],
            immediate_size: 0,
        });
        self.forward_shadow_project_layout = Some((bgl_view, bgl_depth, pl));
    }

    pub fn forward_shadow_project_pipeline_layout(&self) -> Option<&wgpu::PipelineLayout> {
        self.forward_shadow_project_layout
            .as_ref()
            .map(|(_, _, pl)| pl)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn get_or_create_forward_shadow_project_view_bg_idx(
        &mut self,
        device: &wgpu::Device,
        csm_key: u32,
        csm_view: Option<&wgpu::TextureView>,
        spot_key: u32,
        spot_view: Option<&wgpu::TextureView>,
        point_key: u32,
        point_view: Option<&wgpu::TextureView>,
        proj_buf: &wgpu::Buffer,
        proj_size: u64,
    ) -> Option<usize> {
        let key = (csm_key, spot_key, point_key, proj_size);
        if let Some(&idx) = self.forward_shadow_project_view_bg_index.get(&key) {
            return Some(idx);
        }
        self.ensure_forward_shadow_project_layout(device);
        if self.raw_shadow_sampler.is_none() && self.non_filtering_sampler.is_none() {
            self.non_filtering_sampler = Some(create_raw_shadow_sampler(device));
        }
        let (bgl_view, _, _) = self.forward_shadow_project_layout.as_ref()?;
        let nf_sampler = self.raw_shadow_sampler.as_ref().or(self.non_filtering_sampler.as_ref())?;
        let csm = csm_view
            .or(self.shadow_csm_view.as_ref())
            .unwrap_or(&self.default_shadow_view);
        let spot = spot_view
            .or(self.shadow_spot_view.as_ref())
            .unwrap_or(&self.default_shadow_view);
        let mut entries = vec![
            wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: &self.frame_uniform_buf,
                    offset: 0,
                    size: NonZeroU64::new(VIEW_BINDING_SIZE),
                }),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: self.scene_lights_buf.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 2,
                resource: wgpu::BindingResource::Sampler(&self.shadow_sampler),
            },
            wgpu::BindGroupEntry {
                binding: 3,
                resource: wgpu::BindingResource::TextureView(csm),
            },
            wgpu::BindGroupEntry {
                binding: 4,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: proj_buf,
                    offset: 0,
                    size: NonZeroU64::new(proj_size),
                }),
            },
            wgpu::BindGroupEntry {
                binding: 5,
                resource: wgpu::BindingResource::Sampler(nf_sampler),
            },
            wgpu::BindGroupEntry {
                binding: 6,
                resource: wgpu::BindingResource::TextureView(spot),
            },
        ];
        if self.point_shadow {
            if let Some(pt) = point_view
                .or(self.shadow_point_view.as_ref())
                .or(self.default_shadow_point_view.as_ref())
            {
                entries.push(wgpu::BindGroupEntry {
                    binding: 7,
                    resource: wgpu::BindingResource::TextureView(pt),
                });
            }
        }
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.forward-shadow-proj.view-bg"),
            layout: bgl_view,
            entries: &entries,
        });
        let idx = self.forward_shadow_project_view_bgs.len();
        self.forward_shadow_project_view_bgs.push(bg);
        self.forward_shadow_project_view_bg_index.insert(key, idx);
        Some(idx)
    }

    pub fn forward_shadow_project_view_bg(&self, idx: usize) -> &wgpu::BindGroup {
        &self.forward_shadow_project_view_bgs[idx]
    }

    pub fn get_or_create_forward_shadow_project_depth_bg_idx(
        &mut self,
        device: &wgpu::Device,
        depth_key: u32,
        depth_view: &wgpu::TextureView,
    ) -> Option<usize> {
        if let Some(&idx) = self.forward_shadow_project_depth_bg_index.get(&depth_key) {
            return Some(idx);
        }
        self.ensure_forward_shadow_project_layout(device);
        let (_, bgl_depth, _) = self.forward_shadow_project_layout.as_ref()?;
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.forward-shadow-proj.depth-bg"),
            layout: bgl_depth,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(depth_view),
            }],
        });
        let idx = self.forward_shadow_project_depth_bgs.len();
        self.forward_shadow_project_depth_bgs.push(bg);
        self.forward_shadow_project_depth_bg_index
            .insert(depth_key, idx);
        Some(idx)
    }

    pub fn forward_shadow_project_depth_bg(&self, idx: usize) -> &wgpu::BindGroup {
        &self.forward_shadow_project_depth_bgs[idx]
    }

    fn ensure_forward_screen_shadow_base_bgls(&mut self, device: &wgpu::Device) {
        if self.forward_screen_shadow_bgl_view.is_some()
            && self.forward_screen_shadow_bgl_scene.is_some()
        {
            return;
        }
        let bgl_view = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.forward-screen-shadow.view"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 12,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2Array,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 29,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 34,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 35,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let bgl_scene = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.forward-screen-shadow.scene"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 4,
                    visibility: wgpu::ShaderStages::VERTEX,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 6,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 12,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 13,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 14,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: MESH_SCENE_INSTANCE_PAYLOAD_BINDING,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 32,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
            ],
        });
        self.forward_screen_shadow_bgl_view = Some(bgl_view);
        self.forward_screen_shadow_bgl_scene = Some(bgl_scene);
    }

    pub fn get_or_create_forward_screen_shadow_layout_index(
        &mut self,
        device: &wgpu::Device,
        custom_entries: Option<&[NativeCustomMaterialLayoutEntry]>,
    ) -> usize {
        let key = match custom_entries {
            Some(entries) => Self::custom_layout_cache_key(entries),
            None => "__std__".to_owned(),
        };
        if let Some(&idx) = self.forward_screen_shadow_layout_by_key.get(&key) {
            return idx;
        }
        self.ensure_forward_screen_shadow_base_bgls(device);
        let custom_idx = custom_entries
            .map(|entries| self.get_or_create_custom_material_layout_index(device, entries));
        let bgl_view = self.forward_screen_shadow_bgl_view.as_ref().unwrap();
        let bgl_scene = self.forward_screen_shadow_bgl_scene.as_ref().unwrap();
        let bgl_mat = match custom_idx {
            Some(cidx) => &self.custom_mat_layouts[cidx].0,
            None => &self.bgl_material,
        };
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.forward-screen-shadow.pl"),
            bind_group_layouts: &[
                Some(bgl_view),
                Some(bgl_mat),
                Some(bgl_scene),
                Some(&self.bgl_instances),
            ],
            immediate_size: 0,
        });
        let idx = self.forward_screen_shadow_layouts.len();
        self.forward_screen_shadow_layouts.push(pl);
        self.forward_screen_shadow_layout_by_key.insert(key, idx);
        idx
    }

    pub fn forward_screen_shadow_pipeline_layout(&self, idx: usize) -> &wgpu::PipelineLayout {
        &self.forward_screen_shadow_layouts[idx]
    }

    fn ensure_forward_screen_shadow_buffers(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
    ) {
        if self.forward_screen_sky_sh_buf.is_none() {
            let buf = crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                label: Some("kernel.forward-screen-shadow.sky-sh"),
                size: SKY_SH_UNIFORM_BYTES as u64,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            if self.forward_screen_sky_sh_dirty
                || self.forward_screen_sky_sh_data.iter().any(|&b| b != 0)
            {
                queue.write_buffer(&buf, 0, &self.forward_screen_sky_sh_data);
                self.forward_screen_sky_sh_dirty = false;
            }
            self.forward_screen_sky_sh_buf = Some(buf);
        } else if self.forward_screen_sky_sh_dirty {
            if let Some(ref buf) = self.forward_screen_sky_sh_buf {
                queue.write_buffer(buf, 0, &self.forward_screen_sky_sh_data);
            }
            self.forward_screen_sky_sh_dirty = false;
        }
        if self.forward_screen_skylight_buf.is_none() {
            self.forward_screen_skylight_buf =
                Some(crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                    label: Some("kernel.forward-screen-shadow.view-skylight"),
                    size: SKYLIGHT_UNIFORM_BYTES as u64,
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }));
        }
    }

    /// Uploads the 80-byte forward screen-shadow skylight uniform buffer (`@group(0) @binding(35)`).
    /// When `bytes` also includes a trailing `SkyShPolynomial` payload (`bytes.len() > 80`, up to
    /// 112 additional bytes), uploads it to `@group(0) @binding(34)` (`forward_screen_sky_sh_buf`).
    pub fn upload_forward_screen_skylight(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        bytes: &[u8],
    ) {
        self.ensure_forward_screen_shadow_buffers(device, queue);
        if let Some(ref buf) = self.forward_screen_skylight_buf {
            let aligned_len = (bytes.len() & !3).min(SKYLIGHT_UNIFORM_BYTES);
            if aligned_len > 0 {
                queue.write_buffer(buf, 0, &bytes[..aligned_len]);
            }
        }
        if bytes.len() > SKYLIGHT_UNIFORM_BYTES {
            let sh_slice = &bytes[SKYLIGHT_UNIFORM_BYTES..];
            let sh_len = (sh_slice.len() & !3).min(SKY_SH_UNIFORM_BYTES);
            if sh_len > 0 {
                self.forward_screen_sky_sh_data[..sh_len].copy_from_slice(&sh_slice[..sh_len]);
                if sh_len < SKY_SH_UNIFORM_BYTES {
                    self.forward_screen_sky_sh_data[sh_len..].fill(0);
                }
                self.forward_screen_sky_sh_explicit = true;
                self.forward_screen_sky_sh_dirty = false;
                if let Some(ref buf) = self.forward_screen_sky_sh_buf {
                    queue.write_buffer(buf, 0, &self.forward_screen_sky_sh_data);
                }
            }
        }
    }

    /// Uploads the 112-byte L2 `SkyShPolynomial` uniform (`@group(0) @binding(34)`).
    /// Passing an empty slice clears the explicit override and resumes auto-sync from `ViewUniform`.
    pub fn upload_forward_screen_sky_sh(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        bytes: &[u8],
    ) {
        if bytes.is_empty() {
            self.forward_screen_sky_sh_explicit = false;
            return;
        }
        let aligned_len = (bytes.len() & !3).min(SKY_SH_UNIFORM_BYTES);
        self.forward_screen_sky_sh_data[..aligned_len].copy_from_slice(&bytes[..aligned_len]);
        if aligned_len < SKY_SH_UNIFORM_BYTES {
            self.forward_screen_sky_sh_data[aligned_len..].fill(0);
        }
        self.forward_screen_sky_sh_explicit = true;
        self.forward_screen_sky_sh_dirty = false;
        self.ensure_forward_screen_shadow_buffers(device, queue);
        if let Some(ref buf) = self.forward_screen_sky_sh_buf {
            queue.write_buffer(buf, 0, &self.forward_screen_sky_sh_data);
        }
    }

    pub fn set_forward_screen_prefilter_tex_id(&mut self, tex_id: Option<u32>) {
        if self.forward_screen_prefilter_tex_id != tex_id {
            self.forward_screen_prefilter_tex_id = tex_id;
            self.invalidate_forward_screen_shadow_scene_bg();
        }
    }

    pub fn forward_screen_prefilter_tex_id(&self) -> Option<u32> {
        self.forward_screen_prefilter_tex_id
    }

    pub fn invalidate_forward_screen_shadow_scene_bg(&mut self) {
        self.forward_screen_shadow_scene_bg = None;
        self.forward_screen_prefilter_bound_key = 0;
    }

    pub fn forward_screen_shadow_scene_bg_needs_rebuild(&self, prefilter_key: u32) -> bool {
        self.forward_screen_shadow_scene_bg.is_none()
            || self.forward_screen_prefilter_bound_key != prefilter_key
    }

    pub fn ensure_forward_screen_shadow_scene_bg(&mut self, device: &wgpu::Device) {
        self.ensure_forward_screen_shadow_scene_bg_with_prefilter(device, 0, None);
    }

    pub fn ensure_forward_screen_shadow_scene_bg_with_prefilter(
        &mut self,
        device: &wgpu::Device,
        prefilter_key: u32,
        prefilter_view: Option<&wgpu::TextureView>,
    ) {
        if !self.forward_screen_shadow_scene_bg_needs_rebuild(prefilter_key) {
            return;
        }
        self.ensure_forward_screen_shadow_base_bgls(device);
        let bgl_scene = self.forward_screen_shadow_bgl_scene.as_ref().unwrap();
        let mod_buf = self
            .extended
            .as_ref()
            .and_then(|e| e.modifier_info.as_ref())
            .unwrap_or(&self.default_storage_buf);
        let mod_smp = self
            .extended
            .as_ref()
            .and_then(|e| e.modifier_sampler.as_ref())
            .unwrap_or(&self.env_cube_sampler);
        let prefilter = prefilter_view.unwrap_or(&self.default_white_view);
        self.forward_screen_shadow_scene_bg = Some(device.create_bind_group(
            &wgpu::BindGroupDescriptor {
                label: Some("kernel.forward-screen-shadow.scene-bg"),
                layout: bgl_scene,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: self.scene_objects_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: self.scene_lights_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 4,
                        resource: self.skin_joints_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 6,
                        resource: wgpu::BindingResource::Sampler(&self.env_cube_sampler),
                    },
                    wgpu::BindGroupEntry {
                        binding: 12,
                        resource: mod_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 13,
                        resource: wgpu::BindingResource::Sampler(mod_smp),
                    },
                    wgpu::BindGroupEntry {
                        binding: 14,
                        resource: self.scene_light_tree_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: MESH_SCENE_INSTANCE_PAYLOAD_BINDING,
                        resource: self.instance_payload_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 32,
                        resource: wgpu::BindingResource::TextureView(prefilter),
                    },
                ],
            },
        ));
        self.forward_screen_prefilter_bound_key = prefilter_key;
    }

    pub fn forward_screen_shadow_scene_bg(&self) -> Option<&wgpu::BindGroup> {
        self.forward_screen_shadow_scene_bg.as_ref()
    }

    pub fn get_or_create_forward_screen_shadow_view_bg_idx(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        mask_key: u32,
        mask_view: Option<&wgpu::TextureView>,
    ) -> usize {
        if let Some(&idx) = self.forward_screen_shadow_view_bg_index.get(&mask_key) {
            if self.forward_screen_sky_sh_dirty {
                self.ensure_forward_screen_shadow_buffers(device, queue);
            }
            return idx;
        }
        self.ensure_forward_screen_shadow_base_bgls(device);
        self.ensure_forward_screen_shadow_buffers(device, queue);
        let bgl_view = self.forward_screen_shadow_bgl_view.as_ref().unwrap();
        let sky_sh = self.forward_screen_sky_sh_buf.as_ref().unwrap();
        let skylight = self.forward_screen_skylight_buf.as_ref().unwrap();
        let cookie_view = self
            .extended
            .as_ref()
            .and_then(|e| e.cookie.as_ref())
            .unwrap_or(&self.default_white_array_view);
        let screen_mask = mask_view.unwrap_or(&self.default_white_view);
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.forward-screen-shadow.view-bg"),
            layout: bgl_view,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &self.frame_uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(VIEW_BINDING_SIZE),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 12,
                    resource: wgpu::BindingResource::TextureView(cookie_view),
                },
                wgpu::BindGroupEntry {
                    binding: 29,
                    resource: wgpu::BindingResource::TextureView(screen_mask),
                },
                wgpu::BindGroupEntry {
                    binding: 34,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: sky_sh,
                        offset: 0,
                        size: NonZeroU64::new(112),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 35,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: skylight,
                        offset: 0,
                        size: NonZeroU64::new(80),
                    }),
                },
            ],
        });
        let idx = self.forward_screen_shadow_view_bgs.len();
        self.forward_screen_shadow_view_bgs.push(bg);
        self.forward_screen_shadow_view_bg_index
            .insert(mask_key, idx);
        idx
    }

    pub fn forward_screen_shadow_view_bg(&self, idx: usize) -> &wgpu::BindGroup {
        &self.forward_screen_shadow_view_bgs[idx]
    }

    fn ensure_visible_surface_bgl_instances(&mut self, device: &wgpu::Device) {
        if self.visible_surface_bgl_instances.is_some() {
            return;
        }
        self.visible_surface_bgl_instances = Some(device.create_bind_group_layout(
            &wgpu::BindGroupLayoutDescriptor {
                label: Some("kernel.visible-surface.instances.bgl"),
                entries: &[
                    wgpu::BindGroupLayoutEntry {
                        binding: 0,
                        visibility: wgpu::ShaderStages::VERTEX,
                        ty: wgpu::BindingType::Buffer {
                            ty: wgpu::BufferBindingType::Storage { read_only: true },
                            has_dynamic_offset: false,
                            min_binding_size: None,
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 1,
                        visibility: wgpu::ShaderStages::VERTEX,
                        ty: wgpu::BindingType::Buffer {
                            ty: wgpu::BufferBindingType::Storage { read_only: true },
                            has_dynamic_offset: false,
                            min_binding_size: None,
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 2,
                        visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                        ty: wgpu::BindingType::Buffer {
                            ty: wgpu::BufferBindingType::Uniform,
                            has_dynamic_offset: false,
                            min_binding_size: None,
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 7,
                        visibility: wgpu::ShaderStages::VERTEX,
                        ty: wgpu::BindingType::Buffer {
                            ty: wgpu::BufferBindingType::Storage { read_only: true },
                            has_dynamic_offset: false,
                            min_binding_size: None,
                        },
                        count: None,
                    },
                ],
            },
        ));
    }

    pub fn get_or_create_visible_surface_layout_index(
        &mut self,
        device: &wgpu::Device,
        custom_entries: Option<&[NativeCustomMaterialLayoutEntry]>,
    ) -> usize {
        let key = match custom_entries {
            Some(entries) => Self::custom_layout_cache_key(entries),
            None => "__std__".to_owned(),
        };
        if let Some(&idx) = self.visible_surface_layout_by_key.get(&key) {
            return idx;
        }
        self.ensure_visible_surface_bgl_instances(device);
        let custom_idx = custom_entries
            .map(|entries| self.get_or_create_custom_material_layout_index(device, entries));
        let bgl_inst = self.visible_surface_bgl_instances.as_ref().unwrap();
        let bgl_mat = match custom_idx {
            Some(cidx) => &self.custom_mat_layouts[cidx].0,
            None => &self.bgl_material,
        };
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.visible-surface.pl"),
            bind_group_layouts: &[
                Some(&self.bgl_view),
                Some(bgl_mat),
                Some(&self.bgl_mesh_scene),
                Some(bgl_inst),
            ],
            immediate_size: 0,
        });
        let idx = self.visible_surface_layouts.len();
        self.visible_surface_layouts.push(pl);
        self.visible_surface_layout_by_key.insert(key, idx);
        idx
    }

    pub fn visible_surface_pipeline_layout(&self, idx: usize) -> &wgpu::PipelineLayout {
        &self.visible_surface_layouts[idx]
    }

    pub fn upload_visible_surface_data(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
        visible_surface_rows: &[u32],
        prev_objects_bytes: &[u8],
        temporal_view_bytes: &[u8],
    ) -> bool {
        let prev_ver = self.visible_surface_prev_obj_ver;
        let min_row_bytes = (visible_surface_rows.len() * 4).max(16);
        if self.visible_surface_rows_buf.is_none() || min_row_bytes > self.visible_surface_rows_cap
        {
            let next_cap = min_row_bytes.next_power_of_two().max(64);
            if let Some(old) = self.visible_surface_rows_buf.take() {
                retire_buffer(old, &mut deferred_buffers);
            }
            self.visible_surface_rows_buf = Some(crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                label: Some("gpu-driven-view-visibleSurfaceRows"),
                size: next_cap as u64,
                usage: wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_DST
                    | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            }));
            self.visible_surface_rows_cap = next_cap;
            self.invalidate_visible_surface_bgs();
        }
        if let Some(ref buf) = self.visible_surface_rows_buf {
            let mut full = vec![0u8; self.visible_surface_rows_cap];
            let src = as_byte_slice(visible_surface_rows);
            if !src.is_empty() {
                let n = src.len().min(full.len());
                full[..n].copy_from_slice(&src[..n]);
            }
            queue.write_buffer(buf, 0, &full);
        }

        let min_prev_bytes = prev_objects_bytes.len().max(112);
        if self.visible_surface_prev_obj_buf.is_none()
            || min_prev_bytes > self.visible_surface_prev_obj_cap
        {
            let next_cap = min_prev_bytes.next_power_of_two().max(1024);
            if let Some(old) = self.visible_surface_prev_obj_buf.take() {
                retire_buffer(old, &mut deferred_buffers);
            }
            self.visible_surface_prev_obj_buf =
                Some(crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                    label: Some("kernel.visible-surface.prevObjects"),
                    size: next_cap as u64,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }));
            self.visible_surface_prev_obj_cap = next_cap;
            self.invalidate_visible_surface_bgs();
        }
        if let Some(ref buf) = self.visible_surface_prev_obj_buf {
            let aligned_len = prev_objects_bytes.len() & !3;
            if aligned_len > 0 {
                queue.write_buffer(buf, 0, &prev_objects_bytes[..aligned_len]);
            }
        }

        if self.visible_surface_temporal_view_buf.is_none() {
            self.visible_surface_temporal_view_buf =
                Some(crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                    label: Some("kernel.visible-surface.temporalView"),
                    size: 144,
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }));
            self.invalidate_visible_surface_bgs();
        }
        if let Some(ref buf) = self.visible_surface_temporal_view_buf {
            if temporal_view_bytes.len() >= 144 {
                queue.write_buffer(buf, 0, &temporal_view_bytes[..144]);
            }
        }
        self.visible_surface_prev_obj_ver != prev_ver
    }

    pub(super) fn invalidate_visible_surface_bgs(&mut self) {
        self.visible_surface_prev_obj_ver =
            self.visible_surface_prev_obj_ver.wrapping_add(1).max(1);
        self.visible_surface_instances_bg = None;
        if let Some(ref mut draws) = self.occlusion_draws {
            draws.visible_surface_visible_bg = None;
            draws.visible_surface_retest_bg = None;
        }
    }

    pub(super) fn make_visible_surface_rows_bg(
        device: &wgpu::Device,
        bgl_inst: &wgpu::BindGroupLayout,
        label: &str,
        instance_rows_source: &wgpu::Buffer,
        prev_buf: &wgpu::Buffer,
        temporal_buf: &wgpu::Buffer,
        visible_surface_rows_buf: &wgpu::Buffer,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some(label),
            layout: bgl_inst,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: instance_rows_source.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: prev_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: temporal_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 7,
                    resource: visible_surface_rows_buf.as_entire_binding(),
                },
            ],
        })
    }

    pub fn ensure_visible_surface_instances_bg(&mut self, device: &wgpu::Device) {
        let need_base = self.visible_surface_instances_bg.is_none();
        let need_occ = self.occlusion_draws.as_ref().is_some_and(|draws| {
            draws.visible_surface_visible_bg.is_none()
                || draws.visible_surface_retest_bg.is_none()
        });
        if !need_base && !need_occ {
            return;
        }
        self.ensure_visible_surface_bgl_instances(device);
        if self.visible_surface_rows_buf.is_none() {
            self.visible_surface_rows_buf = Some(crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                label: Some("gpu-driven-view-visibleSurfaceRows"),
                size: 64,
                usage: wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_DST
                    | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            }));
            self.visible_surface_rows_cap = 64;
        }
        if self.visible_surface_prev_obj_buf.is_none() {
            self.visible_surface_prev_obj_buf =
                Some(crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                    label: Some("kernel.visible-surface.prevObjects"),
                    size: 1024,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }));
            self.visible_surface_prev_obj_cap = 1024;
            self.visible_surface_prev_obj_ver =
                self.visible_surface_prev_obj_ver.wrapping_add(1).max(1);
        }
        if self.visible_surface_temporal_view_buf.is_none() {
            self.visible_surface_temporal_view_buf =
                Some(crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                    label: Some("kernel.visible-surface.temporalView"),
                    size: 144,
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }));
        }
        let (Some(ref bgl_inst), Some(ref rows_buf), Some(ref prev_buf), Some(ref temporal_buf)) = (
            self.visible_surface_bgl_instances.as_ref(),
            self.visible_surface_rows_buf.as_ref(),
            self.visible_surface_prev_obj_buf.as_ref(),
            self.visible_surface_temporal_view_buf.as_ref(),
        ) else {
            return;
        };
        if self.visible_surface_instances_bg.is_none() {
            self.visible_surface_instances_bg = Some(Self::make_visible_surface_rows_bg(
                device,
                bgl_inst,
                "kernel.visible-surface.instances.bg",
                &self.instance_rows_buf,
                prev_buf,
                temporal_buf,
                rows_buf,
            ));
        }
        if let Some(ref mut draws) = self.occlusion_draws {
            if draws.visible_surface_visible_bg.is_none() {
                draws.visible_surface_visible_bg = Some(Self::make_visible_surface_rows_bg(
                    device,
                    bgl_inst,
                    "kernel.visible-surface.visible-rows.bg",
                    &draws.visible_rows_buf,
                    prev_buf,
                    temporal_buf,
                    rows_buf,
                ));
            }
            if draws.visible_surface_retest_bg.is_none() {
                draws.visible_surface_retest_bg = Some(Self::make_visible_surface_rows_bg(
                    device,
                    bgl_inst,
                    "kernel.visible-surface.retest-rows.bg",
                    &draws.retest_rows_buf,
                    prev_buf,
                    temporal_buf,
                    rows_buf,
                ));
            }
        }
    }

    pub fn visible_surface_instances_bg(&self) -> Option<&wgpu::BindGroup> {
        self.visible_surface_instances_bg.as_ref()
    }

    pub fn visible_surface_prev_obj_version(&self) -> u64 {
        self.visible_surface_prev_obj_ver
    }

    pub fn create_visible_surface_custom_g3_bind_group(
        &mut self,
        device: &wgpu::Device,
        row_buf: &wgpu::Buffer,
        row_offset: u64,
    ) -> Option<(wgpu::BindGroup, u64)> {
        if row_offset >= row_buf.size() {
            return None;
        }
        self.ensure_visible_surface_instances_bg(device);
        let bgl_inst = self.visible_surface_bgl_instances.as_ref()?;
        let prev_buf = self.visible_surface_prev_obj_buf.as_ref()?;
        let temporal_buf = self.visible_surface_temporal_view_buf.as_ref()?;
        let rows_buf = self.visible_surface_rows_buf.as_ref()?;
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.visible-surface.custom-g3.bg"),
            layout: bgl_inst,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: row_buf,
                        offset: row_offset,
                        size: None,
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: prev_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: temporal_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 7,
                    resource: rows_buf.as_entire_binding(),
                },
            ],
        });
        Some((bg, self.visible_surface_prev_obj_ver))
    }

    pub fn scene_objects_buffer(&self) -> (&wgpu::Buffer, u64) {
        (&self.scene_objects_buf, self.scene_objects_buf_ver)
    }

    pub fn instance_rows_buffer(&self) -> (&wgpu::Buffer, u64) {
        (&self.instance_rows_buf, self.instance_rows_buf_ver)
    }

    pub fn visible_surface_prev_objects_buffer(&self) -> Option<(&wgpu::Buffer, u64)> {
        self.visible_surface_prev_obj_buf
            .as_ref()
            .map(|b| (b, self.visible_surface_prev_obj_ver))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn count_fragment_sampled_textures(entries: &[wgpu::BindGroupLayoutEntry]) -> usize {
        entries
            .iter()
            .filter(|e| {
                e.visibility.contains(wgpu::ShaderStages::FRAGMENT)
                    && matches!(e.ty, wgpu::BindingType::Texture { .. })
            })
            .count()
    }

    #[test]
    fn vulkan_raw_shadow_slot_follows_every_mesh_scene_layout() {
        for extended in [false, true] {
            for extras in [false, true] {
                for point in [false, true] {
                    let entries = mesh_scene_layout_entries(extended, extras, point, true, true);
                    let ids: Vec<_> = entries.iter().map(|entry| entry.binding).collect();
                    assert_eq!(ids, mesh_scene_group2_bindings(extended, extras, point, true));
                    assert_eq!(&ids[..ids.len()-1], mesh_scene_group2_bindings(extended, extras, point, false));
                    assert_eq!(ids.last(), Some(&MESH_SCENE_RAW_SHADOW_BINDING));
                    assert_eq!(entries.last().unwrap().ty, wgpu::BindingType::Sampler(wgpu::SamplerBindingType::NonFiltering));
                }
            }
        }
    }

    #[test]
    fn mesh_scene_s_lights_is_fragment_only_and_bindings_match_ssot_tables() {
        let full = mesh_scene_layout_entries(true, true, true, true, false);
        let full_ids: Vec<u32> = full.iter().map(|e| e.binding).collect();
        assert_eq!(full_ids.as_slice(), MESH_SCENE_BGL_BINDINGS);
        assert_eq!(full_ids, mesh_scene_group2_bindings(true, true, true, false));

        let no_ext = mesh_scene_layout_entries(false, true, true, true, false);
        let no_ext_ids: Vec<u32> = no_ext.iter().map(|e| e.binding).collect();
        assert_eq!(no_ext_ids.as_slice(), MESH_SCENE_GROUP2_WGSL_BINDINGS);
        assert_eq!(no_ext_ids, mesh_scene_group2_bindings(false, true, true, false));

        let base = mesh_scene_layout_entries(false, false, true, true, false);
        let base_ids: Vec<u32> = base.iter().map(|e| e.binding).collect();
        assert_eq!(base_ids.as_slice(), MESH_SCENE_GROUP2_BASE_WGSL_BINDINGS);
        assert_eq!(base_ids, mesh_scene_group2_bindings(false, false, true, false));

        let base_no_point = mesh_scene_layout_entries(false, false, false, false, false);
        let base_no_point_ids: Vec<u32> = base_no_point.iter().map(|e| e.binding).collect();
        assert_eq!(
            base_no_point_ids,
            mesh_scene_group2_bindings(false, false, false, false)
        );
        assert!(!base_no_point_ids.contains(&MESH_SCENE_SHADOW_POINT_BINDING));
        // Non-f16-filterable LTC bindings must request filterable=false so 64x64 rgba16float LUTs
        // bind cleanly for manual textureLoad bilinear filtering.
        let ltc = base_no_point
            .iter()
            .find(|e| e.binding == MESH_SCENE_LTC_LAMBERT_BINDING)
            .expect("t_ltc_lambert");
        assert!(matches!(
            ltc.ty,
            wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: false },
                ..
            }
        ));

        // Verify frozen Wave D binding dimensions (2=D2Array, 22=D2Array, 23=CubeArray).
        let csm = full.iter().find(|e| e.binding == 2).expect("t_shadow_csm");
        assert!(matches!(
            csm.ty,
            wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Depth,
                view_dimension: wgpu::TextureViewDimension::D2Array,
                ..
            }
        ));
        let spot = full
            .iter()
            .find(|e| e.binding == MESH_SCENE_SHADOW_SPOT_BINDING)
            .expect("t_shadow_spot");
        assert!(matches!(
            spot.ty,
            wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Depth,
                view_dimension: wgpu::TextureViewDimension::D2Array,
                ..
            }
        ));
        let point = full
            .iter()
            .find(|e| e.binding == MESH_SCENE_SHADOW_POINT_BINDING)
            .expect("t_shadow_point");
        assert!(matches!(
            point.ty,
            wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Depth,
                view_dimension: wgpu::TextureViewDimension::CubeArray,
                ..
            }
        ));

        // Fragment sampled-texture budget audit across ALL tiers (Group 1: PBR=5, Deferred=7):
        // - Tier 0 (base, <= 16 limit): G2=8 (7 w/o point) -> PBR=13, Deferred=15 <= 16!
        assert_eq!(count_fragment_sampled_textures(&base), 8);
        assert_eq!(count_fragment_sampled_textures(&base_no_point), 7);
        assert!(5 + count_fragment_sampled_textures(&base) <= 16);
        assert!(7 + count_fragment_sampled_textures(&base) <= 16);
        // - Tier 1 (forward_extras, >= 20 limit): G2=13 -> PBR=18, Deferred/SLW=20 <= 20!
        assert_eq!(count_fragment_sampled_textures(&no_ext), 13);
        assert!(
            7 + count_fragment_sampled_textures(&no_ext)
                <= FORWARD_EXTRAS_MIN_SAMPLED_TEXTURES as usize
        );
        // - Tier 2 (extended_lighting, >= 28 limit): G2=17 -> PBR=22, Deferred/SLW=24 <= 28!
        assert_eq!(count_fragment_sampled_textures(&full), 17);
        assert!(
            7 + count_fragment_sampled_textures(&full)
                <= EXTENDED_LIGHTING_MIN_SAMPLED_TEXTURES as usize
        );

        for layout in [&full, &no_ext, &base, &base_no_point] {
            let s_lights = layout
                .iter()
                .find(|e| e.binding == 1)
                .expect("s_lights binding 1");
            assert_eq!(
                s_lights.visibility,
                wgpu::ShaderStages::FRAGMENT,
                "s_lights must be FRAGMENT-only so vertex storage buffer slots are not wasted"
            );
            let vertex_ssbo_count = layout
                .iter()
                .filter(|e| {
                    e.visibility.contains(wgpu::ShaderStages::VERTEX)
                        && matches!(
                            e.ty,
                            wgpu::BindingType::Buffer {
                                ty: wgpu::BufferBindingType::Storage { .. },
                                ..
                            }
                        )
                })
                .count();
            // Group 2 vertex SSBOs: s_objects (0), s_skin_joints (4), and s_instance_payload (29); Group 3 adds s_instance_rows (0) = 4 total.
            assert_eq!(vertex_ssbo_count, 3);
        }
    }

    #[test]
    fn extended_lighting_and_forward_extras_limit_gates_match_thresholds() {
        let mut limits = wgpu::Limits::default();
        limits.max_sampled_textures_per_shader_stage = 28;
        limits.max_storage_buffers_per_shader_stage = 7;
        limits.max_texture_array_layers = 256;
        assert!(
            !supports_extended_lighting_for_limits(false, &limits),
            "7 SSBOs must NOT enable extended_lighting (requires >= 8)"
        );
        assert!(supports_forward_extras_for_limits(&limits));

        limits.max_storage_buffers_per_shader_stage = 8;
        assert!(supports_extended_lighting_for_limits(false, &limits));
        assert!(
            !supports_extended_lighting_for_limits(true, &limits),
            "GL backend must never enable extended_lighting"
        );

        // 16-texture WebGPU floor must disable forward_extras (requires >= 20) so base Wave D
        // Group 2 (8 textures) + Deferred Group 1 (7 textures) stays at 15 <= 16.
        limits.max_sampled_textures_per_shader_stage = 16;
        assert!(!supports_forward_extras_for_limits(&limits));
        assert!(!supports_extended_lighting_for_limits(false, &limits));

        limits.max_sampled_textures_per_shader_stage = 19;
        assert!(!supports_forward_extras_for_limits(&limits));

        limits.max_sampled_textures_per_shader_stage = 20;
        assert!(supports_forward_extras_for_limits(&limits));
        assert!(!supports_extended_lighting_for_limits(false, &limits));
    }
}
