//! Motion-space SDF voxel occupancy, sorted lattice overlap, and FXEM directed Hausdorff queries.
//!
//! Exact semantic parity with:
//! - `packages/modeling/src/motion-space.ts` (`cellKey`, `occupy`, `overlapOf`, `intersect`)
//! - `packages/modeling/src/diff.ts` (`directed`)

use std::collections::HashSet;

use crate::error::KernelError;
use crate::mesh::triangulate::triangulate_loop;
use crate::mesh::EditMesh;
use crate::ops::voxel::SdfGrid;
use crate::uv::fxem::decode_fxem;

use super::tri_bvh::TriangleBvh;

/// Lattice index bound per axis (`|i|, |j|, |k| < 65536`), so every cell key fits in an exact f64.
pub const CELL_SPAN: i64 = 1 << 16;
/// Lattice stride per axis (`2 * CELL_SPAN = 131072`).
pub const CELL_SIDE: u64 = 1 << 17;

/// Encode lattice cell `(i, j, k)` as a canonical 51-bit key, or return `Err([i, j, k])`
/// when any coordinate lies outside `(-65536, 65536)`.
#[inline]
pub fn cell_key(i: i32, j: i32, k: i32) -> Result<u64, [i32; 3]> {
    let ii = i as i64;
    let jj = j as i64;
    let kk = k as i64;
    if ii.abs() >= CELL_SPAN || jj.abs() >= CELL_SPAN || kk.abs() >= CELL_SPAN {
        return Err([i, j, k]);
    }
    let a = (ii + CELL_SPAN) as u64;
    let b = (jj + CELL_SPAN) as u64;
    let c = (kk + CELL_SPAN) as u64;
    Ok((a * CELL_SIDE + b) * CELL_SIDE + c)
}

/// Decode a canonical cell key back into `(i, j, k)` lattice coordinates.
#[inline]
pub fn cell_of(key: u64) -> [i32; 3] {
    let k = (key % CELL_SIDE) as i64 - CELL_SPAN;
    let rest = key / CELL_SIDE;
    let j = (rest % CELL_SIDE) as i64 - CELL_SPAN;
    let i = (rest / CELL_SIDE) as i64 - CELL_SPAN;
    [i as i32, j as i32, k as i32]
}

#[inline]
fn apply_point(m: &[f64; 12], p: [f64; 3]) -> [f64; 3] {
    [
        m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
        m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
        m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
    ]
}

#[inline]
fn invert_rigid(m: &[f64; 12]) -> [f64; 12] {
    let mut out = [0.0_f64; 12];
    for r in 0..3 {
        for c in 0..3 {
            out[r * 4 + c] = m[c * 4 + r];
        }
    }
    for r in 0..3 {
        out[r * 4 + 3] = -(out[r * 4] * m[3] + out[r * 4 + 1] * m[7] + out[r * 4 + 2] * m[11]);
    }
    out
}

/// Error returned by [`occupy_poses_checked`].
#[derive(Debug, Clone)]
pub enum MotionOccupyError {
    /// A swept cell fell outside `[-65535, 65535]^3`.
    CellOutOfRange([i32; 3]),
    /// Invalid FXSD payload or invalid scalar parameter.
    Decode(KernelError),
}

/// Mark every lattice cell occupied by an `SdfGrid` across all rigid `poses`, returning sorted keys.
pub fn occupy_poses_grid(
    sdf: &SdfGrid,
    box_min: [f64; 3],
    box_max: [f64; 3],
    voxel: f64,
    reach: f64,
    closed: bool,
    poses: &[[f64; 12]],
) -> Result<Vec<u64>, [i32; 3]> {
    if poses.is_empty() {
        return Ok(Vec::new());
    }
    let mut corners = [[0.0_f64; 3]; 8];
    for (c, slot) in corners.iter_mut().enumerate() {
        *slot = [
            if (c & 1) != 0 { box_max[0] } else { box_min[0] },
            if (c & 2) != 0 { box_max[1] } else { box_min[1] },
            if (c & 4) != 0 { box_max[2] } else { box_min[2] },
        ];
    }

    let mut cells: HashSet<u64> = HashSet::new();
    for delta in poses {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for &corner in &corners {
            let p = apply_point(delta, corner);
            for d in 0..3 {
                lo[d] = lo[d].min(p[d] - reach);
                hi[d] = hi[d].max(p[d] + reach);
            }
        }
        let to_rest = invert_rigid(delta);
        let i0 = (lo[0] / voxel - 0.5).floor() as i64;
        let j0 = (lo[1] / voxel - 0.5).floor() as i64;
        let k0 = (lo[2] / voxel - 0.5).floor() as i64;
        let i1 = (hi[0] / voxel - 0.5).ceil() as i64;
        let j1 = (hi[1] / voxel - 0.5).ceil() as i64;
        let k1 = (hi[2] / voxel - 0.5).ceil() as i64;
        for k in k0..=k1 {
            let cz = (k as f64 + 0.5) * voxel;
            for j in j0..=j1 {
                let cy = (j as f64 + 0.5) * voxel;
                for i in i0..=i1 {
                    if i.abs() >= CELL_SPAN || j.abs() >= CELL_SPAN || k.abs() >= CELL_SPAN {
                        return Err([
                            i.clamp(i32::MIN as i64, i32::MAX as i64) as i32,
                            j.clamp(i32::MIN as i64, i32::MAX as i64) as i32,
                            k.clamp(i32::MIN as i64, i32::MAX as i64) as i32,
                        ]);
                    }
                    let key = (((i + CELL_SPAN) as u64) * CELL_SIDE + ((j + CELL_SPAN) as u64))
                        * CELL_SIDE
                        + ((k + CELL_SPAN) as u64);
                    if cells.contains(&key) {
                        continue;
                    }
                    let cx = (i as f64 + 0.5) * voxel;
                    let p_rest = apply_point(&to_rest, [cx, cy, cz]);
                    let v = sdf.sample(&sdf.values, p_rest);
                    let dist = if closed { v } else { v.abs() };
                    if dist <= reach {
                        cells.insert(key);
                    }
                }
            }
        }
    }

    let mut keys: Vec<u64> = cells.into_iter().collect();
    keys.sort_unstable();
    Ok(keys)
}

/// Decode `fxsd_bytes` and mark every lattice cell occupied across `poses`, distinguishing
/// decode/parameter failures from out-of-range cell coordinates.
pub fn occupy_poses_checked(
    fxsd_bytes: &[u8],
    box_min: [f64; 3],
    box_max: [f64; 3],
    voxel: f64,
    reach: f64,
    closed: bool,
    poses: &[[f64; 12]],
) -> Result<Vec<u64>, MotionOccupyError> {
    if !(voxel.is_finite() && voxel > 0.0) {
        return Err(MotionOccupyError::Decode(KernelError::invalid_value(
            "voxel",
            "voxel must be a positive finite number",
        )));
    }
    if !reach.is_finite() {
        return Err(MotionOccupyError::Decode(KernelError::invalid_value(
            "reach",
            "reach must be finite",
        )));
    }
    let sdf = SdfGrid::decode(fxsd_bytes).map_err(MotionOccupyError::Decode)?;
    occupy_poses_grid(&sdf, box_min, box_max, voxel, reach, closed, poses)
        .map_err(MotionOccupyError::CellOutOfRange)
}

/// Decode `fxsd_bytes` and mark every lattice cell occupied across `poses`, returning sorted keys
/// or `Err([i, j, k])` if any cell falls outside `(-65536, 65536)`.
pub fn occupy_poses(
    fxsd_bytes: &[u8],
    box_min: [f64; 3],
    box_max: [f64; 3],
    voxel: f64,
    reach: f64,
    closed: bool,
    poses: &[[f64; 12]],
) -> Result<Vec<u64>, [i32; 3]> {
    match occupy_poses_checked(fxsd_bytes, box_min, box_max, voxel, reach, closed, poses) {
        Ok(keys) => Ok(keys),
        Err(MotionOccupyError::CellOutOfRange(cell)) => Err(cell),
        Err(MotionOccupyError::Decode(_)) => Ok(Vec::new()),
    }
}

/// Result of intersecting two sorted cell-key lists.
#[derive(Debug, Clone, PartialEq)]
pub struct MotionOverlapResult {
    pub count: usize,
    pub volume: f64,
    pub bounds: Option<[[f64; 3]; 2]>,
    pub centroid: Option<[f64; 3]>,
    pub shared_keys: Vec<u64>,
}

/// Linear two-pointer merge over sorted cell-key arrays computing exact overlap count, volume,
/// bounding box, centroid, and optional shared keys.
pub fn overlap_sorted(
    a: &[u64],
    b: &[u64],
    voxel: f64,
    include_keys: bool,
) -> MotionOverlapResult {
    let mut ia = 0usize;
    let mut ib = 0usize;
    let mut count = 0usize;
    let mut lo = [i32::MAX; 3];
    let mut hi = [i32::MIN; 3];
    let mut sum = [0.0_f64; 3];
    let mut shared_keys = if include_keys {
        Vec::with_capacity(a.len().min(b.len()))
    } else {
        Vec::new()
    };
    let mut last_key: Option<u64> = None;

    while ia < a.len() && ib < b.len() {
        let ka = a[ia];
        let kb = b[ib];
        if ka < kb {
            ia += 1;
        } else if kb < ka {
            ib += 1;
        } else {
            if last_key != Some(ka) {
                last_key = Some(ka);
                let [ci, cj, ck] = cell_of(ka);
                if ci < lo[0] {
                    lo[0] = ci;
                }
                if cj < lo[1] {
                    lo[1] = cj;
                }
                if ck < lo[2] {
                    lo[2] = ck;
                }
                if ci + 1 > hi[0] {
                    hi[0] = ci + 1;
                }
                if cj + 1 > hi[1] {
                    hi[1] = cj + 1;
                }
                if ck + 1 > hi[2] {
                    hi[2] = ck + 1;
                }
                sum[0] += (ci as f64 + 0.5) * voxel;
                sum[1] += (cj as f64 + 0.5) * voxel;
                sum[2] += (ck as f64 + 0.5) * voxel;
                count += 1;
                if include_keys {
                    shared_keys.push(ka);
                }
            }
            ia += 1;
            ib += 1;
        }
    }

    let volume = (count as f64) * voxel * voxel * voxel;
    let (bounds, centroid) = if count == 0 {
        (None, None)
    } else {
        (
            Some([
                [
                    lo[0] as f64 * voxel,
                    lo[1] as f64 * voxel,
                    lo[2] as f64 * voxel,
                ],
                [
                    hi[0] as f64 * voxel,
                    hi[1] as f64 * voxel,
                    hi[2] as f64 * voxel,
                ],
            ]),
            Some([
                sum[0] / (count as f64),
                sum[1] / (count as f64),
                sum[2] / (count as f64),
            ]),
        )
    };

    MotionOverlapResult {
        count,
        volume,
        bounds,
        centroid,
        shared_keys,
    }
}

fn mesh_verts_and_bvh(mesh: &EditMesh) -> Result<(Vec<[f64; 3]>, TriangleBvh), String> {
    let verts: Vec<[f64; 3]> = mesh.vertices().into_iter().map(|v| mesh.position(v)).collect();
    let mut positions = Vec::new();
    let mut indices = Vec::new();
    for f in mesh.faces() {
        let fv = mesh.face_vertices(f);
        if fv.len() < 3 {
            continue;
        }
        let pts: Vec<[f64; 3]> = fv.iter().map(|&v| mesh.position(v)).collect();
        let Some(tris) = triangulate_loop(&pts) else {
            continue;
        };
        let base = (positions.len() / 3) as u32;
        for &p in &pts {
            positions.extend_from_slice(&p);
        }
        for ch in tris.chunks_exact(3) {
            indices.push(base + ch[0] as u32);
            indices.push(base + ch[1] as u32);
            indices.push(base + ch[2] as u32);
        }
    }
    let bvh = TriangleBvh::new(positions, indices, false).map_err(|e| e.message)?;
    Ok((verts, bvh))
}

fn directed_distance(verts: &[[f64; 3]], bvh: &TriangleBvh, work: f64) -> (f64, bool) {
    let v_len = verts.len();
    if v_len == 0 {
        return (0.0, false);
    }
    let t_len = bvh.triangle_count();
    if t_len == 0 {
        return (f64::INFINITY, false);
    }
    let raw_stride = (((v_len as f64) * (t_len as f64)) / work).ceil();
    if raw_stride.is_infinite() && raw_stride.is_sign_positive() {
        return (bvh.max_nearest_dist(&verts[..1]), true);
    }
    let stride = if raw_stride.is_finite() && raw_stride > 1.0 {
        raw_stride as usize
    } else {
        1
    };
    if stride <= 1 {
        (bvh.max_nearest_dist(verts), false)
    } else {
        let sampled: Vec<[f64; 3]> = verts.iter().step_by(stride).copied().collect();
        (bvh.max_nearest_dist(&sampled), true)
    }
}

/// Compute directed Hausdorff distances `(ab, ba, sampled_ab, sampled_ba)` between two FXEM
/// snapshots using `TriangleBvh`, preserving `diff.ts`'s `stride = max(1, ceil(V*T / work))`
/// sampling contract.
pub fn fxem_directed_hausdorff(
    fxem_a: &[u8],
    fxem_b: &[u8],
    work: f64,
) -> Result<(f64, f64, bool, bool), String> {
    let mesh_a = decode_fxem(fxem_a).map_err(|e| e.message)?;
    let mesh_b = decode_fxem(fxem_b).map_err(|e| e.message)?;
    let (verts_a, bvh_a) = mesh_verts_and_bvh(&mesh_a)?;
    let (verts_b, bvh_b) = mesh_verts_and_bvh(&mesh_b)?;
    let (ab, sampled_ab) = directed_distance(&verts_a, &bvh_b, work);
    let (ba, sampled_ba) = directed_distance(&verts_b, &bvh_a, work);
    Ok((ab, ba, sampled_ab, sampled_ba))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::primitives::{append_box, append_sphere, Attribution};
    use crate::ops::voxel::build_sdf_from_mesh;
    use crate::uv::fxem::{encode_fxem, FxemNames};

    #[test]
    fn cell_key_roundtrip_and_bounds() {
        for coords in [[0, 0, 0], [-1, 2, -3], [65535, -65535, 12345]] {
            let k = cell_key(coords[0], coords[1], coords[2]).unwrap();
            assert_eq!(cell_of(k), coords);
            // Must fit losslessly in IEEE-754 f64
            assert_eq!((k as f64) as u64, k);
        }
        assert_eq!(cell_key(65536, 0, 0), Err([65536, 0, 0]));
        assert_eq!(cell_key(0, -65536, 0), Err([0, -65536, 0]));
        assert_eq!(cell_key(0, 0, 70000), Err([0, 0, 70000]));
    }

    #[test]
    fn occupy_poses_and_overlap_sorted_work_end_to_end() {
        let mut m = EditMesh::new();
        append_box(&mut m, [0.4, 0.4, 0.4], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
        let voxel = 0.1;
        let faces = m.faces();
        let sdf = build_sdf_from_mesh(&m, &faces, voxel * 0.5, 4, 0.0).unwrap();
        let fxsd = sdf.encode();
        let box_min = [-0.2, -0.2, -0.2];
        let box_max = [0.2, 0.2, 0.2];
        let reach = voxel * (3.0_f64.sqrt() * 0.5 + 3.0_f64.sqrt() * 0.25 + 0.125);

        let pose_a = [
            [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            [1.0, 0.0, 0.0, 0.2, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0],
        ];
        let pose_b = [[1.0, 0.0, 0.0, 0.1, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0]];

        let keys_a = occupy_poses(&fxsd, box_min, box_max, voxel, reach, true, &pose_a).unwrap();
        let keys_b = occupy_poses(&fxsd, box_min, box_max, voxel, reach, true, &pose_b).unwrap();
        assert!(!keys_a.is_empty());
        assert!(!keys_b.is_empty());
        assert!(keys_a.windows(2).all(|w| w[0] < w[1]));

        let ov = overlap_sorted(&keys_a, &keys_b, voxel, true);
        assert!(ov.count > 0);
        assert_eq!(ov.shared_keys.len(), ov.count);
        assert!((ov.volume - (ov.count as f64) * voxel.powi(3)).abs() < 1e-12);
        assert!(ov.bounds.is_some());
        assert!(ov.centroid.is_some());

        // Out-of-range translation triggers Err([i, j, k])
        let far_pose = [[1.0, 0.0, 0.0, 1e6, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0]];
        let oob = occupy_poses(&fxsd, box_min, box_max, voxel, reach, true, &far_pose);
        assert!(oob.is_err());

        // Disjoint overlap returns zero count and None bounds/centroid
        let far_keys = [cell_key(100, 100, 100).unwrap()];
        let empty_ov = overlap_sorted(&keys_a, &far_keys, voxel, false);
        assert_eq!(empty_ov.count, 0);
        assert_eq!(empty_ov.volume, 0.0);
        assert!(empty_ov.bounds.is_none());
        assert!(empty_ov.centroid.is_none());
        assert!(empty_ov.shared_keys.is_empty());
    }

    #[test]
    fn fxem_directed_hausdorff_exact_and_sampled() {
        let mut a = EditMesh::new();
        append_box(&mut a, [1.0, 1.0, 1.0], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
        let mut b = EditMesh::new();
        append_box(&mut b, [1.0, 1.0, 1.0], [1, 1, 1], [0.25, 0.0, 0.0], Attribution::default())
            .unwrap();
        let fx_a = encode_fxem(&a, &FxemNames::from_mesh(&a));
        let fx_b = encode_fxem(&b, &FxemNames::from_mesh(&b));

        let (ab, ba, sab, sba) = fxem_directed_hausdorff(&fx_a, &fx_b, 1e6).unwrap();
        assert!((ab - 0.25).abs() < 1e-12);
        assert!((ba - 0.25).abs() < 1e-12);
        assert!(!sab);
        assert!(!sba);

        // Low work budget triggers sampling
        let mut sa = EditMesh::new();
        append_sphere(&mut sa, 1.0, 16, 8, [0.0; 3], Attribution::default()).unwrap();
        let mut sb = EditMesh::new();
        append_sphere(&mut sb, 1.1, 16, 8, [0.0; 3], Attribution::default()).unwrap();
        let (dab, dba, sampled_ab, sampled_ba) = fxem_directed_hausdorff(
            &encode_fxem(&sa, &FxemNames::from_mesh(&sa)),
            &encode_fxem(&sb, &FxemNames::from_mesh(&sb)),
            100.0,
        )
        .unwrap();
        assert!(sampled_ab);
        assert!(sampled_ba);
        assert!(dab > 0.05 && dba > 0.05);

        // Invalid snapshot returns Err
        assert!(fxem_directed_hausdorff(&[0u8; 8], &fx_b, 1e6).is_err());
    }
}
