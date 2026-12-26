//! Per-view compaction of retained Scene4Bgl batches. Never change the canonical
//! identity region: another cascade, an uncullable pass or RT can still need it.
use super::{as_byte_slice, Scene4BglState};
use crate::staging_ring::FrameUploadStaging;
use forgeax_render_kernel_core::planner::{cmd_header, PHYS_DRAW_INDEXED};
use forgeax_render_kernel_core::scene::BATCH_INSTANCE_BIT;
use wgpu::BufferUsages as Usage;

const WORDS: usize = forgeax_render_kernel_core::planner::INDEXED_BATCH_VIEW_WORDS as usize;
const DRAW_BYTES: u64 = 20;
const DESCRIPTOR_BYTES: u64 = WORDS as u64 * 4;
type Descriptor = [u32; WORDS];

#[derive(Default)]
pub(super) struct InstanceFrustum {
    offsets: Vec<usize>,
    views: Vec<Descriptor>,
    pipeline: Option<wgpu::ComputePipeline>,
    storage: Option<Storage>,
}

struct Storage {
    objects_version: u64,
    descriptors: wgpu::Buffer,
    arguments: wgpu::Buffer,
    rows: wgpu::Buffer,
    compute: wgpu::BindGroup,
    raster: wgpu::BindGroup,
    temporal: Option<(wgpu::BindGroup, wgpu::BindGroup)>,
}

impl Storage {
    fn new(
        device: &wgpu::Device,
        scene: &Scene4BglState,
        pipeline: &wgpu::ComputePipeline,
        draws: u64,
        slots: u64,
        limit: u64,
        previous: Option<&Self>,
    ) -> Self {
        // Each buffer has its own high-water mark. Growing the visible list
        // must not transiently duplicate the unchanged argument and view buffers.
        let buffer = |label, size: u64, usage, old: Option<&wgpu::Buffer>| {
            if let Some(old) = old.filter(|b| b.size() >= size) {
                return old.clone();
            }
            crate::executor::create_traceable_buffer(
                device,
                &wgpu::BufferDescriptor {
                    label: Some(label),
                    size: size.next_power_of_two().min(limit),
                    usage: Usage::STORAGE | usage,
                    mapped_at_creation: false,
                },
            )
        };
        let descriptors = buffer(
            "instance-frustum.views",
            draws * DESCRIPTOR_BYTES,
            Usage::COPY_DST,
            previous.map(|s| &s.descriptors),
        );
        let rows = buffer(
            "instance-frustum.visible",
            slots * 4,
            Usage::empty(),
            previous.map(|s| &s.rows),
        );
        let arguments = buffer(
            "instance-frustum.draws",
            draws * DRAW_BYTES,
            Usage::INDIRECT,
            previous.map(|s| &s.arguments),
        );
        let compute = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("instance-frustum.compute"),
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: descriptors.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: scene.scene_objects_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: rows.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: arguments.as_entire_binding(),
                },
            ],
        });
        let raster = Scene4BglState::make_instances_bg(device, &scene.bgl_instances, &rows);
        Self {
            objects_version: scene.scene_objects_buf_ver,
            descriptors,
            arguments,
            rows,
            compute,
            raster,
            temporal: None,
        }
    }
}

fn descriptor(draw: &[u32], base: u32, translation: [f64; 3], slot: u32) -> Descriptor {
    let mut words = [0u32; WORDS];
    words[..24].copy_from_slice(&draw[12..36]);
    // The uploaded scene matrices include pre-view translation. Transform each
    // world-space plane into those same coordinates before testing the OBB.
    for p in words[..24].chunks_exact_mut(4) {
        let mut d = f32::from_bits(p[3]) as f64;
        for i in 0..3 {
            d -= f32::from_bits(p[i]) as f64 * translation[i];
        }
        p[3] = (d as f32).to_bits();
    }
    words[24..27].copy_from_slice(&draw[6..9]);
    words[27] = base + (draw[5] & !BATCH_INSTANCE_BIT);
    words[28..31].copy_from_slice(&draw[9..12]);
    words[31] = draw[2];
    words[32..].copy_from_slice(&[draw[1], draw[3], draw[4], slot]);
    words
}

impl Scene4BglState {
    pub(crate) fn instance_frustum_bytes(&self) -> u64 {
        self.instance_frustum
            .as_ref()
            .and_then(|plan| plan.storage.as_ref())
            .map_or(0, |s| {
                s.descriptors.size() + s.arguments.size() + s.rows.size()
            })
    }

    pub(crate) fn prepare_instance_frustum(
        &mut self,
        device: &wgpu::Device,
        indirect_first_instance: bool,
        stream: &[u32],
        uploads: &mut FrameUploadStaging,
    ) {
        let Some(mut plan) = self.instance_frustum.take() else {
            return;
        };
        plan.prepare(device, indirect_first_instance, self, stream, uploads);
        self.instance_frustum = Some(plan);
    }

    pub(crate) fn encode_instance_frustum(&self, encoder: &mut wgpu::CommandEncoder) {
        let Some(plan) = self.instance_frustum.as_ref() else {
            return;
        };
        if plan.offsets.is_empty() {
            return;
        }
        if let (Some(pipeline), Some(storage)) = (&plan.pipeline, &plan.storage) {
            let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("instance-frustum"),
                timestamp_writes: None,
            });
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &storage.compute, &[]);
            pass.dispatch_workgroups(plan.offsets.len() as u32, 1, 1);
        }
    }

    pub(crate) fn draw_visible_instances(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        offset: usize,
        temporal: bool,
    ) -> bool {
        let Some(plan) = self.instance_frustum.as_ref() else {
            return false;
        };
        let Some(storage) = plan.storage.as_ref() else {
            return false;
        };
        let Ok(index) = plan.offsets.binary_search(&offset) else {
            return false;
        };
        let (compact, original) = if temporal {
            let Some((base, compact)) = &storage.temporal else {
                return false;
            };
            if self.visible_surface_instances_bg() != Some(base) {
                return false;
            }
            (compact, base)
        } else {
            (&storage.raster, &self.instances_bind_group)
        };
        pass.set_bind_group(3, compact, &[]);
        pass.draw_indexed_indirect(&storage.arguments, index as u64 * DRAW_BYTES);
        pass.set_bind_group(3, original, &[]);
        true
    }
}

impl InstanceFrustum {
    pub(super) fn trim(&mut self) {
        self.storage = None;
        self.views = Vec::new();
        self.offsets = Vec::new();
    }

    fn prepare(
        &mut self,
        device: &wgpu::Device,
        indirect_first_instance: bool,
        scene: &Scene4BglState,
        stream: &[u32],
        uploads: &mut FrameUploadStaging,
    ) {
        self.offsets.clear();
        self.views.clear();
        if self
            .storage
            .as_ref()
            .is_some_and(|s| s.objects_version != scene.scene_objects_buf_ver)
        {
            self.storage = None;
        }
        let limits = device.limits();
        let limit = limits
            .max_buffer_size
            .min(limits.max_storage_buffer_binding_size as u64)
            & !3;
        if !indirect_first_instance
            || limits.max_compute_invocations_per_workgroup < 32
            || limits.max_storage_buffers_per_shader_stage < 4
            || scene.scene_objects_buf.size() > limit
        {
            return;
        }
        let mut cursor = 0;
        let mut slots = 0u64;
        while cursor < stream.len() {
            let header = stream[cursor];
            let len = (header >> 16) as usize;
            if len == 0 || len > stream.len() - cursor {
                self.offsets.clear();
                return;
            }
            if header == cmd_header(PHYS_DRAW_INDEXED, WORDS as u16) {
                let draw = &stream[cursor..cursor + len];
                let end = slots + draw[2] as u64;
                if end * 4 > limit
                    || (self.views.len() as u64 + 1) * DESCRIPTOR_BYTES > limit
                    || self.views.len() >= limits.max_compute_workgroups_per_dimension as usize
                {
                    break;
                }
                self.offsets.push(cursor);
                self.views.push(descriptor(
                    draw,
                    scene.batch_region_base,
                    scene.pre_view_translation,
                    slots as u32,
                ));
                slots = end;
            }
            cursor += len;
        }
        if self.views.is_empty() {
            return;
        }
        let draws = self.views.len() as u64;
        let pipeline = self.pipeline.get_or_insert_with(|| {
            let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("instance-frustum"),
                source: wgpu::ShaderSource::Wgsl(
                    include_str!("../../../../../shader/src/instance-frustum.wgsl").into(),
                ),
            });
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("instance-frustum"),
                layout: None,
                module: &module,
                entry_point: Some("compact"),
                compilation_options: Default::default(),
                cache: None,
            })
        });
        if self.storage.as_ref().is_none_or(|s| {
            s.descriptors.size() < draws * DESCRIPTOR_BYTES
                || s.arguments.size() < draws * DRAW_BYTES
                || s.rows.size() < slots * 4
        }) {
            self.storage = Some(Storage::new(
                device,
                scene,
                pipeline,
                draws,
                slots,
                limit,
                self.storage.as_ref(),
            ));
        }
        if let Some(storage) = &mut self.storage {
            // Follow the owning visible-surface group's invalidation. Only binding
            // zero changes; history and surface metadata retain their original IDs.
            let base = scene.visible_surface_instances_bg();
            if storage.temporal.as_ref().map(|(original, _)| original) != base {
                storage.temporal = base.and_then(|original| {
                    let compact = Scene4BglState::make_visible_surface_rows_bg(
                        device,
                        scene.visible_surface_bgl_instances.as_ref()?,
                        "instance-frustum.temporal",
                        &storage.rows,
                        scene.visible_surface_prev_obj_buf.as_ref()?,
                        scene.visible_surface_temporal_view_buf.as_ref()?,
                        scene.visible_surface_rows_buf.as_ref()?,
                    );
                    Some((original.clone(), compact))
                });
            }
            uploads.push(&storage.descriptors, 0, as_byte_slice(&self.views));
        }
    }
}

#[cfg(all(test, feature = "rhi-debug", not(target_arch = "wasm32")))]
#[test]
fn translated_batch_keeps_absolute_rows_per_view() {
    let exec = match crate::executor::WgpuKernelExecutor::new_headless() {
        Ok(exec) => exec,
        Err(crate::types::NativeKernelError::AdapterUnavailable) => {
            eprintln!("SKIP: no headless adapter for translated instance frustum");
            return;
        }
        Err(err) => panic!("headless executor failed: {err:?}"),
    };
    let (device, queue) = (&exec.device, &exec.queue);
    if !exec.supports_indirect_first_instance() {
        eprintln!("SKIP: translated instance frustum requires INDIRECT_FIRST_INSTANCE");
        return;
    }
    eprintln!("RUN: translated instance frustum with INDIRECT_FIRST_INSTANCE");
    let mut scene = Scene4BglState::new(device, queue, false, false, false, false);
    scene.get_or_create_visible_surface_layout_index(device, None);
    scene.ensure_visible_surface_instances_bg(device);
    scene.instance_frustum = Some(Box::default());
    scene.batch_region_base = 4;
    scene.set_pre_view_translation([-100.0, 0.0, 0.0]);
    let mut uploads = FrameUploadStaging::new();
    let mut objects = [[0f32; 24]; 3];
    for (row, x) in objects.iter_mut().zip([-3.0, 0.0, 2.0]) {
        row[0] = 1.0;
        row[5] = 1.0;
        row[10] = 1.0;
        row[12] = x;
        row[15] = 1.0;
    }
    uploads.push(&scene.scene_objects_buf, 6 * 96, as_byte_slice(&objects));
    let mut draw = [0u32; WORDS];
    draw[..6].copy_from_slice(&[
        cmd_header(PHYS_DRAW_INDEXED, WORDS as u16),
        12,
        3,
        7,
        u32::MAX,
        BATCH_INSTANCE_BIT | 2,
    ]);
    draw[6..12].copy_from_slice(&[-0.5f32, -0.5, -0.5, 0.5, 0.5, 0.5].map(f32::to_bits));
    let mut stream = Vec::new();
    for plane in [[1.0f32, 0.0, 0.0, -100.0], [-1.0, 0.0, 0.0, 98.0]] {
        draw[12..16].copy_from_slice(&plane.map(f32::to_bits));
        stream.extend_from_slice(&draw);
    }
    scene.prepare_instance_frustum(device, true, &stream, &mut uploads);
    let mut encoder = device.create_command_encoder(&Default::default());
    let slot = uploads.encode_into(device, queue, &mut encoder);
    scene.encode_instance_frustum(&mut encoder);
    let storage = scene
        .instance_frustum
        .as_ref()
        .unwrap()
        .storage
        .as_ref()
        .unwrap();
    assert!(storage.temporal.is_some());
    let read = device.create_buffer(&wgpu::BufferDescriptor {
        label: None,
        size: 56,
        usage: Usage::MAP_READ | Usage::COPY_DST,
        mapped_at_creation: false,
    });
    encoder.copy_buffer_to_buffer(&storage.arguments, 0, &read, 0, 40);
    encoder.copy_buffer_to_buffer(&storage.rows, 0, &read, 40, 16);
    queue.submit([encoder.finish()]);
    uploads.finish_submit(slot);
    let slice = read.slice(..);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |result| tx.send(result).unwrap());
    device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    rx.recv().unwrap().unwrap();
    let words: Vec<_> = slice
        .get_mapped_range()
        .unwrap()
        .chunks_exact(4)
        .map(|b| u32::from_le_bytes(b.try_into().unwrap()))
        .collect();
    assert_eq!(words[..10], [12, 2, 7, u32::MAX, 0, 12, 1, 7, u32::MAX, 3]);
    assert_eq!(words[10..12], [7, 8]);
    assert_eq!(words[13], 6);
    eprintln!("instance-frustum indirect and retained rows: {words:?}");
    read.unmap();
    let original = scene.visible_surface_instances_bg().unwrap().clone();
    scene.invalidate_visible_surface_bgs();
    scene.ensure_visible_surface_instances_bg(device);
    scene.prepare_instance_frustum(device, true, &stream, &mut uploads);
    let storage = scene
        .instance_frustum
        .as_ref()
        .unwrap()
        .storage
        .as_ref()
        .unwrap();
    assert_ne!(storage.temporal.as_ref().unwrap().0, original);
    // Increasing only the row count must not duplicate the descriptors or args.
    let views = storage.descriptors.clone();
    let args = storage.arguments.clone();
    let old_bytes = scene.instance_frustum_bytes();
    uploads.discard_batch();
    stream[2] = 17;
    scene.prepare_instance_frustum(device, true, &stream, &mut uploads);
    let storage = scene
        .instance_frustum
        .as_ref()
        .unwrap()
        .storage
        .as_ref()
        .unwrap();
    assert_eq!(storage.descriptors, views);
    assert_eq!(storage.arguments, args);
    assert_eq!(scene.instance_frustum_bytes(), old_bytes + 128 - 32);
    drop((views, args));
    uploads.discard_batch();
    scene.trim_transient_caches();
    assert_eq!(scene.instance_frustum_bytes(), 0);
    stream[2] = 3;
    scene.prepare_instance_frustum(device, false, &stream, &mut uploads);
    assert_eq!(scene.instance_frustum_bytes(), 0);
    scene.prepare_instance_frustum(device, true, &stream, &mut uploads);
    assert_eq!(scene.instance_frustum_bytes(), old_bytes);
    scene.prepare_instance_frustum(device, false, &stream, &mut uploads);
    assert!(scene.instance_frustum.as_ref().unwrap().offsets.is_empty());
    scene.prepare_instance_frustum(device, true, &stream, &mut uploads);
    scene.prepare_instance_frustum(device, true, &[], &mut uploads);
    assert!(scene.instance_frustum.as_ref().unwrap().offsets.is_empty());
}
