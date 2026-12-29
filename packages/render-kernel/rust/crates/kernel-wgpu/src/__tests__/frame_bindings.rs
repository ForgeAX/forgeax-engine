use super::*;
use FrameBgOwner::PreviousObjects;

fn uniform() -> FrameBindingEntry {
    FrameBindingEntry {
        slot: 0,
        kind: BINDING_KIND_UNIFORM_SLICE,
        handle: 256,
        offset: 64,
    }
}

#[test]
fn warm_binding_set_does_not_request_a_layout() {
    let entries = [uniform()];
    let index = HashMap::from([(
        FrameBgKey {
            owner: PreviousObjects(11),
            group_slot: 2,
            entries: Cow::Owned(entries.to_vec()),
        },
        9,
    )]);
    for _ in 0..3 {
        let hit = FrameBgSlot::resolve(&index, PreviousObjects(11), 2, &entries, |_| {
            panic!("warm miss")
        });
        assert!(matches!(hit, Some(FrameBgSlot::Cached(9))));
    }
}

#[test]
fn owner_group_and_all_binding_fields_participate_in_lookup() {
    let entry = uniform();
    let other = FrameBindingEntry { slot: 1, ..entry };
    let mut index = HashMap::from([(
        FrameBgKey {
            owner: PreviousObjects(11),
            group_slot: 2,
            entries: Cow::Owned(vec![entry, other]),
        },
        9,
    )]);
    let mut misses = 0;
    let mut fail = |_: &FrameBgOwner<'_>| {
        misses += 1;
        None
    };
    let buffer = FrameBindingEntry {
        kind: BINDING_KIND_BUFFER,
        ..other
    };
    let moved = FrameBindingEntry {
        handle: 512,
        ..other
    };
    let resized = FrameBindingEntry {
        offset: 128,
        ..other
    };
    for (owner, group, entries) in [
        (12, 2, [entry, other]),
        (11 + 65536, 2, [entry, other]),
        (11, 1, [entry, other]),
        (11, 2, [other, entry]),
        (11, 2, [entry, FrameBindingEntry { slot: 2, ..other }]),
        (11, 2, [entry, buffer]),
        (11, 2, [entry, moved]),
        (11, 2, [entry, resized]),
    ] {
        assert!(
            FrameBgSlot::resolve(&index, PreviousObjects(owner), group, &entries, &mut fail)
                .is_none()
        );
    }
    index.clear();
    for _ in 0..2 {
        assert!(
            FrameBgSlot::resolve(&index, PreviousObjects(11), 2, &[entry, other], &mut fail)
                .is_none()
        );
    }
    assert_eq!(misses, 10);
}

fn fixture(
    entries: Vec<Vec<FrameBindingEntry>>,
) -> (Vec<usize>, HashMap<FrameBgKey<'static>, usize>) {
    let mut index = HashMap::new();
    for (i, entries) in entries.into_iter().enumerate() {
        let key = FrameBgKey {
            owner: PreviousObjects(i as u64),
            group_slot: 3,
            entries: Cow::Owned(entries),
        };
        index.insert(key, i);
    }
    ((0..index.len()).collect(), index)
}

enum FrameResource {
    Buffer(u32),
    Texture(u32),
}

fn evict_frame_resource(
    groups: &mut Vec<usize>,
    index: &mut HashMap<FrameBgKey<'static>, usize>,
    resource: FrameResource,
) {
    let mut retired = FrameBindingRetirements::default();
    match resource {
        FrameResource::Buffer(id) => retired.buffers.push(id),
        FrameResource::Texture(id) => retired.textures.push(id),
    }
    retired.flush(groups, index);
}

fn binding(kind: u32, handle: u32) -> FrameBindingEntry {
    FrameBindingEntry {
        slot: 1,
        kind,
        handle,
        offset: 0,
    }
}

#[test]
fn override_changes_preserve_other_mesh_vertices_and_the_same_mesh_indices() {
    let vb = binding(BINDING_KIND_MESH_VB, 42);
    let other = binding(BINDING_KIND_MESH_VB, 43);
    let ib = binding(BINDING_KIND_MESH_IB, 42);
    let (mut groups, mut index) = fixture(vec![
        vec![vb],
        vec![other],
        vec![ib],
        vec![uniform(), vb],
        vec![uniform(), other],
    ]);
    let mut retired = FrameBindingRetirements::default();
    retired.mesh_vertices.extend([77, 42, 42]);
    retired.flush(&mut groups, &mut index);
    assert_eq!(groups, [1, 2, 4]);
    assert_eq!(groups.len(), index.len());
    assert!(retired.mesh_vertices.is_empty());
    for (key, slot) in &index {
        assert!(key.owner == PreviousObjects(groups[*slot] as u64));
    }
}

#[test]
fn buffer_retirement_preserves_unrelated_bindings_and_compacts_every_owner() {
    let a = binding(BINDING_KIND_BUFFER, 256);
    let b = binding(BINDING_KIND_BUFFER, 257);
    let (mut groups, mut index) = fixture(vec![
        vec![a],
        vec![uniform()],
        vec![uniform(), a],
        vec![uniform(), b],
        vec![binding(BINDING_KIND_TEXTURE, 256)],
        vec![a],
    ]);
    evict_frame_resource(&mut groups, &mut index, FrameResource::Buffer(999));
    assert_eq!(groups, [0, 1, 2, 3, 4, 5]);
    evict_frame_resource(&mut groups, &mut index, FrameResource::Buffer(256));
    assert_eq!(groups, [1, 3, 4]);
    assert_eq!(groups.len(), index.len());
    for (key, slot) in &index {
        assert!(key.owner == PreviousObjects(groups[*slot] as u64));
    }
    // Replacing the GPU buffer under the same numeric handle must miss.
    assert!(
        FrameBgSlot::resolve(&index, PreviousObjects(2), 3, &[uniform(), a], |_| None).is_none()
    );
    let hit = FrameBgSlot::resolve(&index, PreviousObjects(3), 3, &[uniform(), b], |_| {
        panic!("lost survivor")
    });
    assert!(matches!(hit, Some(FrameBgSlot::Cached(1))));
    evict_frame_resource(&mut groups, &mut index, FrameResource::Buffer(257));
    assert_eq!(groups, [1, 4]);
    evict_frame_resource(&mut groups, &mut index, FrameResource::Texture(256));
    assert_eq!(groups, [1]);
    assert_eq!(index.len(), 1);
}

#[test]
fn texture_eviction_distinguishes_tagged_and_dynamic_handles_and_indirect_refs() {
    let tagged = super::super::TEMP_TEXTURE_TAG_BIT | 9;
    let mat = binding(BINDING_KIND_MATERIAL_SLOT, 7);
    let (mut groups, mut index) = fixture(vec![
        vec![binding(BINDING_KIND_TEXTURE, tagged)],
        vec![binding(BINDING_KIND_TEMP_TEXTURE, tagged)],
        vec![binding(BINDING_KIND_TEXTURE, 9)],
        vec![binding(BINDING_KIND_DYNAMIC_TEXTURE, 9)],
        vec![binding(BINDING_KIND_SAMPLER, 9)],
        vec![binding(BINDING_KIND_MESH_VB, 7)],
        vec![binding(BINDING_KIND_SCENE_RT_TEX_TABLE, 0)],
        vec![mat],
        vec![FrameBindingEntry { offset: 4, ..mat }],
    ]);
    evict_frame_resource(&mut groups, &mut index, FrameResource::Texture(tagged));
    assert_eq!(groups, [2, 3, 4, 5, 7]);
    evict_frame_resource(&mut groups, &mut index, FrameResource::Texture(9));
    assert_eq!(groups, [4, 5, 7]);
    evict_frame_resource(&mut groups, &mut index, FrameResource::Buffer(9));
    assert_eq!(groups, [4, 7]);
    assert_eq!(index.len(), 2);
    // A group with no index record is not safe to keep.
    groups.push(99);
    evict_frame_resource(&mut groups, &mut index, FrameResource::Texture(0));
    assert!(groups.is_empty() && index.is_empty());
}

#[test]
fn all_dependents_are_evicted_even_when_repeated_or_aliased() {
    let (mut groups, mut index) = fixture(vec![
        vec![binding(BINDING_KIND_BUFFER, 7)],
        vec![binding(BINDING_KIND_MESH_VB, 2)],
        vec![FrameBindingEntry {
            offset: 4,
            ..binding(BINDING_KIND_MATERIAL_SLOT, 3)
        }],
    ]);
    for _ in 0..2 {
        evict_frame_resource(&mut groups, &mut index, FrameResource::Buffer(7));
        assert!(groups.is_empty() && index.is_empty());
    }
}

#[test]
fn a_burst_of_retirements_compacts_once_and_preserves_the_same_handles() {
    let entries = (0..4096)
        .map(|i| match i % 8 {
            0 => vec![uniform()],
            1 => vec![binding(BINDING_KIND_BUFFER, i / 8)],
            2 => vec![binding(BINDING_KIND_TEXTURE, i / 8)],
            3 => vec![binding(BINDING_KIND_MESH_VB, i)],
            4 => vec![binding(BINDING_KIND_SCENE_SKIN_JOINTS, 0)],
            5 => vec![binding(BINDING_KIND_SCENE_RT_TEX_TABLE, 0)],
            6 => vec![binding(
                BINDING_KIND_TEMP_TEXTURE,
                super::super::TEMP_TEXTURE_TAG_BIT | i / 8,
            )],
            _ => vec![binding(BINDING_KIND_MATERIAL_SLOT, i)],
        })
        .collect();
    let (mut groups, mut index) = fixture(entries);
    let (mut reference, mut one_at_a_time) = (groups.clone(), index.clone());
    let mut retired = FrameBindingRetirements::default();
    let mut batch = FrameBindingRetirements::default();
    #[cfg(not(target_arch = "wasm32"))]
    let start = std::time::Instant::now();
    for i in (0..128).rev() {
        let texture = super::super::TEMP_TEXTURE_TAG_BIT | (i * 2);
        retired.buffers.push(i);
        retired.flush(&mut reference, &mut one_at_a_time);
        retired.textures.push(texture);
        retired.flush(&mut reference, &mut one_at_a_time);
        batch.buffers.push(i);
        batch.textures.push(texture);
    }
    #[cfg(not(target_arch = "wasm32"))]
    let before = start.elapsed();
    batch.flush(&mut groups, &mut index);
    #[cfg(not(target_arch = "wasm32"))]
    eprintln!(
        "4096 groups, 256 releases: single={before:?}, batch={:?}",
        start.elapsed() - before
    );
    assert_eq!(reference.len(), 4096 - 1024 - 256);
    assert_eq!(reference, groups);
    assert!(one_at_a_time == index);
    batch.skin_joints = true;
    batch.flush(&mut groups, &mut index);
    assert_eq!(groups.len(), reference.len() - 512);
    assert_eq!(groups.len(), index.len());
    for (key, slot) in &index {
        assert!(key.owner == PreviousObjects(groups[*slot] as u64));
    }
}

#[test]
fn mesh_index_and_sampler_retirements_evict_matching_entries_only() {
    let ib42 = binding(BINDING_KIND_MESH_IB, 42);
    let ib43 = binding(BINDING_KIND_MESH_IB, 43);
    let vb42 = binding(BINDING_KIND_MESH_VB, 42);
    let smp7 = binding(BINDING_KIND_SAMPLER, 7);
    let smp8 = binding(BINDING_KIND_SAMPLER, 8);
    let mat_ubo = binding(BINDING_KIND_MATERIAL_SLOT, 1);
    let mat_non_ubo = FrameBindingEntry {
        offset: 2,
        ..binding(BINDING_KIND_MATERIAL_SLOT, 1)
    };
    let (mut groups, mut index) = fixture(vec![
        vec![ib42],
        vec![ib43],
        vec![vb42],
        vec![smp7],
        vec![smp8],
        vec![mat_ubo],
        vec![mat_non_ubo],
    ]);

    let mut retired = FrameBindingRetirements::default();
    retired.mesh_indices.push(42);
    retired.flush(&mut groups, &mut index);
    assert_eq!(groups, [1, 2, 3, 4, 5, 6]);
    assert!(retired.mesh_indices.is_empty());

    retired.samplers.push(7);
    retired.flush(&mut groups, &mut index);
    assert_eq!(groups, [1, 2, 4, 5]);
    assert!(retired.samplers.is_empty());
    assert_eq!(groups.len(), index.len());
    for (key, slot) in &index {
        assert!(key.owner == PreviousObjects(groups[*slot] as u64));
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn rt_tex_table_pads_full_array_on_metal_even_with_partially_bound_feature() {
    assert_eq!(
        rt_tex_table_target_len(true, "Metal", 64),
        crate::scene_accel::SCENE_RT_TEX_TABLE_SIZE
    );
    assert_eq!(rt_tex_table_target_len(true, "Vulkan", 64), 64);
    assert_eq!(rt_tex_table_target_len(true, "Dx12", 0), 1);
    assert_eq!(
        rt_tex_table_target_len(false, "Vulkan", 64),
        crate::scene_accel::SCENE_RT_TEX_TABLE_SIZE
    );
}
