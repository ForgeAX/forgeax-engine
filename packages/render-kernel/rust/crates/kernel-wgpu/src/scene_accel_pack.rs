//! Vertex/triangle RT attribute packing and split-stream re-interleaving helpers for
//! `SceneAccelerationState`.

/// Encodes a unit 3D vector into Cigolle octahedral snorm2x16 (`u32`), matching WGSL `oct_encode` + `pack2x16snorm`.
#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub(crate) fn pack_oct_snorm2x16(v: [f32; 3]) -> u32 {
    let len = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    let (nx, ny, nz) = if len > 1e-8 {
        (v[0] / len, v[1] / len, v[2] / len)
    } else {
        (0.0, 1.0, 0.0)
    };
    let l1 = (nx.abs() + ny.abs() + nz.abs()).max(1e-8);
    let mut ox = nx / l1;
    let mut oy = ny / l1;
    if nz < 0.0 {
        let sx = if ox >= 0.0 { 1.0 } else { -1.0 };
        let sy = if oy >= 0.0 { 1.0 } else { -1.0 };
        let tx = (1.0 - oy.abs()) * sx;
        let ty = (1.0 - ox.abs()) * sy;
        ox = tx;
        oy = ty;
    }
    let ix = (ox.clamp(-1.0, 1.0) * 32767.0).round() as i16 as u16 as u32;
    let iy = (oy.clamp(-1.0, 1.0) * 32767.0).round() as i16 as u16 as u32;
    ix | (iy << 16)
}

/// Computes packed 48-byte (`[u32; 12]`) per-triangle RT attributes (f32 UV0, oct16 vertex normals,
/// oct16 face normal/tangent, tangent handedness sign, and log2 UV density for Ray-Cone Mip LOD)
/// from either split-stream SOA vertex buffers or standard interleaved vertex buffers.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn compute_mesh_rt_triangles(
    vertex_bytes: &[u8],
    vertex_count: u32,
    vertex_pos_offset: u64,
    raw_vertex_stride: u64,
    streams: Option<&[crate::types::NativeMeshVertexStreamDesc]>,
    indices: Option<&[u32]>,
    submeshes: Option<&[forgeax_render_kernel_core::scene::SubmeshRange]>,
    topology: u8,
) -> Option<Vec<[u32; 12]>> {
    if topology != 0 || vertex_count < 3 {
        return None;
    }
    let split_rows = streams
        .filter(|s| !s.is_empty())
        .and_then(|s| reinterleave_split_streams_to_standard_48b(vertex_bytes, vertex_count, s));
    let has_split = split_rows.is_some();
    let has_split_normal = has_split
        && streams.is_some_and(|ss| {
            ss.iter()
                .any(|s| s.attributes.iter().any(|a| a.shader_location == 1 || a.shader_location == 14))
        });
    let has_split_tangent = has_split
        && streams.is_some_and(|ss| {
            ss.iter()
                .any(|s| s.attributes.iter().any(|a| a.shader_location == 3 || a.shader_location == 14))
        });
    let vcol_stream: Option<(usize, usize, bool)> = streams.and_then(|ss| {
        for s in ss {
            for a in &s.attributes {
                if a.shader_location == 13 {
                    let is_unorm8 = a.format.eq_ignore_ascii_case("unorm8x4");
                    let is_f32 = a.format.eq_ignore_ascii_case("float32x3")
                        || a.format.eq_ignore_ascii_case("float32x4");
                    if is_unorm8 || is_f32 {
                        return Some((
                            (s.offset + a.offset) as usize,
                            s.array_stride as usize,
                            is_unorm8,
                        ));
                    }
                }
            }
        }
        None
    });

    let pos_off = vertex_pos_offset as usize;
    let stride = raw_vertex_stride as usize;
    let max_verts = if let Some(ref rows) = split_rows {
        rows.len()
    } else {
        if stride < 12 || pos_off >= vertex_bytes.len() {
            return None;
        }
        let avail = vertex_bytes.len() - pos_off;
        if avail < 12 {
            return None;
        }
        ((avail - 12) / stride + 1).min(vertex_count as usize)
    };
    if max_verts < 3 {
        return None;
    }

    let read_f32 = |off: usize| -> f32 {
        vertex_bytes
            .get(off..off + 4)
            .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .unwrap_or(0.0)
    };

    let read_vert = |vi: usize| -> ([f32; 3], [f32; 3], [f32; 2], [f32; 4], bool) {
        if let Some(ref rows) = split_rows {
            let r = rows[vi];
            (
                [r[0], r[1], r[2]],
                [r[3], r[4], r[5]],
                [r[6], r[7]],
                [r[8], r[9], r[10], r[11]],
                has_split_normal,
            )
        } else {
            let base = pos_off + vi * stride;
            let p = [read_f32(base), read_f32(base + 4), read_f32(base + 8)];
            let (n, has_n) = if stride >= 24 {
                ([read_f32(base + 12), read_f32(base + 16), read_f32(base + 20)], true)
            } else {
                ([0.0, 0.0, 0.0], false)
            };
            let uv = if stride >= 32 {
                [read_f32(base + 24), read_f32(base + 28)]
            } else {
                [0.0, 0.0]
            };
            let tan = if stride >= 48 {
                [
                    read_f32(base + 32),
                    read_f32(base + 36),
                    read_f32(base + 40),
                    read_f32(base + 44),
                ]
            } else {
                [0.0, 0.0, 0.0, 1.0]
            };
            (p, n, uv, tan, has_n)
        }
    };

    let fallback_onb_tangent = |n: [f32; 3]| -> [f32; 3] {
        let up = if n[1].abs() < 0.99 { [0.0, 1.0, 0.0] } else { [1.0, 0.0, 0.0] };
        let cx = up[1] * n[2] - up[2] * n[1];
        let cy = up[2] * n[0] - up[0] * n[2];
        let cz = up[0] * n[1] - up[1] * n[0];
        let l = (cx * cx + cy * cy + cz * cz).sqrt().max(1e-8);
        [cx / l, cy / l, cz / l]
    };

    let pack_tri = |i0: usize, i1: usize, i2: usize| -> [u32; 12] {
        if i0 >= max_verts || i1 >= max_verts || i2 >= max_verts {
            let up = pack_oct_snorm2x16([0.0, 1.0, 0.0]);
            let right = pack_oct_snorm2x16([1.0, 0.0, 0.0]);
            return [0, 0, 0, 0, 0, 0, up, up, up, up, right, 0];
        }
        let (p0, mut n0, uv0, t0, has_n0) = read_vert(i0);
        let (p1, mut n1, uv1, t1, has_n1) = read_vert(i1);
        let (p2, mut n2, uv2, t2, has_n2) = read_vert(i2);
        let e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
        let e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
        let cx = e1[1] * e2[2] - e1[2] * e2[1];
        let cy = e1[2] * e2[0] - e1[0] * e2[2];
        let cz = e1[0] * e2[1] - e1[1] * e2[0];
        let len = (cx * cx + cy * cy + cz * cz).sqrt();
        let face_n = if len > 1e-12 {
            [cx / len, cy / len, cz / len]
        } else {
            [0.0, 1.0, 0.0]
        };
        let world_area = 0.5 * len;
        let fix_n = |n: [f32; 3], has_n: bool| -> [f32; 3] {
            if !has_n {
                return face_n;
            }
            let nl = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
            if nl > 1e-4 { [n[0] / nl, n[1] / nl, n[2] / nl] } else { face_n }
        };
        n0 = fix_n(n0, has_n0);
        n1 = fix_n(n1, has_n1);
        n2 = fix_n(n2, has_n2);

        let du1 = uv1[0] - uv0[0];
        let dv1 = uv1[1] - uv0[1];
        let du2 = uv2[0] - uv0[0];
        let dv2 = uv2[1] - uv0[1];
        let det = du1 * dv2 - du2 * dv1;
        let uv_area = 0.5 * det.abs();

        let t_avg = [t0[0] + t1[0] + t2[0], t0[1] + t1[1] + t2[1], t0[2] + t1[2] + t2[2]];
        let t_avg_len = (t_avg[0] * t_avg[0] + t_avg[1] * t_avg[1] + t_avg[2] * t_avg[2]).sqrt();
        let (face_t, t_sign_neg) = if (has_split_tangent || (!has_split && stride >= 48)) && t_avg_len > 0.25 {
            let dot_nt = (t_avg[0] * face_n[0] + t_avg[1] * face_n[1] + t_avg[2] * face_n[2]) / t_avg_len;
            let ox = t_avg[0] / t_avg_len - face_n[0] * dot_nt;
            let oy = t_avg[1] / t_avg_len - face_n[1] * dot_nt;
            let oz = t_avg[2] / t_avg_len - face_n[2] * dot_nt;
            let ol = (ox * ox + oy * oy + oz * oz).sqrt();
            let ft = if ol > 1e-4 { [ox / ol, oy / ol, oz / ol] } else { fallback_onb_tangent(face_n) };
            (ft, (t0[3] + t1[3] + t2[3]) < 0.0)
        } else if det.abs() > 1e-10 {
            let inv_det = 1.0 / det;
            let tx = (e1[0] * dv2 - e2[0] * dv1) * inv_det;
            let ty = (e1[1] * dv2 - e2[1] * dv1) * inv_det;
            let tz = (e1[2] * dv2 - e2[2] * dv1) * inv_det;
            let tl = (tx * tx + ty * ty + tz * tz).sqrt();
            if tl > 1e-6 {
                let ft = [tx / tl, ty / tl, tz / tl];
                let bx = (e2[0] * du1 - e1[0] * du2) * inv_det;
                let by = (e2[1] * du1 - e1[1] * du2) * inv_det;
                let bz = (e2[2] * du1 - e1[2] * du2) * inv_det;
                let nct_x = face_n[1] * ft[2] - face_n[2] * ft[1];
                let nct_y = face_n[2] * ft[0] - face_n[0] * ft[2];
                let nct_z = face_n[0] * ft[1] - face_n[1] * ft[0];
                (ft, nct_x * bx + nct_y * by + nct_z * bz < 0.0)
            } else {
                (fallback_onb_tangent(face_n), false)
            }
        } else {
            (fallback_onb_tangent(face_n), false)
        };

        let uv_density = if uv_area > 1e-10 && world_area > 1e-10 {
            (0.5 * (uv_area / world_area).log2()).clamp(-32.0, 32.0)
        } else {
            0.0
        };
        let uv_q = (uv_density * 256.0).round().clamp(-32767.0, 32767.0) as i16 as u16 as u32;
        let vcol_rgb555: u32 = if let Some((base_off, vc_stride, is_unorm8)) = vcol_stream {
            let read_vc = |vi: usize| -> [f32; 3] {
                let off = base_off + vi * vc_stride;
                if is_unorm8 {
                    if off + 3 <= vertex_bytes.len() {
                        [
                            vertex_bytes[off] as f32 / 255.0,
                            vertex_bytes[off + 1] as f32 / 255.0,
                            vertex_bytes[off + 2] as f32 / 255.0,
                        ]
                    } else {
                        [1.0; 3]
                    }
                } else if off + 12 <= vertex_bytes.len() {
                    [read_f32(off), read_f32(off + 4), read_f32(off + 8)]
                } else {
                    [1.0; 3]
                }
            };
            let c0 = read_vc(i0);
            let c1 = read_vc(i1);
            let c2 = read_vc(i2);
            let r5 = (((c0[0] + c1[0] + c2[0]) / 3.0).clamp(0.0, 1.0) * 31.0).round() as u32 & 31;
            let g5 = (((c0[1] + c1[1] + c2[1]) / 3.0).clamp(0.0, 1.0) * 31.0).round() as u32 & 31;
            let b5 = (((c0[2] + c1[2] + c2[2]) / 3.0).clamp(0.0, 1.0) * 31.0).round() as u32 & 31;
            r5 | (g5 << 5) | (b5 << 10)
        } else {
            0x7FFF
        };
        let packed_meta =
            uv_q | (if t_sign_neg { 1u32 << 16 } else { 0u32 }) | (vcol_rgb555 << 17);

        [
            uv0[0].to_bits(),
            uv0[1].to_bits(),
            uv1[0].to_bits(),
            uv1[1].to_bits(),
            uv2[0].to_bits(),
            uv2[1].to_bits(),
            pack_oct_snorm2x16(n0),
            pack_oct_snorm2x16(n1),
            pack_oct_snorm2x16(n2),
            pack_oct_snorm2x16(face_n),
            pack_oct_snorm2x16(face_t),
            packed_meta,
        ]
    };

    if let Some(idx) = indices {
        let tri_count = idx.len() / 3;
        if tri_count == 0 {
            return None;
        }
        let has_nonzero_base_vertex =
            submeshes.is_some_and(|sms| sms.iter().any(|sm| sm.base_vertex != 0));
        let mut out = Vec::with_capacity(tri_count);
        if has_nonzero_base_vertex {
            let mut tri_base_vertex = vec![0i32; tri_count];
            if let Some(sms) = submeshes {
                for sm in sms {
                    if sm.index_count < 3 {
                        continue;
                    }
                    let t_start = (sm.first_index as usize / 3).min(tri_count);
                    let t_end = ((sm.first_index as usize)
                        .saturating_add(sm.index_count as usize)
                        / 3)
                    .min(tri_count);
                    if t_start < t_end {
                        tri_base_vertex[t_start..t_end].fill(sm.base_vertex);
                    }
                }
            }
            for (t, &bv_i32) in tri_base_vertex.iter().enumerate() {
                let bv = i64::from(bv_i32);
                let i0 = usize::try_from(i64::from(idx[t * 3]) + bv).unwrap_or(usize::MAX);
                let i1 = usize::try_from(i64::from(idx[t * 3 + 1]) + bv).unwrap_or(usize::MAX);
                let i2 = usize::try_from(i64::from(idx[t * 3 + 2]) + bv).unwrap_or(usize::MAX);
                out.push(pack_tri(i0, i1, i2));
            }
        } else {
            for t in 0..tri_count {
                out.push(pack_tri(
                    idx[t * 3] as usize,
                    idx[t * 3 + 1] as usize,
                    idx[t * 3 + 2] as usize,
                ));
            }
        }
        Some(out)
    } else {
        let tri_count = max_verts / 3;
        let mut out = Vec::with_capacity(tri_count);
        for t in 0..tri_count {
            out.push(pack_tri(t * 3, t * 3 + 1, t * 3 + 2));
        }
        Some(out)
    }
}

/// Decodes a 32-bit `tangentFrame32` word (`oct11x2 + diamond9 + bit-31 handedness`) into
/// orthonormal `(normal_xyz, tangent_xyzw)` matching `packages/geometry/src/tangent-frame32.ts`
/// and `TANGENT_FRAME32_WGSL`.
pub fn decode_tangent_frame32(word: u32) -> ([f32; 3], [f32; 4]) {
    let mut nx = ((word & 2047) as f32 / 2047.0) * 2.0 - 1.0;
    let mut ny = (((word >> 11) & 2047) as f32 / 2047.0) * 2.0 - 1.0;
    let mut nz = 1.0 - nx.abs() - ny.abs();
    let fold = (-nz).max(0.0);
    nx += if nx >= 0.0 { -fold } else { fold };
    ny += if ny >= 0.0 { -fold } else { fold };
    let inv = 1.0 / (nx * nx + ny * ny + nz * nz).sqrt().max(1e-12);
    nx *= inv;
    ny *= inv;
    nz *= inv;
    let sign = if nz >= 0.0 { 1.0f32 } else { -1.0f32 };
    let a = -1.0 / (sign + nz);
    let b = nx * ny * a;
    let ax = 1.0 + sign * nx * nx * a;
    let ay = sign * b;
    let az = -sign * nx;
    let bx = b;
    let by = sign + ny * ny * a;
    let bz = -ny;
    let diamond = ((word >> 22) & 511) as f32 / 512.0;
    let x = if diamond < 0.5 {
        1.0 - 4.0 * diamond
    } else {
        4.0 * diamond - 3.0
    };
    let y = (1.0 - x.abs()) * if diamond < 0.5 { 1.0 } else { -1.0 };
    let scale = 1.0 / (x * x + y * y).sqrt().max(1e-12);
    let tx = (ax * x + bx * y) * scale;
    let ty = (ay * x + by * y) * scale;
    let tz = (az * x + bz * y) * scale;
    let tw = if (word >> 31) != 0 { -1.0 } else { 1.0 };
    ([nx, ny, nz], [tx, ty, tz, tw])
}

/// Re-interleaves a split-stream mesh buffer (including Wave E 5-Stream `24 B/vtx` static and
/// `36 B/vtx` skinned `tangentFrame32` layouts) into canonical 48-byte `[pos(3), normal(3), uv0(2), tangent(4)]`
/// surface rows for HWRT / native surface parity inspection.
pub fn reinterleave_split_streams_to_standard_48b(
    vertex_bytes: &[u8],
    vertex_count: u32,
    streams: &[crate::types::NativeMeshVertexStreamDesc],
) -> Option<Vec<[f32; 12]>> {
    if vertex_count == 0 || streams.is_empty() {
        return None;
    }
    let n = vertex_count as usize;
    let mut rows = vec![[0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0]; n];
    let read_f32 = |off: usize| -> Option<f32> {
        vertex_bytes
            .get(off..off + 4)
            .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    let read_u32 = |off: usize| -> Option<u32> {
        vertex_bytes
            .get(off..off + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    let mut saw_position = false;
    for stream in streams {
        let s_off = stream.offset as usize;
        let stride = stream.array_stride as usize;
        if stride == 0 {
            continue;
        }
        for attr in &stream.attributes {
            let a_off = attr.offset as usize;
            match attr.shader_location {
                0 if attr.format.starts_with("float32x3") || attr.format.starts_with("float32x4") => {
                    for (vi, row) in rows.iter_mut().enumerate() {
                        let base = s_off + vi * stride + a_off;
                        row[0] = read_f32(base)?;
                        row[1] = read_f32(base + 4)?;
                        row[2] = read_f32(base + 8)?;
                    }
                    saw_position = true;
                }
                1 if attr.format.starts_with("float32x3") || attr.format.starts_with("float32x4") => {
                    for (vi, row) in rows.iter_mut().enumerate() {
                        let base = s_off + vi * stride + a_off;
                        row[3] = read_f32(base)?;
                        row[4] = read_f32(base + 4)?;
                        row[5] = read_f32(base + 8)?;
                    }
                }
                2 if attr.format.starts_with("float32x2") => {
                    for (vi, row) in rows.iter_mut().enumerate() {
                        let base = s_off + vi * stride + a_off;
                        row[6] = read_f32(base)?;
                        row[7] = read_f32(base + 4)?;
                    }
                }
                3 if attr.format.starts_with("float32x4") => {
                    for (vi, row) in rows.iter_mut().enumerate() {
                        let base = s_off + vi * stride + a_off;
                        row[8] = read_f32(base)?;
                        row[9] = read_f32(base + 4)?;
                        row[10] = read_f32(base + 8)?;
                        row[11] = read_f32(base + 12)?;
                    }
                }
                14 if attr.format == "uint32" => {
                    for (vi, row) in rows.iter_mut().enumerate() {
                        let base = s_off + vi * stride + a_off;
                        let (nrm, tan) = decode_tangent_frame32(read_u32(base)?);
                        row[3] = nrm[0];
                        row[4] = nrm[1];
                        row[5] = nrm[2];
                        row[8] = tan[0];
                        row[9] = tan[1];
                        row[10] = tan[2];
                        row[11] = tan[3];
                    }
                }
                _ => {}
            }
        }
    }
    if saw_position {
        Some(rows)
    } else {
        None
    }
}
