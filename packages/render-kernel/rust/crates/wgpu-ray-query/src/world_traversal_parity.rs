//! Native evidence for the render `WorldTraversal` Ray Query seam.
//!
//! Runs the exact HWRT WGSL (`ray-query.wgsl` + `traceWorld` + `worldCardRadiance`)
//! against one analytic box scene. Ray Query traces a TLAS of 12-triangle unit boxes
//! and shades through Cards. A CPU ray/OBB oracle is the reference.

use crate::acceleration::tests::{gpu, Gpu};
use crate::acceleration::{
    build_acceleration_structures, create_blas, create_tlas, BlasBuild, BlasDescriptor,
    BuildPreference, TlasBuild, TlasDescriptor, TlasInstance, TriangleGeometry,
    TriangleGeometrySize, UpdateMode,
};
use crate::device::{
    create_bind_group_entries, create_compute_pipeline_wgsl, create_storage_and_readback,
    map_readback_pod,
};
use glam::{Mat4, Quat, Vec3, Vec3Swizzles, Vec4Swizzles};
use std::time::Duration;
use wgpu::util::{BufferInitDescriptor, DeviceExt};

macro_rules! fixture_table {
    ($($name:literal),* $(,)?) => {
        [$(($name, include_str!(concat!("__tests__/fixtures/world-traversal/", $name)))),*]
    };
}

const FIXTURES: [(&str, &str); 5] = fixture_table![
    "ray-query.wgsl",
    "card-surface.ray-query.wgsl",
    "trace-probes.ray-query.wgsl",
    "trace-reflections.ray-query.wgsl",
    "screen-probe-world.ray-query.wgsl",
];

fn read_le_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn fixture(name: &str) -> &'static str {
    FIXTURES.iter().find(|(n, _)| *n == name).unwrap().1
}

const SPACING: f32 = 0.125;
const RES: u32 = 4;
const ATLAS: (u32, u32) = (64, 16);
const MAX_STEPS: u32 = 256;
const MIN_STEP_FACTOR: f32 = 0.25;
const MARGIN: f32 = 0.5 * SPACING;
const STATUS_HIT: u32 = 1;

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct GpuParity {
    trace: [f32; 4],
    expected_source: [u32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct GpuCard {
    origin: [f32; 4],
    u: [f32; 4],
    v: [f32; 4],
    n: [f32; 4],
    ids: [u32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct GpuRay {
    origin: [f32; 3],
    t_min: f32,
    direction: [f32; 3],
    t_max: f32,
    mask: [u32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
struct Traced {
    state: [u32; 4],
    metrics: [f32; 4],
    position: [f32; 4],
    normal: [f32; 4],
    radiance: [f32; 4],
}

/// A unit box ([-0.5, 0.5]^3) under `transform = T * R * S`.
struct Box3 {
    id: u32,
    transform: Mat4,
    mask: u8,
}

fn placed(id: u32, center: [f32; 3], scale: [f32; 3], rotation: Quat) -> Box3 {
    Box3 {
        id,
        transform: Mat4::from_scale_rotation_translation(
            Vec3::from(scale),
            rotation,
            Vec3::from(center),
        ),
        mask: 0x01,
    }
}

/// A closed room: interior [-3, 3]^3, walls 0.5 thick.
fn room() -> Vec<Box3> {
    let none = Quat::IDENTITY;
    vec![
        placed(100, [0.0, -3.25, 0.0], [7.0, 0.5, 7.0], none),
        placed(101, [0.0, 3.25, 0.0], [7.0, 0.5, 7.0], none),
        placed(102, [-3.25, 0.0, 0.0], [0.5, 7.0, 7.0], none),
        placed(103, [3.25, 0.0, 0.0], [0.5, 7.0, 7.0], none),
        placed(104, [0.0, 0.0, -3.25], [7.0, 7.0, 0.5], none),
        placed(105, [0.0, 0.0, 3.25], [7.0, 7.0, 0.5], none),
    ]
}

fn furnished() -> Vec<Box3> {
    let mut boxes = room();
    boxes.push(placed(
        200,
        [1.2, -2.0, 0.6],
        [1.0, 2.0, 0.8],
        Quat::from_rotation_y(35f32.to_radians()),
    ));
    boxes.push(placed(
        201,
        [-1.5, -2.5, -0.8],
        [1.0, 1.0, 1.0],
        Quat::from_rotation_x(20f32.to_radians()),
    ));
    boxes.push(placed(
        202,
        [-0.5, 1.2, 1.8],
        [1.6, 0.3, 0.6],
        Quat::from_axis_angle(Vec3::new(1.0, 1.0, 0.0).normalize(), 25f32.to_radians()),
    ));
    boxes
}

const PLATE_X: f32 = 0.0625;
const PLATE_THICKNESS: f32 = 0.02;
const PLATE_ID: u32 = 300;

/// The room split by a 0.02-thick plate between two voxel columns.
fn partitioned(plate_mask: u8) -> Vec<Box3> {
    let mut boxes = room();
    let mut plate = placed(
        PLATE_ID,
        [PLATE_X, 0.0, 0.0],
        [PLATE_THICKNESS, 7.0, 7.0],
        Quat::IDENTITY,
    );
    plate.mask = plate_mask;
    boxes.push(plate);
    boxes
}

fn box_sdf(p: Vec3) -> f32 {
    let q = p.abs() - Vec3::splat(0.5);
    q.max(Vec3::ZERO).length() + q.max_element().min(0.0)
}

fn axis_scales(m: &Mat4) -> Vec3 {
    Vec3::new(
        m.x_axis.xyz().length(),
        m.y_axis.xyz().length(),
        m.z_axis.xyz().length(),
    )
}

/// Faces in Card order: axis-major, + before -.
fn faces() -> impl Iterator<Item = (usize, f32)> {
    (0..3).flat_map(|a| [(a, 1.0), (a, -1.0)])
}

fn face_index(axis: usize, sign: f32) -> usize {
    axis * 2 + usize::from(sign < 0.0)
}

fn card_color(card: usize) -> [f32; 4] {
    let c = card as f32;
    [
        (c + 1.0) / 64.0,
        ((card * 7) % 64 + 1) as f32 / 64.0,
        ((card * 13) % 64 + 1) as f32 / 64.0,
        1.0,
    ]
}

#[derive(Clone, Copy, Debug)]
struct Expected {
    t: f32,
    instance: u32,
    normal: Vec3,
    card: usize,
    /// The entry lies within 1e-4 of an edge: face and Card are ambiguous.
    edge: bool,
}

/// CPU reference: nearest entering face of any box with `mask & ray.mask != 0`.
fn oracle(boxes: &[Box3], ray: &GpuRay) -> Option<Expected> {
    let origin = Vec3::from(ray.origin);
    let direction = Vec3::from(ray.direction);
    let mut best: Option<Expected> = None;
    for (index, b) in boxes.iter().enumerate() {
        if u32::from(b.mask) & ray.mask[0] == 0 {
            continue;
        }
        let inverse = b.transform.inverse();
        let o = inverse.transform_point3(origin);
        let d = inverse.transform_vector3(direction);
        let (mut near, mut far, mut axis, mut second) =
            (f32::NEG_INFINITY, f32::INFINITY, 0, f32::NEG_INFINITY);
        let mut inside = true;
        for a in 0..3 {
            if d[a].abs() < 1e-12 {
                inside &= o[a].abs() <= 0.5;
                continue;
            }
            let (t0, t1) = ((-0.5 - o[a]) / d[a], (0.5 - o[a]) / d[a]);
            let entry = t0.min(t1);
            if entry > near {
                second = near;
                near = entry;
                axis = a;
            } else if entry > second {
                second = entry;
            }
            far = far.min(t0.max(t1));
        }
        if !inside || near > far || near <= ray.t_min || near >= ray.t_max {
            continue;
        }
        if best.is_some_and(|e| e.t <= near) {
            continue;
        }
        let sign = -d[axis].signum();
        let mut local = Vec3::ZERO;
        local[axis] = sign;
        best = Some(Expected {
            t: near,
            instance: b.id,
            normal: b.transform.transform_vector3(local).normalize(),
            card: index * 6 + face_index(axis, sign),
            edge: (near - second).abs() <= 1e-4 * near.max(1.0),
        });
    }
    best
}

struct Scene {
    boxes: Vec<Box3>,
    cards: wgpu::Buffer,
    card_lit: wgpu::Buffer,
    textures: Vec<wgpu::TextureView>,
    traversal_instances: wgpu::Buffer,
    face_normals: wgpu::Buffer,
    alpha_meta: wgpu::TextureView,
    alpha_atlas: wgpu::TextureView,
    tlas: crate::acceleration::Tlas,
    /// `settings.z`: Card residency has pending (non-resident) instances.
    residency_pending: u32,
}

fn buffer_init(gpu: &Gpu, label: &str, contents: &[u8], usage: wgpu::BufferUsages) -> wgpu::Buffer {
    gpu.device.create_buffer_init(&BufferInitDescriptor {
        label: Some(label),
        contents,
        usage,
    })
}

fn storage(gpu: &Gpu, label: &str, contents: &[u8]) -> wgpu::Buffer {
    buffer_init(gpu, label, contents, wgpu::BufferUsages::STORAGE)
}

fn uniform(gpu: &Gpu, label: &str, contents: &[u8]) -> wgpu::Buffer {
    buffer_init(gpu, label, contents, wgpu::BufferUsages::UNIFORM)
}

fn octahedral(n: Vec3) -> [f32; 2] {
    let p = n.xy() / (n.x.abs() + n.y.abs() + n.z.abs());
    if n.z >= 0.0 {
        return p.into();
    }
    let sign = |v: f32| if v >= 0.0 { 1.0 } else { -1.0 };
    [(1.0 - p.y.abs()) * sign(p.x), (1.0 - p.x.abs()) * sign(p.y)]
}

fn unit_box() -> ([[f32; 3]; 8], [u32; 36]) {
    let mut vertices = [[0.0; 3]; 8];
    for (i, v) in vertices.iter_mut().enumerate() {
        *v = [0, 1, 2].map(|a| if i >> a & 1 == 1 { 0.5 } else { -0.5 });
    }
    // Outward counter-clockwise quads per face (vertex bit a = +a).
    let quads: [[u32; 4]; 6] = [
        [1, 3, 7, 5],
        [0, 4, 6, 2],
        [2, 6, 7, 3],
        [0, 1, 5, 4],
        [4, 5, 7, 6],
        [0, 2, 3, 1],
    ];
    let mut indices = [0; 36];
    for (f, q) in quads.iter().enumerate() {
        indices[f * 6..f * 6 + 6].copy_from_slice(&[q[0], q[1], q[2], q[0], q[2], q[3]]);
    }
    (vertices, indices)
}

/// `pending` names instances whose Card rows are installed but not yet captured
/// (`ids.y = 2`, Card residency); any of them turns the residency flag on.
fn build_scene(
    gpu: &Gpu,
    canonical: &CanonicalParityScene,
    boxes: Vec<Box3>,
    pending: &[u32],
) -> Scene {
    let device = &gpu.device;
    let count = boxes.len() as u32;
    assert_eq!(canonical.instance_count, boxes.len());

    // Cards: one per box face, one RES^2 atlas tile each, a distinct lit color per Card.
    let tiles_per_row = (ATLAS.0 / RES) as usize;
    assert!(boxes.len() * 6 <= tiles_per_row * (ATLAS.1 / RES) as usize);
    let texels = (ATLAS.0 * ATLAS.1) as usize;
    let mut cards = Vec::new();
    let mut card_lit = vec![[0f32; 4]; texels];
    let mut normal = vec![0i8; texels * 4];
    let mut f0 = vec![0u8; texels * 4];
    for b in &boxes {
        for (axis, sign) in faces() {
            let card = cards.len();
            let (u_axis, v_axis) = ((axis + 1) % 3, (axis + 2) % 3);
            let mut local = Vec3::ZERO;
            local[axis] = sign * 0.5;
            local[u_axis] = -0.5;
            local[v_axis] = -0.5;
            let along = |a: usize| {
                let mut e = Vec3::ZERO;
                e[a] = 1.0;
                b.transform.transform_vector3(e)
            };
            let (u, v) = (along(u_axis), along(v_axis));
            let n = (along(axis) * sign).normalize();
            cards.push(GpuCard {
                origin: b.transform.transform_point3(local).extend(1.0).into(),
                u: u.normalize().extend(u.length()).into(),
                v: v.normalize().extend(v.length()).into(),
                n: n.extend(1.0).into(),
                ids: [b.id, if pending.contains(&b.id) { 2 } else { 1 }, 0, 0],
            });
            let octa = octahedral(n).map(|c| (c * 127.0).round() as i8);
            let tile = (
                (card % tiles_per_row) * RES as usize,
                (card / tiles_per_row) * RES as usize,
            );
            for y in 0..RES as usize {
                for x in 0..RES as usize {
                    let texel = (tile.1 + y) * ATLAS.0 as usize + tile.0 + x;
                    card_lit[texel] = card_color(card);
                    normal[texel * 4..texel * 4 + 4]
                        .copy_from_slice(&[octa[0], octa[1], octa[0], octa[1]]);
                    f0[texel * 4 + 3] = 255;
                }
            }
        }
    }
    assert_eq!(canonical.card_owner_index.len(), cards.len() * 8);
    assert_eq!(
        cards.iter().map(|card| card.ids[0]).collect::<Vec<_>>(),
        canonical.card_owners
    );
    for (card, encoded) in cards
        .iter_mut()
        .zip(canonical.card_owner_index.chunks_exact(8))
    {
        card.ids[2] = read_le_u32(encoded, 0);
        card.ids[3] = read_le_u32(encoded, 4);
    }
    fn atlas_desc<'a>(
        label: &'a str,
        format: wgpu::TextureFormat,
        usage: wgpu::TextureUsages,
    ) -> wgpu::TextureDescriptor<'a> {
        wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width: ATLAS.0,
                height: ATLAS.1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage,
            view_formats: &[],
        }
    }
    let texture = |label: &str, format: wgpu::TextureFormat, data: &[u8]| {
        device
            .create_texture_with_data(
                &gpu.queue,
                &atlas_desc(label, format, wgpu::TextureUsages::TEXTURE_BINDING),
                wgpu::util::TextureDataOrder::LayerMajor,
                data,
            )
            .create_view(&Default::default())
    };
    let zero = vec![0u8; texels * 4];
    let depth = device.create_texture(&atlas_desc(
        "parity.card-depth",
        wgpu::TextureFormat::Depth32Float,
        wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT,
    ));
    let textures = vec![
        texture("parity.albedo", wgpu::TextureFormat::Rgba8Unorm, &zero),
        texture(
            "parity.normal",
            wgpu::TextureFormat::Rgba8Snorm,
            bytemuck::cast_slice(&normal),
        ),
        texture("parity.emission", wgpu::TextureFormat::Rgba8Unorm, &zero),
        texture("parity.f0", wgpu::TextureFormat::Rgba8Unorm, &f0),
        depth.create_view(&Default::default()),
    ];

    // Ray Query inputs: one BLAS for the unit box, one TLAS row per instance.
    let (vertices, indices) = unit_box();
    let face_normals: Vec<[f32; 4]> = indices
        .chunks_exact(3)
        .map(|t| {
            let p: Vec<Vec3> = t
                .iter()
                .map(|&i| Vec3::from(vertices[i as usize]))
                .collect();
            (p[1] - p[0])
                .cross(p[2] - p[0])
                .normalize()
                .extend(0.0)
                .into()
        })
        .collect();
    let vertex_buffer = buffer_init(
        gpu,
        "parity.box-vertices",
        bytemuck::cast_slice(&vertices),
        wgpu::BufferUsages::BLAS_INPUT,
    );
    let index_buffer = buffer_init(
        gpu,
        "parity.box-indices",
        bytemuck::cast_slice(&indices),
        wgpu::BufferUsages::BLAS_INPUT,
    );
    let blas = create_blas(
        device,
        &gpu.caps,
        &BlasDescriptor {
            label: Some("parity.box"),
            geometries: vec![TriangleGeometrySize {
                vertex_count: 8,
                index: Some((wgpu::IndexFormat::Uint32, 36)),
            }],
            preference: BuildPreference::FastTrace,
            update_mode: UpdateMode::Rebuild,
        },
    )
    .unwrap();
    let mut tlas = create_tlas(
        device,
        &gpu.caps,
        &TlasDescriptor {
            label: Some("parity.tlas"),
            max_instances: count,
            preference: BuildPreference::FastTrace,
            update_mode: UpdateMode::Rebuild,
        },
    )
    .unwrap();
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct QueryTableLayout {
        row_words: u32,
        mode_bits: u32,
    }
    // Produced beside the exact WGSL by the same TypeScript layout owner.
    let layout: QueryTableLayout = serde_json::from_str(include_str!(
        "__tests__/fixtures/world-traversal/ray-query-layout.json"
    ))
    .expect("invalid production query-table layout");
    assert_eq!(
        layout.row_words as usize,
        std::mem::size_of::<[u32; 4]>() / std::mem::size_of::<u32>()
    );
    let primitive_count = u32::try_from(indices.len() / 3).unwrap();
    let rows: Vec<[u32; 4]> =
        std::iter::once([0, 0, (count + 1).checked_mul(layout.row_words).unwrap(), 0])
            .chain(boxes.iter().map(|b| {
                [
                    b.id,
                    0,
                    primitive_count.checked_shl(layout.mode_bits).unwrap(),
                    0,
                ]
            }))
            .collect();
    let mut encoder = device.create_command_encoder(&Default::default());
    build_acceleration_structures(
        &mut encoder,
        &[BlasBuild {
            blas: &blas,
            geometries: vec![TriangleGeometry {
                vertex_buffer: &vertex_buffer,
                first_vertex: 0,
                vertex_stride: 12,
                index: Some((&index_buffer, 0)),
            }],
        }],
        &mut [TlasBuild {
            tlas: &mut tlas,
            instances: boxes
                .iter()
                .enumerate()
                .map(|(row, b)| {
                    let m = b.transform.transpose().to_cols_array();
                    TlasInstance {
                        blas: &blas,
                        // Rows of the column-major affine transform.
                        transform: std::array::from_fn(|k| m[k]),
                        custom_index: row as u32 + 1,
                        mask: b.mask,
                    }
                })
                .collect(),
        }],
    )
    .unwrap();
    // Card depth 0 = the face plane itself.
    drop(encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("parity.card-depth-clear"),
        color_attachments: &[],
        depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
            view: &textures[4],
            depth_ops: Some(wgpu::Operations {
                load: wgpu::LoadOp::Clear(0.0),
                store: wgpu::StoreOp::Store,
            }),
            stencil_ops: None,
        }),
        timestamp_writes: None,
        occlusion_query_set: None,
        multiview_mask: None,
    }));
    gpu.queue.submit([encoder.finish()]);
    Scene {
        boxes,
        cards: device.create_buffer_init(&BufferInitDescriptor {
            label: Some("parity.cards"),
            contents: bytemuck::cast_slice(&cards),
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
        }),
        card_lit: storage(gpu, "parity.card-lit", bytemuck::cast_slice(&card_lit)),
        textures,
        traversal_instances: storage(
            gpu,
            "parity.traversal-instances",
            bytemuck::cast_slice(&rows),
        ),
        face_normals: storage(
            gpu,
            "parity.face-normals",
            bytemuck::cast_slice(&face_normals),
        ),
        alpha_meta: {
            let tex = device.create_texture(&wgpu::TextureDescriptor {
                label: Some("parity.alpha-meta"),
                size: wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba32Uint,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            gpu.queue.write_texture(
                tex.as_image_copy(),
                &[0u8; 16],
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(16),
                    rows_per_image: Some(1),
                },
                wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
            );
            tex.create_view(&Default::default())
        },
        alpha_atlas: {
            let tex = device.create_texture(&wgpu::TextureDescriptor {
                label: Some("parity.alpha-atlas"),
                size: wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::R8Unorm,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            gpu.queue.write_texture(
                tex.as_image_copy(),
                &[255u8],
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(1),
                    rows_per_image: Some(1),
                },
                wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
            );
            tex.create_view(&Default::default())
        },
        tlas,
        residency_pending: u32::from(!pending.is_empty()),
    }
}

fn pipeline(gpu: &Gpu, source: &str) -> wgpu::ComputePipeline {
    create_compute_pipeline_wgsl(&gpu.device, "parity", source, "main")
}

fn bind_group(
    gpu: &Gpu,
    pipeline: &wgpu::ComputePipeline,
    entries: &[(u32, wgpu::BindingResource<'_>)],
) -> wgpu::BindGroup {
    create_bind_group_entries(
        &gpu.device,
        "parity",
        &pipeline.get_bind_group_layout(0),
        entries,
    )
}

fn trace(gpu: &Gpu, scene: &Scene, rays: &[GpuRay]) -> Vec<Traced> {
    let device = &gpu.device;
    let size = (rays.len() * std::mem::size_of::<Traced>()) as u64;
    let ray_buffer = storage(gpu, "parity.rays", bytemuck::cast_slice(rays));
    let (output, readback) =
        create_storage_and_readback(device, "parity.traced", "parity.readback", size);
    let parity = uniform(
        gpu,
        "parity.trace",
        bytemuck::bytes_of(&GpuParity {
            trace: [MARGIN, MIN_STEP_FACTOR, 0.0, 0.0],
            expected_source: [0; 4],
        }),
    );
    let settings = uniform(
        gpu,
        "parity.settings",
        bytemuck::bytes_of(&[
            scene.boxes.len() as u32 * 6,
            RES,
            scene.residency_pending,
            MAX_STEPS,
        ]),
    );
    let kernel = pipeline(gpu, fixture("ray-query.wgsl"));
    let mut entries = vec![
        (0, scene.tlas.binding()),
        (1, wgpu::BindingResource::TextureView(&scene.alpha_meta)),
        (2, scene.traversal_instances.as_entire_binding()),
        (3, scene.face_normals.as_entire_binding()),
        (4, wgpu::BindingResource::TextureView(&scene.alpha_atlas)),
        (5, scene.cards.as_entire_binding()),
        (6, scene.card_lit.as_entire_binding()),
        (7, ray_buffer.as_entire_binding()),
        (8, output.as_entire_binding()),
        (9, parity.as_entire_binding()),
        (10, settings.as_entire_binding()),
    ];
    for (k, view) in scene.textures.iter().enumerate() {
        entries.push((11 + k as u32, wgpu::BindingResource::TextureView(view)));
    }
    let bind = bind_group(gpu, &kernel, &entries);
    let mut encoder = device.create_command_encoder(&Default::default());
    {
        let mut pass = encoder.begin_compute_pass(&Default::default());
        pass.set_pipeline(&kernel);
        pass.set_bind_group(0, Some(&bind), &[]);
        pass.dispatch_workgroups((rays.len() as u32).div_ceil(64), 1, 1);
    }
    encoder.copy_buffer_to_buffer(&output, 0, &readback, 0, size);
    gpu.queue.submit([encoder.finish()]);
    map_readback_pod(device, &readback, "parity", None, Duration::from_secs(120)).unwrap()
}

fn fibonacci(count: usize) -> impl Iterator<Item = Vec3> {
    let golden = std::f32::consts::PI * (3.0 - 5f32.sqrt());
    (0..count).map(move |i| {
        let y = 1.0 - 2.0 * (i as f32 + 0.5) / count as f32;
        let r = (1.0 - y * y).sqrt();
        let phi = golden * i as f32;
        Vec3::new(r * phi.cos(), y, r * phi.sin())
    })
}

fn ray(origin: Vec3, direction: Vec3, mask: u32) -> GpuRay {
    GpuRay {
        origin: origin.into(),
        t_min: 0.0,
        direction: direction.into(),
        t_max: 20.0,
        mask: [mask, 0, 0, 0],
    }
}

/// Clearance of `p` from every box (a lower bound: local distance times the minimum scale).
fn clearance(boxes: &[Box3], p: Vec3) -> f32 {
    boxes
        .iter()
        .map(|b| {
            box_sdf(b.transform.inverse().transform_point3(p))
                * axis_scales(&b.transform).min_element()
        })
        .fold(f32::INFINITY, f32::min)
}

fn validation_scope(gpu: &Gpu) -> wgpu::ErrorScopeGuard {
    gpu.device.push_error_scope(wgpu::ErrorFilter::Validation)
}

fn assert_no_validation_error(scope: wgpu::ErrorScopeGuard) {
    if let Some(error) = pollster::block_on(scope.pop()) {
        panic!("wgpu validation error: {error}");
    }
}

fn close(a: [f32; 4], b: [f32; 4], tolerance: f32) -> bool {
    a.iter().zip(b).all(|(x, y)| (x - y).abs() <= tolerance)
}

#[test]
fn fixtures_validate_with_ray_query_capability() {
    use naga::valid::{Capabilities, ValidationFlags, Validator};
    for (name, source) in FIXTURES {
        let module = naga::front::wgsl::parse_str(source)
            .unwrap_or_else(|error| panic!("{name}: {}", error.emit_to_string(source)));
        let ray_query = name.contains("ray-query");
        // Every WebGPU device grants pack/unpack2x16float (wgpu derives it from the
        // core downlevel flags), so the baseline models a conformant device.
        let baseline = Capabilities::SHADER_FLOAT16_IN_FLOAT32;
        let capabilities = if ray_query {
            baseline | Capabilities::RAY_QUERY
        } else {
            baseline
        };
        Validator::new(ValidationFlags::all(), capabilities)
            .validate(&module)
            .unwrap_or_else(|error| panic!("{name}: {}", error.emit_to_string(source)));
        if ray_query {
            assert!(
                Validator::new(ValidationFlags::all(), baseline)
                    .validate(&module)
                    .is_err(),
                "{name} must need the Ray Query capability"
            );
        }
    }
}

#[test]
fn world_trace_implicit_layout_matches_active_entry_point_bindings() {
    use naga::valid::{Capabilities, ValidationFlags, Validator};
    let name = "ray-query.wgsl";
    let expected: Vec<u32> = (0..=15).collect();
    let module = naga::front::wgsl::parse_str(fixture(name)).unwrap();
    let info = Validator::new(ValidationFlags::all(), Capabilities::all())
        .validate(&module)
        .unwrap();
    let entry = info.get_entry_point(0);
    let mut active: Vec<_> = module
        .global_variables
        .iter()
        .filter(|(handle, _)| !entry[*handle].is_empty())
        .filter_map(|(_, global)| global.binding.as_ref())
        .map(|binding| {
            assert_eq!(binding.group, 0);
            binding.binding
        })
        .collect();
    active.sort_unstable();
    assert_eq!(active, expected, "{name} implicit layout");
}

fn sample_room_rays(
    boxes: &[Box3],
    origins: &[[f32; 3]],
    per_origin: usize,
) -> (Vec<GpuRay>, Vec<Expected>) {
    let origins: Vec<Vec3> = origins.iter().copied().map(Vec3::from).collect();
    for &origin in &origins {
        assert!(
            clearance(boxes, origin) > 0.3,
            "origin {origin} must start in free space"
        );
    }
    let rays: Vec<GpuRay> = origins
        .iter()
        .flat_map(|&o| fibonacci(per_origin).map(move |d| ray(o, d, 0xff)))
        .collect();
    let expected: Vec<Expected> = rays
        .iter()
        .map(|r| oracle(boxes, r).expect("a closed room hits every ray"))
        .collect();
    (rays, expected)
}

#[test]
fn hardware_ray_query_matches_oracle_and_card_owner_index() {
    let prepared = read_same_host_canonical_parity_payload();
    let Some(gpu) = gpu() else { return };
    let scope = validation_scope(&gpu);
    let scene = build_scene(&gpu, prepared.scene("furnished"), furnished(), &[]);
    let (rays, expected) = sample_room_rays(
        &scene.boxes,
        &[
            [0.0, 0.0, 0.0],
            [2.0, 1.0, 2.0],
            [-2.4, 2.4, 0.4],
            [-2.0, -1.0, -2.5],
            [2.2, 2.0, -2.0],
            [0.0, 2.5, 0.0],
            [-2.5, -2.3, 2.4],
            [1.5, -0.5, -2.5],
        ],
        128,
    );
    let hardware = trace(&gpu, &scene, &rays);
    assert_no_validation_error(scope);

    // Ray Query is exact: every ray hits the oracle's instance and face.
    let mut edges = 0;
    for (i, (hit, e)) in hardware.iter().zip(&expected).enumerate() {
        assert_eq!(hit.state[0], STATUS_HIT, "ray {i}: {hit:?}");
        assert_eq!(hit.state[3], e.instance, "ray {i} instance");
        assert!(
            (hit.metrics[0] - e.t).abs() <= 1e-4 * e.t.max(1.0),
            "ray {i}: t {} vs {}",
            hit.metrics[0],
            e.t
        );
        if e.edge {
            edges += 1;
            continue;
        }
        assert!(
            Vec3::from_slice(&hit.normal[..3]).dot(e.normal) > 0.9999,
            "ray {i} normal {:?} vs {}",
            hit.normal,
            e.normal
        );
        assert!(
            close(hit.radiance, card_color(e.card), 1e-5),
            "ray {i} radiance {:?} vs Card {} {:?}",
            hit.radiance,
            e.card,
            card_color(e.card)
        );
    }
    println!(
        "world-traversal ray-query ({} rays): ray-query == oracle on all ({edges} edge rays face-ambiguous)",
        rays.len(),
    );

    // Change only the directory/link words. Geometry, atlas texels, hit inputs,
    // states and the original production kernels stay identical.
    let scope = validation_scope(&gpu);
    for tile in 0..scene.boxes.len() * 6 {
        gpu.queue
            .write_buffer(&scene.cards, (tile * 80 + 72) as u64, &[0; 8]);
    }
    let missing_hardware = trace(&gpu, &scene, &rays);
    assert_no_validation_error(scope);
    write_card_index_witness(&expected, [&hardware, &missing_hardware]);
    for (valid, missing) in hardware.iter().zip(&missing_hardware) {
        assert_eq!(
            missing.state, valid.state,
            "Card metadata cannot alter hits"
        );
        assert_eq!(missing.metrics, valid.metrics);
        assert_eq!(missing.position, valid.position);
        assert_eq!(missing.normal, valid.normal);
        assert_eq!(
            missing.radiance, [0.0; 4],
            "cleared owner index is unmapped"
        );
    }
}

/// Optional external raw readbacks and a shared-scale diagnostic ray image.
/// Each band is the same ordered ray roster; it is not a scene screenshot.
fn write_card_index_witness(expected: &[Expected], samples: [&[Traced]; 2]) {
    use std::io::Write;
    let Some(path) = std::env::var_os("FORGEAX_NATIVE_WORLD_PARITY_EVIDENCE") else {
        return;
    };
    let directory = std::path::PathBuf::from(path);
    assert!(directory.is_absolute());
    let parent = directory.parent().unwrap().canonicalize().unwrap();
    assert!(!parent.starts_with(std::env::current_dir().unwrap().canonicalize().unwrap()));
    std::fs::create_dir(&directory).expect("use a new owned external witness directory");
    let write = |name: &str, bytes: &[u8]| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(directory.join(name))
            .unwrap();
        file.write_all(bytes).unwrap();
        serde_json::json!({"file": name, "bytes": bytes.len(), "sha256": parity_sha256(bytes)})
    };
    let names = ["hardware-valid", "hardware-cleared"];
    let raw: Vec<_> = names
        .iter()
        .zip(samples)
        .map(|(name, sample)| write(&format!("{name}.bin"), bytemuck::cast_slice(sample)))
        .collect();
    let colors: Vec<_> = expected.iter().map(|hit| card_color(hit.card)).collect();
    let oracle = write("authored-oracle-colors.bin", bytemuck::cast_slice(&colors));
    const COLUMNS: usize = 128;
    const SCALE: usize = 4;
    let rows = expected.len().div_ceil(COLUMNS);
    let width = COLUMNS * SCALE;
    let height = rows * SCALE * 3;
    let mut rgba = vec![0u8; width * height * 4];
    for band in 0..3 {
        for ray in 0..expected.len() {
            let value = if band == 0 {
                colors[ray]
            } else {
                samples[band - 1][ray].radiance
            };
            assert!(value.iter().all(|component| component.is_finite()));
            let rgb =
                [value[0], value[1], value[2]].map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8);
            for y in 0..SCALE {
                for x in 0..SCALE {
                    let pixel = ((band * rows * SCALE + ray / COLUMNS * SCALE + y) * width
                        + ray % COLUMNS * SCALE
                        + x)
                        * 4;
                    rgba[pixel..pixel + 4].copy_from_slice(&[rgb[0], rgb[1], rgb[2], 255]);
                }
            }
        }
    }
    let file = std::fs::File::create(directory.join("card-owner-index-ray-witness.png")).unwrap();
    let mut encoder = png::Encoder::new(file, width as u32, height as u32);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(&rgba).unwrap();
    writer.finish().unwrap();
    let manifest = serde_json::json!({
        "scope": "Card index ownership and negative control, not physical GI or performance",
        "rays": expected.len(), "traceStride": std::mem::size_of::<Traced>(),
        "bands": ["authored-oracle", "hardware-valid", "hardware-cleared"],
        "display": {"encoding": "linear-rgb-clamp-0-1-to-unorm8", "columns": COLUMNS, "scale": SCALE},
        "oracle": oracle, "raw": raw,
    });
    write(
        "manifest.json",
        &serde_json::to_vec_pretty(&manifest).unwrap(),
    );
}

/// Unlit marker `worldCardRadiance` returns for a hit on a non-resident instance.
const UNLIT: [f32; 4] = [0.0, 0.0, 0.0, -1.0];

/// Card residency on the Ray Query hit path: a committed triangle of an instance whose
/// Cards are pending (installed, not yet captured) reads as unlit (`w = -1`, probe ray
/// status `unlit`), while resident instances keep their Card radiance.
/// Falsifier: without the residency flag the same hits read black.
#[test]
fn pending_cards_are_unlit_on_ray_query() {
    let prepared = read_same_host_canonical_parity_payload();
    let Some(gpu) = gpu() else { return };
    let scope = validation_scope(&gpu);
    const PENDING: u32 = 200;
    let mut scene = build_scene(&gpu, prepared.scene("furnished"), furnished(), &[PENDING]);
    let (rays, expected) = sample_room_rays(
        &scene.boxes,
        &[
            [0.0, 0.0, 0.0],
            [2.5, -0.5, -1.5],
            [0.0, -1.5, 2.2],
            [2.6, -2.0, 2.5],
        ],
        1024,
    );
    let hardware = trace(&gpu, &scene, &rays);
    scene.residency_pending = 0;
    let falsified = trace(&gpu, &scene, &rays);
    assert_no_validation_error(scope);

    let (mut pending, mut resident) = (0, 0);
    for (i, (hit, e)) in hardware.iter().zip(&expected).enumerate() {
        assert_eq!(hit.state[0], STATUS_HIT, "ray {i}: {hit:?}");
        assert_eq!(hit.state[3], e.instance, "ray {i} instance");
        if e.instance == PENDING {
            pending += 1;
            assert_eq!(hit.radiance, UNLIT, "ray {i}: a pending instance is unlit");
            assert_eq!(
                falsified[i].radiance, [0.0; 4],
                "ray {i}: without residency the pending hit reads black"
            );
        } else if !e.edge {
            resident += 1;
            assert!(
                close(hit.radiance, card_color(e.card), 1e-5),
                "ray {i}: a resident instance keeps its Card radiance {:?}",
                hit.radiance
            );
        }
    }
    println!(
        "card residency ({} rays): ray-query pending hits {pending} all unlit, \
         resident hits {resident} lit",
        rays.len()
    );
    assert!(
        pending > 50,
        "the pending instance must be reached by many rays"
    );
    assert!(
        resident > 500,
        "resident instances must be reached by many rays"
    );
}

#[test]
fn thin_wall_does_not_leak_through_ray_query() {
    let prepared = read_same_host_canonical_parity_payload();
    let Some(gpu) = gpu() else { return };
    let scope = validation_scope(&gpu);
    let mut rays = Vec::new();
    for y in [-2.0, -0.7, 0.7, 2.0] {
        for z in [-2.0, -0.7, 0.7, 2.0] {
            let origin = Vec3::new(-1.5, y, z);
            rays.extend(
                fibonacci(96)
                    .filter(|d| d.x > 0.25)
                    .map(|d| ray(origin, d, 0x01)),
            );
        }
    }
    let past = PLATE_X + 0.5 * PLATE_THICKNESS + SPACING;
    let (reference, removed) = (partitioned(0x01), partitioned(0x02));
    let plate_bound: Vec<bool> = rays
        .iter()
        .map(|r| {
            oracle(&reference, r).is_some_and(|e| e.instance == PLATE_ID)
                && oracle(&removed, r).is_some_and(|e| r.origin[0] + r.direction[0] * e.t > past)
        })
        .collect();
    let bound = plate_bound.iter().filter(|&&b| b).count();
    let leaks = |traced: &[Traced]| {
        traced
            .iter()
            .zip(&plate_bound)
            .filter(|(hit, &b)| b && (hit.state[0] != STATUS_HIT || hit.position[0] > past))
            .count()
    };
    let visible = build_scene(
        &gpu,
        prepared.scene("partitioned-visible"),
        partitioned(0x01),
        &[],
    );
    let hardware = trace(&gpu, &visible, &rays);
    let hardware_leaks = leaks(&hardware);
    // Falsifier: the same detector must see every ray leak once the plate is masked out.
    let masked = build_scene(
        &gpu,
        prepared.scene("partitioned-masked"),
        partitioned(0x02),
        &[],
    );
    let falsified = trace(&gpu, &masked, &rays);
    let masked_leaks = leaks(&falsified);
    assert_no_validation_error(scope);
    println!(
        "thin wall ({PLATE_THICKNESS} thick): {bound} plate-bound rays; \
         ray-query leaks {hardware_leaks}, masked-plate falsifier leaks {masked_leaks}"
    );
    assert!(bound > 100, "the plate must be reached by many rays");
    assert_eq!(hardware_leaks, 0, "ray-query must not cross the thin wall");
    assert_eq!(
        masked_leaks, bound,
        "the leak detector must see a removed wall"
    );
}

fn authored_world_parity_scene_inputs() -> serde_json::Value {
    fn bits(values: &[f32]) -> Vec<u32> {
        values.iter().map(|value| value.to_bits()).collect()
    }
    fn scene(name: &str, boxes: Vec<Box3>) -> serde_json::Value {
        let rows: Vec<_> = boxes
            .iter()
            .map(|source| {
                serde_json::json!({
                    "id": source.id,
                    "geometryId": 0,
                    "mask": source.mask,
                    "transformF32Bits": bits(&source.transform.to_cols_array()),
                    "originalInverseF32Bits": bits(&source.transform.inverse().to_cols_array()),
                    "originalAxisScalesF32Bits": bits(&axis_scales(&source.transform).to_array()),
                })
            })
            .collect();
        let card_owners: Vec<_> = boxes
            .iter()
            .flat_map(|source| faces().map(move |_| source.id))
            .collect();
        serde_json::json!({"name": name, "instances": rows, "cardOwners": card_owners})
    }
    let (vertices, indices) = unit_box();
    let vertex_bits: Vec<_> = vertices.iter().map(|vertex| bits(vertex)).collect();
    serde_json::json!({
        "format": "native-world-parity-inputs/2",
        "floatEncoding": "f32-to-bits-u32",
        "verticesF32Bits": vertex_bits,
        "indices": indices.to_vec(),
        "scenes": [
            scene("furnished", furnished()),
            scene("partitioned-visible", partitioned(0x01)),
            scene("partitioned-masked", partitioned(0x02)),
        ],
        "cardResolution": RES,
        "cardAtlas": [ATLAS.0, ATLAS.1],
        "maxSteps": MAX_STEPS,
        "minStepFactorF32Bits": MIN_STEP_FACTOR.to_bits(),
        "projectionMarginF32Bits": MARGIN.to_bits(),
    })
}

#[test]
fn authored_world_parity_inputs_retain_primitive_winding_and_float_bits() {
    let (vertices, indices) = unit_box();
    for primitive in 0..12 {
        let triangle = &indices[primitive * 3..primitive * 3 + 3];
        let a = Vec3::from(vertices[triangle[0] as usize]);
        let b = Vec3::from(vertices[triangle[1] as usize]);
        let c = Vec3::from(vertices[triangle[2] as usize]);
        let face = primitive / 2;
        let (axis, sign) = faces().nth(face).unwrap();
        let mut expected = Vec3::ZERO;
        expected[axis] = sign;
        assert_eq!((b - a).cross(c - a).normalize(), expected);
    }
    let encoded = serde_json::to_string(&[0.0f32.to_bits(), (-0.0f32).to_bits()]).unwrap();
    let decoded: [u32; 2] = serde_json::from_str(&encoded).unwrap();
    assert_eq!(decoded, [0, 0x8000_0000]);
    let source = authored_world_parity_scene_inputs();
    let visible = &source["scenes"][1]["instances"];
    let masked = &source["scenes"][2]["instances"];
    assert_eq!(
        visible.as_array().unwrap().len(),
        masked.as_array().unwrap().len()
    );
    for (a, b) in visible
        .as_array()
        .unwrap()
        .iter()
        .zip(masked.as_array().unwrap())
    {
        assert_eq!(a["id"], b["id"]);
        assert_eq!(a["transformF32Bits"], b["transformF32Bits"]);
        assert_eq!(a["originalInverseF32Bits"], b["originalInverseF32Bits"]);
        if a["id"] == PLATE_ID {
            assert_eq!(a["mask"], 0x01);
            assert_eq!(b["mask"], 0x02);
        } else {
            assert_eq!(a["mask"], b["mask"]);
        }
    }
}

#[test]
fn export_authored_world_parity_inputs_for_this_host() {
    let actual = authored_world_parity_scene_inputs();
    let path = std::path::PathBuf::from(
        std::env::var_os("FORGEAX_NATIVE_WORLD_PARITY_INPUTS")
            .expect("prepare an explicit owned same-host input output path"),
    );
    assert!(path.is_absolute(), "input path must be absolute");
    if path.exists() {
        let bytes = std::fs::read(&path).unwrap();
        let captured: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            captured, actual,
            "do not overwrite a different captured source"
        );
    } else {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        file.write_all((serde_json::to_string_pretty(&actual).unwrap() + "\n").as_bytes())
            .unwrap();
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CanonicalParityPayload {
    format: String,
    source: serde_json::Value,
    scenes: Vec<CanonicalParityScene>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CanonicalParityScene {
    name: String,
    instance_count: usize,
    card_owners: Vec<u32>,
    card_owner_index: Vec<u8>,
    digests: CanonicalParityDigests,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct CanonicalParityDigests {
    #[serde(rename = "cardOwnerIndex")]
    card_owner_index: String,
}

fn parity_sha256(bytes: &[u8]) -> String {
    use sha2::Digest;
    format!("{:x}", sha2::Sha256::digest(bytes))
}

fn read_parity_evidence(path_key: &str, digest_key: &str, maximum: u64) -> Vec<u8> {
    let path = std::path::PathBuf::from(
        std::env::var_os(path_key).unwrap_or_else(|| panic!("prepare {path_key} first")),
    );
    assert!(path.is_absolute(), "Native fixture paths must be absolute");
    assert!(std::fs::metadata(&path).unwrap().len() <= maximum);
    let expected = std::env::var(digest_key).unwrap_or_else(|_| panic!("missing {digest_key}"));
    let bytes = std::fs::read(path).expect("missing prepared Native parity evidence");
    assert_eq!(
        parity_sha256(&bytes),
        expected,
        "changed prepared Native parity bytes"
    );
    bytes
}

fn validate_card_owner_index(bytes: &[u8], owners: &[u32]) {
    assert_eq!(
        bytes.len(),
        owners.len() * 8,
        "one directory/link pair per Card"
    );
    assert!(owners.iter().all(|owner| *owner != u32::MAX));
    let words: Vec<_> = bytes
        .chunks_exact(8)
        .map(|row| [read_le_u32(row, 0), read_le_u32(row, 4)])
        .collect();
    let mut visited = vec![false; owners.len()];
    let mut previous_owner = None;
    let mut empty_suffix = false;
    for row in &words {
        let head = row[0] as usize;
        if head == 0 {
            empty_suffix = true;
            continue;
        }
        assert!(!empty_suffix, "directory entries precede its empty suffix");
        assert!(
            head <= owners.len(),
            "directory head must address a physical Card"
        );
        let owner = owners[head - 1];
        assert!(
            previous_owner.is_none_or(|previous| previous < owner),
            "owners sorted uniquely"
        );
        previous_owner = Some(owner);
        let mut next = head;
        while next != 0 {
            assert!(next <= owners.len(), "link must address a physical Card");
            let index = next - 1;
            assert_eq!(owners[index], owner, "link must retain its authored owner");
            assert!(!visited[index], "a Card occurs in exactly one chain");
            visited[index] = true;
            next = words[index][1] as usize;
            assert!(
                next == 0 || next > index + 1,
                "links retain physical tie-breaking order"
            );
        }
    }
    assert!(
        visited.into_iter().all(|value| value),
        "all authored Cards are reachable"
    );
}

#[test]
fn canonical_card_owner_index_checks_authored_identity_and_physical_order_before_gpu() {
    let encode = |rows: &[[u32; 2]]| -> Vec<u8> {
        rows.iter()
            .flatten()
            .flat_map(|word| word.to_le_bytes())
            .collect()
    };
    // Intentionally interleaved physical tiles. These are independent authored
    // expectations, not another implementation of the production index builder.
    let owners = [4, 1, 4, 1];
    let rows = [[2, 3], [1, 4], [0, 0], [0, 0]];
    validate_card_owner_index(&encode(&rows), &owners);
    validate_card_owner_index(&[], &[]);
    validate_card_owner_index(
        &encode(&[[2, 3], [1, 0], [0, 0]]),
        &[u32::MAX - 1, 0, u32::MAX - 1],
    );
    for broken in [
        [[5, 3], [1, 4], [0, 0], [0, 0]], // Out-of-range directory head.
        [[1, 3], [2, 4], [0, 0], [0, 0]], // Descending owner directory.
        [[0, 3], [1, 4], [0, 0], [0, 0]], // Nonempty entry after the sentinel.
        [[2, 2], [1, 4], [0, 0], [0, 0]], // Cross-owner successor.
        [[2, 3], [1, 4], [0, 1], [0, 0]], // A cycle/backward physical link.
        [[2, 0], [1, 4], [0, 0], [0, 0]], // Dropped physical Card.
        [[2, 3], [2, 4], [0, 0], [0, 0]], // Duplicate owner head.
    ] {
        assert!(
            std::panic::catch_unwind(|| validate_card_owner_index(&encode(&broken), &owners))
                .is_err()
        );
    }
    assert!(
        std::panic::catch_unwind(|| validate_card_owner_index(&encode(&rows)[..31], &owners))
            .is_err()
    );
    assert!(std::panic::catch_unwind(|| validate_card_owner_index(
        &encode(&[[1, 0]]),
        &[u32::MAX]
    ))
    .is_err());
}

fn validate_parity_scene(scene: &CanonicalParityScene, count: usize, owners: &[u32]) {
    assert_eq!(
        parity_sha256(&scene.card_owner_index),
        scene.digests.card_owner_index,
        "actual upload bytes must match the producer"
    );
    assert_eq!(scene.instance_count, count);
    assert_eq!(
        scene.card_owners, owners,
        "Card identities must match the authored source"
    );
    validate_card_owner_index(&scene.card_owner_index, owners);
}

fn decode_parity_payload(bytes: &[u8]) -> CanonicalParityPayload {
    let payload: CanonicalParityPayload = serde_json::from_slice(bytes).expect("malformed payload");
    assert_eq!(payload.format, "native-world-parity-canonical/4");
    let source = authored_world_parity_scene_inputs();
    assert_eq!(
        payload.source, source,
        "foreign or changed authored source input"
    );
    assert_eq!(payload.scenes.len(), 3);
    for (index, expected) in ["furnished", "partitioned-visible", "partitioned-masked"]
        .iter()
        .enumerate()
    {
        let scene = &payload.scenes[index];
        assert_eq!(scene.name, *expected);
        let count = source["scenes"][index]["instances"]
            .as_array()
            .unwrap()
            .len();
        let owners: Vec<u32> = source["scenes"][index]["cardOwners"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| u32::try_from(value.as_u64().unwrap()).unwrap())
            .collect();
        validate_parity_scene(scene, count, &owners);
    }
    payload
}

fn read_same_host_canonical_parity_payload() -> CanonicalParityPayload {
    let input = read_parity_evidence(
        "FORGEAX_NATIVE_WORLD_PARITY_INPUTS",
        "FORGEAX_NATIVE_WORLD_PARITY_INPUT_SHA256",
        1024 * 1024,
    );
    let source: serde_json::Value = serde_json::from_slice(&input).unwrap();
    assert_eq!(
        source,
        authored_world_parity_scene_inputs(),
        "input was not authored on this host"
    );
    let bytes = read_parity_evidence(
        "FORGEAX_NATIVE_WORLD_PARITY_PAYLOAD",
        "FORGEAX_NATIVE_WORLD_PARITY_PAYLOAD_SHA256",
        64 * 1024 * 1024,
    );
    decode_parity_payload(&bytes)
}

impl CanonicalParityPayload {
    fn scene(&self, name: &str) -> &CanonicalParityScene {
        self.scenes
            .iter()
            .find(|scene| scene.name == name)
            .expect("missing original scene")
    }
}

#[test]
fn prepared_parity_payload_rejects_changed_source_and_upload_bytes_before_gpu() {
    let bytes = read_parity_evidence(
        "FORGEAX_NATIVE_WORLD_PARITY_PAYLOAD",
        "FORGEAX_NATIVE_WORLD_PARITY_PAYLOAD_SHA256",
        64 * 1024 * 1024,
    );
    let original: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    decode_parity_payload(&bytes);
    let assert_rejected = |label: &str, changed: &serde_json::Value| {
        let altered = serde_json::to_vec(changed).unwrap();
        assert!(
            std::panic::catch_unwind(|| decode_parity_payload(&altered)).is_err(),
            "{label} must reject before gpu()"
        );
    };
    let refresh_upload = |changed: &mut serde_json::Value, key: &str, bytes: Vec<u8>| {
        changed["scenes"][0]["digests"][key] = serde_json::json!(parity_sha256(&bytes));
        changed["scenes"][0][key] = serde_json::json!(bytes);
    };
    // Deliberately pass internally valid JSON documents to the real reader:
    // source equality, upload digests, and independently authored V3 expectations must each contribute.
    for control in 0..11 {
        let mut changed = original.clone();
        match control {
            0 => changed["source"]["scenes"][2]["instances"][6]["mask"] = serde_json::json!(1),
            1 => changed["source"]["scenes"][0]["instances"][0]["id"] = serde_json::json!(999),
            2 => {
                changed["source"]["scenes"][0]["instances"][0]["transformF32Bits"][3] =
                    serde_json::json!(0x8000_0000u32)
            }
            3 => changed["source"]["indices"]
                .as_array_mut()
                .unwrap()
                .swap(0, 1),
            4 => {
                let indices = changed["source"]["indices"].as_array_mut().unwrap();
                for index in 0..3 {
                    indices.swap(index, index + 3);
                }
            }
            5 => {
                changed["source"]["scenes"][0]["instances"][0]["geometryId"] = serde_json::json!(1)
            }
            6 => changed["source"]["scenes"][0]["cardOwners"][0] = serde_json::json!(999),
            7 => {
                let byte = changed["scenes"][0]["cardOwnerIndex"][0].as_u64().unwrap();
                changed["scenes"][0]["cardOwnerIndex"][0] = serde_json::json!(byte ^ 1);
            }
            8 => changed["format"] = serde_json::json!("native-world-parity-canonical/1"),
            9 => changed["format"] = serde_json::json!("native-world-parity-canonical/3"),
            10 => {
                let mut index: Vec<u8> =
                    serde_json::from_value(changed["scenes"][0]["cardOwnerIndex"].clone()).unwrap();
                index[..4].copy_from_slice(&u32::MAX.to_le_bytes());
                refresh_upload(&mut changed, "cardOwnerIndex", index);
            }
            _ => unreachable!(),
        }
        assert_rejected(&format!("negative control {control}"), &changed);
    }
}

#[test]
fn parity_uniform_keeps_original_trace_and_independent_expected_tail() {
    let expected = [324, 4096, 9, 1];
    let parity = GpuParity {
        trace: [MARGIN, MIN_STEP_FACTOR, 0.0, 0.0],
        expected_source: expected,
    };
    let bytes = bytemuck::bytes_of(&parity);
    assert_eq!(bytes.len(), 32);
    assert_eq!(
        &bytes[..16],
        bytemuck::bytes_of(&[MARGIN, MIN_STEP_FACTOR, 0.0, 0.0])
    );
    assert_eq!(&bytes[16..], bytemuck::bytes_of(&expected));
    let module = naga::front::wgsl::parse_str(fixture("ray-query.wgsl")).unwrap();
    let (_, parity_type) = module
        .types
        .iter()
        .find(|(_, value)| value.name.as_deref() == Some("Parity"))
        .unwrap();
    let naga::TypeInner::Struct { span, members } = &parity_type.inner else {
        panic!("Parity must remain a struct");
    };
    assert_eq!(*span, 32);
    assert_eq!(members[0].offset, 0);
    assert_eq!(members[1].offset, 16);
    assert_eq!(members[1].name.as_deref(), Some("expectedSource"));
}
