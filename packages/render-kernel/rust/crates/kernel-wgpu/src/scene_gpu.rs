//! Fixed 4-BGL GPU scene buffers and incremental dirty-row synchronization for `kernel-wgpu`.
//!
//! Layout contract (`LAYOUT_FAMILY_SCENE_4BGL = 2`):
//! - `@group(0) @binding(0)`: `var<uniform> view` (dynamic offset into `frame_uniform_buffer`)
//! - `@group(1) @binding(0)`: `var<uniform> material` (per-material UBO, updated in-place on `param_dirty`)
//! - `@group(2) @binding(0)`: `var<storage, read> scene_objects: array<SceneObjectGpu>` (96B/row, coalesced dirty-range sync)
//! - `@group(2) @binding(1)`: `var<storage, read> scene_lights: array<SceneLightGpu>` (`LIGHT_GPU_BYTES` per light, packed by `kernel-core::light_bvh`)
//! - `@group(2) @binding(14)`: `var<storage, read> scene_light_tree: array<LightTreeNode>` (32B/node point-query tree)
//! - `@group(3) @binding(0)`: `var<storage, read> instance_rows: array<u32>` (sorted/instanced row indirection)

use crate::types::{NativeCustomMaterialBinding, NativeCustomMaterialLayoutEntry};
use forgeax_render_kernel_core::pso::VIEW_UNIFORM_SLOT_STRIDE;
use forgeax_render_kernel_core::light_bvh::{LightGpuTable, LIGHT_GPU_BYTES};
use forgeax_render_kernel_core::scene::RetainedRenderScene;
use std::collections::HashMap;
use std::num::NonZeroU64;

pub const SCENE_OBJECT_STRIDE_BYTES: usize = 96; // mat4x4<f32> (64B) + params0 vec4 (16B) + params1 vec4 (16B)
pub const SCENE_LIGHT_STRIDE_BYTES: usize = LIGHT_GPU_BYTES;
const VIEW_BINDING_SIZE: u64 = VIEW_UNIFORM_SLOT_STRIDE as u64;

/// Packed 96-byte per-object GPU row (`world` + `params0` + `params1`).
#[repr(C)]
#[derive(Clone, Copy)]
struct SceneObjectGpu {
    world: [f32; 16],
    params0: [f32; 4],
    params1: [f32; 4],
}

#[inline]
fn is_identity_mat4(m: &[f32; 16]) -> bool {
    m[0] == 1.0
        && m[1] == 0.0
        && m[2] == 0.0
        && m[3] == 0.0
        && m[4] == 0.0
        && m[5] == 1.0
        && m[6] == 0.0
        && m[7] == 0.0
        && m[8] == 0.0
        && m[9] == 0.0
        && m[10] == 1.0
        && m[11] == 0.0
        && m[12] == 0.0
        && m[13] == 0.0
        && m[14] == 0.0
        && m[15] == 1.0
}

#[inline]
fn mul_mat4_col_major(a: &[f32; 16], b: &[f32; 16]) -> [f32; 16] {
    let mut out = [0.0f32; 16];
    for col in 0..4 {
        let c = col * 4;
        let b0 = b[c];
        let b1 = b[c + 1];
        let b2 = b[c + 2];
        let b3 = b[c + 3];
        out[c] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
        out[c + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
        out[c + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
        out[c + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
    }
    out
}

fn pack_object_row(scene: &RetainedRenderScene, row: usize) -> SceneObjectGpu {
    let dp = scene.draw_params[row];
    let skin_slot = scene.skin_slots[row];
    SceneObjectGpu {
        world: scene.transforms[row],
        params0: [dp[0], dp[1], dp[2], dp[3]],
        params1: [
            dp[4],
            dp[5],
            dp[6],
            if skin_slot != 0 { skin_slot as f32 } else { dp[7] },
        ],
    }
}

fn as_byte_slice<T>(slice: &[T]) -> &[u8] {
    unsafe { std::slice::from_raw_parts(slice.as_ptr() as *const u8, std::mem::size_of_val(slice)) }
}

pub struct SceneSyncStats {
    pub dirty_rows_uploaded: u64,
    pub dirty_range_writes: u64,
    pub material_uploads: u64,
}

/// Owns the fixed 4-BGL bind group layouts, shared PipelineLayout, persistent GPU scene buffers,
/// and cached bind groups (rebuilt only on buffer growth).
pub struct Scene4BglState {
    pub bgl_view: wgpu::BindGroupLayout,
    pub bgl_material: wgpu::BindGroupLayout,
    pub bgl_mesh_scene: wgpu::BindGroupLayout,
    pub bgl_instances: wgpu::BindGroupLayout,
    pub pipeline_layout: wgpu::PipelineLayout,

    frame_uniform_buf: wgpu::Buffer,
    frame_uniform_cap: u64,
    pub view_bind_group: wgpu::BindGroup,

    scene_objects_buf: wgpu::Buffer,
    scene_objects_cap_rows: usize,
    single_objects_cap_rows: usize,
    batch_region_base: u32,
    scene_lights_buf: wgpu::Buffer,
    scene_lights_cap: usize,
    scene_light_tree_buf: wgpu::Buffer,
    scene_light_tree_cap_bytes: usize,
    skin_joints_buf: wgpu::Buffer,
    skin_joints_cap: usize,
    _default_white_tex: wgpu::Texture,
    pub default_white_view: wgpu::TextureView,
    pub default_white_array_view: wgpu::TextureView,
    _default_normal_tex: wgpu::Texture,
    pub default_normal_view: wgpu::TextureView,
    pub default_sampler: wgpu::Sampler,
    _default_shadow_tex: wgpu::Texture,
    pub default_shadow_view: wgpu::TextureView,
    pub shadow_sampler: wgpu::Sampler,
    _default_env_cube_tex: wgpu::Texture,
    pub default_env_cube_view: wgpu::TextureView,
    pub env_cube_sampler: wgpu::Sampler,
    pub mesh_scene_bind_group: wgpu::BindGroup,
    shadow_mesh_scene_bgs: Vec<wgpu::BindGroup>,
    shadow_bg_by_handle: HashMap<(u32, u32, u32), usize>,
    default_storage_buf: wgpu::Buffer,
    custom_mat_layouts: Vec<(wgpu::BindGroupLayout, wgpu::PipelineLayout)>,
    custom_mat_layout_by_key: HashMap<String, usize>,

    instance_rows_buf: wgpu::Buffer,
    instance_rows_cap: usize,
    dynamic_instance_rows_cap: usize,
    last_batch_identity_len: u32,
    last_batch_identity_src_base: u32,
    pub instances_bind_group: wgpu::BindGroup,

    last_synced_epoch: u32,
    last_synced_object_count: usize,
    lights_buf_initialized: bool,
    staging_objects: Vec<SceneObjectGpu>,
    light_table: LightGpuTable,
    dirty_scratch: Vec<u32>,
    last_instance_rows: Vec<u32>,
}

impl Scene4BglState {
    pub fn new(device: &wgpu::Device, queue: &wgpu::Queue) -> Self {
        let bgl_view = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.4bgl.view"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: true,
                    min_binding_size: None,
                },
                count: None,
            }],
        });

        let bgl_material = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.4bgl.material"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 4,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 5,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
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
            ],
        });

        let bgl_mesh_scene = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.4bgl.mesh-scene"),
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
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Depth,
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Comparison),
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
                    binding: 5,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::Cube,
                        multisampled: false,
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
                    binding: 7,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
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
            ],
        });

        let bgl_instances = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.4bgl.instances"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });

        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.4bgl.pipeline-layout"),
            bind_group_layouts: &[
                Some(&bgl_view),
                Some(&bgl_material),
                Some(&bgl_mesh_scene),
                Some(&bgl_instances),
            ],
            immediate_size: 0,
        });

        let frame_uniform_cap = 4096u64;
        let frame_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.view-ring"),
            size: frame_uniform_cap,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let view_bind_group = Self::make_view_bg(device, &bgl_view, &frame_uniform_buf);

        let scene_objects_cap_rows = 256usize;
        let scene_objects_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.scene-objects"),
            size: (scene_objects_cap_rows * SCENE_OBJECT_STRIDE_BYTES) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let scene_lights_cap = 16usize;
        let scene_lights_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.scene-lights"),
            size: (scene_lights_cap * SCENE_LIGHT_STRIDE_BYTES) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let scene_light_tree_cap_bytes = 32usize * 32;
        let scene_light_tree_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.scene-light-tree"),
            size: scene_light_tree_cap_bytes as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let skin_joints_cap = 64usize;
        let skin_joints_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.skin-joints"),
            size: (skin_joints_cap * 64) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let default_white_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("kernel.4bgl.default-white"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &default_white_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &[255u8, 255, 255, 255],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4),
                rows_per_image: Some(1),
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
        let default_white_view =
            default_white_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let default_white_array_view =
            default_white_tex.create_view(&wgpu::TextureViewDescriptor {
                dimension: Some(wgpu::TextureViewDimension::D2Array),
                base_array_layer: 0,
                array_layer_count: Some(1),
                ..Default::default()
            });
        let default_normal_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("kernel.4bgl.default-normal"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &default_normal_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &[128u8, 128, 255, 255],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4),
                rows_per_image: Some(1),
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
        let default_normal_view =
            default_normal_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let default_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("kernel.4bgl.default-sampler"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            address_mode_u: wgpu::AddressMode::Repeat,
            address_mode_v: wgpu::AddressMode::Repeat,
            address_mode_w: wgpu::AddressMode::Repeat,
            ..Default::default()
        });

        let default_shadow_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("kernel.4bgl.default-shadow"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Depth32Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        let default_shadow_view =
            default_shadow_tex.create_view(&wgpu::TextureViewDescriptor::default());
        // Initialize the fallback 1x1 depth texture to 1.0 (far plane / unshadowed) so any
        // `CompareFunction::LessEqual` sample against `default_shadow_view` evaluates to 1.0
        // rather than 0.0 (fully shadowed) on backends that zero-initialize depth attachments.
        {
            let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.4bgl.init-default-shadow"),
            });
            {
                let _pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("kernel.4bgl.clear-default-shadow"),
                    color_attachments: &[],
                    depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                        view: &default_shadow_view,
                        depth_ops: Some(wgpu::Operations {
                            load: wgpu::LoadOp::Clear(1.0),
                            store: wgpu::StoreOp::Store,
                        }),
                        stencil_ops: None,
                    }),
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
            }
            queue.submit(std::iter::once(enc.finish()));
        }
        let shadow_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("kernel.4bgl.shadow-sampler"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            compare: Some(wgpu::CompareFunction::LessEqual),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            ..Default::default()
        });

        let default_env_cube_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("kernel.4bgl.default-env-cube"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 6,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &default_env_cube_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &[0u8; 24],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4),
                rows_per_image: Some(1),
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 6,
            },
        );
        let default_env_cube_view = default_env_cube_tex.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::Cube),
            base_array_layer: 0,
            array_layer_count: Some(6),
            ..Default::default()
        });
        let env_cube_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("kernel.4bgl.env-cube-sampler"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            ..Default::default()
        });

        let mesh_scene_bind_group = Self::make_mesh_scene_bg(
            device,
            &bgl_mesh_scene,
            &scene_objects_buf,
            &scene_lights_buf,
            &scene_light_tree_buf,
            &default_shadow_view,
            &shadow_sampler,
            &skin_joints_buf,
            &default_env_cube_view,
            &env_cube_sampler,
            &default_white_view,
        );

        let instance_rows_cap = 1024usize;
        let instance_rows_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.instance-rows"),
            size: (instance_rows_cap * 4) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let instances_bind_group =
            Self::make_instances_bg(device, &bgl_instances, &instance_rows_buf);
        let default_storage_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.default-storage"),
            size: 64,
            usage: wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::UNIFORM
                | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        Self {
            bgl_view,
            bgl_material,
            bgl_mesh_scene,
            bgl_instances,
            pipeline_layout,
            frame_uniform_buf,
            frame_uniform_cap,
            view_bind_group,
            scene_objects_buf,
            scene_objects_cap_rows,
            single_objects_cap_rows: scene_objects_cap_rows,
            batch_region_base: scene_objects_cap_rows as u32,
            scene_lights_buf,
            scene_lights_cap,
            scene_light_tree_buf,
            scene_light_tree_cap_bytes,
            skin_joints_buf,
            skin_joints_cap,
            _default_white_tex: default_white_tex,
            default_white_view,
            default_white_array_view,
            _default_normal_tex: default_normal_tex,
            default_normal_view,
            default_sampler,
            _default_shadow_tex: default_shadow_tex,
            default_shadow_view,
            shadow_sampler,
            _default_env_cube_tex: default_env_cube_tex,
            default_env_cube_view,
            env_cube_sampler,
            mesh_scene_bind_group,
            shadow_mesh_scene_bgs: Vec::new(),
            shadow_bg_by_handle: HashMap::new(),
            default_storage_buf,
            custom_mat_layouts: Vec::new(),
            custom_mat_layout_by_key: HashMap::new(),
            instance_rows_buf,
            instance_rows_cap,
            dynamic_instance_rows_cap: instance_rows_cap,
            last_batch_identity_len: 0,
            last_batch_identity_src_base: u32::MAX,
            instances_bind_group,
            last_synced_epoch: u32::MAX,
            last_synced_object_count: usize::MAX,
            lights_buf_initialized: false,
            staging_objects: Vec::with_capacity(256),
            light_table: LightGpuTable::new(),
            dirty_scratch: Vec::with_capacity(256),
            last_instance_rows: Vec::with_capacity(1024),
        }
    }

    fn make_view_bg(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        buf: &wgpu::Buffer,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.4bgl.view-bg"),
            layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: buf,
                    offset: 0,
                    size: std::num::NonZeroU64::new(VIEW_BINDING_SIZE),
                }),
            }],
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn make_mesh_scene_bg(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        objects_buf: &wgpu::Buffer,
        lights_buf: &wgpu::Buffer,
        light_tree_buf: &wgpu::Buffer,
        shadow_view: &wgpu::TextureView,
        shadow_sampler: &wgpu::Sampler,
        skin_joints_buf: &wgpu::Buffer,
        env_cube_view: &wgpu::TextureView,
        env_cube_sampler: &wgpu::Sampler,
        backdrop_view: &wgpu::TextureView,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.4bgl.mesh-scene-bg"),
            layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: objects_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: lights_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(shadow_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::Sampler(shadow_sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: skin_joints_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::TextureView(env_cube_view),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: wgpu::BindingResource::Sampler(env_cube_sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 7,
                    resource: wgpu::BindingResource::TextureView(backdrop_view),
                },
                wgpu::BindGroupEntry {
                    binding: 14,
                    resource: light_tree_buf.as_entire_binding(),
                },
            ],
        })
    }

    pub fn create_mesh_scene_bind_group_with_shadow(
        &self,
        device: &wgpu::Device,
        shadow_view: &wgpu::TextureView,
        env_cube_view: Option<&wgpu::TextureView>,
        backdrop_view: Option<&wgpu::TextureView>,
    ) -> wgpu::BindGroup {
        Self::make_mesh_scene_bg(
            device,
            &self.bgl_mesh_scene,
            &self.scene_objects_buf,
            &self.scene_lights_buf,
            &self.scene_light_tree_buf,
            shadow_view,
            &self.shadow_sampler,
            &self.skin_joints_buf,
            env_cube_view.unwrap_or(&self.default_env_cube_view),
            &self.env_cube_sampler,
            backdrop_view.unwrap_or(&self.default_white_view),
        )
    }

    /// Returns the cached Group-2 BindGroup slot for `(shadow_handle, env_handle, backdrop_handle)`, creating it only on miss.
    pub fn get_or_create_shadow_bg_index(
        &mut self,
        device: &wgpu::Device,
        shadow_handle: u32,
        shadow_view: &wgpu::TextureView,
    ) -> usize {
        self.get_or_create_scene_bg_index(device, shadow_handle, Some(shadow_view), 0, None, 0, None)
    }

    pub fn get_or_create_scene_bg_index(
        &mut self,
        device: &wgpu::Device,
        shadow_handle: u32,
        shadow_view: Option<&wgpu::TextureView>,
        env_handle: u32,
        env_view: Option<&wgpu::TextureView>,
        backdrop_handle: u32,
        backdrop_view: Option<&wgpu::TextureView>,
    ) -> usize {
        let key = (shadow_handle, env_handle, backdrop_handle);
        if let Some(&idx) = self.shadow_bg_by_handle.get(&key) {
            return idx;
        }
        let sh_view = shadow_view.unwrap_or(&self.default_shadow_view);
        let bg =
            self.create_mesh_scene_bind_group_with_shadow(device, sh_view, env_view, backdrop_view);
        let idx = self.shadow_mesh_scene_bgs.len();
        self.shadow_mesh_scene_bgs.push(bg);
        self.shadow_bg_by_handle.insert(key, idx);
        idx
    }

    #[inline]
    pub fn shadow_bg(&self, idx: usize) -> &wgpu::BindGroup {
        &self.shadow_mesh_scene_bgs[idx]
    }

    pub fn invalidate_shadow_bgs(&mut self) {
        self.shadow_mesh_scene_bgs.clear();
        self.shadow_bg_by_handle.clear();
    }

    pub fn trim_transient_caches(&mut self) {
        self.invalidate_shadow_bgs();
        self.staging_objects.clear();
        self.staging_objects.shrink_to_fit();
        self.dirty_scratch.clear();
        self.dirty_scratch.shrink_to_fit();
        self.last_instance_rows.clear();
        self.last_instance_rows.shrink_to_fit();
    }

    fn make_instances_bg(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        buf: &wgpu::Buffer,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.4bgl.instances-bg"),
            layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: buf.as_entire_binding(),
            }],
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_material_bind_group(
        &self,
        device: &wgpu::Device,
        uniform_buffer: &wgpu::Buffer,
        tex_view: Option<&wgpu::TextureView>,
        sampler: Option<&wgpu::Sampler>,
        normal_view: Option<&wgpu::TextureView>,
        metallic_roughness_view: Option<&wgpu::TextureView>,
        emissive_view: Option<&wgpu::TextureView>,
        occlusion_view: Option<&wgpu::TextureView>,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.4bgl.material-bg"),
            layout: &self.bgl_material,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform_buffer.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(
                        tex_view.unwrap_or(&self.default_white_view),
                    ),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::Sampler(
                        sampler.unwrap_or(&self.default_sampler),
                    ),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(
                        normal_view.unwrap_or(&self.default_normal_view),
                    ),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::TextureView(
                        metallic_roughness_view.unwrap_or(&self.default_white_view),
                    ),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::TextureView(
                        emissive_view.unwrap_or(&self.default_white_view),
                    ),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: wgpu::BindingResource::TextureView(
                        occlusion_view.unwrap_or(&self.default_white_view),
                    ),
                },
            ],
        })
    }

    fn custom_layout_cache_key(entries: &[NativeCustomMaterialLayoutEntry]) -> String {
        let mut key = String::with_capacity(entries.len() * 24);
        for (i, e) in entries.iter().enumerate() {
            if i > 0 {
                key.push('|');
            }
            key.push_str(&e.binding.to_string());
            key.push(':');
            key.push_str(&e.visibility);
            key.push(':');
            key.push_str(&e.kind);
        }
        key
    }

    fn to_custom_bgl_entry(entry: &NativeCustomMaterialLayoutEntry) -> wgpu::BindGroupLayoutEntry {
        let visibility = match entry.visibility.as_str() {
            "vertex" => wgpu::ShaderStages::VERTEX,
            "fragment" => wgpu::ShaderStages::FRAGMENT,
            _ => wgpu::ShaderStages::VERTEX_FRAGMENT,
        };
        let ty = match entry.kind.as_str() {
            "uniform-buffer" => wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            "read-only-storage-buffer" => wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Storage { read_only: true },
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            "texture-cube" => wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::Cube,
                multisampled: false,
            },
            "texture-2d-array" => wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D2Array,
                multisampled: false,
            },
            "texture-depth-2d" => wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Depth,
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            "sampler-filtering" => wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
            "sampler-non-filtering" => {
                wgpu::BindingType::Sampler(wgpu::SamplerBindingType::NonFiltering)
            }
            "sampler-comparison" => {
                wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Comparison)
            }
            _ => wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
        };
        wgpu::BindGroupLayoutEntry {
            binding: entry.binding,
            visibility,
            ty,
            count: None,
        }
    }

    pub fn get_or_create_custom_material_layout_index(
        &mut self,
        device: &wgpu::Device,
        entries: &[NativeCustomMaterialLayoutEntry],
    ) -> usize {
        let key = Self::custom_layout_cache_key(entries);
        if let Some(&idx) = self.custom_mat_layout_by_key.get(&key) {
            return idx;
        }
        let mut bgl_entries = Vec::with_capacity(entries.len() + 1);
        bgl_entries.push(wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        });
        for entry in entries {
            bgl_entries.push(Self::to_custom_bgl_entry(entry));
        }
        let idx = self.custom_mat_layouts.len();
        let bgl_label = format!("kernel.4bgl.custom-mat.{idx}");
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some(&bgl_label),
            entries: &bgl_entries,
        });
        let pl_label = format!("kernel.4bgl.custom-pl.{idx}");
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some(&pl_label),
            bind_group_layouts: &[
                Some(&self.bgl_view),
                Some(&bgl),
                Some(&self.bgl_mesh_scene),
                Some(&self.bgl_instances),
            ],
            immediate_size: 0,
        });
        self.custom_mat_layouts.push((bgl, pl));
        self.custom_mat_layout_by_key.insert(key, idx);
        idx
    }

    #[inline]
    pub fn custom_pipeline_layout(&self, idx: usize) -> &wgpu::PipelineLayout {
        &self.custom_mat_layouts[idx].1
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_custom_material_bind_group_with_layout<'a, FT, FC, FA, FS, FB>(
        &'a self,
        device: &wgpu::Device,
        layout_idx: usize,
        layout_entries: &[NativeCustomMaterialLayoutEntry],
        uniform_buffer: &'a wgpu::Buffer,
        bindings: &[NativeCustomMaterialBinding],
        resolve_texture: FT,
        resolve_cube_texture: FC,
        resolve_array_texture: FA,
        resolve_sampler: FS,
        resolve_buffer: FB,
    ) -> wgpu::BindGroup
    where
        FT: Fn(u32) -> Option<(&'a wgpu::TextureView, wgpu::TextureFormat)>,
        FC: Fn(u32) -> Option<&'a wgpu::TextureView>,
        FA: Fn(u32) -> Option<&'a wgpu::TextureView>,
        FS: Fn(u32) -> Option<&'a wgpu::Sampler>,
        FB: Fn(u32) -> Option<&'a wgpu::Buffer>,
    {
        let mut by_slot: HashMap<u32, &NativeCustomMaterialBinding> =
            HashMap::with_capacity(bindings.len());
        for b in bindings {
            by_slot.insert(b.binding, b);
        }
        let mut bg_entries = Vec::with_capacity(layout_entries.len() + 1);
        bg_entries.push(wgpu::BindGroupEntry {
            binding: 0,
            resource: uniform_buffer.as_entire_binding(),
        });
        for entry in layout_entries {
            let bound = by_slot.get(&entry.binding).copied();
            let resource = match entry.kind.as_str() {
                "uniform-buffer" | "read-only-storage-buffer" => {
                    let b = bound.filter(|b| b.kind == "buffer");
                    let buf = b
                        .and_then(|b| b.buffer_id)
                        .and_then(&resolve_buffer)
                        .unwrap_or(&self.default_storage_buf);
                    let offset = b.and_then(|b| b.offset).unwrap_or(0);
                    let size = b.and_then(|b| b.size).and_then(NonZeroU64::new);
                    wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: buf,
                        offset,
                        size,
                    })
                }
                "sampler-filtering" | "sampler-non-filtering" | "sampler-comparison" => {
                    let smp = bound
                        .filter(|b| b.kind == "sampler")
                        .and_then(|b| b.sampler_id)
                        .and_then(&resolve_sampler)
                        .unwrap_or(if entry.kind == "sampler-comparison" {
                            &self.shadow_sampler
                        } else {
                            &self.default_sampler
                        });
                    wgpu::BindingResource::Sampler(smp)
                }
                _ => {
                    let tb = bound.filter(|b| b.kind == "texture");
                    let is_cube =
                        entry.kind == "texture-cube" || tb.and_then(|b| b.cube_view) == Some(true);
                    let is_array = entry.kind == "texture-2d-array";
                    let is_depth = entry.kind == "texture-depth-2d";
                    let view = tb
                        .and_then(|b| b.texture_id)
                        .and_then(|tid| {
                            if is_cube {
                                resolve_cube_texture(tid)
                            } else if is_array {
                                resolve_array_texture(tid)
                            } else {
                                resolve_texture(tid).and_then(|(v, fmt)| {
                                    if is_depth && !fmt.has_depth_aspect() {
                                        None
                                    } else {
                                        Some(v)
                                    }
                                })
                            }
                        })
                        .unwrap_or(if is_cube {
                            &self.default_env_cube_view
                        } else if is_array {
                            &self.default_white_array_view
                        } else if is_depth {
                            &self.default_shadow_view
                        } else {
                            &self.default_white_view
                        });
                    wgpu::BindingResource::TextureView(view)
                }
            };
            bg_entries.push(wgpu::BindGroupEntry {
                binding: entry.binding,
                resource,
            });
        }
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.4bgl.custom-material-bg"),
            layout: &self.custom_mat_layouts[layout_idx].0,
            entries: &bg_entries,
        })
    }

    pub fn upload_frame_uniforms(
        &mut self,
        device: &wgpu::Device,
        staging: &mut crate::staging_ring::FrameUploadStaging,
        uniform_data: &[u8],
    ) {
        if uniform_data.is_empty() {
            return;
        }
        // Keep >= VIEW_BINDING_SIZE tail headroom so a dynamic-offset binding at the last
        // aligned slot always fits within buffer bounds.
        let required = ((uniform_data.len() as u64 + 255) & !255) + VIEW_BINDING_SIZE;
        if self.frame_uniform_cap < required {
            let cap = (required * 2).max(4096);
            self.frame_uniform_buf.destroy();
            self.frame_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("kernel.4bgl.view-ring"),
                size: cap,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.frame_uniform_cap = cap;
            self.view_bind_group =
                Self::make_view_bg(device, &self.bgl_view, &self.frame_uniform_buf);
        }
        staging.push(&self.frame_uniform_buf, 0, uniform_data);
    }

    #[inline]
    pub fn batch_instance_rows_base(&self) -> u32 {
        self.dynamic_instance_rows_cap as u32
    }

    /// Incrementally syncs coalesced dirty scene object rows, light table, and instance-row
    /// indirection buffer onto native GPU buffers with zero steady-state allocations.
    pub fn sync_scene_and_instances(
        &mut self,
        device: &wgpu::Device,
        staging: &mut crate::staging_ring::FrameUploadStaging,
        scene: &mut RetainedRenderScene,
        instance_rows: &[u32],
    ) -> SceneSyncStats {
        let mut stats = SceneSyncStats {
            dirty_rows_uploaded: 0,
            dirty_range_writes: 0,
            material_uploads: 0,
        };
        let obj_count = scene.object_count();
        let batch_total = scene.ensure_batch_layout() as usize;
        let mut mesh_scene_bg_dirty = false;

        let mut single_cap = self.single_objects_cap_rows.max(256);
        while single_cap < obj_count {
            single_cap *= 2;
        }
        let needed_total_rows = single_cap.saturating_add(batch_total);
        let mut objects_reallocated = false;
        let mut force_all_batches = false;
        if single_cap != self.single_objects_cap_rows || needed_total_rows > self.scene_objects_cap_rows {
            let mut total_cap = self.scene_objects_cap_rows.max(single_cap);
            if total_cap < needed_total_rows {
                total_cap = needed_total_rows.next_power_of_two().max(256);
            }
            self.scene_objects_buf.destroy();
            self.scene_objects_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("kernel.4bgl.scene-objects"),
                size: (total_cap * SCENE_OBJECT_STRIDE_BYTES) as u64,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.scene_objects_cap_rows = total_cap;
            self.single_objects_cap_rows = single_cap;
            self.batch_region_base = single_cap as u32;
            mesh_scene_bg_dirty = true;
            objects_reallocated = true;
            force_all_batches = true;
        }

        // Full upload only on initial sync, epoch reset, or buffer growth.
        // Appends, in-place edits, and swap-remove relocations are all tracked row-by-row
        // in `scene.transform_dirty_rows` by `RetainedRenderScene`.
        let need_full_objects = obj_count > 0
            && (objects_reallocated
                || self.last_synced_epoch != scene.epoch
                || self.last_synced_object_count == usize::MAX);

        if need_full_objects {
            self.staging_objects.clear();
            self.staging_objects.reserve(obj_count);
            for row in 0..obj_count {
                self.staging_objects.push(pack_object_row(scene, row));
            }
            staging.push(&self.scene_objects_buf, 0, as_byte_slice(&self.staging_objects));
            stats.dirty_rows_uploaded += obj_count as u64;
            stats.dirty_range_writes += 1;
            scene.clear_dirty_rows();
            self.last_synced_epoch = scene.epoch;
            self.last_synced_object_count = obj_count;
        } else if !scene.transform_dirty_rows.is_empty() && obj_count > 0 {
            self.dirty_scratch.clear();
            self.dirty_scratch
                .extend(scene.transform_dirty_rows.iter().copied().filter(|&r| (r as usize) < obj_count));
            scene.clear_dirty_rows();
            if !self.dirty_scratch.is_empty() {
                self.dirty_scratch.sort_unstable();
                self.dirty_scratch.dedup();
                // Coalesce contiguous dirty rows into minimal queue.write_buffer calls.
                let mut i = 0usize;
                while i < self.dirty_scratch.len() {
                    let start = self.dirty_scratch[i] as usize;
                    let mut end = start + 1;
                    i += 1;
                    while i < self.dirty_scratch.len() && self.dirty_scratch[i] as usize == end {
                        end += 1;
                        i += 1;
                    }
                    self.staging_objects.clear();
                    for row in start..end {
                        self.staging_objects.push(pack_object_row(scene, row));
                    }
                    staging.push(
                        &self.scene_objects_buf,
                        (start * SCENE_OBJECT_STRIDE_BYTES) as u64,
                        as_byte_slice(&self.staging_objects),
                    );
                    stats.dirty_rows_uploaded += (end - start) as u64;
                    stats.dirty_range_writes += 1;
                }
            }
            self.last_synced_epoch = scene.epoch;
            self.last_synced_object_count = obj_count;
        } else {
            self.last_synced_epoch = scene.epoch;
            self.last_synced_object_count = obj_count;
        }

        // Upload dirty `OP_SET_INSTANCES` bulk batches into the tail region `[batch_region_base..]`
        // of `scene_objects_buf`. Static batches upload once and cost 0 bytes/frame thereafter.
        if batch_total > 0 {
            let batch_base = self.batch_region_base as usize;
            let object_to_row = &scene.object_to_row;
            let transforms = &scene.transforms;
            let skin_slots = &scene.skin_slots;
            for (&object_id, batch) in scene.instance_batches.iter_mut() {
                if (!batch.dirty && !force_all_batches) || batch.count == 0 {
                    continue;
                }
                let Some(&parent_row) = object_to_row.get(&object_id) else {
                    batch.dirty = false;
                    continue;
                };
                let parent_world = &transforms[parent_row];
                let skin_slot = skin_slots[parent_row];
                let skin_f32 = if skin_slot != 0 { skin_slot as f32 } else { 0.0 };
                let multiply_parent = batch.matrices_local && !is_identity_mat4(parent_world);
                let has_colors = batch.colors.len() >= batch.count as usize;
                let n = batch.count as usize;
                self.staging_objects.clear();
                self.staging_objects.reserve(n);
                for i in 0..n {
                    let world = if multiply_parent {
                        mul_mat4_col_major(parent_world, &batch.matrices[i])
                    } else {
                        batch.matrices[i]
                    };
                    let params0 = if has_colors {
                        let c = batch.colors[i];
                        [c[0], c[1], c[2], 1.0]
                    } else {
                        [1.0, 1.0, 1.0, 0.0]
                    };
                    let params1 = [
                        if batch.write_instance_index { i as f32 } else { 0.0 },
                        batch.param_y,
                        batch.param_z,
                        skin_f32,
                    ];
                    self.staging_objects.push(SceneObjectGpu {
                        world,
                        params0,
                        params1,
                    });
                }
                let dst_row = batch_base + batch.batch_row_offset as usize;
                staging.push(
                    &self.scene_objects_buf,
                    (dst_row * SCENE_OBJECT_STRIDE_BYTES) as u64,
                    as_byte_slice(&self.staging_objects),
                );
                stats.dirty_rows_uploaded += n as u64;
                stats.dirty_range_writes += 1;
                batch.dirty = false;
            }
        }

        // Repack light rows and rebuild the light tree only when the light table changed.
        if scene.lights_dirty || !self.lights_buf_initialized {
            self.light_table.rebuild(&scene.lights);
            let light_count = scene.lights.len();
            if light_count > self.scene_lights_cap {
                let mut cap = self.scene_lights_cap.max(16);
                while cap < light_count {
                    cap *= 2;
                }
                self.scene_lights_buf.destroy();
                self.scene_lights_buf = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("kernel.4bgl.scene-lights"),
                    size: (cap * SCENE_LIGHT_STRIDE_BYTES) as u64,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                self.scene_lights_cap = cap;
                mesh_scene_bg_dirty = true;
            }
            let tree_bytes = self.light_table.nodes().len();
            if tree_bytes > self.scene_light_tree_cap_bytes {
                let mut cap = self.scene_light_tree_cap_bytes.max(32 * 32);
                while cap < tree_bytes {
                    cap *= 2;
                }
                self.scene_light_tree_buf.destroy();
                self.scene_light_tree_buf = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("kernel.4bgl.scene-light-tree"),
                    size: cap as u64,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                self.scene_light_tree_cap_bytes = cap;
                mesh_scene_bg_dirty = true;
            }
            if light_count > 0 {
                staging.push(&self.scene_lights_buf, 0, self.light_table.rows());
            }
            staging.push(&self.scene_light_tree_buf, 0, self.light_table.nodes());
            scene.lights_dirty = false;
            self.lights_buf_initialized = true;
        }

        // Sync GPU skinning joint palette storage buffer (`@group(2) @binding(4)`).
        let joint_len = scene.skin_joints.len();
        if joint_len > self.skin_joints_cap {
            let mut cap = self.skin_joints_cap.max(64);
            while cap < joint_len {
                cap *= 2;
            }
            self.skin_joints_buf.destroy();
            self.skin_joints_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("kernel.4bgl.skin-joints"),
                size: (cap * 64) as u64,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.skin_joints_cap = cap;
            mesh_scene_bg_dirty = true;
            if joint_len > 0 {
                staging.push(&self.skin_joints_buf, 0, as_byte_slice(&scene.skin_joints));
            }
            scene.skin_dirty_ranges.clear();
        } else if !scene.skin_dirty_ranges.is_empty() && joint_len > 0 {
            // Sort and coalesce overlapping/adjacent skin dirty ranges into minimal staging copies.
            scene.skin_dirty_ranges.sort_unstable_by_key(|&(start, _)| start);
            let mut merged_start = usize::MAX;
            let mut merged_end = 0usize;
            for &(start, count) in &scene.skin_dirty_ranges {
                let s = start as usize;
                let e = s.saturating_add(count as usize).min(joint_len);
                if s >= e {
                    continue;
                }
                if merged_start == usize::MAX {
                    merged_start = s;
                    merged_end = e;
                } else if s <= merged_end {
                    merged_end = merged_end.max(e);
                } else {
                    staging.push(
                        &self.skin_joints_buf,
                        (merged_start * 64) as u64,
                        as_byte_slice(&scene.skin_joints[merged_start..merged_end]),
                    );
                    merged_start = s;
                    merged_end = e;
                }
            }
            if merged_start != usize::MAX && merged_start < merged_end {
                staging.push(
                    &self.skin_joints_buf,
                    (merged_start * 64) as u64,
                    as_byte_slice(&scene.skin_joints[merged_start..merged_end]),
                );
            }
            scene.skin_dirty_ranges.clear();
        }

        if mesh_scene_bg_dirty {
            self.mesh_scene_bind_group = Self::make_mesh_scene_bg(
                device,
                &self.bgl_mesh_scene,
                &self.scene_objects_buf,
                &self.scene_lights_buf,
                &self.scene_light_tree_buf,
                &self.default_shadow_view,
                &self.shadow_sampler,
                &self.skin_joints_buf,
                &self.default_env_cube_view,
                &self.env_cube_sampler,
                &self.default_white_view,
            );
            self.invalidate_shadow_bgs();
        }

        // Sync sorted/instanced row indirection buffer for Group 3:
        // `[0 .. dynamic_instance_rows_cap)` holds dynamic single-object rows;
        // `[dynamic_instance_rows_cap .. dynamic_instance_rows_cap + batch_total)` holds pre-filled
        // identity indices mapping directly into `scene_objects_buf[batch_region_base..]`.
        let mut dyn_cap = self.dynamic_instance_rows_cap.max(1024);
        while dyn_cap < instance_rows.len() {
            dyn_cap *= 2;
        }
        let needed_inst_cap = dyn_cap.saturating_add(batch_total);
        let mut instance_reallocated = false;
        if dyn_cap != self.dynamic_instance_rows_cap || needed_inst_cap > self.instance_rows_cap {
            let mut total_cap = self.instance_rows_cap.max(dyn_cap);
            if total_cap < needed_inst_cap {
                total_cap = needed_inst_cap.next_power_of_two().max(1024);
            }
            self.instance_rows_buf.destroy();
            self.instance_rows_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("kernel.4bgl.instance-rows"),
                size: (total_cap * 4) as u64,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.instance_rows_cap = total_cap;
            self.dynamic_instance_rows_cap = dyn_cap;
            self.instances_bind_group =
                Self::make_instances_bg(device, &self.bgl_instances, &self.instance_rows_buf);
            instance_reallocated = true;
        }
        if !instance_rows.is_empty()
            && (instance_reallocated || self.last_instance_rows.as_slice() != instance_rows)
        {
            staging.push(&self.instance_rows_buf, 0, as_byte_slice(instance_rows));
            self.last_instance_rows.clear();
            self.last_instance_rows.extend_from_slice(instance_rows);
        }
        if batch_total > 0
            && (instance_reallocated
                || self.last_batch_identity_len < batch_total as u32
                || self.last_batch_identity_src_base != self.batch_region_base)
        {
            self.dirty_scratch.clear();
            self.dirty_scratch.reserve(batch_total);
            let src_base = self.batch_region_base;
            for i in 0..batch_total as u32 {
                self.dirty_scratch.push(src_base + i);
            }
            staging.push(
                &self.instance_rows_buf,
                (self.dynamic_instance_rows_cap * 4) as u64,
                as_byte_slice(&self.dirty_scratch),
            );
            self.last_batch_identity_len = batch_total as u32;
            self.last_batch_identity_src_base = src_base;
        }

        stats
    }

    /// Uploads raw joint matrices (16 f32s per joint) directly into the GPU skinning storage buffer
    /// at `slot_offset`, growing the buffer and invalidating Group 2 bind groups when needed.
    pub fn upload_skin_joints(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        slot_offset: u32,
        joint_matrices: &[f32],
    ) {
        let joint_count = joint_matrices.len() / 16;
        if joint_count == 0 {
            return;
        }
        let end_slot = (slot_offset as usize).saturating_add(joint_count);
        if end_slot > self.skin_joints_cap {
            let mut cap = self.skin_joints_cap.max(64);
            while cap < end_slot {
                cap *= 2;
            }
            self.skin_joints_buf.destroy();
            self.skin_joints_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("kernel.4bgl.skin-joints"),
                size: (cap * 64) as u64,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.skin_joints_cap = cap;
            self.mesh_scene_bind_group = Self::make_mesh_scene_bg(
                device,
                &self.bgl_mesh_scene,
                &self.scene_objects_buf,
                &self.scene_lights_buf,
                &self.scene_light_tree_buf,
                &self.default_shadow_view,
                &self.shadow_sampler,
                &self.skin_joints_buf,
                &self.default_env_cube_view,
                &self.env_cube_sampler,
                &self.default_white_view,
            );
            self.invalidate_shadow_bgs();
        }
        let aligned_floats = joint_count * 16;
        queue.write_buffer(
            &self.skin_joints_buf,
            (slot_offset as u64) * 64,
            as_byte_slice(&joint_matrices[..aligned_floats]),
        );
    }
}
