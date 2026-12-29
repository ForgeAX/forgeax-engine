use super::*;
use forgeax_render_kernel_core::scene::OBJ_FLAG_VISIBLE;

#[test]
fn allocator_full_pages_and_sub_bins_recycle_without_leaks() {
    let mut alloc = SurfaceCacheAllocator::new(256, 256); // 4 full 128x128 pages
    assert_eq!(alloc.free_full_pages(), 4);
    assert_eq!(alloc.total_texels(), 256 * 256);

    // Allocate 1 full page + 4 sub-pages (64x64 fits 4 per 128x128 page) + 16 tiny (32x32)
    let full = alloc.alloc(128, 128).expect("full page");
    assert_eq!(alloc.free_full_pages(), 3);
    assert!(alloc.releases_full_page(full));
    let mut subs64 = Vec::new();
    for _ in 0..4 {
        subs64.push(alloc.alloc(64, 64).expect("64x64 sub-page"));
    }
    assert_eq!(alloc.free_full_pages(), 2);
    let mut subs32 = Vec::new();
    for _ in 0..16 {
        subs32.push(alloc.alloc(32, 32).expect("32x32 sub-page"));
    }
    assert_eq!(alloc.free_full_pages(), 1);
    assert_eq!(alloc.occupied_texels(), 3 * 128 * 128);

    // Free all sub-pages and confirm backing full pages return cleanly.
    for (i, r) in subs64.into_iter().enumerate() {
        assert_eq!(alloc.releases_full_page(r), i == 3);
        alloc.free(r);
    }
    assert_eq!(alloc.free_full_pages(), 2);
    for r in subs32 {
        alloc.free(r);
    }
    assert_eq!(alloc.free_full_pages(), 3);
    alloc.free(full);
    assert_eq!(alloc.free_full_pages(), 4);
    assert_eq!(alloc.occupied_texels(), 0);
}

#[test]
fn card_axis_frames_are_right_handed_and_match_shuffle_axes() {
    let v = [1.5f32, -2.25, 3.75];
    for f in &CARD_AXIS_FRAMES {
        // Verify right-handed X x Y == Z.
        let c = cross3(f.axis_x, f.axis_y);
        assert!((c[0] - f.axis_z[0]).abs() < 1e-6);
        assert!((c[1] - f.axis_z[1]).abs() < 1e-6);
        assert!((c[2] - f.axis_z[2]).abs() < 1e-6);
        // Verify shuffle_card_axes matches dot products with AxisX/Y/Z.
        let s = shuffle_card_axes(v, f.packed_axes);
        assert!((s[0] - dot3(v, f.axis_x)).abs() < 1e-6);
        assert!((s[1] - dot3(v, f.axis_y)).abs() < 1e-6);
        assert!((s[2] - dot3(v, f.axis_z)).abs() < 1e-6);
    }
}

#[test]
fn interior_card_uv_rect_expands_only_interior_edges_by_half_texel() {
    // 1x1 card: zero border expansion
    assert_eq!(compute_card_uv_rect(0, 0, 1, 1), [0.0, 0.0, 1.0, 1.0]);
    // 2x2 card: page (0,0) expands right & bottom only
    let r00 = compute_card_uv_rect(0, 0, 2, 2);
    let b = 0.5 * (0.5 / 128.0);
    assert_eq!(r00[0], 0.0);
    assert_eq!(r00[1], 0.0);
    assert!((r00[2] - (0.5 + b)).abs() < 1e-7);
    assert!((r00[3] - (0.5 + b)).abs() < 1e-7);
    // Page (1,1) expands left & top only
    let r11 = compute_card_uv_rect(1, 1, 2, 2);
    assert!((r11[0] - (0.5 - b)).abs() < 1e-7);
    assert!((r11[1] - (0.5 - b)).abs() < 1e-7);
    assert_eq!(r11[2], 1.0);
    assert_eq!(r11[3], 1.0);
}

#[test]
fn mip_desc_matches_ue_sub_allocation_threshold() {
    // ResLevel 6 (64x64) with bias (0, 1) => 64x32 single sub-allocated page
    assert_eq!(compute_mip_desc(6, 0, 1), (6, 5, 1, 1, 64, 32));
    // ResLevel 8 (256x256) with bias (0, 2) => clamped to >=7 on Y => 2x1 full 128x128 pages
    assert_eq!(compute_mip_desc(8, 0, 2), (8, 7, 2, 1, 128, 128));
}

#[cfg(not(target_arch = "wasm32"))]
fn single_owner(object_id: u32) -> CardOwner {
    CardOwner { object_id, member: None }
}

#[cfg(not(target_arch = "wasm32"))]
fn build_test_scene_range(ids: std::ops::Range<u32>, x_offset: f32) -> RetainedRenderScene {
    let mut scene = RetainedRenderScene::new();
    for (idx, oid) in ids.enumerate() {
        let x = x_offset + (idx as f32) * 3.0;
        scene.object_ids.push(oid);
        scene.mesh_ids.push(1);
        scene.submesh_start.push(0);
        scene.submesh_count.push(1);
        scene.material_ids.push(1);
        scene.layer_masks.push(1);
        scene.obj_flags.push(OBJ_FLAG_VISIBLE);
        scene.skin_slots.push(0);
        scene.queues.push(1000);
        scene.entity_orders.push(0);
        scene.local_aabb_min.push([-1.0, -1.0, -1.0]);
        scene.local_aabb_max.push([1.0, 1.0, 1.0]);
        scene.transforms.push([
            1.0, 0.0, 0.0, 0.0, //
            0.0, 1.0, 0.0, 0.0, //
            0.0, 0.0, 1.0, 0.0, //
            x, 0.0, 0.0, 1.0,
        ]);
        scene.world_aabb_min.push([x - 1.0, -1.0, -1.0]);
        scene.world_aabb_max.push([x + 1.0, 1.0, 1.0]);
        scene.draw_params.push([0.0; 8]);
    }
    scene
}

#[cfg(not(target_arch = "wasm32"))]
fn pack_u32x4(words: [u32; 4]) -> [u8; 16] {
    let mut out = [0u8; 16];
    for (i, w) in words.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
    }
    out
}

#[cfg(not(target_arch = "wasm32"))]
fn pack_u32x8(words: [u32; 8]) -> [u8; GPU_PAGE_STATE_STRIDE_BYTES] {
    let mut out = [0u8; GPU_PAGE_STATE_STRIDE_BYTES];
    for (i, w) in words.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
    }
    out
}

#[cfg(not(target_arch = "wasm32"))]
fn encode_gpu_stamp_slots(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    dst: &wgpu::Buffer,
    slots: &[(u32, [u32; 8])],
) -> (wgpu::CommandBuffer, wgpu::Buffer) {
    let stride = GPU_PAGE_STATE_STRIDE_BYTES;
    let byte_len = (slots.len() * stride).max(stride) as u64;
    let src = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("test.sc.gpu_stamp_src"),
        size: byte_len,
        usage: wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let mut bytes = Vec::with_capacity(byte_len as usize);
    for &(_, w) in slots {
        bytes.extend_from_slice(&pack_u32x8(w));
    }
    if !bytes.is_empty() {
        queue.write_buffer(&src, 0, &bytes);
    }
    let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("test.sc.gpu_stamp_enc"),
    });
    for (idx, &(slot, _)) in slots.iter().enumerate() {
        enc.copy_buffer_to_buffer(
            &src,
            (idx * stride) as u64,
            dst,
            u64::from(slot) * (stride as u64),
            stride as u64,
        );
    }
    (enc.finish(), src)
}

#[cfg(not(target_arch = "wasm32"))]
fn readback_u32_words(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    buf: &wgpu::Buffer,
    num_words: usize,
) -> Vec<u32> {
    let byte_len = (num_words * 4) as u64;
    let staging = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("test.sc.readback"),
        size: byte_len,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("test.sc.readback.enc"),
    });
    enc.copy_buffer_to_buffer(buf, 0, &staging, 0, byte_len);
    queue.submit(std::iter::once(enc.finish()));
    let slice = staging.slice(..);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |res| {
        let _ = tx.send(res);
    });
    let _ = device.poll(wgpu::PollType::Wait {
        submission_index: None,
        timeout: None,
    });
    rx.recv().expect("map recv").expect("map ok");
    let data = slice.get_mapped_range().expect("mapped range");
    let words: Vec<u32> = data
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect();
    drop(data);
    staging.unmap();
    staging.destroy();
    words
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn mesh_cards_follow_retained_members_across_layout_and_reuse() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::new();
    let req = SurfaceCachePrepareRequest {
        atlas_size: 1024,
        default_card_shader_id: 1,
        camera_pos: [0.0; 3],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 64,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    let mut scene = build_test_scene_range(1..3, 2.0);
    let mut first = scene.transforms[0];
    first[12] = 1.0;
    let mut second = first;
    second[12] = 4.0;
    scene.instance_batches.insert(
        1,
        forgeax_render_kernel_core::scene::InstanceBatch {
            member_bounds: None,
            count: 2,
            batch_row_offset: 3,
            batch_row_capacity: 3,
            dirty: true,
            matrices_local: true,
            write_instance_index: false,
            param_y: 0.0,
            param_z: 0.0,
            matrices: vec![first, second],
            colors: Vec::new(),
            num_custom_data_floats: 0,
            custom_data: Vec::new(),
            randoms: Vec::new(),
        },
    );
    scene.total_batch_instances = 6;
    let mut stage = |scene: &RetainedRenderScene| {
        let cache = &mut exec.surface_cache;
        cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            scene,
            &req,
            1,
            SurfaceCacheFormatCaps::uncompressed(true),
            &mut exec.frame_batch,
        );
        // Dense rows can move independently of view distance. Equal distances
        // (including the members under atlas pressure below) use owner identity.
        let mut owners: Vec<_> = cache.resident_by_object.keys().copied().collect();
        owners.sort_by(|a, b| {
            cache.resident_by_object[a]
                .viewer_dist
                .total_cmp(&cache.resident_by_object[b].viewer_dist)
                .then_with(|| a.cmp(b))
        });
        for (index, owner) in owners.iter().enumerate() {
            assert_eq!(
                cache.resident_by_object[owner].gpu_mesh_cards_index,
                index as u32
            );
        }
        let mut groups = vec![None; cache.row_to_mesh_cards().len()];
        for group in cache.resident_by_object.values() {
            let index = cache
                .row_to_mesh_cards()
                .iter()
                .position(|&i| i == group.gpu_mesh_cards_index)
                .unwrap();
            assert!(groups[index].is_none());
            groups[index] = Some((group.world_origin[0], group.material_id));
        }
        assert_eq!(
            cache
                .row_to_mesh_cards()
                .iter()
                .filter(|&&i| i != SC_INVALID_MESH_CARDS)
                .count(),
            cache.resident_by_object.len(),
        );
        let slots: Vec<_> = cache
            .resident_by_object
            .values()
            .flat_map(|g| &g.cards)
            .flat_map(|c| c.pages.iter().map(|p| p.state_slot))
            .chain(cache.free_page_state_slots.iter().copied())
            .collect();
        assert_eq!(slots.len(), cache.next_page_state_slot as usize);
        assert_eq!(
            slots.iter().collect::<std::collections::HashSet<_>>().len(),
            slots.len()
        );
        let mut captures: Vec<_> = cache
            .pending_captures()
            .iter()
            .map(|c| (c.scene_row, c.batch_offset))
            .collect();
        captures.sort_unstable();
        captures.dedup();
        (groups, captures)
    };
    let mut expected = vec![None; 8];
    expected[1] = Some((5.0, 1));
    expected[5] = Some((3.0, 1));
    expected[6] = Some((6.0, 1));
    let (groups, captures) = stage(&scene);
    assert_eq!(groups, expected);
    assert_eq!(captures, [(0, Some(3)), (0, Some(4)), (1, None)]);

    // A moved range must release its old addresses even without a transform edit.
    let batch = scene.instance_batches.get_mut(&1).unwrap();
    batch.batch_row_offset = 0;
    expected.swap(5, 2);
    expected.swap(6, 3);
    let (groups, captures) = stage(&scene);
    assert_eq!(groups, expected);
    assert!(captures.is_empty());

    // Per-instance shading edits invalidate only the affected member.
    let batch = scene.instance_batches.get_mut(&1).unwrap();
    batch.colors = vec![[1.0; 3]; 2];
    assert_eq!(stage(&scene).1, [(0, Some(0)), (0, Some(1))]);
    scene.instance_batches.get_mut(&1).unwrap().colors[1][0] = 0.25;
    assert_eq!(stage(&scene).1, [(0, Some(1))]);

    let batch = scene.instance_batches.get_mut(&1).unwrap();
    batch.matrices_local = false;
    batch.matrices.truncate(1);
    batch.colors.truncate(1);
    batch.count = 1;
    scene.material_ids[0] = 2;
    expected[2] = Some((1.0, 2));
    expected[3] = None;
    assert_eq!(stage(&scene).0, expected);
    scene.layer_masks[0] = 0;
    expected[2] = None;
    assert_eq!(stage(&scene).0, expected);

    // Force pressure with more full pages than the atlas can hold. Any
    // admitted member must still own its exact transform, irrespective of
    // which entries the allocator retains.
    scene.layer_masks[0] = 1;
    scene.layer_masks[1] = 0;
    let batch = scene.instance_batches.get_mut(&1).unwrap();
    batch.count = 33;
    batch.batch_row_capacity = 33;
    scene.total_batch_instances = 33;
    batch.matrices = (0..33)
        .map(|i| {
            let mut m = first;
            m[0] = 4.0;
            m[5] = 4.0;
            m[10] = 4.0;
            m[12] = i as f32 * 0.125;
            m
        })
        .collect();
    let (groups, paged_members, downgraded_cards) = {
        let g = stage(&scene).0;
        // Re-run stage? No, check groups directly and inspect after dropping closure below.
        (g, 0usize, 0u32)
    };
    let _ = (paged_members, downgraded_cards);
    assert_eq!(&groups[..2], &[None, None]);
    let admitted = groups.iter().flatten().count();
    assert_eq!(admitted, 33);
    for (i, group) in groups[2..].iter().enumerate() {
        if let Some(value) = group {
            assert_eq!(*value, (i as f32 * 0.125, 2));
        }
    }

    scene.layer_masks[1] = 1;
    scene.instance_batches.clear();
    scene.total_batch_instances = 0;
    assert_eq!(stage(&scene).0, [Some((2.0, 2)), Some((5.0, 1))]);
    drop(stage);
    let st = exec.surface_cache.stats();
    assert_eq!(st.atlas_size, req.atlas_size);
    assert!(st.occupied_texels > 0);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn page_state_grow_outside_batch_preserves_data_without_validation_error() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::new();
    let req = SurfaceCachePrepareRequest {
        atlas_size: 4096,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 0.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 64,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };

    // Frame 1: objects 1..5 (4 objects * 6 cards = 24 pages) -> page_state_capacity = 64.
    let scene_small = build_test_scene_range(1..5, 0.0);
    let scope1 = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene_small,
        &req,
        0xFFFF_FFFF,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    exec.poll_device_sync();
    assert!(pollster::block_on(scope1.pop()).is_none());
    assert_eq!(exec.surface_cache.page_state_capacity, 64);

    let keep_slot = exec.surface_cache.resident_by_object[&single_owner(1)].cards[0].pages[0].state_slot;
    let recycle_slot = exec.surface_cache.resident_by_object[&single_owner(2)].cards[0].pages[0].state_slot;

    // Stamp sentinel GPU values into both halves of both 32-byte slots before growth:
    // vec4 #0 = frame/epoch metadata, vec4 #1 = [direct_temporal_index, indirect_temporal_index, 0, 0].
    let sentinel: [u32; 8] = [
        0x1122_3344,
        0x5566_7788,
        0x99AA_BBCC,
        0xDEAD_BEEF,
        0x0000_002A,
        0x0000_0099,
        0xCAFE_1234,
        0x5678_F00D,
    ];
    let old_buf = exec
        .surface_cache
        .page_state_buffer()
        .expect("page_state_buf created");
    assert_eq!(old_buf.size(), 64 * GPU_PAGE_STATE_STRIDE_BYTES as u64);
    let stride = GPU_PAGE_STATE_STRIDE_BYTES as u64;
    exec.queue
        .write_buffer(old_buf, u64::from(keep_slot) * stride, &pack_u32x8(sentinel));
    exec.queue.write_buffer(
        old_buf,
        u64::from(recycle_slot) * stride,
        &pack_u32x8(sentinel),
    );
    exec.queue.submit(std::iter::empty());
    exec.poll_device_sync();

    // Frame 2 (outside batch): remove object 2 (freeing `recycle_slot`) and add objects 5..20
    // so `recycle_slot` is recycled (dirty) AND capacity grows 64 -> 128 outside any batch.
    let mut scene_grow = build_test_scene_range(1..2, 0.0);
    let tail = build_test_scene_range(3..20, 6.0);
    scene_grow.object_ids.extend(tail.object_ids);
    scene_grow.mesh_ids.extend(tail.mesh_ids);
    scene_grow.submesh_start.extend(tail.submesh_start);
    scene_grow.submesh_count.extend(tail.submesh_count);
    scene_grow.material_ids.extend(tail.material_ids);
    scene_grow.layer_masks.extend(tail.layer_masks);
    scene_grow.obj_flags.extend(tail.obj_flags);
    scene_grow.skin_slots.extend(tail.skin_slots);
    scene_grow.queues.extend(tail.queues);
    scene_grow.entity_orders.extend(tail.entity_orders);
    scene_grow.local_aabb_min.extend(tail.local_aabb_min);
    scene_grow.local_aabb_max.extend(tail.local_aabb_max);
    scene_grow.transforms.extend(tail.transforms);
    scene_grow.world_aabb_min.extend(tail.world_aabb_min);
    scene_grow.world_aabb_max.extend(tail.world_aabb_max);
    scene_grow.draw_params.extend(tail.draw_params);

    let scope2 = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    let reallocated = exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene_grow,
        &req,
        0xFFFF_FFFF,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    exec.poll_device_sync();
    let val_err = pollster::block_on(scope2.pop());
    assert!(
        val_err.is_none(),
        "page_state growth outside batch must not trigger wgpu validation error: {val_err:?}"
    );
    assert!(reallocated);
    assert!(exec.surface_cache.page_state_capacity >= 128);

    let new_buf = exec
        .surface_cache
        .page_state_buffer()
        .expect("grown page_state_buf");
    assert_eq!(
        new_buf.size(),
        u64::from(exec.surface_cache.page_state_capacity) * stride
    );
    let words = readback_u32_words(&exec.device, &exec.queue, new_buf, 128 * 8);
    let k = (keep_slot as usize) * 8;
    let r = (recycle_slot as usize) * 8;
    assert_eq!(
        &words[k..k + 8],
        &sentinel,
        "live 32-byte slot (including temporal indices) must survive growth copy"
    );
    assert_eq!(
        &words[r..r + 8],
        &[0u32; 8],
        "recycled dirty 32-byte slot must be completely zeroed after growth copy"
    );
    assert_eq!(
        &words[64 * 8..64 * 8 + 8],
        &[0u32; 8],
        "newly grown 32-byte slots must be zeroed"
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn page_state_grow_inside_batch_preserves_prior_subframe_writes_and_defers_destroy() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::new();
    let req = SurfaceCachePrepareRequest {
        atlas_size: 4096,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 0.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 64,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };

    // Warm initial surface cache (objects 1..5 -> 24 pages, capacity 64).
    let scene_init = build_test_scene_range(1..5, 0.0);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene_init,
        &req,
        0xFFFF_FFFF,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    exec.poll_device_sync();
    assert_eq!(exec.surface_cache.page_state_capacity, 64);
    let keep_slot = exec.surface_cache.resident_by_object[&single_owner(1)].cards[0].pages[0].state_slot;
    let recycle_slot = exec.surface_cache.resident_by_object[&single_owner(2)].cards[0].pages[0].state_slot;

    // Open nested frame batch (`depth = 2`).
    exec.begin_frame_batch();
    exec.begin_frame_batch();

    // Sub-frame 1: record an UNSUBMITTED GPU write into `old_buf` (`keep_slot` and `recycle_slot`).
    let subframe1_sentinel: [u32; 8] = [
        0xA1B2_C3D4,
        0x1357_2468,
        0xCAFE_BABE,
        0x0BAD_F00D,
        7,
        13,
        0xAAAA_BBBB,
        0xCCCC_DDDD,
    ];
    let old_buf_ref = exec
        .surface_cache
        .page_state_buffer()
        .expect("initial page_state_buf");
    let (subframe1_cb, stamp_src) = encode_gpu_stamp_slots(
        &exec.device,
        &exec.queue,
        old_buf_ref,
        &[
            (keep_slot, subframe1_sentinel),
            (recycle_slot, subframe1_sentinel),
        ],
    );
    exec.frame_batch.command_buffers.push(subframe1_cb);
    exec.frame_batch.deferred_destroy_buffers.push(stamp_src);

    // Sub-frame 2 (still in batch): retire object 2 (freeing `recycle_slot`) and expand scene
    // to force `page_state_buf` growth 64 -> 128 inside the batch.
    let mut scene_sub2 = build_test_scene_range(1..2, 0.0);
    let tail = build_test_scene_range(3..20, 6.0);
    scene_sub2.object_ids.extend(tail.object_ids);
    scene_sub2.mesh_ids.extend(tail.mesh_ids);
    scene_sub2.submesh_start.extend(tail.submesh_start);
    scene_sub2.submesh_count.extend(tail.submesh_count);
    scene_sub2.material_ids.extend(tail.material_ids);
    scene_sub2.layer_masks.extend(tail.layer_masks);
    scene_sub2.obj_flags.extend(tail.obj_flags);
    scene_sub2.skin_slots.extend(tail.skin_slots);
    scene_sub2.queues.extend(tail.queues);
    scene_sub2.entity_orders.extend(tail.entity_orders);
    scene_sub2.local_aabb_min.extend(tail.local_aabb_min);
    scene_sub2.local_aabb_max.extend(tail.local_aabb_max);
    scene_sub2.transforms.extend(tail.transforms);
    scene_sub2.world_aabb_min.extend(tail.world_aabb_min);
    scene_sub2.world_aabb_max.extend(tail.world_aabb_max);
    scene_sub2.draw_params.extend(tail.draw_params);

    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene_sub2,
        &req,
        0xFFFF_FFFF,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    // Grow command buffer MUST be queued strictly AFTER sub-frame 1, and old_buf MUST be deferred.
    assert!(exec.frame_batch.command_buffers.len() >= 2);
    assert!(exec.frame_batch.deferred_destroy_buffers.len() >= 2);

    // Inner end_frame_batch must NOT submit or destroy yet.
    exec.end_frame_batch();
    assert_eq!(exec.frame_batch.depth, 1);
    assert!(exec.frame_batch.deferred_destroy_buffers.len() >= 2);

    // Outer end_frame_batch submits Sub-frame 1 -> Grow/Copy/Clear in strict GPU order.
    let val_scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.end_frame_batch();
    exec.poll_device_sync();
    let val_err = pollster::block_on(val_scope.pop());
    assert!(
        val_err.is_none(),
        "in-batch page_state growth must submit cleanly without validation errors: {val_err:?}"
    );
    assert!(exec.frame_batch.deferred_destroy_buffers.is_empty());

    let new_buf = exec
        .surface_cache
        .page_state_buffer()
        .expect("grown page_state_buf");
    let words = readback_u32_words(&exec.device, &exec.queue, new_buf, 128 * 8);
    let k = (keep_slot as usize) * 8;
    let r = (recycle_slot as usize) * 8;
    assert_eq!(
        &words[k..k + 8],
        &subframe1_sentinel,
        "Sub-frame 1 GPU writes to old_buf must execute BEFORE in-batch growth copy"
    );
    assert_eq!(
        &words[r..r + 8],
        &[0u32; 8],
        "Recycled dirty 32-byte slot must be zeroed AFTER in-batch growth copy"
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn page_state_dirty_slot_clear_inside_batch_orders_after_prior_subframe() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::new();
    let req = SurfaceCachePrepareRequest {
        atlas_size: 1024,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 0.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 64,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };

    let scene_init = build_test_scene_range(1..4, 0.0);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene_init,
        &req,
        0xFFFF_FFFF,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    exec.poll_device_sync();
    let keep_slot = exec.surface_cache.resident_by_object[&single_owner(1)].cards[0].pages[0].state_slot;
    let recycle_slot = exec.surface_cache.resident_by_object[&single_owner(2)].cards[0].pages[0].state_slot;

    exec.begin_frame_batch();
    let sentinel: [u32; 8] = [
        0x4242_4242,
        0x1111_2222,
        0x3333_4444,
        0x5555_6666,
        19,
        37,
        0x7777_8888,
        0x9999_AAAA,
    ];
    let buf_ref = exec.surface_cache.page_state_buffer().unwrap();
    let (sub1_cb, src_buf) = encode_gpu_stamp_slots(
        &exec.device,
        &exec.queue,
        buf_ref,
        &[(keep_slot, sentinel), (recycle_slot, sentinel)],
    );
    exec.frame_batch.command_buffers.push(sub1_cb);
    exec.frame_batch.deferred_destroy_buffers.push(src_buf);

    // Sub-frame 2: remove object 2, add object 5 (reuses `recycle_slot` without growth).
    let mut scene_sub2 = build_test_scene_range(1..2, 0.0);
    let obj3 = build_test_scene_range(3..4, 6.0);
    let obj5 = build_test_scene_range(5..6, 9.0);
    for extra in [obj3, obj5] {
        scene_sub2.object_ids.extend(extra.object_ids);
        scene_sub2.mesh_ids.extend(extra.mesh_ids);
        scene_sub2.submesh_start.extend(extra.submesh_start);
        scene_sub2.submesh_count.extend(extra.submesh_count);
        scene_sub2.material_ids.extend(extra.material_ids);
        scene_sub2.layer_masks.extend(extra.layer_masks);
        scene_sub2.obj_flags.extend(extra.obj_flags);
        scene_sub2.skin_slots.extend(extra.skin_slots);
        scene_sub2.queues.extend(extra.queues);
        scene_sub2.entity_orders.extend(extra.entity_orders);
        scene_sub2.local_aabb_min.extend(extra.local_aabb_min);
        scene_sub2.local_aabb_max.extend(extra.local_aabb_max);
        scene_sub2.transforms.extend(extra.transforms);
        scene_sub2.world_aabb_min.extend(extra.world_aabb_min);
        scene_sub2.world_aabb_max.extend(extra.world_aabb_max);
        scene_sub2.draw_params.extend(extra.draw_params);
    }

    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene_sub2,
        &req,
        0xFFFF_FFFF,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    assert_eq!(exec.surface_cache.page_state_capacity, 64);

    let val_scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.end_frame_batch();
    exec.poll_device_sync();
    assert!(pollster::block_on(val_scope.pop()).is_none());

    let words = readback_u32_words(
        &exec.device,
        &exec.queue,
        exec.surface_cache.page_state_buffer().unwrap(),
        64 * 8,
    );
    let k = (keep_slot as usize) * 8;
    let r = (recycle_slot as usize) * 8;
    assert_eq!(&words[k..k + 8], &sentinel);
    assert_eq!(
        &words[r..r + 8],
        &[0u32; 8],
        "in-batch dirty 32-byte slot clear must run AFTER sub-frame 1 write, not before via queue.write_buffer"
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn surface_cache_atlas_resize_inside_batch_and_abort_retires_cleanly() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::new();
    let req_1024 = SurfaceCachePrepareRequest {
        atlas_size: 1024,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 0.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 64,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    let scene_small = build_test_scene_range(1..5, 0.0);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene_small,
        &req_1024,
        0xFFFF_FFFF,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    exec.poll_device_sync();

    // Atlas resize inside batch defers old atlas textures + old page_state_buf until end_frame_batch.
    exec.begin_frame_batch();
    let req_512 = SurfaceCachePrepareRequest {
        atlas_size: 512,
        ..req_1024.clone()
    };
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene_small,
        &req_512,
        0xFFFF_FFFF,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    assert!(exec.frame_batch.deferred_destroy_textures.len() >= 11);
    assert!(exec.frame_batch.deferred_destroy_buffers.len() >= 2);
    let scope_commit = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.end_frame_batch();
    exec.poll_device_sync();
    assert!(pollster::block_on(scope_commit.pop()).is_none());
    assert!(exec.frame_batch.deferred_destroy_textures.is_empty());
    assert!(exec.frame_batch.deferred_destroy_buffers.is_empty());

    // Growth inside an aborted batch must drain cleanly and leave subsequent non-batch frames valid.
    exec.begin_frame_batch();
    let scene_large = build_test_scene_range(1..20, 0.0);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene_large,
        &req_512,
        0xFFFF_FFFF,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    assert!(!exec.frame_batch.deferred_destroy_buffers.is_empty());
    exec.abort_frame_batch();
    assert!(exec.frame_batch.deferred_destroy_buffers.is_empty());
    assert!(exec.frame_batch.command_buffers.is_empty());

    let scope_after_abort = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    let scene_huge = build_test_scene_range(1..40, 0.0);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene_huge,
        &req_512,
        0xFFFF_FFFF,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    exec.poll_device_sync();
    assert!(pollster::block_on(scope_after_abort.pop()).is_none());
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn page_state_fast_cut_seven_views_with_readbacks_zero_validation_errors() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::new();
    // Spread 49 objects along X (0..980m) so 7 viewpoints experience continuous residency churn
    // and multiple `page_state_buf` power-of-two expansions (64 -> 128 -> 256).
    let mut scene = RetainedRenderScene::new();
    for i in 0..49u32 {
        let oid = i + 1;
        let x = (i as f32) * 20.0;
        scene.object_ids.push(oid);
        scene.mesh_ids.push(1);
        scene.submesh_start.push(0);
        scene.submesh_count.push(1);
        scene.material_ids.push(1);
        scene.layer_masks.push(1);
        scene.obj_flags.push(OBJ_FLAG_VISIBLE);
        scene.skin_slots.push(0);
        scene.queues.push(1000);
        scene.entity_orders.push(0);
        scene.local_aabb_min.push([-4.0, -4.0, -4.0]);
        scene.local_aabb_max.push([4.0, 4.0, 4.0]);
        scene.transforms.push([
            1.0, 0.0, 0.0, 0.0, //
            0.0, 1.0, 0.0, 0.0, //
            0.0, 0.0, 1.0, 0.0, //
            x, 0.0, 0.0, 1.0,
        ]);
        scene.world_aabb_min.push([x - 4.0, -4.0, -4.0]);
        scene.world_aabb_max.push([x + 4.0, 4.0, 4.0]);
        scene.draw_params.push([0.0; 8]);
    }

    let scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    let mut max_capacity_seen = 0u32;
    for view_idx in 0..7u32 {
        let cam_x = (view_idx as f32) * 140.0;
        let req = SurfaceCachePrepareRequest {
            atlas_size: 2048,
            default_card_shader_id: 1,
            camera_pos: [cam_x, 2.0, 4.0],
            cached_pre_exposure: 1.0,
            max_captures_per_frame: 64,
            custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
        };
        for _frame in 0..5 {
            exec.surface_cache.stage_from_scene(
                &exec.device,
                &exec.queue,
                &meshes,
                &scene,
                &req,
                0xFFFF_FFFF,
                SurfaceCacheFormatCaps::uncompressed(true),
                &mut exec.frame_batch,
            );
            max_capacity_seen = max_capacity_seen.max(exec.surface_cache.page_state_capacity);
        }
        // Readback at each viewpoint cut (7 views * 5 frames = 35 frames).
        let buf = exec
            .surface_cache
            .page_state_buffer()
            .expect("page_state_buf present");
        let _ = readback_u32_words(&exec.device, &exec.queue, buf, 16);
    }
    exec.poll_device_sync();
    let val_err = pollster::block_on(scope.pop());
    assert!(
        val_err.is_none(),
        "7-view fast-cut sequence must produce zero wgpu validation errors: {val_err:?}"
    );
    assert!(
        max_capacity_seen >= 128,
        "expected multi-view fast-cut sequence to exercise page_state_buf growth, max cap was {max_capacity_seen}"
    );
}

#[test]
fn ue59_card_min_resolution_and_distance_bins_match_source() {
    // Tiny 0.12m pebble at 10m -> projected = 100 * 0.12 / 10 = 1.2 -> snapped 1 < 4 -> culled!
    let (vis_pebble, _) = evaluate_card_visibility_and_res_level(0.12, 10.0, 4096, false);
    assert!(!vis_pebble);
    // Same tiny 0.12m emissive light source at 10m -> min_res = 1 -> stays visible!
    let (vis_emissive, res_em) = evaluate_card_visibility_and_res_level(0.12, 10.0, 4096, true);
    assert!(vis_emissive);
    assert_eq!(res_em, SC_MIN_RES_LEVEL);
    // Hero 1.5m rock at 32m -> projected = 4.68 -> trunc 4 -> snapped 4 >= 4 -> visible!
    let (vis_hero, res_hero) = evaluate_card_visibility_and_res_level(1.5, 32.0, 4096, false);
    assert!(vis_hero);
    assert_eq!(res_hero, SC_MIN_RES_LEVEL);
    // Beyond SC_CARD_MAX_DIST_M (200m) -> culled even for huge rock.
    let (vis_far, _) = evaluate_card_visibility_and_res_level(10.0, 205.0, 4096, false);
    assert!(!vis_far);
    // UE 5.9.0 Lumen::GetMeshCardDistanceBin monotonic buckets across 1m..200m.
    assert_eq!(get_mesh_card_distance_bin(5.0), 0);
    assert_eq!(get_mesh_card_distance_bin(10.0), 0);
    let b15 = get_mesh_card_distance_bin(15.0);
    let b40 = get_mesh_card_distance_bin(40.0);
    let b150 = get_mesh_card_distance_bin(150.0);
    assert!(b15 < b40 && b40 < b150 && b150 < SC_NUM_DISTANCE_BUCKETS);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn ue59_dense_clutter_60f_lifecycle_eliminates_starvation_and_1024_thrashing() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::new();
    let mut scene = RetainedRenderScene::new();
    let mut push_obj = |oid: u32, pos: [f32; 3], half: [f32; 3]| {
        scene.object_ids.push(oid);
        scene.mesh_ids.push(1);
        scene.submesh_start.push(0);
        scene.submesh_count.push(1);
        scene.material_ids.push(1);
        scene.layer_masks.push(1);
        scene.obj_flags.push(OBJ_FLAG_VISIBLE);
        scene.skin_slots.push(0);
        scene.queues.push(1000);
        scene.entity_orders.push(0);
        scene.local_aabb_min.push([-half[0], -half[1], -half[2]]);
        scene.local_aabb_max.push([half[0], half[1], half[2]]);
        scene.transforms.push([
            1.0, 0.0, 0.0, 0.0, //
            0.0, 1.0, 0.0, 0.0, //
            0.0, 0.0, 1.0, 0.0, //
            pos[0], pos[1], pos[2], 1.0,
        ]);
        scene
            .world_aabb_min
            .push([pos[0] - half[0], pos[1] - half[1], pos[2] - half[2]]);
        scene
            .world_aabb_max
            .push([pos[0] + half[0], pos[1] + half[1], pos[2] + half[2]]);
        scene.draw_params.push([0.0; 8]);
    };
    for i in 0..1200u32 {
        let angle = (i as f32) * 2.3999632;
        let r = 3.5 + ((i as f32) / 1200.0) * 15.0;
        let y = ((i % 7) as f32 - 3.0) * 0.4;
        push_obj(
            i + 1,
            [r * angle.cos(), y, r * angle.sin()],
            [0.12, 0.12, 0.12],
        );
    }
    let tracked_heroes: [(u32, f32, f32); 4] = [
        (4001, 8.0, 1.5),
        (4002, 12.0, 2.0),
        (4003, 20.0, 2.5),
        (4004, 32.0, 3.0),
    ];
    for &(oid, dist, half) in &tracked_heroes {
        push_obj(oid, [0.0, 0.0, -dist], [half, half, half]);
    }
    for i in 4..450u32 {
        let angle = (i as f32) * 2.3999632;
        let r = 6.0 + ((i as f32) / 450.0) * 34.0;
        let half = 1.0 + ((i % 5) as f32) * 0.45;
        push_obj(
            4001 + i,
            [r * angle.cos(), 0.0, r * angle.sin()],
            [half, half, half],
        );
    }

    for atlas_size in [4096u32, 1024u32, 256u32] {
        let req = SurfaceCachePrepareRequest {
            atlas_size,
            default_card_shader_id: 1,
            camera_pos: [0.0, 1.5, 0.0],
            cached_pre_exposure: 1.0,
            max_captures_per_frame: 300,
            custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
        };
        let mut hero_first_cap = [0u32; 4];
        let mut hero_cap_events = [0u32; 4];
        let mut hero_evict_events = [0u32; 4];
        let mut hero_had_pages = [false; 4];
        let mut total_downgraded = 0u64;
        let mut total_evicted_oid_frames = 0u64;
        let mut prev_oids: std::collections::HashSet<CardOwner> =
            std::collections::HashSet::new();
        for f in 1..=30u32 {
            exec.surface_cache.stage_from_scene(
                &exec.device,
                &exec.queue,
                &meshes,
                &scene,
                &req,
                0xFFFF_FFFF,
                SurfaceCacheFormatCaps::uncompressed(true),
                &mut exec.frame_batch,
            );
            let st = exec.surface_cache.stats();
            total_downgraded += u64::from(st.downgraded_cards);
            let cur_oids: std::collections::HashSet<CardOwner> = exec
                .surface_cache
                .resident_by_object
                .keys()
                .copied()
                .collect();
            if f > 1 {
                total_evicted_oid_frames += prev_oids.difference(&cur_oids).count() as u64;
            }
            prev_oids = cur_oids;
            for (hi, &(oid, _, _)) in tracked_heroes.iter().enumerate() {
                let has_pages = exec
                    .surface_cache
                    .resident_by_object
                    .get(&single_owner(oid))
                    .is_some_and(|mc| mc.cards.iter().any(|c| !c.pages.is_empty()));
                if hero_had_pages[hi] && !has_pages {
                    hero_evict_events[hi] += 1;
                }
                hero_had_pages[hi] = has_pages;
                if has_pages && hero_first_cap[hi] == 0 {
                    hero_first_cap[hi] = f;
                }
            }
            for cap in exec.surface_cache.pending_captures() {
                let oid = scene.object_ids[cap.scene_row as usize];
                for (hi, &(hoid, _, _)) in tracked_heroes.iter().enumerate() {
                    if oid == hoid {
                        hero_cap_events[hi] += 1;
                    }
                }
            }
        }
        let st = exec.surface_cache.stats();
        let occ_pct = (st.occupied_texels as f64) / (st.total_texels.max(1) as f64) * 100.0;
        // Sub-threshold tiny clutter is culled cleanly by UE 5.9 CardMinResolution.
        assert!(st.culled_cards > 6_500);
        // Zero whole-object thrashing across 4096, 1024, and saturated 256 atlases!
        assert_eq!(total_evicted_oid_frames, 0);
        assert_eq!(hero_evict_events, [0, 0, 0, 0]);
        if atlas_size >= 1024 {
            // On 4096 & 1024, all 4 tracked hero rocks (8m, 12m, 20m, 32m) converge cleanly!
            for hi in 0..4 {
                assert!(
                    hero_first_cap[hi] > 0 && hero_first_cap[hi] <= 25,
                    "hero {hi} on atlas={atlas_size} failed to converge promptly: {hero_first_cap:?}"
                );
                assert_eq!(
                    hero_cap_events[hi], 6,
                    "hero {hi} on atlas={atlas_size} must capture once without recapture churn: {hero_cap_events:?}"
                );
            }
        } else {
            // On saturated 256 atlas (only 4 full 128x128 pages), progressive locked-mip
            // downgrade packs nearest objects cleanly without thrashing.
            assert!(st.pages_count >= 200);
            assert!(occ_pct > 80.0);
            assert!(
                total_downgraded > 0,
                "saturated 256 atlas must exercise UE 5.9 progressive locked-mip downgrade"
            );
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn ue59_camera_motion_reclaims_culled_and_shrunk_pages_for_new_view() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::new();
    let mut scene = build_test_scene_range(1..25, 0.0);
    // Place a second cluster far away at x = 150..180m (initially culled / low-res from x=0).
    let far_cluster = build_test_scene_range(101..125, 150.0);
    scene.object_ids.extend(far_cluster.object_ids);
    scene.mesh_ids.extend(far_cluster.mesh_ids);
    scene.submesh_start.extend(far_cluster.submesh_start);
    scene.submesh_count.extend(far_cluster.submesh_count);
    scene.material_ids.extend(far_cluster.material_ids);
    scene.layer_masks.extend(far_cluster.layer_masks);
    scene.obj_flags.extend(far_cluster.obj_flags);
    scene.skin_slots.extend(far_cluster.skin_slots);
    scene.queues.extend(far_cluster.queues);
    scene.entity_orders.extend(far_cluster.entity_orders);
    scene.local_aabb_min.extend(far_cluster.local_aabb_min);
    scene.local_aabb_max.extend(far_cluster.local_aabb_max);
    scene.transforms.extend(far_cluster.transforms);
    scene.world_aabb_min.extend(far_cluster.world_aabb_min);
    scene.world_aabb_max.extend(far_cluster.world_aabb_max);
    scene.draw_params.extend(far_cluster.draw_params);

    let req_a = SurfaceCachePrepareRequest {
        atlas_size: 512,
        default_card_shader_id: 1,
        camera_pos: [0.0, 1.0, 0.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 128,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    for _ in 0..4 {
        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene,
            &req_a,
            0xFFFF_FFFF,
            SurfaceCacheFormatCaps::uncompressed(true),
            &mut exec.frame_batch,
        );
    }
    assert!(exec.surface_cache.resident_by_object[&single_owner(1)]
        .cards
        .iter()
        .all(|c| !c.pages.is_empty()));
    // Far cluster at 150m has max_extent=1m -> 100*1/150 = 0.66 < 4 -> culled (0 pages).
    assert!(exec.surface_cache.resident_by_object[&single_owner(101)]
        .cards
        .iter()
        .all(|c| c.pages.is_empty()));

    // Cut camera to x = 150m: old cluster at x=0 must be culled/freed immediately and new cluster allocated!
    let req_b = SurfaceCachePrepareRequest {
        camera_pos: [150.0, 1.0, 0.0],
        ..req_a
    };
    for _ in 0..4 {
        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene,
            &req_b,
            0xFFFF_FFFF,
            SurfaceCacheFormatCaps::uncompressed(true),
            &mut exec.frame_batch,
        );
    }
    assert!(exec.surface_cache.resident_by_object[&single_owner(1)]
        .cards
        .iter()
        .all(|c| c.pages.is_empty()));
    assert!(exec.surface_cache.resident_by_object[&single_owner(101)]
        .cards
        .iter()
        .all(|c| !c.pages.is_empty()));
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn shrinking_visible_cards_keep_their_pages_when_capture_atlas_is_full() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        eprintln!("Skipping Surface Cache residency test without a headless adapter");
        return;
    };
    let meshes = SlotVec::new();
    let mut scene = build_test_scene_range(1..3, 0.0);
    scene.obj_flags[1] = 0;
    scene.transforms[1][12] = 16.0;
    scene.local_aabb_min[1] = [-16.0; 3];
    scene.local_aabb_max[1] = [16.0; 3];
    scene.world_aabb_min[1] = [0.0, -16.0, -16.0];
    scene.world_aabb_max[1] = [32.0, 16.0, 16.0];

    let mut stage = |scene: &RetainedRenderScene, x| {
        let req = SurfaceCachePrepareRequest {
            atlas_size: 2048,
            default_card_shader_id: 1,
            camera_pos: [x, 0.0, 0.0],
            cached_pre_exposure: 1.0,
            max_captures_per_frame: 300,
            custom_shader_by_queue: HashMap::new(),
            custom_wpo_shader_by_material: HashMap::new(),
        };
        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            scene,
            &req,
            1,
            SurfaceCacheFormatCaps::uncompressed(true),
            &mut exec.frame_batch,
        );
        let sc = &exec.surface_cache;
        let pages: Vec<_> = sc.resident_by_object[&single_owner(1)]
            .cards
            .iter()
            .map(|card| {
                assert_eq!(card.pages.len(), 1);
                let offset = card.page_table_offset as usize * GPU_PAGE_TABLE_ENTRY_BYTES;
                let entry = &sc.scratch_page_table_bytes[offset..offset + 4];
                assert_ne!(entry, [0; 4]);
                (card.pages[0].rect, card.pages[0].state_slot)
            })
            .collect();
        (pages, sc.stats().captured_this_frame)
    };

    let (before, captures) = stage(&scene, 0.0);
    assert_eq!(captures, 6);
    assert_eq!(before.len(), 6);
    assert!(before.iter().all(|(rect, _)| rect.w == 32));
    // Four newly visible 256x256 cards consume the entire 512x512 capture atlas.
    // The old object is still visible at 16m and now requests 8x8 pages.
    scene.obj_flags[1] = OBJ_FLAG_VISIBLE;
    let (deferred, captures) = stage(&scene, 16.0);
    assert_eq!(captures, 16);
    assert_eq!(deferred, before);

    let (after, captures) = stage(&scene, 16.0);
    assert_eq!(captures, 8 + 6);
    assert_eq!(after.len(), 6);
    assert!(after.iter().all(|(rect, _)| rect.w == 8));
    assert_eq!(stage(&scene, 16.0), (after, 0));
}

#[test]
fn ue59_per_page_eviction_respects_max_frames_since_last_used_guard() {
    let mut sc = SurfaceCacheState::new();
    sc.frame_counter = 10;
    let rect = sc.allocator.alloc(32, 32).expect("alloc 32x32");
    let slot = sc.alloc_page_state_slot();
    let card = ResidentCard {
        dir_index: 0,
        packed_axes: CARD_AXIS_FRAMES[0].packed_axes,
        mc_origin: [0.0; 3],
        mc_extent: [1.0; 3],
        local_extent: [1.0; 3],
        raw_max_extent: 1.0,
        world_origin: [0.0; 3],
        world_axis_x: [1.0, 0.0, 0.0],
        world_axis_y: [0.0, 1.0, 0.0],
        world_axis_z: [0.0, 0.0, 1.0],
        res_level_bias_x: 0,
        res_level_bias_y: 0,
        size_in_pages_x: 1,
        size_in_pages_y: 1,
        page_table_offset: 0,
        is_visible: true,
        desired_locked_res_level_on_last_alloc: 5,
        allocated_res_level: 5,
        hires_res_level: 0,
        hires_size_in_pages_x: 0,
        hires_size_in_pages_y: 0,
        hires_page_table_offset: u32::MAX,
        card_viewer_dist: 5.0,
        pages: vec![ResidentPage {
            rect,
            card_uv_rect: [0.0, 0.0, 1.0, 1.0],
            local_page_x: 0,
            local_page_y: 0,
            res_level_x: 5,
            res_level_y: 5,
            needs_capture: false,
            has_valid_capture: true,
            pending_capture_rect: None,
            pending_is_recapture: false,
            pending_resample_sources: Vec::new(),
            last_used_frame: 10,
            gpu_page_index: 0,
            state_slot: slot,
        }],
        hires_pages: Vec::new(),
    };
    sc.resident_by_object.insert(
        single_owner(7),
        ResidentMeshCards {
            scene_epoch: 0,
            submesh_range: (0, 0),
            scene_row: 0,
            mesh_id: 1,
            mesh_version: 1,
            skin_slot: 0,
            material_id: 1,
            material_struct_sig: 1,
            material_param_sig: 1,
            world_matrix: [0.0; 16],
            world_origin: [0.0; 3],
            basis: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
            mostly_two_sided: false,
            is_emissive_light_source: false,
            is_far_field: false,
            neg_det: false,
            lighting_channels: 0xFFFF_FFFF,
            cards: vec![card],
            card_lookup: [1, 0, 0, 0, 0, 0],
            last_seen_frame: 10,
            viewer_dist: 5.0,
            used_tight_bounds: true,
            used_card_template: false,
            gpu_mesh_cards_index: 0,
        },
    );
    sc.evictable_page_heap
        .push(Reverse((10, single_owner(7), 0, slot)));

    // Frame 10 & Frame 11: protected by MaxFramesSinceLastUsed = 2!
    assert!(!sc.evict_oldest_stale_page(SC_LOCKED_EVICT_MAX_FRAMES_SINCE_LAST_USED));
    sc.frame_counter = 11;
    assert!(!sc.evict_oldest_stale_page(SC_LOCKED_EVICT_MAX_FRAMES_SINCE_LAST_USED));
    // Frame 12: last_used_frame (10) + 2 <= 12 -> evicts the single page, keeping object resident!
    sc.frame_counter = 12;
    assert!(sc.evict_oldest_stale_page(SC_LOCKED_EVICT_MAX_FRAMES_SINCE_LAST_USED));
    assert!(sc.resident_by_object.contains_key(&single_owner(7)));
    assert!(sc.resident_by_object[&single_owner(7)].cards[0].pages.is_empty());
    assert_eq!(sc.allocator.occupied_texels(), 0);
}

#[test]
fn ue59_feedback_compacted_decode_and_priority_distance() {
    let packed_a0 = 42u32 | (8u32 << 24);
    let packed_b0 = 1u32 | (2u32 << 8) | (64u32 << 16);
    let packed_a1 = 99u32 | (7u32 << 24);
    let packed_b1 = 0u32 | (0u32 << 8) | (16u32 << 16); // exactly MinPageHits (filtered out by > 16)
    let words = [2u32, 128u32, packed_a0, packed_b0, packed_a1, packed_b1];
    let (raw_total, entries) = decode_feedback_compacted(&words);
    assert_eq!(raw_total, 128);
    assert_eq!(entries.len(), 2);
    assert_eq!(
        entries[0],
        DecodedFeedbackEntry {
            card_idx: 42,
            desired_res_level: 8,
            local_px: 1,
            local_py: 2,
            hits: 64,
        }
    );
    assert_eq!(entries[1].hits, SC_FEEDBACK_MIN_PAGE_HITS);

    // High-hit card gets smaller priority distance than low-hit card, both >= +25m behind locked cards.
    let d_high = feedback_priority_distance(10.0, 64, 128);
    let d_low = feedback_priority_distance(10.0, 17, 128);
    assert!((d_high - (10.0 + 25.0 + 12.5)).abs() < 1e-4);
    assert!(d_high < d_low);
    assert!(d_low <= 10.0 + 50.0 + 1e-4);
}

#[test]
fn ue59_hires_eviction_respects_256_frame_retention_guard() {
    let mut sc = SurfaceCacheState::new();
    sc.frame_counter = 100;
    let locked_rect = sc.allocator.alloc(32, 32).expect("alloc 32x32 locked");
    let locked_slot = sc.alloc_page_state_slot();
    let hires_rect = sc.allocator.alloc(128, 128).expect("alloc 128x128 hires");
    let hires_slot = sc.alloc_page_state_slot();
    let card = ResidentCard {
        dir_index: 0,
        packed_axes: CARD_AXIS_FRAMES[0].packed_axes,
        mc_origin: [0.0; 3],
        mc_extent: [1.0; 3],
        local_extent: [1.0; 3],
        raw_max_extent: 1.0,
        world_origin: [0.0; 3],
        world_axis_x: [1.0, 0.0, 0.0],
        world_axis_y: [0.0, 1.0, 0.0],
        world_axis_z: [0.0, 0.0, 1.0],
        res_level_bias_x: 0,
        res_level_bias_y: 0,
        size_in_pages_x: 1,
        size_in_pages_y: 1,
        page_table_offset: 0,
        is_visible: true,
        desired_locked_res_level_on_last_alloc: 5,
        allocated_res_level: 5,
        hires_res_level: 7,
        hires_size_in_pages_x: 1,
        hires_size_in_pages_y: 1,
        hires_page_table_offset: 1,
        card_viewer_dist: 5.0,
        pages: vec![ResidentPage {
            rect: locked_rect,
            card_uv_rect: [0.0, 0.0, 1.0, 1.0],
            local_page_x: 0,
            local_page_y: 0,
            res_level_x: 5,
            res_level_y: 5,
            needs_capture: false,
            has_valid_capture: true,
            pending_capture_rect: None,
            pending_is_recapture: false,
            pending_resample_sources: Vec::new(),
            last_used_frame: 356,
            gpu_page_index: 0,
            state_slot: locked_slot,
        }],
        hires_pages: vec![ResidentPage {
            rect: hires_rect,
            card_uv_rect: [0.0, 0.0, 1.0, 1.0],
            local_page_x: 0,
            local_page_y: 0,
            res_level_x: 7,
            res_level_y: 7,
            needs_capture: false,
            has_valid_capture: true,
            pending_capture_rect: None,
            pending_is_recapture: false,
            pending_resample_sources: Vec::new(),
            last_used_frame: 100,
            gpu_page_index: 1,
            state_slot: hires_slot,
        }],
    };
    sc.resident_by_object.insert(
        single_owner(9),
        ResidentMeshCards {
            scene_epoch: 0,
            submesh_range: (0, 0),
            scene_row: 0,
            mesh_id: 1,
            mesh_version: 1,
            skin_slot: 0,
            material_id: 1,
            material_struct_sig: 1,
            material_param_sig: 1,
            world_matrix: [0.0; 16],
            world_origin: [0.0; 3],
            basis: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
            mostly_two_sided: false,
            is_emissive_light_source: false,
            is_far_field: false,
            neg_det: false,
            lighting_channels: 0xFFFF_FFFF,
            cards: vec![card],
            card_lookup: [1, 0, 0, 0, 0, 0],
            last_seen_frame: 100,
            viewer_dist: 5.0,
            used_tight_bounds: true,
            used_card_template: false,
            gpu_mesh_cards_index: 0,
        },
    );
    sc.unlocked_hires_heap
        .push(Reverse((100, single_owner(9), 0, hires_slot)));

    // Frame 355 (delta = 255 < 256): protected!
    sc.frame_counter = 355;
    assert!(!sc.evict_oldest_stale_hires_page(SC_HIRES_EVICT_MAX_FRAMES_SINCE_LAST_USED));
    // Frame 356 (delta = 256 >= 256): hi-res page evicted cleanly while locked low-res stays resident!
    sc.frame_counter = 356;
    assert!(sc.evict_oldest_stale_hires_page(SC_HIRES_EVICT_MAX_FRAMES_SINCE_LAST_USED));
    let c0 = &sc.resident_by_object[&single_owner(9)].cards[0];
    assert!(c0.hires_pages.is_empty());
    assert_eq!(c0.hires_page_table_offset, u32::MAX);
    assert_eq!(
        c0.pages.len(),
        1,
        "locked low-res fallback must stay resident (zero black holes)"
    );
    assert_eq!(c0.allocated_res_level, 5);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn ue59_feedback_readback_ring_upgrades_card_without_stalling() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::<NativeMesh>::new();
    let mut scene = RetainedRenderScene::new();
    scene.object_ids.push(1);
    scene.mesh_ids.push(1);
    scene.material_ids.push(1);
    scene.layer_masks.push(1);
    scene.obj_flags.push(OBJ_FLAG_VISIBLE);
    scene.skin_slots.push(0);
    scene.submesh_start.push(0);
    scene.submesh_count.push(0);
    scene.draw_params.push([0.0; 8]);
    scene.local_aabb_min.push([-1.0, -1.0, -1.0]);
    scene.local_aabb_max.push([1.0, 1.0, 1.0]);
    scene.transforms.push([
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 25.0, 1.0,
    ]);
    // UE `SurfaceCacheResolution` scaling caps a 1024 atlas to 128x128 (`res_level = 7`);
    // this test verifies low-res -> `initial_res + 2` (<= 7) upgrade and culling.
    let req = SurfaceCachePrepareRequest {
        atlas_size: 1024,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 0.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 300,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    // Frame 1: allocate locked low-res pages for distant object at z=25m.
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    let initial_res = exec.surface_cache.resident_by_object[&single_owner(1)].cards[0]
        .allocated_res_level;
    assert!(initial_res >= SC_MIN_RES_LEVEL && initial_res < 7);

    // Simulate compacted feedback for card 0 with 64 hits (above the threshold).
    let submit_feedback = |exec: &mut crate::executor::WgpuKernelExecutor, level: u32| {
        let bytes = pack_u32x4([1, 64, level << 24, 64 << 16]);
        exec.queue.write_buffer(
            exec.surface_cache.feedback_compacted_buffer().unwrap(),
            0,
            &bytes,
        );
        let mut enc = exec.device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test.sc.fb_copy"),
        });
        exec.surface_cache.encode_feedback_readback(&mut enc);
        exec.queue.submit([enc.finish()]);
        exec.surface_cache.after_feedback_submit();
        exec.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    };
    let desired_res = initial_res + 2;
    submit_feedback(&mut exec, desired_res);

    // Frame 2: consumes async readback and upgrades card 0 to unlocked hi-res!
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    let st = exec.surface_cache.stats();
    assert_eq!(st.feedback_requests_received, 1);
    assert_eq!(st.feedback_hires_upgrades, 1);
    let card0 = &exec.surface_cache.resident_by_object[&single_owner(1)].cards[0];
    assert_eq!(
        card0.allocated_res_level, initial_res,
        "locked low-res mip stays resident"
    );
    assert_eq!(card0.hires_res_level, desired_res);
    assert_eq!(card0.hires_pages.len(), 1);
    assert_ne!(card0.hires_page_table_offset, u32::MAX);

    // Frame 3: a second upgrade was requested before the camera moved. The object
    // remains in the scene, but its cards are now below the resolution threshold.
    submit_feedback(&mut exec, desired_res + 1);
    let distant = SurfaceCachePrepareRequest {
        camera_pos: [0.0, 0.0, -75.0],
        ..req
    };
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &distant,
        1,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    let st = exec.surface_cache.stats();
    assert_eq!(st.culled_cards, 6);
    assert_eq!(st.pages_count, 0);
    assert_eq!(st.captured_this_frame, 0);
    assert_eq!(st.feedback_requests_received, 0);
    assert_eq!(st.feedback_hires_upgrades, 0);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn dynamic_material_in_place_recapture_preserves_mapping_and_rt_only_flag_participates() {
    use forgeax_render_kernel_core::scene::{OBJ_FLAG_RT_ONLY, OBJ_FLAG_SKIP_RT};
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::<NativeMesh>::new();
    let mut scene = RetainedRenderScene::new();
    // Object 1: visible raster + RT, material 10.
    // Object 2: RT-only proxy (P0-1 LOD decoupling: !VISIBLE | RT_ONLY), material 11.
    // Object 3: raster-only LOD slot (VISIBLE | SKIP_RT), must NOT get Surface Cache cards.
    // Object 4: hidden (flags=0), must NOT get Surface Cache cards.
    for (oid, mid, mat_id, flags, z) in [
        (1u32, 1u32, 10u32, OBJ_FLAG_VISIBLE, 4.0f32),
        (2u32, 2u32, 11u32, OBJ_FLAG_RT_ONLY, 6.0f32),
        (3u32, 3u32, 12u32, OBJ_FLAG_VISIBLE | OBJ_FLAG_SKIP_RT, 7.0f32),
        (4u32, 4u32, 13u32, 0u32, 8.0f32),
    ] {
        scene.object_ids.push(oid);
        scene.mesh_ids.push(mid);
        scene.material_ids.push(mat_id);
        scene.layer_masks.push(1);
        scene.obj_flags.push(flags);
        scene.skin_slots.push(0);
        scene.submesh_start.push(0);
        scene.submesh_count.push(0);
        scene.draw_params.push([0.0; 8]);
        scene.local_aabb_min.push([-1.0, -1.0, -1.0]);
        scene.local_aabb_max.push([1.0, 1.0, 1.0]);
        scene.transforms.push([
            1.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            0.0, 0.0, z, 1.0,
        ]);
    }
    let req = SurfaceCachePrepareRequest {
        atlas_size: 1024,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 0.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 300,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };

    // Frame 1: initial capture for obj 1 and RT-only obj 2 (SKIP_RT obj 3 & hidden obj 4 excluded).
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    assert!(exec.surface_cache.resident_by_object.contains_key(&single_owner(1)));
    assert!(
        exec.surface_cache.resident_by_object.contains_key(&single_owner(2)),
        "P0-1: OBJ_FLAG_RT_ONLY object must retain Surface Cache cards"
    );
    assert!(
        !exec.surface_cache.resident_by_object.contains_key(&single_owner(3)),
        "P0-1: OBJ_FLAG_SKIP_RT raster LOD slot must not allocate Surface Cache cards"
    );
    assert!(!exec.surface_cache.resident_by_object.contains_key(&single_owner(4)));
    let gen_after_init = exec.surface_cache.mapping_generation();
    let pto_before = exec.surface_cache.resident_by_object[&single_owner(1)].cards[0]
        .page_table_offset;

    // Drain initial jobs and confirm idle frame has 0 capture jobs.
    exec.surface_cache.clear_pending_captures();
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    assert!(exec.surface_cache.pending_captures().is_empty());

    // P0-2 Part A: mark material 10 dirty -> schedules in-place recapture WITHOUT changing
    // mapping_generation or evicting/reallocating physical atlas pages!
    exec.surface_cache.mark_material_dirty(10);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    assert!(
        !exec.surface_cache.pending_captures().is_empty(),
        "dirty material must schedule in-place recapture jobs"
    );
    assert!(
        exec.surface_cache
            .pending_captures()
            .iter()
            .all(|j| j.scene_row == 0 && j.material_id == 10 && j.is_recapture),
        "recapture jobs must target only dirty material's owner with is_recapture=true"
    );
    assert_eq!(
        exec.surface_cache.mapping_generation(),
        gen_after_init,
        "in-place recapture must NOT invalidate mapping_generation"
    );
    assert_eq!(
        exec.surface_cache.resident_by_object[&single_owner(1)].cards[0].page_table_offset,
        pto_before,
        "in-place recapture must preserve existing physical atlas pages"
    );
}

#[test]
fn p0a_far_field_uses_constant_texel_density_across_entire_400m_range() {
    let (_, lvl_close) = evaluate_far_field_card_visibility_and_res_level(20.0, 5.0, 4096);
    let (_, lvl_mid) = evaluate_far_field_card_visibility_and_res_level(20.0, 150.0, 4096);
    let (vis_far, lvl_far) = evaluate_far_field_card_visibility_and_res_level(20.0, 399.0, 4096);
    let (vis_beyond, _) = evaluate_far_field_card_visibility_and_res_level(20.0, 401.0, 4096);
    assert!(vis_far);
    assert!(!vis_beyond);
    assert_eq!(lvl_close, lvl_mid);
    assert_eq!(lvl_mid, lvl_far);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn p0a_exposure_epoch_change_recaches_cards_and_clears_atlases() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::<NativeMesh>::new();
    let mut scene = RetainedRenderScene::new();
    scene.object_ids.push(1);
    scene.mesh_ids.push(1);
    scene.material_ids.push(1);
    scene.layer_masks.push(1);
    scene.obj_flags.push(OBJ_FLAG_VISIBLE);
    scene.skin_slots.push(0);
    scene.submesh_start.push(0);
    scene.submesh_count.push(0);
    scene.draw_params.push([0.0; 8]);
    scene.local_aabb_min.push([-1.0, -1.0, -1.0]);
    scene.local_aabb_max.push([1.0, 1.0, 1.0]);
    scene.transforms.push([
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 5.0, 1.0,
    ]);
    let mut req = SurfaceCachePrepareRequest {
        atlas_size: 512,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 0.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 300,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    let caps = SurfaceCacheFormatCaps::uncompressed(true);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        caps,
        &mut exec.frame_batch,
    );
    assert_eq!(exec.surface_cache.stats().exposure_epoch_recaches, 0);
    exec.surface_cache.clear_pending_captures();

    // Small noise (< 1e-3) stays in same epoch.
    req.cached_pre_exposure = 1.0004;
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        caps,
        &mut exec.frame_batch,
    );
    assert_eq!(exec.surface_cache.stats().exposure_epoch_recaches, 0);
    assert!(exec.surface_cache.pending_captures().is_empty());

    // Exposure epoch jump triggers full Surface Cache recache (`LumenScene.cpp:1586-1595`).
    req.cached_pre_exposure = 4.0;
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        caps,
        &mut exec.frame_batch,
    );
    assert_eq!(exec.surface_cache.stats().exposure_epoch_recaches, 1);
    assert!(!exec.surface_cache.pending_captures().is_empty());
    assert!(exec
        .surface_cache
        .pending_captures()
        .iter()
        .all(|c| (c.cached_pre_exposure - 4.0).abs() < 1e-4));
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn p0b_dual_mip_sparse_hires_preserves_local_page_xy_and_resample_sources() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::<NativeMesh>::new();
    let mut scene = RetainedRenderScene::new();
    scene.object_ids.push(1);
    scene.mesh_ids.push(1);
    scene.material_ids.push(1);
    scene.layer_masks.push(1);
    scene.obj_flags.push(OBJ_FLAG_VISIBLE);
    scene.skin_slots.push(0);
    scene.submesh_start.push(0);
    scene.submesh_count.push(0);
    scene.draw_params.push([0.0; 8]);
    scene.local_aabb_min.push([-1.0, -1.0, -1.0]);
    scene.local_aabb_max.push([1.0, 1.0, 1.0]);
    scene.transforms.push([
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 25.0, 1.0,
    ]);
    // UE `SurfaceCacheResolution` scaling caps a 1024 atlas to 128x128 (`res_level = 7`);
    // use a 2048 atlas (`res_scale = 0.5`, max card res 256 = `res_level = 8`) to test 2x2 sparse quadrants.
    let req = SurfaceCachePrepareRequest {
        atlas_size: 2048,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 0.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 300,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    let caps = SurfaceCacheFormatCaps::uncompressed(true);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        caps,
        &mut exec.frame_batch,
    );
    exec.surface_cache.clear_pending_captures();

    // Request ONLY quadrant (1, 1) of a 2x2 (res_level = 8 -> 256x256) hi-res mip!
    let packed_a = 8u32 << 24; // card_idx = 0, desired_res = 8
    let packed_b = 1u32 | (1u32 << 8) | (64u32 << 16); // local_px=1, local_py=1, hits=64
    let bytes = pack_u32x4([1, 64, packed_a, packed_b]);
    exec.queue.write_buffer(
        exec.surface_cache.feedback_compacted_buffer().unwrap(),
        0,
        &bytes,
    );
    let mut enc = exec.device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("test.sc.sparse_fb"),
    });
    exec.surface_cache.encode_feedback_readback(&mut enc);
    exec.queue.submit([enc.finish()]);
    exec.surface_cache.after_feedback_submit();
    exec.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();

    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        caps,
        &mut exec.frame_batch,
    );
    let card0 = &exec.surface_cache.resident_by_object[&single_owner(1)].cards[0];
    assert_eq!(card0.pages.len(), 1, "locked low-res mip remains 100% resident");
    assert_eq!(card0.hires_pages.len(), 1, "ONLY the requested sparse quadrant is allocated");
    assert_eq!(card0.hires_pages[0].local_page_x, 1);
    assert_eq!(card0.hires_pages[0].local_page_y, 1);
    assert_eq!(card0.hires_size_in_pages_x, 2);
    assert_eq!(card0.hires_size_in_pages_y, 2);
    assert_ne!(card0.hires_page_table_offset, u32::MAX);
    // Pending capture for the sparse hi-res page must attach locked low-res resample sources!
    assert_eq!(exec.surface_cache.pending_captures().len(), 1);
    assert_eq!(exec.surface_cache.pending_captures()[0].resample_sources.len(), 1);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn p0b_bc_compression_and_rg11b10_vram_footprint_and_gpu_validation() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let caps = exec.surface_cache_format_caps();
    let meshes = SlotVec::<NativeMesh>::new();
    let mut scene = RetainedRenderScene::new();
    scene.object_ids.push(1);
    scene.mesh_ids.push(1);
    scene.material_ids.push(1);
    scene.layer_masks.push(1);
    scene.obj_flags.push(OBJ_FLAG_VISIBLE);
    scene.skin_slots.push(0);
    scene.submesh_start.push(0);
    scene.submesh_count.push(0);
    scene.draw_params.push([0.0; 8]);
    scene.local_aabb_min.push([-1.0, -1.0, -1.0]);
    scene.local_aabb_max.push([1.0, 1.0, 1.0]);
    scene.transforms.push([
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 5.0, 1.0,
    ]);
    let req = SurfaceCachePrepareRequest {
        atlas_size: 512,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 0.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 300,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };

    let scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        caps,
        &mut exec.frame_batch,
    );
    let mut enc = exec
        .device
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test.sc.bc_and_resample"),
        });
    let mut deferred = Vec::new();
    exec.encode_surface_cache_captures(&mut enc, &mut deferred);
    exec.queue.submit([enc.finish()]);
    exec.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();

    // Frame 2: trigger a resolution reallocation so `ResampleLightingHistory` executes on GPU too!
    let req_closer = SurfaceCachePrepareRequest {
        camera_pos: [0.0, 0.0, 3.0],
        ..req
    };
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req_closer,
        1,
        caps,
        &mut exec.frame_batch,
    );
    let mut enc2 = exec
        .device
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test.sc.bc_and_resample_realloc"),
        });
    exec.encode_surface_cache_captures(&mut enc2, &mut deferred);
    exec.queue.submit([enc2.finish()]);
    exec.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();

    let err = pollster::block_on(scope.pop());
    assert!(err.is_none(), "GPU validation error: {err:?}");

    // Verify exact VRAM math: 512x512 = 1/64 of 4096x4096.
    // At 4096^2 with BC + RG11B10: 16+16+16+32 + 3*64 = 272 MiB -> at 512^2 = 272 / 64 = 4.25 MiB.
    let stats = exec.surface_cache.stats();
    if caps.bc_compression && caps.rg11b10_storage {
        assert_eq!(stats.estimated_atlas_vram_bytes * 64, 272 * 1024 * 1024);
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn ue59_locked_mip_realloc_preserves_state_slot_and_sets_resampled_flag() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let caps = exec.surface_cache_format_caps();
    let meshes = SlotVec::<NativeMesh>::new();
    let scene = build_test_scene_range(1..2, 0.0);

    // Frame 1 (far): initial locked mip allocation must NOT set SC_PAGE_FLAG_RESAMPLED.
    let req_far = SurfaceCachePrepareRequest {
        atlas_size: 512,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 9.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 300,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req_far,
        1,
        caps,
        &mut exec.frame_batch,
    );
    let mut enc1 = exec
        .device
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test.sc.resample_flag_f1"),
        });
    let mut deferred = Vec::new();
    exec.encode_surface_cache_captures(&mut enc1, &mut deferred);
    exec.queue.submit([enc1.finish()]);
    exec.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();

    let card0_far = &exec.surface_cache.resident_by_object[&single_owner(1)].cards[0];
    assert_eq!(card0_far.pages.len(), 1);
    let initial_slot = card0_far.pages[0].state_slot;
    let initial_res_x = card0_far.pages[0].rect.w;
    assert_ne!(initial_slot, u32::MAX);
    // Initial capture record (64 bytes per page; word 14 = page_flags):
    let f1_flags = u32::from_le_bytes(
        exec.surface_cache.scratch_card_pages_bytes[56..60]
            .try_into()
            .unwrap(),
    );
    assert_ne!(f1_flags & SC_PAGE_FLAG_JUST_CAPTURED, 0);
    assert_eq!(
        f1_flags & SC_PAGE_FLAG_RESAMPLED,
        0,
        "brand-new initial capture must NOT set SC_PAGE_FLAG_RESAMPLED",
    );

    // Frame 2 (near): upgrade locked mip resolution -> must reuse old state_slot & set SC_PAGE_FLAG_RESAMPLED.
    let req_near = SurfaceCachePrepareRequest {
        camera_pos: [0.0, 0.0, 1.5],
        ..req_far
    };
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req_near,
        1,
        caps,
        &mut exec.frame_batch,
    );
    let card0_near = &exec.surface_cache.resident_by_object[&single_owner(1)].cards[0];
    assert!(
        card0_near.pages[0].rect.w > initial_res_x,
        "expected locked mip resolution upgrade from {initial_res_x} -> {}",
        card0_near.pages[0].rect.w,
    );
    assert_eq!(
        card0_near.pages[0].state_slot, initial_slot,
        "locked mip reallocation must preserve state_slot to retain GPU radiosity temporal history",
    );
    let f2_flags = u32::from_le_bytes(
        exec.surface_cache.scratch_card_pages_bytes[56..60]
            .try_into()
            .unwrap(),
    );
    assert_ne!(f2_flags & SC_PAGE_FLAG_JUST_CAPTURED, 0);
    assert_ne!(
        f2_flags & SC_PAGE_FLAG_RESAMPLED,
        0,
        "resampled mip reallocation must set SC_PAGE_FLAG_RESAMPLED so build-update-list preserves history",
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn skeletal_mesh_cards_generate_six_bounds_cards_when_enabled_and_skip_when_disabled() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::<NativeMesh>::new();
    let mut scene = build_test_scene_range(1..2, 0.0);
    scene.skin_slots[0] = 1; // Skeletal mesh using skin slot 1
    let req = SurfaceCachePrepareRequest {
        atlas_size: 1024,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 5.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 64,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    let caps = SurfaceCacheFormatCaps::uncompressed(true);

    // 1. Default (`skeletal_mesh_cards = true`): emits 6 SetCardsFromBounds cards with mostly_two_sided.
    assert!(exec.surface_cache.should_generate_skeletal_mesh_cards());
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        caps,
        &mut exec.frame_batch,
    );
    let rmc = exec
        .surface_cache
        .resident_by_object
        .get(&single_owner(1))
        .expect("skeletal mesh must generate resident MeshCards when enabled");
    assert_eq!(rmc.cards.len(), 6, "skeletal mesh must emit 6 bounds cards");
    assert!(
        rmc.mostly_two_sided,
        "UE SkeletalMeshSceneProxy marks skeletal mesh cards mostly_two_sided = true"
    );
    assert_eq!(rmc.skin_slot, 1);
    assert_eq!(exec.surface_cache.pending_captures().len(), 6);
    assert!(exec
        .surface_cache
        .pending_captures()
        .iter()
        .all(|c| c.skin_slot == 1));
    exec.surface_cache.clear_pending_captures();

    // Advancing skin_joints generation marks skeletal mesh pages dirty for in-place recapture.
    exec.surface_cache.notify_skin_joints_generation(1);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        caps,
        &mut exec.frame_batch,
    );
    assert_eq!(exec.surface_cache.pending_captures().len(), 6);
    assert!(exec
        .surface_cache
        .pending_captures()
        .iter()
        .all(|c| c.is_recapture && c.skin_slot == 1));
    exec.surface_cache.clear_pending_captures();

    // 2. Disable `skeletal_mesh_cards = false`: skips skeletal mesh and retires its cards.
    exec.surface_cache.set_scalability_config(SurfaceCacheScalabilityConfig {
        skeletal_mesh_cards: false,
        ..SurfaceCacheScalabilityConfig::default()
    });
    assert!(!exec.surface_cache.should_generate_skeletal_mesh_cards());
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        caps,
        &mut exec.frame_batch,
    );
    assert!(
        !exec
            .surface_cache
            .resident_by_object
            .contains_key(&single_owner(1)),
        "skeletal mesh must be skipped when skeletal_mesh_cards = false"
    );
}

#[test]
fn card_build_hollow_box_sealed_interior_cavity_discards_trapped_surfels() {
    use crate::surface_cache_card_build::{
        build_mesh_card_templates, compute_adaptive_voxel_grid, CardBuildScratch,
        SC_MAX_VOXEL_GRID_DIM,
    };

    let append_box = |verts: &mut Vec<[f32; 3]>,
                      indices: &mut Vec<u32>,
                      hx: f32,
                      hy: f32,
                      hz: f32,
                      flip_winding: bool| {
        let faces: [[[f32; 3]; 4]; 6] = [
            [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]],
            [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]],
            [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]],
            [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]],
            [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]],
            [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]],
        ];
        for quad in faces {
            let base = verts.len() as u32;
            verts.extend_from_slice(&quad);
            if flip_winding {
                indices.extend_from_slice(&[base, base + 2, base + 1, base, base + 3, base + 2]);
            } else {
                indices.extend_from_slice(&[base, base + 1, base + 2, base, base + 2, base + 3]);
            }
        }
    };
    let to_bytes = |verts: &[[f32; 3]]| -> Vec<u8> {
        let mut out = Vec::with_capacity(verts.len() * 12);
        for v in verts {
            for c in v {
                out.extend_from_slice(&c.to_le_bytes());
            }
        }
        out
    };

    // 1. Hollow box with sealed trapped interior core: outer shell [-2, 2]^3 (outward normals)
    //    completely encloses inner box [-1, 1]^3 (outward normals). Every hemisphere ray from
    //    the inner box hits back-faces of the outer shell -> trapped surfels MUST be discarded!
    let mut verts = Vec::new();
    let mut indices = Vec::new();
    append_box(&mut verts, &mut indices, 2.0, 2.0, 2.0, false);
    append_box(&mut verts, &mut indices, 1.0, 1.0, 1.0, false);
    let vb = to_bytes(&verts);
    let mut scratch = CardBuildScratch::new();
    let tpls =
        build_mesh_card_templates(&mut scratch, &vb, verts.len() as u32, 0, 12, Some(&indices), &[]);
    assert_eq!(tpls.len(), 1);
    assert_eq!(
        tpls[0].cards.len(),
        6,
        "sealed interior cavity surfels must be culled by hemisphere visibility, leaving only 6 exterior cards"
    );
    assert!(tpls[0].cards.iter().all(|c| !c.is_split_layer));

    // 2. Inward-facing room [-2, 2]^3 (flipped normals facing interior air): rays hit opposing
    //    walls' FRONT faces (dot(ray_dir, hit_n) < 0 -> 0 back-face hits), so all 6 interior
    //    room walls MUST be retained!
    let mut room_verts = Vec::new();
    let mut room_indices = Vec::new();
    append_box(&mut room_verts, &mut room_indices, 2.0, 2.0, 2.0, true);
    let room_vb = to_bytes(&room_verts);
    let room_tpls = build_mesh_card_templates(
        &mut scratch,
        &room_vb,
        room_verts.len() as u32,
        0,
        12,
        Some(&room_indices),
        &[],
    );
    assert_eq!(
        room_tpls[0].cards.len(),
        6,
        "inward-facing room walls hit front faces and must retain all 6 cards"
    );

    // 3. Adaptive voxel resolution scales with mesh extent (~0.20m) and caps cleanly at 32x32x32.
    let (dims_med, vox_med) = compute_adaptive_voxel_grid([-2.0, -1.0, -2.0], [2.0, 1.0, 2.0]);
    assert_eq!(dims_med, [20, 10, 20]);
    assert!((vox_med - 0.20).abs() < 1e-4);

    let (dims_large, vox_large) =
        compute_adaptive_voxel_grid([-20.0, -5.0, -20.0], [20.0, 5.0, 20.0]);
    assert_eq!(dims_large[0], SC_MAX_VOXEL_GRID_DIM);
    assert_eq!(dims_large[2], SC_MAX_VOXEL_GRID_DIM);
    assert!(dims_large[1] <= SC_MAX_VOXEL_GRID_DIM && dims_large[1] >= 4);
    assert!((vox_large - 1.25).abs() < 1e-4);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn two_sided_foliage_uses_six_card_bounds_fallback_and_min_size_culls_slivers() {
    use crate::surface_cache_card_build::{
        build_mesh_card_templates, build_mesh_card_templates_with_options,
        card_min_surface_area_m2, card_passes_min_size_cull, CardBuildScratch,
    };
    use forgeax_render_kernel_core::scene::MaterialMeta;

    // Build a multi-layer colonnade / foliage cluster (4 separated boxes along Z) that emits 12
    // cards for single-sided opaque geometry, then verify two-sided foliage falls back to 6 bounds cards!
    let mut verts = Vec::<[f32; 3]>::new();
    let mut indices = Vec::<u32>::new();
    for i in 0..4 {
        let cz = -4.5 + i as f32 * 3.0;
        let (hx, hy, hz) = (0.4f32, 2.0f32, 0.4f32);
        let faces: [[[f32; 3]; 4]; 6] = [
            [[-hx, -hy, cz + hz], [hx, -hy, cz + hz], [hx, hy, cz + hz], [-hx, hy, cz + hz]],
            [[hx, -hy, cz - hz], [-hx, -hy, cz - hz], [-hx, hy, cz - hz], [hx, hy, cz - hz]],
            [[-hx, hy, cz + hz], [hx, hy, cz + hz], [hx, hy, cz - hz], [-hx, hy, cz - hz]],
            [[-hx, -hy, cz - hz], [hx, -hy, cz - hz], [hx, -hy, cz + hz], [-hx, -hy, cz + hz]],
            [[hx, -hy, cz + hz], [hx, -hy, cz - hz], [hx, hy, cz - hz], [hx, hy, cz + hz]],
            [[-hx, -hy, cz - hz], [-hx, -hy, cz + hz], [-hx, hy, cz + hz], [-hx, hy, cz - hz]],
        ];
        for quad in faces {
            let base = verts.len() as u32;
            verts.extend_from_slice(&quad);
            indices.extend_from_slice(&[base, base + 1, base + 2, base, base + 2, base + 3]);
        }
    }
    let mut vb = Vec::with_capacity(verts.len() * 12);
    for v in &verts {
        for c in v {
            vb.extend_from_slice(&c.to_le_bytes());
        }
    }
    let mut scratch = CardBuildScratch::new();
    let single_sided =
        build_mesh_card_templates(&mut scratch, &vb, verts.len() as u32, 0, 12, Some(&indices), &[]);
    assert_eq!(single_sided[0].cards.len(), 12);

    let foliage_tpl = build_mesh_card_templates_with_options(
        &mut scratch,
        &vb,
        verts.len() as u32,
        0,
        12,
        Some(&indices),
        &[],
        true,
    );
    assert_eq!(
        foliage_tpl[0].cards.len(),
        6,
        "bMostlyTwoSided foliage must emit 6 clean bounding-box cards instead of depth-peeling"
    );
    assert!(foliage_tpl[0].cards.iter().all(|c| !c.is_split_layer));

    // MeshCardsMinSize pure predicate checks (UE 5.9.0: 0.10m => 0.01 m^2, emissive 0.2x => 0.002 m^2).
    assert!((card_min_surface_area_m2(false) - 0.01).abs() < 1e-6);
    assert!((card_min_surface_area_m2(true) - 0.002).abs() < 1e-6);
    // 2.0m x 2.0m x 0.004m thin panel: ±Z (4.0 m^2) pass, ±X/±Y slivers (0.008 m^2 <= 0.01) culled!
    let panel_min = [-1.0, -1.0, -0.002];
    let panel_max = [1.0, 1.0, 0.002];
    assert!(card_passes_min_size_cull(panel_min, panel_max, 4, [1.0; 3], false));
    assert!(card_passes_min_size_cull(panel_min, panel_max, 5, [1.0; 3], false));
    assert!(!card_passes_min_size_cull(panel_min, panel_max, 0, [1.0; 3], false));
    assert!(!card_passes_min_size_cull(panel_min, panel_max, 2, [1.0; 3], false));
    // 6cm x 6cm cube (0.0036 m^2): culled non-emissive, KEPT when emissive (0.0036 > 0.002)!
    let small_min = [-0.03, -0.03, -0.03];
    let small_max = [0.03, 0.03, 0.03];
    assert!(!card_passes_min_size_cull(small_min, small_max, 5, [1.0; 3], false));
    assert!(card_passes_min_size_cull(small_min, small_max, 5, [1.0; 3], true));
    // 3cm x 3cm cube (0.0009 m^2 <= 0.002): culled even when emissive!
    assert!(!card_passes_min_size_cull([-0.015; 3], [0.015; 3], 5, [1.0; 3], true));

    // End-to-end SurfaceCacheState checks for foliage fallback + MeshCardsMinSize face culling.
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::<NativeMesh>::new();
    let mut scene = build_test_scene_range(1..4, 0.0);
    // Object 1: thin panel (2m x 2m x 4mm) -> keeps only 2 front/back cards, culls 4 slivers.
    scene.local_aabb_min[0] = panel_min;
    scene.local_aabb_max[0] = panel_max;
    // Object 2: 6cm non-emissive cube -> all 6 faces <= 0.01 m^2 -> culled completely.
    scene.local_aabb_min[1] = small_min;
    scene.local_aabb_max[1] = small_max;
    // Object 3: 6cm emissive cube (emissive > 0) -> 0.2x relaxation keeps 6 cards!
    scene.local_aabb_min[2] = small_min;
    scene.local_aabb_max[2] = small_max;
    let mut emissive_params = vec![0u8; 96];
    emissive_params[32..36].copy_from_slice(&5.0f32.to_le_bytes()); // emissive.r = 5.0
    let emissive_mat_id = scene
        .materials
        .insert(MaterialMeta {
            shader_program_id: 1,
            layout_family_id: 2,
            render_state_bits: RENDER_STATE_CULL_BACK,
            variant_flags: 0,
            queue: 1000,
            bind_group_generation: 1,
            param_bytes: emissive_params,
            dynamic_tex_refs: Vec::new(),
            param_dirty: false,
        })
        .expect("insert emissive material");
    scene.material_ids[2] = emissive_mat_id;

    // Object 4: Two-Sided Foliage material (`shading_model == 6`) on a mesh that carries a
    // 12-card multi-layer template -> MUST fall back to 6 clean bounds cards (`bMostlyTwoSided`).
    let mut foliage_params = vec![0u8; 96];
    foliage_params[92..96].copy_from_slice(&6.0f32.to_le_bytes()); // shading_model = 6 (TwoSidedFoliage)
    let foliage_mat_id = scene
        .materials
        .insert(MaterialMeta {
            shader_program_id: 1,
            layout_family_id: 2,
            render_state_bits: RENDER_STATE_CULL_BACK,
            variant_flags: 0,
            queue: 1000,
            bind_group_generation: 1,
            param_bytes: foliage_params,
            dynamic_tex_refs: Vec::new(),
            param_dirty: false,
        })
        .expect("insert foliage material");
    let obj4 = build_test_scene_range(4..5, 6.0);
    scene.object_ids.extend(obj4.object_ids);
    scene.mesh_ids.push(77);
    scene.submesh_start.push(0);
    scene.submesh_count.push(0);
    scene.material_ids.push(foliage_mat_id);
    scene.layer_masks.extend(obj4.layer_masks);
    scene.obj_flags.extend(obj4.obj_flags);
    scene.skin_slots.extend(obj4.skin_slots);
    scene.queues.extend(obj4.queues);
    scene.entity_orders.extend(obj4.entity_orders);
    scene.local_aabb_min.extend(obj4.local_aabb_min);
    scene.local_aabb_max.extend(obj4.local_aabb_max);
    scene.transforms.extend(obj4.transforms);
    scene.world_aabb_min.extend(obj4.world_aabb_min);
    scene.world_aabb_max.extend(obj4.world_aabb_max);
    scene.draw_params.extend(obj4.draw_params);

    let mut meshes = meshes;
    let dummy_vb = exec.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("test.foliage.vb"),
        size: 16,
        usage: wgpu::BufferUsages::VERTEX,
        mapped_at_creation: false,
    });
    meshes.insert(
        77,
        NativeMesh {
            vb: dummy_vb,
            ib: None,
            vertex_count: verts.len() as u32,
            vertex_pos_offset: 0,
            vertex_stride: 12,
            raw_vertex_stride: 12,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            version: 1,
            rt_indices: None,
            rt_triangles: None,
            submesh_local_bounds: None,
            submesh_card_templates: Some(single_sided),
            has_cooked_card_templates: false,
            is_dynamic_geometry: false,
            split_layout_id: 0,
            split_stream_ranges: Vec::new(),
        },
    );

    let req = SurfaceCachePrepareRequest {
        atlas_size: 1024,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 2.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 64,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    assert_eq!(
        exec.surface_cache.resident_by_object[&single_owner(1)].cards.len(),
        2,
        "thin 2m x 2m x 4mm panel must cull its 4 sub-10cm sliver edge cards and retain 2 face cards"
    );
    assert!(
        !exec
            .surface_cache
            .resident_by_object
            .contains_key(&single_owner(2)),
        "6cm non-emissive cube must be culled by MeshCardsMinSize"
    );
    assert_eq!(
        exec.surface_cache.resident_by_object[&single_owner(3)].cards.len(),
        6,
        "6cm emissive cube must retain all 6 cards under UE 0.2x emissive area relaxation"
    );
    let foliage_rmc = &exec.surface_cache.resident_by_object[&single_owner(4)];
    assert!(foliage_rmc.mostly_two_sided);
    assert_eq!(
        foliage_rmc.cards.len(),
        6,
        "TwoSidedFoliage material must fall back to 6 clean bounds cards instead of 12 depth-peeled cards"
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn p0_09_depth_atlas_uses_r16unorm_when_supported_and_falls_back_to_r16float() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::new();
    let scene = RetainedRenderScene::new();
    let req = SurfaceCachePrepareRequest {
        atlas_size: 256,
        default_card_shader_id: 1,
        camera_pos: [0.0; 3],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 64,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };

    // 1. Native device caps: R16Unorm when TEXTURE_FORMAT_16BIT_NORM is supported, R16Float otherwise.
    let device_caps = exec.surface_cache_format_caps();
    let scope_unorm = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        device_caps,
        &mut exec.frame_batch,
    );
    let expected_fmt = if device_caps.r16unorm_depth
        && exec
            .device
            .features()
            .contains(wgpu::Features::TEXTURE_FORMAT_16BIT_NORM)
    {
        wgpu::TextureFormat::R16Unorm
    } else {
        wgpu::TextureFormat::R16Float
    };
    assert_eq!(exec.surface_cache.depth_format(), Some(expected_fmt));

    // Readback texel (0, 0) via texture_2d<f32> compute shader to verify initial clear value == 1.0
    // (>= SC_DEPTH_INVALID = 0.9995) AND verify high-precision 16-bit UNORM depth quantization on
    // the back half of a card (0.876543 -> |err| < 2e-5 on R16Unorm vs ~5e-4 on R16Float).
    let read_depth = |device: &wgpu::Device, queue: &wgpu::Queue, view: &wgpu::TextureView| -> f32 {
        let wgsl = r#"
@group(0) @binding(0) var t_depth: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> out_val: array<f32, 1>;
@compute @workgroup_size(1, 1, 1)
fn main() {
  out_val[0] = textureLoad(t_depth, vec2<i32>(0, 0), 0).r;
}
"#;
        let sm = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("test.p0_09.read_depth"),
            source: wgpu::ShaderSource::Wgsl(wgsl.into()),
        });
        let pso = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("test.p0_09.read_depth.pso"),
            layout: None,
            module: &sm,
            entry_point: Some("main"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            cache: None,
        });
        let out_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test.p0_09.out"),
            size: 16,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        let staging = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test.p0_09.staging"),
            size: 16,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("test.p0_09.bg"),
            layout: &pso.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: out_buf.as_entire_binding(),
                },
            ],
        });
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        {
            let mut cp = enc.begin_compute_pass(&wgpu::ComputePassDescriptor::default());
            cp.set_pipeline(&pso);
            cp.set_bind_group(0, &bg, &[]);
            cp.dispatch_workgroups(1, 1, 1);
        }
        enc.copy_buffer_to_buffer(&out_buf, 0, &staging, 0, 16);
        queue.submit(std::iter::once(enc.finish()));
        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |r| {
            let _ = tx.send(r);
        });
        let _ = device.poll(wgpu::PollType::wait_indefinitely());
        rx.recv().unwrap().unwrap();
        let data = slice.get_mapped_range().unwrap();
        let val = f32::from_le_bytes([data[0], data[1], data[2], data[3]]);
        drop(data);
        staging.unmap();
        staging.destroy();
        out_buf.destroy();
        val
    };

    let initial_depth = read_depth(
        &exec.device,
        &exec.queue,
        exec.surface_cache.depth_view().expect("depth_view"),
    );
    assert!(
        initial_depth >= 0.9995,
        "initial cleared depth must be 1.0 (>= SC_DEPTH_INVALID 0.9995), got {initial_depth}"
    );

    if expected_fmt == wgpu::TextureFormat::R16Unorm {
        // Render-pass clear to a high-precision back-half depth value and verify 16-bit UNORM precision.
        let target_depth = 0.876_543_2f64;
        let mut enc = exec
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        {
            let _rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("test.p0_09.write_back_half"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: exec.surface_cache.depth_view().unwrap(),
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: target_depth,
                            g: 0.0,
                            b: 0.0,
                            a: 1.0,
                        }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }
        exec.queue.submit(std::iter::once(enc.finish()));
        let back_half = read_depth(
            &exec.device,
            &exec.queue,
            exec.surface_cache.depth_view().unwrap(),
        );
        let err = (f64::from(back_half) - target_depth).abs();
        assert!(
            err < 2e-5,
            "R16Unorm must preserve 16-bit uniform precision (~1.5e-5) on back half of card; got {back_half} (err={err})"
        );
    }
    exec.poll_device_sync();
    assert!(
        pollster::block_on(scope_unorm.pop()).is_none(),
        "R16Unorm Surface Cache depth atlas must produce zero wgpu validation errors"
    );

    // 2. Explicit fallback to R16Float (simulating WebGPU/browser without TEXTURE_FORMAT_16BIT_NORM).
    let fallback_caps = SurfaceCacheFormatCaps {
        r16unorm_depth: false,
        ..SurfaceCacheFormatCaps::uncompressed(true)
    };
    let scope_f16 = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    let reallocated = exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        fallback_caps,
        &mut exec.frame_batch,
    );
    exec.poll_device_sync();
    assert!(
        pollster::block_on(scope_f16.pop()).is_none(),
        "R16Float fallback must produce zero wgpu validation errors"
    );
    if expected_fmt == wgpu::TextureFormat::R16Unorm {
        assert!(reallocated, "changing depth format must reallocate atlases");
    }
    assert_eq!(
        exec.surface_cache.depth_format(),
        Some(wgpu::TextureFormat::R16Float)
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn p0_12_cooked_mesh_card_layout_bypasses_sync_readback_and_voxel_build() {
    use crate::types::{
        NativeMeshCardBounds, NativeMeshCardLayout, NativeMeshCardProjection, NativeMeshDesc,
        NativeMeshVertexStreamDesc, NativeVertexAttribute,
    };
    use forgeax_render_kernel_core::planner::{cmd_header, PHYS_PREPARE_SURFACE_CACHE};

    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };

    // Build a minimal 1-triangle VB (would yield only 2 faces in runtime voxel-DDA, NOT 8 cards!).
    let tri_verts: [f32; 9] = [-1.0, -1.0, 0.0, 1.0, -1.0, 0.0, 0.0, 1.0, 0.0];
    let vb_bytes: Vec<u8> = tri_verts.iter().flat_map(|f| f.to_le_bytes()).collect();

    // Cooked layout with 8 cards (6 outer + 2 interior split cards on +Z and -Z).
    let cooked_cards = vec![
        NativeMeshCardProjection {
            origin: [-1.0, -1.0, -1.0],
            u: [0.0, 0.0, 1.0],
            v: [0.0, 1.0, 0.0],
            n: [-1.0, 0.0, 0.0],
            width: 2.0,
            height: 2.0,
            depth: 2.0,
            is_split_layer: None,
        },
        NativeMeshCardProjection {
            origin: [1.0, -1.0, 1.0],
            u: [0.0, 0.0, -1.0],
            v: [0.0, 1.0, 0.0],
            n: [1.0, 0.0, 0.0],
            width: 2.0,
            height: 2.0,
            depth: 2.0,
            is_split_layer: None,
        },
        NativeMeshCardProjection {
            origin: [-1.0, -1.0, -1.0],
            u: [1.0, 0.0, 0.0],
            v: [0.0, 0.0, 1.0],
            n: [0.0, -1.0, 0.0],
            width: 2.0,
            height: 2.0,
            depth: 2.0,
            is_split_layer: None,
        },
        NativeMeshCardProjection {
            origin: [-1.0, 1.0, 1.0],
            u: [1.0, 0.0, 0.0],
            v: [0.0, 0.0, -1.0],
            n: [0.0, 1.0, 0.0],
            width: 2.0,
            height: 2.0,
            depth: 2.0,
            is_split_layer: None,
        },
        NativeMeshCardProjection {
            origin: [1.0, -1.0, -1.0],
            u: [-1.0, 0.0, 0.0],
            v: [0.0, 1.0, 0.0],
            n: [0.0, 0.0, -1.0],
            width: 2.0,
            height: 2.0,
            depth: 2.0,
            is_split_layer: None,
        },
        NativeMeshCardProjection {
            origin: [-1.0, -1.0, 1.0],
            u: [1.0, 0.0, 0.0],
            v: [0.0, 1.0, 0.0],
            n: [0.0, 0.0, 1.0],
            width: 2.0,
            height: 2.0,
            depth: 2.0,
            is_split_layer: None,
        },
        // Split interior +Z card covering Z in [-0.5, 0.25]
        NativeMeshCardProjection {
            origin: [-1.0, -1.0, 0.25],
            u: [1.0, 0.0, 0.0],
            v: [0.0, 1.0, 0.0],
            n: [0.0, 0.0, 1.0],
            width: 2.0,
            height: 2.0,
            depth: 0.75,
            is_split_layer: None,
        },
        // Split interior -Z card covering Z in [-0.25, 0.5]
        NativeMeshCardProjection {
            origin: [1.0, -1.0, -0.25],
            u: [-1.0, 0.0, 0.0],
            v: [0.0, 1.0, 0.0],
            n: [0.0, 0.0, -1.0],
            width: 2.0,
            height: 2.0,
            depth: 0.75,
            is_split_layer: None,
        },
    ];
    let cooked_mesh_id = 501u32;
    let cooked_desc = NativeMeshDesc {
        vertex_layout_id: 1,
        vertex_count: 3,
        index_count: 0,
        is_uint32_index: false,
        topology: 0,
        submeshes: Vec::new(),
        vertex_streams: Vec::new(),
        label: Some("test.cooked.mesh".to_owned()),
        card_layout: Some(NativeMeshCardLayout {
            bounds: NativeMeshCardBounds {
                min: [-1.0, -1.0, -1.0],
                max: [1.0, 1.0, 1.0],
            },
            cards: cooked_cards,
            mostly_two_sided: false,
        }),
    };
    exec.create_mesh(cooked_mesh_id, &cooked_desc, &vb_bytes, None);
    // Registering split vertex stream descriptors right after create_mesh must preserve cooked cards.
    exec.set_mesh_vertex_streams(
        cooked_mesh_id,
        vec![NativeMeshVertexStreamDesc {
            offset: 0,
            size: vb_bytes.len() as u64,
            array_stride: 12,
            attributes: vec![NativeVertexAttribute {
                format: "float32x3".to_owned(),
                offset: 0,
                shader_location: 0,
            }],
        }],
    );

    // Also register a cooked mostly_two_sided mesh (e.g. foliage).
    let foliage_mesh_id = 502u32;
    let foliage_desc = NativeMeshDesc {
        vertex_layout_id: 1,
        vertex_count: 3,
        index_count: 0,
        is_uint32_index: false,
        topology: 0,
        submeshes: Vec::new(),
        vertex_streams: Vec::new(),
        label: Some("test.cooked.foliage".to_owned()),
        card_layout: Some(NativeMeshCardLayout {
            bounds: NativeMeshCardBounds {
                min: [-1.5, -1.5, -1.5],
                max: [1.5, 1.5, 1.5],
            },
            cards: Vec::new(),
            mostly_two_sided: true,
        }),
    };
    exec.create_mesh(foliage_mesh_id, &foliage_desc, &vb_bytes, None);

    let mut scene = build_test_scene_range(1..3, 0.0);
    scene.mesh_ids[0] = cooked_mesh_id;
    scene.submesh_count[0] = 0;
    scene.mesh_ids[1] = foliage_mesh_id;
    scene.submesh_count[1] = 0;

    let sc_cmd = [
        cmd_header(PHYS_PREPARE_SURFACE_CACHE, 8),
        1024u32,
        1u32,
        0.0f32.to_bits(),
        0.0f32.to_bits(),
        4.0f32.to_bits(),
        1.0f32.to_bits(),
        64u32,
    ];
    exec.prepare_scene_acceleration(&scene, &sc_cmd, 1)
        .expect("prepare_scene_acceleration cooked");

    assert_eq!(
        exec.rt_sync_readbacks(),
        0,
        "cooked MeshCardLayout must NOT trigger synchronous GPU VB/IB readbacks"
    );
    assert_eq!(
        exec.runtime_card_template_builds(),
        0,
        "cooked MeshCardLayout must bypass runtime voxel-DDA card builder"
    );
    let rmc = &exec.surface_cache.resident_by_object[&single_owner(1)];
    assert!(rmc.used_card_template);
    assert!(!rmc.mostly_two_sided);
    assert_eq!(
        rmc.cards.len(),
        8,
        "cooked mesh must register all 8 cooked cards directly"
    );
    let count_dir = |d: u32| rmc.cards.iter().filter(|c| c.dir_index == d).count();
    assert_eq!(count_dir(4), 2, "expected 2 cooked -Z cards");
    assert_eq!(count_dir(5), 2, "expected 2 cooked +Z cards");

    let foliage_rmc = &exec.surface_cache.resident_by_object[&single_owner(2)];
    assert!(
        foliage_rmc.mostly_two_sided,
        "cooked mostlyTwoSided flag must propagate to ResidentMeshCards"
    );
    assert_eq!(
        foliage_rmc.cards.len(),
        6,
        "cooked mostlyTwoSided mesh must emit 6 clean bounding-box cards"
    );

    // Uncooked procedural mesh fallback: only runs when ray_query_supported() (VB has COPY_SRC).
    if exec.ray_query_supported() {
        let raw_mesh_id = 503u32;
        let raw_desc = NativeMeshDesc {
            vertex_layout_id: 1,
            vertex_count: 3,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
            vertex_streams: Vec::new(),
            label: Some("test.uncooked.tri".to_owned()),
            card_layout: None,
        };
        exec.create_mesh(raw_mesh_id, &raw_desc, &vb_bytes, None);
        let mut raw_scene = build_test_scene_range(3..4, 8.0);
        raw_scene.mesh_ids[0] = raw_mesh_id;
        raw_scene.submesh_count[0] = 0;
        exec.prepare_scene_acceleration(&raw_scene, &sc_cmd, 1)
            .expect("prepare_scene_acceleration uncooked fallback");
        assert_eq!(
            exec.runtime_card_template_builds(),
            1,
            "uncooked procedural mesh must still fall back to runtime voxel-DDA builder"
        );
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn p0_19_surface_cache_stats_reports_occupancy_and_oversubscription_flag() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::new();

    // 1. Ample atlas (1024x1024) with 1 object -> low occupancy, not oversubscribed.
    let small_scene = build_test_scene_range(1..2, 0.0);
    let ample_req = SurfaceCachePrepareRequest {
        atlas_size: 1024,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 6.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 64,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &small_scene,
        &ample_req,
        1,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    let ok_stats = exec.surface_cache.stats();
    assert!(ok_stats.total_texels > 0);
    assert!(ok_stats.atlas_occupancy > 0.0 && ok_stats.atlas_occupancy < 0.5);
    assert!(!ok_stats.oversubscribed);

    // 2. Tiny 128x128 atlas (1 full page = 16,384 texels) with 12 nearby large boxes ([-4, 4]^3)
    //    -> downgrades/evictions/OOM saturation must set `oversubscribed = true`.
    let mut crowded_scene = build_test_scene_range(1..13, 0.0);
    for i in 0..crowded_scene.object_ids.len() {
        crowded_scene.local_aabb_min[i] = [-4.0, -4.0, -4.0];
        crowded_scene.local_aabb_max[i] = [4.0, 4.0, 4.0];
    }
    let tiny_req = SurfaceCachePrepareRequest {
        atlas_size: 128,
        default_card_shader_id: 1,
        camera_pos: [6.0, 0.0, 2.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 128,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &crowded_scene,
        &tiny_req,
        1,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    let full_stats = exec.surface_cache.stats();
    assert!(
        full_stats.oversubscribed,
        "saturated 128x128 atlas must report oversubscribed=true (occ={}, downgraded={}, evicted={})",
        full_stats.atlas_occupancy,
        full_stats.downgraded_cards,
        full_stats.evicted_pages
    );

    // 3. Verify camelCase JSON serialization of SurfaceCacheStats & SkinnedRtStats.
    let sc_json = serde_json::to_value(&full_stats).expect("serialize SurfaceCacheStats");
    assert_eq!(sc_json["atlasSize"], 128);
    assert_eq!(sc_json["oversubscribed"], true);
    assert!(sc_json["atlasOccupancy"].is_number());
    assert!(sc_json["estimatedAtlasVramBytes"].is_number());

    let sk_json =
        serde_json::to_value(&crate::rt_skinning::SkinnedRtStats::default()).expect("serialize");
    assert_eq!(sk_json["activePoseCount"], 0);
    assert_eq!(sk_json["totalBlasRefits"], 0);
    assert_eq!(sk_json["totalDynamicPrimitivesSkipped"], 0);
}

#[test]
fn h8_parse_prepare_surface_cache_merges_carrier_and_real_commands() {
    use forgeax_render_kernel_core::planner::{cmd_header, PHYS_PREPARE_SURFACE_CACHE};

    let make_sc_cmd = |atlas: u32,
                       shader: u32,
                       cam: [f32; 3],
                       pre_exp: f32,
                       max_caps: u32,
                       pairs: &[(u32, u32)]|
     -> Vec<u32> {
        let word_len = (8 + pairs.len() * 2) as u16;
        let flags = (pairs.len() as u32 & 0xFFFF) | ((max_caps & 0xFFFF) << 16);
        let mut out = vec![
            cmd_header(PHYS_PREPARE_SURFACE_CACHE, word_len),
            atlas,
            shader,
            cam[0].to_bits(),
            cam[1].to_bits(),
            cam[2].to_bits(),
            pre_exp.to_bits(),
            flags,
        ];
        for &(k, v) in pairs {
            out.push(k);
            out.push(v);
        }
        out
    };

    // 1. Leading carrier-only (`atlas_size == 0`) with RT-cull reserved tag + WPO entry,
    //    followed by real SC command (`atlas_size == 2048`) with queue custom shader.
    let mut stream = make_sc_cmd(
        0,
        0,
        [1.0, 2.0, 3.0],
        1.0,
        0,
        &[
            (0xC000_0001, 250.0f32.to_bits()),
            (SC_CUSTOM_ENTRY_WPO_FLAG | 42, 700),
            (2500, 800),
        ],
    );
    stream.extend(make_sc_cmd(
        2048,
        99,
        [10.0, 20.0, 30.0],
        2.5,
        128,
        &[(2600, 801), (SC_CUSTOM_ENTRY_WPO_FLAG | 43, 701)],
    ));

    let req = parse_prepare_surface_cache_request(&stream).expect("merged request");
    assert_eq!(req.atlas_size, 2048);
    assert_eq!(req.default_card_shader_id, 99);
    assert_eq!(req.camera_pos, [10.0, 20.0, 30.0]);
    assert!((req.cached_pre_exposure - 2.5).abs() < 1e-6);
    assert_eq!(req.max_captures_per_frame, 128);
    assert_eq!(req.custom_shader_by_queue.get(&2500).copied(), Some(800));
    assert_eq!(req.custom_shader_by_queue.get(&2600).copied(), Some(801));
    assert_eq!(req.custom_wpo_shader_by_material.get(&42).copied(), Some(700));
    assert_eq!(req.custom_wpo_shader_by_material.get(&43).copied(), Some(701));
    assert!(!req.custom_wpo_shader_by_material.contains_key(&(0xC000_0001 & !SC_CUSTOM_ENTRY_WPO_FLAG)));

    // 2. Trailing carrier-only (`atlas_size == 0`) must NOT clobber the real SC header,
    //    and its custom/WPO mappings still merge in.
    stream.extend(make_sc_cmd(
        0,
        0,
        [0.0; 3],
        1.0,
        0,
        &[(SC_CUSTOM_ENTRY_WPO_FLAG | 44, 702)],
    ));
    let req2 = parse_prepare_surface_cache_request(&stream).expect("trailing carrier merged");
    assert_eq!(req2.atlas_size, 2048);
    assert_eq!(req2.default_card_shader_id, 99);
    assert_eq!(req2.custom_wpo_shader_by_material.get(&44).copied(), Some(702));

    // 3. Second real command (`atlas_size == 4096`) overrides header and colliding keys.
    stream.extend(make_sc_cmd(
        4096,
        101,
        [4.0, 5.0, 6.0],
        1.5,
        256,
        &[(2500, 809)],
    ));
    let req3 = parse_prepare_surface_cache_request(&stream).expect("last real wins");
    assert_eq!(req3.atlas_size, 4096);
    assert_eq!(req3.default_card_shader_id, 101);
    assert_eq!(req3.custom_shader_by_queue.get(&2500).copied(), Some(809));
    assert_eq!(req3.custom_shader_by_queue.get(&2600).copied(), Some(801));
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn h9_feedback_non_pow2_max_res_card_reduction_and_capture_cleanup() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::<NativeMesh>::new();
    let mut scene = build_test_scene_range(1..2, 0.0);
    scene.transforms[0][14] = 25.0; // z = 25m so initial locked mip is low-res
    scene.submesh_count[0] = 0;

    // Non-pow2 card_max_resolution = 300: trailing_zeros() would yield 2 -> 8x8 (broken!),
    // whereas floor(log2(300)) = 8 -> 256x256 allows res_level = 7 upgrades cleanly!
    exec.surface_cache
        .set_scalability_config(SurfaceCacheScalabilityConfig {
            card_max_resolution: 300,
            ..SurfaceCacheScalabilityConfig::default()
        });
    let req = SurfaceCachePrepareRequest {
        atlas_size: 4096,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 0.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 300,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    let caps = SurfaceCacheFormatCaps::uncompressed(true);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        caps,
        &mut exec.frame_batch,
    );
    exec.surface_cache.clear_pending_captures();

    // Emit TWO conflicting feedback entries for card 0 in the same frame:
    //   entry 0: desired_res = 6 with 120 hits
    //   entry 1: desired_res = 7 with 40 hits
    // Reduction must pick max desired_res = 7 once without thrashing!
    let mut words = [0u32; 6];
    words[0] = 2; // unique count
    words[1] = 160; // raw total hits
    words[2] = 6u32 << 24; // card 0, desired_res = 6
    words[3] = 120u32 << 16; // px=0, py=0, hits=120
    words[4] = 7u32 << 24; // card 0, desired_res = 7
    words[5] = 40u32 << 16; // px=0, py=0, hits=40
    let bytes: Vec<u8> = words.iter().flat_map(|w| w.to_le_bytes()).collect();
    exec.queue.write_buffer(
        exec.surface_cache.feedback_compacted_buffer().unwrap(),
        0,
        &bytes,
    );
    let mut enc = exec
        .device
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test.sc.h9_fb"),
        });
    exec.surface_cache.encode_feedback_readback(&mut enc);
    exec.queue.submit([enc.finish()]);
    exec.surface_cache.after_feedback_submit();
    exec.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();

    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        caps,
        &mut exec.frame_batch,
    );
    let st = exec.surface_cache.stats();
    assert_eq!(st.feedback_requests_received, 1);
    assert_eq!(st.feedback_hires_upgrades, 1);
    let card0 = &exec.surface_cache.resident_by_object[&single_owner(1)].cards[0];
    assert_eq!(
        card0.hires_res_level, 7,
        "non-pow2 card_max_resolution=300 must allow res_level=7 and reduce mixed 6/7 to max 7"
    );

    // Verify `free_card_hires_pages` frees `pending_capture_rect` from `capture_allocator`
    // and tuple allocation failure never leaks physical atlas pages.
    let mut sc = SurfaceCacheState::new();
    let cap_rect = sc.capture_allocator.alloc(64, 64).expect("cap rect");
    let phys_rect = sc.allocator.alloc(64, 64).expect("phys rect");
    let slot = sc.alloc_page_state_slot();
    let mut dummy_card = ResidentCard {
        dir_index: 0,
        packed_axes: 0,
        mc_origin: [0.0; 3],
        mc_extent: [1.0; 3],
        local_extent: [1.0; 3],
        raw_max_extent: 1.0,
        world_origin: [0.0; 3],
        world_axis_x: [1.0, 0.0, 0.0],
        world_axis_y: [0.0, 1.0, 0.0],
        world_axis_z: [0.0, 0.0, 1.0],
        res_level_bias_x: 0,
        res_level_bias_y: 0,
        size_in_pages_x: 0,
        size_in_pages_y: 0,
        page_table_offset: 0,
        is_visible: true,
        desired_locked_res_level_on_last_alloc: 4,
        allocated_res_level: 4,
        hires_res_level: 6,
        hires_size_in_pages_x: 1,
        hires_size_in_pages_y: 1,
        hires_page_table_offset: 0,
        card_viewer_dist: 5.0,
        pages: Vec::new(),
        hires_pages: vec![ResidentPage {
            rect: phys_rect,
            card_uv_rect: [0.0, 0.0, 1.0, 1.0],
            local_page_x: 0,
            local_page_y: 0,
            res_level_x: 6,
            res_level_y: 6,
            needs_capture: false,
            has_valid_capture: true,
            pending_capture_rect: Some(cap_rect),
            pending_is_recapture: false,
            pending_resample_sources: Vec::new(),
            last_used_frame: 1,
            gpu_page_index: 0,
            state_slot: slot,
        }],
    };
    assert!(sc.capture_allocator.occupied_texels() > 0);
    assert!(sc.allocator.occupied_texels() > 0);
    sc.free_card_hires_pages(&mut dummy_card);
    assert_eq!(
        sc.capture_allocator.occupied_texels(),
        0,
        "free_card_hires_pages must release pending_capture_rect from capture_allocator"
    );
    assert_eq!(sc.allocator.occupied_texels(), 0);

    // Verify `alloc_sparse_hires_page` and `alloc_locked_card_mip` leave zero leaked physical
    // pages when `capture_allocator` cannot satisfy a request.
    let mut cap_rects = Vec::new();
    while let Some(r) = sc.capture_allocator.alloc(128, 128) {
        cap_rects.push(r);
    }
    let owner = single_owner(99);
    sc.resident_by_object.insert(
        owner,
        ResidentMeshCards {
            scene_epoch: 1,
            submesh_range: (0, 0),
            scene_row: 0,
            mesh_id: 1,
            mesh_version: 1,
            skin_slot: 0,
            material_id: 1,
            material_struct_sig: 0,
            material_param_sig: 0,
            world_matrix: [
                1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
            ],
            world_origin: [0.0; 3],
            basis: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
            mostly_two_sided: false,
            is_emissive_light_source: false,
            is_far_field: false,
            neg_det: false,
            lighting_channels: 1,
            cards: vec![dummy_card],
            card_lookup: [0; 6],
            last_seen_frame: 1,
            viewer_dist: 5.0,
            used_tight_bounds: false,
            used_card_template: false,
            gpu_mesh_cards_index: 0,
        },
    );
    let mut evicted = 0u32;
    let mut downgraded = 0u32;
    let mut scheduled = 0u32;
    let mut oom = false;
    assert!(!sc.alloc_sparse_hires_page(owner, 0, 7, 0, 0, 2, &mut evicted));
    assert_eq!(sc.allocator.occupied_texels(), 0);
    sc.alloc_locked_card_mip(
        SurfaceCacheRequest {
            oid: owner,
            card_local_idx: 0,
            res_level: 8,
            local_page_xy: None,
            distance_bin: 0,
            req_distance_m: 1.0,
            is_recapture: false,
            is_hires_feedback: false,
        },
        2,
        &mut evicted,
        &mut downgraded,
        &mut scheduled,
        &mut oom,
    );
    assert_eq!(
        sc.allocator.occupied_texels(),
        0,
        "failed capture-atlas allocation must never leak physical atlas rects"
    );
    assert_eq!(scheduled, 0);
    for r in cap_rects {
        sc.capture_allocator.free(r);
    }
    assert_eq!(sc.capture_allocator.occupied_texels(), 0);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn h10_abort_pending_feedback_copies_resets_copied_slots_and_gates_non_sc_streams() {
    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };
    let meshes = SlotVec::<NativeMesh>::new();
    let scene = build_test_scene_range(1..2, 0.0);
    let req = SurfaceCachePrepareRequest {
        atlas_size: 512,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 5.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 64,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req,
        1,
        SurfaceCacheFormatCaps::uncompressed(true),
        &mut exec.frame_batch,
    );
    assert!(!exec.surface_cache.pending_captures().is_empty());

    // 1. Executing a non-SC stream (empty command buffer) MUST NOT consume a feedback ring slot.
    exec.begin_frame_batch();
    let _ = exec.execute_scoped_stream(&[], &[], None, None, None);
    let copied_after_non_sc = exec
        .surface_cache
        .feedback_readback_ring
        .iter()
        .filter(|s| matches!(s.state, FeedbackReadbackSlotState::Copied))
        .count();
    assert_eq!(
        copied_after_non_sc, 0,
        "non-SC command stream must not copy into feedback_readback_ring"
    );
    exec.abort_frame_batch();

    // 2. Simulate 6 consecutive aborted batches that encoded feedback readbacks (> 4 ring slots).
    //    `abort_frame_batch()` must call `abort_pending_feedback_copies()` so slots return to Free.
    for _ in 0..6 {
        exec.begin_frame_batch();
        let mut enc = exec
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("test.sc.h10_abort"),
            });
        exec.surface_cache.encode_feedback_readback(&mut enc);
        assert_eq!(
            exec.surface_cache
                .feedback_readback_ring
                .iter()
                .filter(|s| matches!(s.state, FeedbackReadbackSlotState::Copied))
                .count(),
            1
        );
        drop(enc);
        exec.abort_frame_batch();
        assert_eq!(
            exec.surface_cache
                .feedback_readback_ring
                .iter()
                .filter(|s| matches!(s.state, FeedbackReadbackSlotState::Copied))
                .count(),
            0,
            "abort_frame_batch must reset Copied feedback slots back to Free"
        );
        assert!(exec.surface_cache.pending_captures().is_empty());
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn m8_l1_residency_clamp_state_slot_matching_and_multi_submesh_guard() {
    // L1: non-pow2 card_max_resolution = 300 must clamp next_power_of_two() so res_level <= 8 (256).
    let cfg = SurfaceCacheScalabilityConfig {
        card_max_resolution: 300,
        ..SurfaceCacheScalabilityConfig::default()
    };
    let (vis, res_lvl) =
        evaluate_card_visibility_and_res_level_scaled(30.0, 1.0, 4096, false, cfg, false, 0);
    assert!(vis);
    assert_eq!(
        res_lvl, 8,
        "trunc_res.next_power_of_two() must be clamped to max_card_res=300 (res_level 8, not 9)"
    );

    let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
        return;
    };

    // M8a: same-grid locked mip reallocation must preserve state_slot without duplicating
    // `evictable_page_heap` entries.
    let meshes = SlotVec::<NativeMesh>::new();
    let scene = build_test_scene_range(1..2, 0.0);
    let req_far = SurfaceCachePrepareRequest {
        atlas_size: 512,
        default_card_shader_id: 1,
        camera_pos: [0.0, 0.0, 9.0],
        cached_pre_exposure: 1.0,
        max_captures_per_frame: 64,
        custom_shader_by_queue: HashMap::new(),
        custom_wpo_shader_by_material: HashMap::new(),
    };
    let caps = SurfaceCacheFormatCaps::uncompressed(true);
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req_far,
        1,
        caps,
        &mut exec.frame_batch,
    );
    let heap_len_after_f1 = exec.surface_cache.evictable_page_heap.len();
    let slot_f1 = exec.surface_cache.resident_by_object[&single_owner(1)].cards[0].pages[0].state_slot;

    let req_near = SurfaceCachePrepareRequest {
        camera_pos: [0.0, 0.0, 1.5],
        ..req_far
    };
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &meshes,
        &scene,
        &req_near,
        1,
        caps,
        &mut exec.frame_batch,
    );
    let slot_f2 = exec.surface_cache.resident_by_object[&single_owner(1)].cards[0].pages[0].state_slot;
    assert_eq!(slot_f2, slot_f1);
    assert_eq!(
        exec.surface_cache.evictable_page_heap.len(),
        heap_len_after_f1,
        "reused state_slot must not push duplicate entries into evictable_page_heap"
    );

    // M8b: multi-submesh mesh (`submeshes.len() == 2`) with a 1-element whole-mesh cooked template
    // must NOT assign the whole-mesh template to `sm_start == 0, sm_count == 1`.
    let mut multi_scene = build_test_scene_range(10..12, 0.0);
    multi_scene.mesh_ids[0] = 88;
    multi_scene.submesh_start[0] = 0;
    multi_scene.submesh_count[0] = 1;
    multi_scene.mesh_ids[1] = 88;
    multi_scene.submesh_start[1] = 1;
    multi_scene.submesh_count[1] = 1;
    let dummy_vb = exec.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("test.m8.multi_submesh.vb"),
        size: 16,
        usage: wgpu::BufferUsages::VERTEX,
        mapped_at_creation: false,
    });
    let whole_mesh_tpl = crate::surface_cache_card_build::MeshCardBuildTemplate {
        local_bounds: ([-5.0, -5.0, -5.0], [5.0, 5.0, 5.0]),
        cards: vec![crate::surface_cache_card_build::CardTemplateEntry {
            dir_index: 0,
            local_min: [-5.0; 3],
            local_max: [5.0; 3],
            is_split_layer: false,
        }],
        has_geometry: true,
        mostly_two_sided: false,
    };
    let mut multi_meshes = SlotVec::<NativeMesh>::new();
    multi_meshes.insert(
        88,
        NativeMesh {
            vb: dummy_vb,
            ib: None,
            vertex_count: 3,
            vertex_pos_offset: 0,
            vertex_stride: 12,
            raw_vertex_stride: 12,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            version: 1,
            rt_indices: None,
            rt_triangles: None,
            submesh_local_bounds: Some(vec![
                ([-2.0, -1.0, -1.0], [0.0, 1.0, 1.0]),
                ([0.0, -1.0, -1.0], [2.0, 1.0, 1.0]),
            ]),
            submesh_card_templates: Some(vec![whole_mesh_tpl]),
            has_cooked_card_templates: true,
            is_dynamic_geometry: false,
            split_layout_id: 0,
            split_stream_ranges: Vec::new(),
        },
    );
    exec.surface_cache.stage_from_scene(
        &exec.device,
        &exec.queue,
        &multi_meshes,
        &multi_scene,
        &req_near,
        1,
        caps,
        &mut exec.frame_batch,
    );
    let rmc0 = &exec.surface_cache.resident_by_object[&single_owner(10)];
    let rmc1 = &exec.surface_cache.resident_by_object[&single_owner(11)];
    assert!(
        !rmc0.used_card_template && !rmc1.used_card_template,
        "partial submesh draws on a multi-submesh mesh must not bind a 1-element whole-mesh template"
    );
    assert_eq!(rmc0.cards.len(), 6);
    assert_eq!(rmc1.cards.len(), 6);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn m6_skinned_card_shaders_use_monotonic_ids_and_clean_up_by_base() {
    let mut sc = SurfaceCacheState::new();
    sc.skinned_card_shaders.insert((10, 0), 0x00FE_0000);
    sc.skinned_card_shader_hashes.insert((10, 0), 111);
    sc.skinned_card_shaders.insert((20, 0), 0x00FE_0001);
    sc.skinned_card_shader_hashes.insert((20, 0), 222);
    sc.next_skinned_card_shader_seq = 2;

    let removed = sc.clear_skinned_card_shaders_for(10);
    assert_eq!(removed, vec![0x00FE_0000]);
    assert!(!sc.skinned_card_shaders.contains_key(&(10, 0)));
    assert!(!sc.skinned_card_shader_hashes.contains_key(&(10, 0)));
    assert_eq!(sc.skinned_card_shaders.get(&(20, 0)).copied(), Some(0x00FE_0001));
    assert_eq!(
        sc.next_skinned_card_shader_seq, 2,
        "monotonic sequence must not regress after clearing an entry"
    );

    let drained = sc.drain_skinned_card_shader_ids();
    assert_eq!(drained, vec![0x00FE_0001]);
    assert!(sc.skinned_card_shaders.is_empty());
    assert!(sc.skinned_card_shader_hashes.is_empty());
}
