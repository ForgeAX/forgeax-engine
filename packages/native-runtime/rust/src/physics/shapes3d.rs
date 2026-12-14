//! Unified 3D `ShapeDescriptor` decoder, scaling/reflection handler, and live Voxel delta editor.

use super::wire::*;
use rapier3d::geometry::{ColliderHandle, ColliderSet, SharedGeometryHandle, SharedShape, TriMeshFlags};
use rapier3d::math::{IVector, Pose, Rotation, Vector};
use rapier3d::geometry::Array2;
use rapier3d::parry::shape::Voxels;
use std::sync::Arc;

const MIN_EXTENT: f32 = 1.0e-5;

#[inline]
pub fn vec3(v: [f32; 3]) -> Vector {
    Vector::new(v[0], v[1], v[2])
}

#[inline]
pub fn rot3(q: [f32; 4]) -> Rotation {
    Rotation::from_xyzw(q[0], q[1], q[2], q[3]).normalize()
}

#[inline]
pub fn sanitize_scale_3d(scale: [f32; 3]) -> ([f32; 3], bool, bool) {
    let any_zero = scale[0].abs() < MIN_EXTENT || scale[1].abs() < MIN_EXTENT || scale[2].abs() < MIN_EXTENT;
    let neg_axes = (scale[0] < 0.0) as u8 + (scale[1] < 0.0) as u8 + (scale[2] < 0.0) as u8;
    let odd_negative = (neg_axes & 1) == 1;
    let abs_scale = [
        scale[0].abs().max(MIN_EXTENT),
        scale[1].abs().max(MIN_EXTENT),
        scale[2].abs().max(MIN_EXTENT),
    ];
    (abs_scale, odd_negative, any_zero)
}

pub fn decode_shape_3d(r: &mut ByteReader<'_>, scale: [f32; 3]) -> WireResult<SharedShape> {
    let tag = r.read_u8()?;
    let flags = r.read_u8()?;
    let _reserved = r.read_u16()?;
    let (abs_s, odd_neg, _any_zero) = sanitize_scale_3d(scale);
    let sx = abs_s[0];
    let sy = abs_s[1];
    let sz = abs_s[2];
    let uniform_r = ((sx + sy + sz) / 3.0).max(MIN_EXTENT);

    let shape = match tag {
        SHAPE_CUBOID => {
            let hx = (r.read_f32("hx")? * sx).max(MIN_EXTENT);
            let hy = (r.read_f32("hy")? * sy).max(MIN_EXTENT);
            let hz = (r.read_f32("hz")? * sz).max(MIN_EXTENT);
            SharedShape::cuboid(hx, hy, hz)
        }
        SHAPE_BALL => {
            let rad = (r.read_f32("radius")? * sx.max(sy).max(sz)).max(MIN_EXTENT);
            SharedShape::ball(rad)
        }
        SHAPE_CAPSULE_Y => {
            let hh = (r.read_f32("halfHeight")? * sy).max(0.0);
            let rad = (r.read_f32("radius")? * sx.max(sz)).max(MIN_EXTENT);
            SharedShape::capsule_y(hh, rad)
        }
        SHAPE_CYLINDER => {
            let hh = (r.read_f32("halfHeight")? * sy).max(MIN_EXTENT);
            let rad = (r.read_f32("radius")? * sx.max(sz)).max(MIN_EXTENT);
            SharedShape::cylinder(hh, rad)
        }
        SHAPE_CONE => {
            let hh = (r.read_f32("halfHeight")? * sy).max(MIN_EXTENT);
            let rad = (r.read_f32("radius")? * sx.max(sz)).max(MIN_EXTENT);
            SharedShape::cone(hh, rad)
        }
        SHAPE_ROUND_CUBOID => {
            let hx = (r.read_f32("hx")? * sx).max(MIN_EXTENT);
            let hy = (r.read_f32("hy")? * sy).max(MIN_EXTENT);
            let hz = (r.read_f32("hz")? * sz).max(MIN_EXTENT);
            let br = (r.read_f32("borderRadius")? * uniform_r).max(0.0);
            SharedShape::round_cuboid(hx, hy, hz, br)
        }
        SHAPE_ROUND_CYLINDER => {
            let hh = (r.read_f32("halfHeight")? * sy).max(MIN_EXTENT);
            let rad = (r.read_f32("radius")? * sx.max(sz)).max(MIN_EXTENT);
            let br = (r.read_f32("borderRadius")? * uniform_r).max(0.0);
            SharedShape::round_cylinder(hh, rad, br)
        }
        SHAPE_ROUND_CONE => {
            let hh = (r.read_f32("halfHeight")? * sy).max(MIN_EXTENT);
            let rad = (r.read_f32("radius")? * sx.max(sz)).max(MIN_EXTENT);
            let br = (r.read_f32("borderRadius")? * uniform_r).max(0.0);
            SharedShape::round_cone(hh, rad, br)
        }
        SHAPE_CONVEX_HULL => {
            let count = r.read_u32()? as usize;
            let border = if (flags & 1) != 0 {
                (r.read_f32("borderRadius")? * uniform_r).max(0.0)
            } else {
                0.0
            };
            let mut pts = Vec::with_capacity(count);
            for _ in 0..count {
                let p = r.read_vec3("hullVertex")?;
                pts.push(Vector::new(p[0] * scale[0], p[1] * scale[1], p[2] * scale[2]));
            }
            if border > 0.0 {
                SharedShape::round_convex_hull(&pts, border)
            } else {
                SharedShape::convex_hull(&pts)
            }
            .ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::ColliderBuildFailed,
                    "convexHull",
                    "convex hull construction failed",
                )
            })?
        }
        SHAPE_TRIMESH => {
            let vcount = r.read_u32()? as usize;
            let tcount = r.read_u32()? as usize;
            let mesh_flags = TriMeshFlags::from_bits(flags as u16)
                .unwrap_or(TriMeshFlags::FIX_INTERNAL_EDGES);
            let mut verts = Vec::with_capacity(vcount);
            for _ in 0..vcount {
                let p = r.read_vec3("trimeshVertex")?;
                verts.push(Vector::new(p[0] * scale[0], p[1] * scale[1], p[2] * scale[2]));
            }
            let mut tris = Vec::with_capacity(tcount);
            for _ in 0..tcount {
                let a = r.read_u32()?;
                let b = r.read_u32()?;
                let c = r.read_u32()?;
                if a as usize >= vcount || b as usize >= vcount || c as usize >= vcount {
                    return Err(PhysicsWireError::new(
                        PhysicsErrorCode::ColliderBuildFailed,
                        "trimeshIndex",
                        "trimesh triangle index out of bounds",
                    ));
                }
                if odd_neg {
                    tris.push([a, c, b]);
                } else {
                    tris.push([a, b, c]);
                }
            }
            SharedShape::trimesh_with_flags(verts, tris, mesh_flags).map_err(|e| {
                PhysicsWireError::new(
                    PhysicsErrorCode::ColliderBuildFailed,
                    "trimesh",
                    format!("trimesh build failed: {e:?}"),
                )
            })?
        }
        SHAPE_HEIGHTFIELD => {
            let nrows = r.read_u32()? as usize;
            let ncols = r.read_u32()? as usize;
            if nrows < 2 || ncols < 2 {
                return Err(PhysicsWireError::new(
                    PhysicsErrorCode::ColliderBuildFailed,
                    "heightfield",
                    "heightfield requires nrows >= 2 and ncols >= 2",
                ));
            }
            let hf_scale = r.read_vec3("heightfieldScale")?;
            let has_origin = (flags & 1) != 0;
            let origin = if has_origin {
                r.read_vec3("heightfieldOrigin")?
            } else {
                [0.0, 0.0, 0.0]
            };
            let total = nrows * ncols;
            let mut data = Vec::with_capacity(total);
            for _ in 0..total {
                data.push(r.read_f32("heightSample")?);
            }
            let heights = Array2::new(nrows, ncols, data);
            let s = Vector::new(
                (hf_scale[0] * sx).max(MIN_EXTENT),
                hf_scale[1] * sy,
                (hf_scale[2] * sz).max(MIN_EXTENT),
            );
            let hf = SharedShape::heightfield(heights, s);
            if has_origin {
                SharedShape::compound(vec![(
                    Pose::from_translation(Vector::new(
                        origin[0] * sx,
                        origin[1] * sy,
                        origin[2] * sz,
                    )),
                    hf,
                )])
            } else {
                hf
            }
        }
        SHAPE_VOXELS_COORDS => {
            let vs = r.read_vec3("voxelSize")?;
            let count = r.read_u32()? as usize;
            let mut coords = Vec::with_capacity(count);
            for _ in 0..count {
                let ix = r.read_i32()?;
                let iy = r.read_i32()?;
                let iz = r.read_i32()?;
                validate_voxel_coord(ix, iy, iz)?;
                coords.push(IVector::new(ix, iy, iz));
            }
            let vsize = Vector::new(
                (vs[0] * sx).max(MIN_EXTENT),
                (vs[1] * sy).max(MIN_EXTENT),
                (vs[2] * sz).max(MIN_EXTENT),
            );
            SharedShape::new(Voxels::new(vsize, &coords))
        }
        SHAPE_VOXELS_REGIONS => {
            let vs = r.read_vec3("voxelSize")?;
            let rcount = r.read_u32()? as usize;
            let mut regions = Vec::with_capacity(rcount);
            for _ in 0..rcount {
                let min_x = r.read_i32()?;
                let min_y = r.read_i32()?;
                let min_z = r.read_i32()?;
                let max_x = r.read_i32()?;
                let max_y = r.read_i32()?;
                let max_z = r.read_i32()?;
                validate_voxel_coord(min_x, min_y, min_z)?;
                validate_voxel_coord(max_x, max_y, max_z)?;
                regions.push([
                    IVector::new(min_x, min_y, min_z),
                    IVector::new(max_x, max_y, max_z),
                ]);
            }
            let vsize = Vector::new(
                (vs[0] * sx).max(MIN_EXTENT),
                (vs[1] * sy).max(MIN_EXTENT),
                (vs[2] * sz).max(MIN_EXTENT),
            );
            SharedShape::new(Voxels::from_regions(vsize, &regions))
        }
        SHAPE_COMPOUND => {
            let count = r.read_u32()? as usize;
            if count == 0 {
                return Err(PhysicsWireError::new(
                    PhysicsErrorCode::ColliderBuildFailed,
                    "compound",
                    "compound shape must contain at least 1 child",
                ));
            }
            let mut children = Vec::with_capacity(count);
            for _ in 0..count {
                let pos = r.read_vec3("childPos")?;
                let rot = r.read_quat("childRot")?;
                let child = decode_shape_3d(r, [1.0, 1.0, 1.0])?;
                let scaled_child = if (sx - 1.0).abs() > 1e-6
                    || (sy - 1.0).abs() > 1e-6
                    || (sz - 1.0).abs() > 1e-6
                {
                    child
                        .scale_dyn(Vector::new(sx, sy, sz), 16)
                        .map(|b| SharedShape(Arc::from(b)))
                        .unwrap_or(child)
                } else {
                    child
                };
                let pose = Pose::from_parts(
                    Vector::new(pos[0] * scale[0], pos[1] * scale[1], pos[2] * scale[2]),
                    rot3(rot),
                );
                children.push((pose, scaled_child));
            }
            SharedShape::compound(children)
        }
        SHAPE_HALFSPACE => {
            let n = r.read_vec3("halfspaceNormal")?;
            let dir = vec3(n).try_normalize().ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::ColliderBuildFailed,
                    "halfspaceNormal",
                    "zero halfspace normal",
                )
            })?;
            SharedShape::halfspace(dir)
        }
        _ => {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::ColliderBuildFailed,
                "shapeTag",
                format!("unknown 3D shape tag {tag}"),
            ))
        }
    };
    Ok(shape)
}

#[inline]
pub fn validate_voxel_coord(ix: i32, iy: i32, iz: i32) -> WireResult<()> {
    for c in [ix, iy, iz] {
        if c < i32::MIN + 8 || c > i32::MAX - 8 {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::ColliderBuildFailed,
                "voxelCoord",
                "voxel coordinate out of safe grid bounds",
            ));
        }
    }
    Ok(())
}

pub fn apply_voxel_delta_shared_3d(
    colliders: &mut ColliderSet,
    geom: SharedGeometryHandle,
    removed: &[[i32; 3]],
    added: &[[i32; 3]],
) -> WireResult<()> {
    let version = colliders.shared_geometry.get(geom).ok_or_else(|| {
        PhysicsWireError::new(
            PhysicsErrorCode::GeometryNotFound,
            "sharedGeometry",
            "shared geometry handle not found for voxel delta",
        )
    })?;
    let mut voxels = version
        .shape
        .as_voxels()
        .ok_or_else(|| {
            PhysicsWireError::new(
                PhysicsErrorCode::ColliderBuildFailed,
                "voxels",
                "target shared geometry is not a Voxels shape",
            )
        })?
        .clone();
    for &[ix, iy, iz] in removed {
        validate_voxel_coord(ix, iy, iz)?;
        let _ = voxels.set_voxel(IVector::new(ix, iy, iz), false);
    }
    for &[ix, iy, iz] in added {
        validate_voxel_coord(ix, iy, iz)?;
        let _ = voxels.set_voxel(IVector::new(ix, iy, iz), true);
    }
    if !colliders.shared_geometry.adopt(geom, SharedShape::new(voxels)) {
        return Err(PhysicsWireError::new(
            PhysicsErrorCode::GeometryNotFound,
            "sharedGeometry",
            "failed to adopt voxel delta into shared geometry",
        ));
    }
    Ok(())
}

pub fn apply_voxel_delta_collider_3d(
    colliders: &mut ColliderSet,
    handle: ColliderHandle,
    removed: &[[i32; 3]],
    added: &[[i32; 3]],
) -> WireResult<()> {
    let shape = colliders.resolved_shape(handle).ok_or_else(|| {
        PhysicsWireError::new(
            PhysicsErrorCode::EntityNotFound,
            "collider",
            "collider handle not found for voxel delta",
        )
    })?;
    if colliders.shared_geometry_binding(handle).is_some() {
        let _ = colliders.set_shape(handle, shape);
    }
    let co = colliders.get_mut(handle).ok_or_else(|| {
        PhysicsWireError::new(
            PhysicsErrorCode::EntityNotFound,
            "collider",
            "collider missing after shape detach",
        )
    })?;
    let vox = co
        .shape_mut()
        .and_then(|s| s.as_voxels_mut())
        .ok_or_else(|| {
            PhysicsWireError::new(
                PhysicsErrorCode::ColliderBuildFailed,
                "voxels",
                "target collider is not a Voxels shape",
            )
        })?;
    for &[ix, iy, iz] in removed {
        validate_voxel_coord(ix, iy, iz)?;
        let _ = vox.set_voxel(IVector::new(ix, iy, iz), false);
    }
    for &[ix, iy, iz] in added {
        validate_voxel_coord(ix, iy, iz)?;
        let _ = vox.set_voxel(IVector::new(ix, iy, iz), true);
    }
    Ok(())
}
