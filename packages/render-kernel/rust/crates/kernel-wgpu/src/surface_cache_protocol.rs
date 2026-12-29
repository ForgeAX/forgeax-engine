//! Physical command-stream protocol parsing for `PHYS_PREPARE_SURFACE_CACHE`.

use forgeax_render_kernel_core::planner::PHYS_PREPARE_SURFACE_CACHE;
use std::collections::HashMap;

/// Bit 31 of a `(queue_or_tagged_mat, shader_id)` pair in `PHYS_PREPARE_SURFACE_CACHE`
/// tags a Custom Surface RT WPO compute shader entry (`material_id -> wpo_deform_shader_id`).
pub const SC_CUSTOM_ENTRY_WPO_FLAG: u32 = 1u32 << 31;

/// Parsed parameters from `PHYS_PREPARE_SURFACE_CACHE`.
#[derive(Clone, Debug)]
pub struct SurfaceCachePrepareRequest {
    pub atlas_size: u32,
    pub default_card_shader_id: u32,
    pub camera_pos: [f32; 3],
    pub cached_pre_exposure: f32,
    pub max_captures_per_frame: u32,
    pub custom_shader_by_queue: HashMap<u16, u32>,
    pub custom_wpo_shader_by_material: HashMap<u32, u32>,
}

/// Scans a physical command stream for ALL `PHYS_PREPARE_SURFACE_CACHE` (`0x9d`) commands,
/// merging custom queue and WPO shader maps across commands and honoring the last command with
/// `atlas_size > 0` (so a leading or trailing carrier-only `atlas_size == 0` RT-cull command never
/// drops the real Surface Cache request).
pub fn parse_prepare_surface_cache_request(
    phys_cmds: &[u32],
) -> Option<SurfaceCachePrepareRequest> {
    struct ParsedHeader {
        atlas_size: u32,
        default_card_shader_id: u32,
        camera_pos: [f32; 3],
        cached_pre_exposure: f32,
        max_captures_per_frame: u32,
    }
    let mut cursor = 0usize;
    let mut selected_real: Option<ParsedHeader> = None;
    let mut fallback_carrier: Option<ParsedHeader> = None;
    let mut custom_shader_by_queue: HashMap<u16, u32> = HashMap::new();
    let mut custom_wpo_shader_by_material: HashMap<u32, u32> = HashMap::new();
    while cursor < phys_cmds.len() {
        let hdr = phys_cmds[cursor];
        let opcode = (hdr & 0xFFFF) as u16;
        let word_len = (hdr >> 16) as usize;
        if word_len == 0 || cursor + word_len > phys_cmds.len() {
            return None;
        }
        if opcode == PHYS_PREPARE_SURFACE_CACHE && word_len >= 8 {
            let atlas_size = phys_cmds[cursor + 1];
            let default_card_shader_id = phys_cmds[cursor + 2];
            let cam_x = f32::from_bits(phys_cmds[cursor + 3]);
            let cam_y = f32::from_bits(phys_cmds[cursor + 4]);
            let cam_z = f32::from_bits(phys_cmds[cursor + 5]);
            let pre_exp = f32::from_bits(phys_cmds[cursor + 6]);
            let flags = phys_cmds[cursor + 7];
            let custom_count = (flags & 0xFFFF) as usize;
            let max_captures = (flags >> 16) & 0xFFFF;
            for i in 0..custom_count {
                let base = cursor + 8 + i * 2;
                if base + 1 < cursor + word_len {
                    let raw_key = phys_cmds[base];
                    let sid = phys_cmds[base + 1];
                    if (raw_key & 0xC000_0000) == 0xC000_0000 {
                        // Reserved zero-ABI-churn RT cull & scalability config tag (`executor_rt`).
                        continue;
                    }
                    if (raw_key & SC_CUSTOM_ENTRY_WPO_FLAG) != 0 {
                        custom_wpo_shader_by_material
                            .insert(raw_key & !SC_CUSTOM_ENTRY_WPO_FLAG, sid);
                    } else {
                        let q = (raw_key & 0xFFFF) as u16;
                        custom_shader_by_queue.insert(q, sid);
                    }
                }
            }
            let parsed = ParsedHeader {
                atlas_size,
                default_card_shader_id,
                camera_pos: [cam_x, cam_y, cam_z],
                cached_pre_exposure: if pre_exp.is_finite() && pre_exp > 0.0 {
                    pre_exp
                } else {
                    1.0
                },
                max_captures_per_frame: max_captures,
            };
            if atlas_size > 0 {
                selected_real = Some(parsed);
            } else {
                fallback_carrier = Some(parsed);
            }
        }
        cursor += word_len;
    }
    let chosen = selected_real.or(fallback_carrier)?;
    Some(SurfaceCachePrepareRequest {
        atlas_size: chosen.atlas_size,
        default_card_shader_id: chosen.default_card_shader_id,
        camera_pos: chosen.camera_pos,
        cached_pre_exposure: chosen.cached_pre_exposure,
        max_captures_per_frame: chosen.max_captures_per_frame,
        custom_shader_by_queue,
        custom_wpo_shader_by_material,
    })
}
