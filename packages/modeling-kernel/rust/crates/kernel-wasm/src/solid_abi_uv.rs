//! Explicit UV pipeline C-ABI (`mark_seams`, box UV, strict unwrap, pack, lightmap, straighten, patch UV).

use super::{
    bevel_err, fmt_json_f64, plain_err, rich_err, solid_produce, DEFAULT_WORK_BUDGET, FLAG_CONSUME,
};
use crate::ffi::input_slice;
use forgeax_modeling_kernel::error::{json_escape, KernelError};
use forgeax_modeling_kernel::mesh::CornerChannelKind;
use forgeax_modeling_kernel::solve::sparse_full::WorkBudget;
use forgeax_modeling_kernel::uv::pack_full::{
    run_pack_mesh_full, PackJobParams, PackMethod, PackOrient, PackStack,
};
use forgeax_modeling_kernel::uv::pipeline::{
    lightmap_uv_full, mark_seams, project_box_uv_ex, unwrap_uv_pipeline, uv_from_patch_mesh,
    BoxUvAlignAxis, BoxUvOptions, BoxUvOrigin, LightmapOptionsFull, PatchUvMode, UnwrapStrategy,
    UvPaddingSpec, UvScale,
};
use forgeax_modeling_kernel::uv::straighten_full::run_straighten_mesh_full;
use forgeax_modeling_kernel::uv::unwrap_full::{PinMode, UnwrapMethod};
use forgeax_modeling_kernel::uv::SeamSource;

fn decode_uv_channel(code: u8) -> Result<CornerChannelKind, KernelError> {
    match code {
        0 => Ok(CornerChannelKind::Uv0),
        1 => Ok(CornerChannelKind::Uv1),
        2 => Ok(CornerChannelKind::Uv2),
        3 => Ok(CornerChannelKind::Uv3),
        4 => Ok(CornerChannelKind::Uv4),
        5 => Ok(CornerChannelKind::Uv5),
        6 => Ok(CornerChannelKind::Uv6),
        7 => Ok(CornerChannelKind::Uv7),
        _ => Err(KernelError::invalid_value("channel", "expected UV channel 0..7")),
    }
}

fn read_i32_slice(ptr: u32, len: u32) -> Vec<i32> {
    if ptr == 0 || len == 0 {
        Vec::new()
    } else {
        unsafe { input_slice::<i32>(ptr, len as usize) }.to_vec()
    }
}

fn decode_pack_method(code: u8) -> Result<PackMethod, KernelError> {
    match code {
        0 => Ok(PackMethod::Skyline),
        1 => Ok(PackMethod::Raster),
        _ => Err(KernelError::invalid_value("method", "expected 0 (skyline) or 1 (raster)")),
    }
}

fn decode_unwrap_method(code: u8) -> Result<UnwrapMethod, KernelError> {
    match code {
        0 => Ok(UnwrapMethod::Lscm),
        1 => Ok(UnwrapMethod::Expmap),
        2 => Ok(UnwrapMethod::Rectify),
        _ => Err(KernelError::invalid_value(
            "method",
            "expected 0 (lscm), 1 (expmap), or 2 (rectify)",
        )),
    }
}

/// Mark or clear `EDGE_SEAM` on explicit edge IDs.
#[no_mangle]
pub extern "C" fn mk_solid_mark_seams(
    h: u64,
    edges_ptr: u32,
    edges_len: u32,
    marked: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let edges = read_i32_slice(edges_ptr, edges_len);
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let changed = mark_seams(&mut work, &edges, marked != 0).map_err(plain_err)?;
        rt.set_op_report(
            format!(
                "[{{\"severity\":\"info\",\"message\":\"updated edge seams\",\"detail\":{{\"changed\":{changed}}}}}]"
            )
            .into_bytes(),
        );
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

/// Dual-axis box UV projection with explicit scale unit (`0` = `metersPerUv`, `1` = `uvPerMeter`).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_project_box_uv_ex(
    h: u64,
    faces_ptr: u32,
    faces_len: u32,
    scale_u: f64,
    scale_v: f64,
    unit_code: u8,
    off_u: f64,
    off_v: f64,
    align_code: u8,
    origin_code: u8,
    origin_ptr: u32,
    channel_code: u8,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let unit_raw = match unit_code {
            0 | 1 => unit_code,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "unit",
                    "expected 0 (metersPerUv) or 1 (uvPerMeter)",
                )));
            }
        };
        let align_axis = match align_code {
            0 => BoxUvAlignAxis::None,
            1 => BoxUvAlignAxis::Longest,
            2 => BoxUvAlignAxis::X,
            3 => BoxUvAlignAxis::Y,
            4 => BoxUvAlignAxis::Z,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "alignAxis",
                    "expected 0 (none), 1 (longest), 2 (x), 3 (y), or 4 (z)",
                )));
            }
        };
        let origin = match origin_code {
            0 => BoxUvOrigin::Origin,
            1 => BoxUvOrigin::AabbMin,
            2 => {
                if origin_ptr == 0 {
                    return Err(plain_err(KernelError::invalid_value(
                        "origin",
                        "origin point pointer must be non-null",
                    )));
                }
                let p = unsafe { input_slice::<f64>(origin_ptr, 3) };
                BoxUvOrigin::Point([p[0], p[1], p[2]])
            }
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "origin",
                    "expected 0 (origin), 1 (aabbMin), or 2 (point)",
                )));
            }
        };
        let channel = decode_uv_channel(channel_code).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let faces_in = read_i32_slice(faces_ptr, faces_len);
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = if faces_in.is_empty() { work.faces() } else { faces_in };
        let opts = BoxUvOptions {
            scale: [
                UvScale::from_unit_code(unit_raw, scale_u).map_err(plain_err)?,
                UvScale::from_unit_code(unit_raw, scale_v).map_err(plain_err)?,
            ],
            offset: [off_u, off_v],
            align_axis,
            origin,
            channel,
        };
        let _rep = project_box_uv_ex(&mut work, &faces, &opts).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

/// Explicit UV unwrap pipeline with zero silent fallback (`strategy`: `0` planarFast, `1` conformal, `2` autoChart;
/// `params_ptr`: 5 `f64` `[max_normal_dev_deg, max_distortion, tolerance, max_charts, max_iter_or_nan]`;
/// `unwrap_flags`: bit 0 respect_sharp, bit 1 allow_rotate, bit 2 refine_slim, bit 3 require_slim_accept).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_unwrap_uvs_ex(
    h: u64,
    faces_ptr: u32,
    faces_len: u32,
    channel_code: u8,
    strategy_code: u8,
    method_code: u8,
    pins_code: u8,
    seams_code: u8,
    params_ptr: u32,
    unwrap_flags: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        if params_ptr == 0 {
            return Err(plain_err(KernelError::invalid_value(
                "params",
                "unwrap params pointer must be non-null",
            )));
        }
        let p = unsafe { input_slice::<f64>(params_ptr, 5) };
        let channel = decode_uv_channel(channel_code).map_err(plain_err)?;
        let respect_sharp = (unwrap_flags & 1) != 0;
        let allow_rotate = (unwrap_flags & 2) != 0;
        let refine_slim = (unwrap_flags & 4) != 0;
        let require_slim_accept = (unwrap_flags & 8) != 0;
        let max_iterations = (p[4].is_finite() && p[4] > 0.0).then_some(p[4] as usize);
        let strategy = match strategy_code {
            0 => UnwrapStrategy::PlanarFast {
                max_normal_deviation_deg: p[0],
                respect_sharp,
                allow_rotate,
            },
            1 => {
                let method = decode_unwrap_method(method_code).map_err(plain_err)?;
                let pins = match pins_code {
                    0 => PinMode::Boundary,
                    1 => PinMode::Extent,
                    _ => {
                        return Err(plain_err(KernelError::invalid_value(
                            "pins",
                            "expected 0 (boundary) or 1 (extent)",
                        )));
                    }
                };
                let seams = SeamSource::from_u8(seams_code).ok_or_else(|| {
                    plain_err(KernelError::invalid_value(
                        "seams",
                        "expected 0 (marked) or 1 (sharp)",
                    ))
                })?;
                UnwrapStrategy::Conformal {
                    method,
                    pins,
                    seams,
                    refine_slim,
                    require_slim_accept,
                    tolerance: p[2],
                    max_iterations,
                }
            }
            2 => UnwrapStrategy::AutoChart {
                max_charts: p[3].max(1.0) as usize,
                max_distortion: p[1],
                max_normal_deviation_deg: p[0],
                respect_sharp,
                method: decode_unwrap_method(method_code).map_err(plain_err)?,
                refine_slim,
                tolerance: p[2],
                max_iterations,
            },
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "strategy",
                    "expected 0 (planarFast), 1 (conformal), or 2 (autoChart)",
                )));
            }
        };
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let faces_in = read_i32_slice(faces_ptr, faces_len);
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = if faces_in.is_empty() { work.faces() } else { faces_in };
        let mut budget = WorkBudget::new(DEFAULT_WORK_BUDGET);
        let rep = unwrap_uv_pipeline(&mut work, &faces, channel, &strategy, None, &mut budget)
            .map_err(plain_err)?;
        let msg = format!("uv unwrap ({}) produced {} island(s)", rep.strategy, rep.islands);
        rt.set_op_report(
            format!(
                "[{{\"severity\":\"info\",\"message\":{},\"detail\":{{\"strategy\":{},\"islands\":{},\"packed\":{},\"slimAccepted\":{},\"slimRejected\":{},\"slimUnavailable\":{},\"fallbacks\":{},\"overlaps\":{},\"texelsPerMeter\":{}}}}}]",
                json_escape(&msg),
                json_escape(rep.strategy),
                rep.islands,
                rep.packed,
                rep.slim_accepted,
                rep.slim_rejected,
                rep.slim_unavailable,
                rep.fallbacks,
                rep.overlaps,
                fmt_json_f64(rep.texels_per_meter),
            )
            .into_bytes(),
        );
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

/// Pack UV islands on a channel (`pack_flags`: bit 0 rotate, bit 1 normalize, bit 2 snap).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_pack_uvs(
    h: u64,
    faces_ptr: u32,
    faces_len: u32,
    channel_code: u8,
    resolution: u32,
    padding: u32,
    method_code: u8,
    stack_code: u8,
    orient_code: u8,
    pack_flags: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let channel = decode_uv_channel(channel_code).map_err(plain_err)?;
        let method = decode_pack_method(method_code).map_err(plain_err)?;
        let stack = match stack_code {
            0 => PackStack::None,
            1 => PackStack::Congruent,
            2 => PackStack::Mirrored,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "stack",
                    "expected 0 (none), 1 (congruent), or 2 (mirrored)",
                )));
            }
        };
        let orient = match orient_code {
            0 => PackOrient::Minimal,
            1 => PackOrient::Straight,
            2 => PackOrient::WorldUp,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "orient",
                    "expected 0 (minimal), 1 (straight), or 2 (worldUp)",
                )));
            }
        };
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let faces_in = read_i32_slice(faces_ptr, faces_len);
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let params = PackJobParams {
            resolution: resolution as usize,
            padding: padding as usize,
            rotate: (pack_flags & 1) != 0,
            normalize: (pack_flags & 2) != 0,
            method,
            rotate_step: 90,
            stack,
            mirror_tolerance: None,
            orient,
            snap: (pack_flags & 4) != 0,
            groups: None,
            fill: None,
            tiles: None,
            priority: None,
            density: None,
        };
        let mut budget = WorkBudget::new(DEFAULT_WORK_BUDGET);
        run_pack_mesh_full(
            &mut work,
            (!faces_in.is_empty()).then_some(faces_in.as_slice()),
            channel,
            &params,
            &mut budget,
        )
        .map_err(|e| rich_err(bevel_err("packUvs", e)))?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

/// Generate non-overlapping lightmap UVs in `uv1` (`padding_kind`: `0` auto, `1` texels, `2` mips;
/// `lm_flags`: bit 0 allow_rotate, bit 1 snap).
#[no_mangle]
pub extern "C" fn mk_solid_lightmap_uvs(
    h: u64,
    resolution: u32,
    padding_kind: u8,
    padding_val: u32,
    method_code: u8,
    lm_flags: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let method = decode_pack_method(method_code).map_err(plain_err)?;
        let padding = match padding_kind {
            0 => None,
            1 => Some(UvPaddingSpec::Texels(padding_val as usize)),
            2 => Some(UvPaddingSpec::Mips(padding_val.min(16) as u8)),
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "paddingKind",
                    "expected 0 (auto), 1 (texels), or 2 (mips)",
                )));
            }
        };
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let opts = LightmapOptionsFull {
            resolution: resolution as usize,
            padding,
            method,
            allow_rotate: (lm_flags & 1) != 0,
            snap: (lm_flags & 2) != 0,
        };
        let mut budget = WorkBudget::new(DEFAULT_WORK_BUDGET);
        let rep = lightmap_uv_full(&mut work, &opts, &mut budget).map_err(plain_err)?;
        let msg = format!(
            "lightmap uv1 packed {} island(s) at {}px (padding {}px)",
            rep.islands, rep.resolution, rep.padding_texels
        );
        rt.set_op_report(
            format!(
                "[{{\"severity\":\"info\",\"message\":{},\"detail\":{{\"islands\":{},\"resolution\":{},\"paddingTexels\":{},\"overlaps\":{},\"texelsPerMeter\":{}}}}}]",
                json_escape(&msg),
                rep.islands,
                rep.resolution,
                rep.padding_texels,
                rep.overlaps,
                fmt_json_f64(rep.texels_per_meter),
            )
            .into_bytes(),
        );
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

/// Straighten rectangular UV strips on the requested channel.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_straighten_uvs(
    h: u64,
    faces_ptr: u32,
    faces_len: u32,
    channel_code: u8,
    max_angle_deg: f64,
    max_stretch: f64,
    selected: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let channel = decode_uv_channel(channel_code).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let faces_in = read_i32_slice(faces_ptr, faces_len);
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let mut budget = WorkBudget::new(DEFAULT_WORK_BUDGET);
        run_straighten_mesh_full(
            &mut work,
            (!faces_in.is_empty()).then_some(faces_in.as_slice()),
            channel,
            max_angle_deg,
            max_stretch,
            selected != 0,
            &mut budget,
        )
        .map_err(|e| rich_err(bevel_err("straightenUvs", e)))?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

/// Copy parametric patch domain coordinates into `uv0` or `uv1` (`mode`: `0` intrinsic, `1` conformalScaled).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_uv_from_patch(
    h: u64,
    faces_ptr: u32,
    faces_len: u32,
    channel_code: u8,
    mode_code: u8,
    zone_i: i32,
    zone_j: i32,
    period: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let channel = decode_uv_channel(channel_code).map_err(plain_err)?;
        let mode = match mode_code {
            0 => PatchUvMode::Intrinsic,
            1 => PatchUvMode::ConformalScaled,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "mode",
                    "expected 0 (intrinsic) or 1 (conformalScaled)",
                )));
            }
        };
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let faces_in = read_i32_slice(faces_ptr, faces_len);
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = if faces_in.is_empty() { work.faces() } else { faces_in };
        let rep = uv_from_patch_mesh(
            &mut work,
            &faces,
            channel,
            mode,
            [zone_i, zone_j],
            (period.is_finite() && period > 0.0).then_some(period),
        )
        .map_err(plain_err)?;
        let msg = format!(
            "projected patch UVs across {} group(s) ({} face(s))",
            rep.groups, rep.patched_faces
        );
        rt.set_op_report(
            format!(
                "[{{\"severity\":\"info\",\"message\":{},\"detail\":{{\"groups\":{},\"patchedFaces\":{},\"skippedGroups\":{},\"period\":{},\"densitySpread\":{}}}}}]",
                json_escape(&msg),
                rep.groups,
                rep.patched_faces,
                rep.skipped_groups,
                fmt_json_f64(rep.period),
                fmt_json_f64(rep.density_spread),
            )
            .into_bytes(),
        );
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}
