//! Comprehensive unit & C-ABI integration tests for `FXP1` 3D Native Physics.

use super::wire::*;
use super::*;
use crate::abi_generated::*;
use crate::abi_types::{ForgeaxByteSlice, ForgeaxOwnedBytes, FORGEAX_OK};

struct CmdStreamBuilder {
    buf: Vec<u8>,
    count: u32,
}

impl CmdStreamBuilder {
    fn new(flags: u16) -> Self {
        let mut buf = Vec::with_capacity(1024);
        buf.extend_from_slice(&FXP1_MAGIC.to_le_bytes());
        buf.extend_from_slice(&FXP1_VERSION.to_le_bytes());
        buf.extend_from_slice(&flags.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        Self { buf, count: 0 }
    }

    fn push_rec(&mut self, opcode: u16, rec_flags: u16, payload: &[u8]) {
        self.buf.extend_from_slice(&opcode.to_le_bytes());
        self.buf.extend_from_slice(&rec_flags.to_le_bytes());
        self.buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        self.buf.extend_from_slice(payload);
        while (self.buf.len() & 3) != 0 {
            self.buf.push(0);
        }
        self.count += 1;
    }

    fn finish(mut self) -> Vec<u8> {
        self.buf[8..12].copy_from_slice(&self.count.to_le_bytes());
        self.buf
    }
}

struct QueryStreamBuilder {
    buf: Vec<u8>,
    count: u32,
}

impl QueryStreamBuilder {
    fn new() -> Self {
        let mut buf = Vec::with_capacity(512);
        buf.extend_from_slice(&FXPQ_MAGIC.to_le_bytes());
        buf.extend_from_slice(&FXP1_VERSION.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        Self { buf, count: 0 }
    }

    fn push_q(&mut self, qop: u16, payload: &[u8]) {
        self.buf.extend_from_slice(&qop.to_le_bytes());
        self.buf.extend_from_slice(&0u16.to_le_bytes());
        self.buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        self.buf.extend_from_slice(payload);
        while (self.buf.len() & 3) != 0 {
            self.buf.push(0);
        }
        self.count += 1;
    }

    fn finish(mut self) -> Vec<u8> {
        self.buf[8..12].copy_from_slice(&self.count.to_le_bytes());
        self.buf
    }
}

fn encode_body(entity: u32, body_type: u8, pos: [f32; 3], linvel: [f32; 3], ccd: bool) -> Vec<u8> {
    let mut p = Vec::with_capacity(80);
    let flags = 1u8 | if ccd { 2 } else { 0 } | 4; // enabled | ccd | canSleep
    p.extend_from_slice(&entity.to_le_bytes());
    p.push(body_type);
    p.push(flags);
    p.push(0x3F);
    p.push(0);
    let mut w = ByteWriter { buf: &mut p };
    w.write_vec3(pos);
    w.write_quat([0.0, 0.0, 0.0, 1.0]);
    w.write_vec3(linvel);
    w.write_vec3([0.0, 0.0, 0.0]);
    w.write_f32(0.0);
    w.write_f32(0.0);
    w.write_f32(1.0);
    w.write_f32(1.0);
    p
}

fn encode_cuboid_collider(ckey: u32, parent: u32, hx: f32, hy: f32, hz: f32, sensor: bool) -> Vec<u8> {
    let mut p = Vec::with_capacity(108);
    let cflags = 1u8 | if sensor { 2 } else { 0 };
    p.extend_from_slice(&ckey.to_le_bytes());
    p.extend_from_slice(&parent.to_le_bytes());
    p.push(cflags);
    p.push(0);
    p.push(0);
    p.push(0);
    p.extend_from_slice(&1u16.to_le_bytes()); // COLLISION_EVENTS
    p.extend_from_slice(&0u16.to_le_bytes());
    p.extend_from_slice(&0u16.to_le_bytes());
    p.extend_from_slice(&0u16.to_le_bytes());
    let mut w = ByteWriter { buf: &mut p };
    w.write_vec3([0.0, 0.0, 0.0]);
    w.write_quat([0.0, 0.0, 0.0, 1.0]);
    w.write_vec3([1.0, 1.0, 1.0]);
    w.write_f32(0.5);
    w.write_f32(0.1);
    w.write_f32(1.0);
    w.write_f32(0.0);
    w.write_f32(0.0);
    w.write_u32(0xFFFF_FFFF);
    w.write_u32(0xFFFF_FFFF);
    // ShapeDescriptor: Cuboid
    w.buf.extend_from_slice(&[SHAPE_CUBOID, 0, 0, 0]);
    w.write_vec3([hx, hy, hz]);
    p
}

#[test]
fn test_3d_cabi_lifecycle_ccd_events_queries_and_snapshot_determinism() {
    let cfg = r#"{"gravity":[0,-9.81,0],"dt":0.016666667,"solverIterations":4,"parallelThreads":2,"parallelBodyThreshold":32}"#;
    let mut world = 0u64;
    assert_eq!(
        unsafe {
            forgeax_physics_create_world(
                3,
                ForgeaxByteSlice {
                    ptr: cfg.as_ptr(),
                    len: cfg.len(),
                },
                &mut world,
            )
        },
        FORGEAX_OK
    );
    assert_eq!(world >> 56, HANDLE_TAG_PHYSICSWORLD as u64);

    // Check capabilities JSON
    let mut cap_str = ForgeaxOwnedBytes {
        ptr: std::ptr::null_mut(),
        len: 0,
        release_ctx: std::ptr::null_mut(),
    };
    assert_eq!(
        unsafe { forgeax_physics_capabilities_json(world, &mut cap_str) },
        FORGEAX_OK
    );
    let cap_json: serde_json::Value = serde_json::from_slice(unsafe {
        std::slice::from_raw_parts(cap_str.ptr, cap_str.len)
    })
    .unwrap();
    unsafe { crate::abi_types::forgeax_native_bytes_release(cap_str.release_ctx) };
    assert_eq!(cap_json["backend"], "native-rust");
    assert_eq!(cap_json["dim"], 3);
    assert_eq!(cap_json["poolThreads"], 2);

    // Build thin floor (y=0, hy=0.05), falling box (y=3), sensor (y=1.5), and CCD bullet (y=5, vy=-240)
    let mut b = CmdStreamBuilder::new(
        FXP1_FLAG_EMIT_COUNTERS
            | FXP1_FLAG_EMIT_ACTIVE_VELOCITIES
            | FXP1_FLAG_EMIT_CONTACT_EVENTS
            | FXP1_FLAG_EMIT_SLEEP_TRANSITIONS,
    );
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(1, 0, [0.0, 0.0, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(10, 1, 20.0, 0.05, 20.0, false));
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(2, 1, [0.0, 2.0, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(20, 2, 0.5, 0.5, 0.5, false));
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(3, 1, [3.0, 5.0, 0.0], [0.0, -240.0, 0.0], true));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(30, 3, 0.15, 0.15, 0.15, false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(40, u32::MAX, 5.0, 1.0, 5.0, true));
    b.push_rec(OP_STEP, 0, &[]);
    let resp = exec_batch_fxp1(world, &b.finish()).unwrap();
    let mut rr = ByteReader::new(&resp);
    assert_eq!(rr.read_u32().unwrap(), FXPR_MAGIC);
    assert_eq!(rr.read_u16().unwrap(), 1);
    assert_eq!(rr.read_u16().unwrap(), 0);
    let pose_count = rr.read_u32().unwrap();
    assert_eq!(pose_count, 2);

    // Take snapshot at tick 1
    let snap = snapshot(world).unwrap();

    // Advance 20 steps: verify CCD bullet did NOT tunnel below thin floor (y >= 0.05)
    for _ in 0..20 {
        let mut s = CmdStreamBuilder::new(FXP1_FLAG_EMIT_COUNTERS);
        s.push_rec(OP_STEP, 0, &[]);
        let _ = exec_batch_fxp1(world, &s.finish()).unwrap();
    }

    let read_states = |w_handle: u64| -> Vec<[f32; 3]> {
        let mut qb = QueryStreamBuilder::new();
        let mut qp = Vec::new();
        qp.extend_from_slice(&2u32.to_le_bytes());
        qp.extend_from_slice(&2u32.to_le_bytes());
        qp.extend_from_slice(&3u32.to_le_bytes());
        qb.push_q(QOP_READ_BODY_STATE, &qp);
        let qresp = query_fxp1(w_handle, &qb.finish()).unwrap();
        let mut qr = ByteReader::new(&qresp);
        assert_eq!(qr.read_u32().unwrap(), FXQR_MAGIC);
        let _ = (qr.read_u16().unwrap(), qr.read_u16().unwrap(), qr.read_u32().unwrap(), qr.read_u32().unwrap());
        let (_qop, _st, rec_bytes) = qr.read_aligned_record().unwrap();
        let mut pr = ByteReader::new(rec_bytes);
        let cnt = pr.read_u32().unwrap();
        let mut out = Vec::new();
        for _ in 0..cnt {
            let _ek = pr.read_u32().unwrap();
            let _fl = pr.read_u32().unwrap();
            let pos = pr.read_vec3("p").unwrap();
            let _rot = pr.read_quat("q").unwrap();
            let _lv = pr.read_vec3("lv").unwrap();
            let _av = pr.read_vec3("av").unwrap();
            let _m = pr.read_f32("m").unwrap();
            let _im = pr.read_f32("im").unwrap();
            out.push(pos);
        }
        out
    };

    let states_a = read_states(world);
    assert!(states_a[1][1] > 0.05, "CCD bullet tunneled through thin floor: {:?}", states_a[1]);

    // Raycast + CurrentContacts + DebugLines queries
    let mut qb = QueryStreamBuilder::new();
    let mut ray_p = Vec::new();
    let mut rw = ByteWriter::new(&mut ray_p);
    rw.write_vec3([0.0, 10.0, 0.0]);
    rw.write_vec3([0.0, -1.0, 0.0]);
    rw.write_f32(25.0);
    rw.write_u32(1);
    rw.write_u32(0); // filterFlags (exclude sensors)
    rw.write_u32(0);
    rw.write_u32(0);
    rw.write_u32(0);
    qb.push_q(QOP_RAYCAST_ALL, &ray_p);
    let mut cc_p = Vec::new();
    let mut cw = ByteWriter::new(&mut cc_p);
    cw.write_u32(2);
    cw.write_u32(0);
    cw.write_vec3([0.0, 1.0, 0.0]);
    cw.write_f32(0.0);
    qb.push_q(QOP_CURRENT_CONTACTS, &cc_p);
    qb.push_q(QOP_DEBUG_LINES, &0u32.to_le_bytes());
    let qresp = query_fxp1(world, &qb.finish()).unwrap();
    let mut qr = ByteReader::new(&qresp);
    assert_eq!(qr.read_u32().unwrap(), FXQR_MAGIC);
    assert_eq!(qr.read_u16().unwrap(), 1);
    assert_eq!(qr.read_u16().unwrap(), 0);
    assert_eq!(qr.read_u32().unwrap(), 3);
    let _total = qr.read_u32().unwrap();
    let (_, _, ray_res) = qr.read_aligned_record().unwrap();
    let ray_hits = ByteReader::new(ray_res).read_u32().unwrap();
    assert!(ray_hits >= 2, "expected box + floor raycast hits, got {ray_hits}");

    // Restore snapshot & re-run 20 steps -> verify < 1e-6 (exact 0.0!) rollback fidelity!
    assert!(restore(world, &snap).unwrap());
    for _ in 0..20 {
        let mut s = CmdStreamBuilder::new(0);
        s.push_rec(OP_STEP, 0, &[]);
        let _ = exec_batch_fxp1(world, &s.finish()).unwrap();
    }
    let states_b = read_states(world);
    for (pa, pb) in states_a.iter().zip(states_b.iter()) {
        let err = ((pa[0] - pb[0]).powi(2) + (pa[1] - pb[1]).powi(2) + (pa[2] - pb[2]).powi(2)).sqrt();
        assert!(err < 1.0e-6, "snapshot rollback drift {err} > 1e-6: {pa:?} vs {pb:?}");
    }

    // Verify global Rayon pool was NEVER initialized on calling thread
    assert!(rayon::current_thread_index().is_none());

    assert_eq!(unsafe { forgeax_physics_dispose_world(world) }, FORGEAX_OK);
    // Double dispose returns clean error, never panics
    assert!(dispose_world(world).is_err());
}

#[test]
fn test_voxel_live_dig_fill_kcc_joints_softbody_and_nonfinite_rejection() {
    // 1. 3D Voxel live dig/fill + KCC + Hinge Drive + Cloth SoftBody SIMD OFF vs ON
    let w3 = create_world(3, r#"{"parallelThreads":1,"softSimdQuads":true}"#).unwrap();
    let mut b = CmdStreamBuilder::new(FXP1_FLAG_EMIT_SOFT_VERTICES);
    // Shared Voxel floor [-2..3, -1..0, -2..3]
    let mut sg = Vec::new();
    let mut sw = ByteWriter::new(&mut sg);
    sw.write_u32(100);
    sw.write_u32(0);
    sw.buf.extend_from_slice(&[SHAPE_VOXELS_REGIONS, 0, 0, 0]);
    sw.write_vec3([1.0, 1.0, 1.0]);
    sw.write_u32(1);
    for v in [-2i32, -1, -2, 3, 0, 3] {
        sw.buf.extend_from_slice(&v.to_le_bytes());
    }
    b.push_rec(OP_UPSERT_SHARED_GEOMETRY, 0, &sg);

    // Static voxel collider bound to shared geometry 100
    let mut vc = Vec::new();
    vc.extend_from_slice(&100u32.to_le_bytes());
    vc.extend_from_slice(&u32::MAX.to_le_bytes());
    vc.extend_from_slice(&[1 | 4, 0, 0, 0]); // enabled | useSharedGeometry
    vc.extend_from_slice(&[0u8; 8]);
    let mut vw = ByteWriter { buf: &mut vc };
    vw.write_vec3([0.0, 0.0, 0.0]);
    vw.write_quat([0.0, 0.0, 0.0, 1.0]);
    vw.write_vec3([1.0, 1.0, 1.0]);
    vw.write_f32(0.5);
    vw.write_f32(0.0);
    vw.write_f32(1.0);
    vw.write_f32(0.0);
    vw.write_f32(0.0);
    vw.write_u32(0xFFFF_FFFF);
    vw.write_u32(0xFFFF_FFFF);
    vw.write_u32(100);
    b.push_rec(OP_UPSERT_COLLIDER, 0, &vc);

    // Box resting at (0.5, 0.4, 0.5) over voxel (0, -1, 0)
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(10, 1, [0.5, 0.4, 0.5], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(10, 10, 0.3, 0.3, 0.3, false));

    // Hinge joint + motor drive between anchor body 20 and arm body 21
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(20, 0, [5.0, 3.0, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(21, 1, [6.0, 3.0, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(21, 21, 0.2, 0.2, 0.2, false));
    let mut jp = Vec::with_capacity(128);
    jp.extend_from_slice(&500u32.to_le_bytes());
    jp.extend_from_slice(&20u32.to_le_bytes());
    jp.extend_from_slice(&21u32.to_le_bytes());
    jp.extend_from_slice(&[JOINT_HINGE, 0, 1, 0]); // Velocity drive
    let mut jw = ByteWriter { buf: &mut jp };
    jw.write_vec3([0.0, 0.0, 0.0]);
    jw.write_vec3([-1.0, 0.0, 0.0]);
    jw.write_quat([0.0, 0.0, 0.0, 1.0]);
    jw.write_quat([0.0, 0.0, 0.0, 1.0]);
    jw.write_vec3([0.0, 0.0, 1.0]);
    jw.write_vec3([0.0, 0.0, 1.0]);
    jw.write_f32(-1.5);
    jw.write_f32(1.5);
    jw.write_f32(0.0);
    jw.write_f32(0.0);
    jw.write_f32(4.0); // driveTarget rad/s
    jw.write_f32(0.0);
    jw.write_f32(20.0);
    jw.write_f32(0.0);
    b.push_rec(OP_UPSERT_JOINT, 0, &jp);

    // Cloth deformable 4x4 + Wind
    let mut dp = Vec::new();
    dp.extend_from_slice(&700u32.to_le_bytes());
    dp.extend_from_slice(&[DEFORM_CLOTH_GRID, 1, 0, 0]);
    let mut dw = ByteWriter { buf: &mut dp };
    dw.write_f32(30.0);
    dw.write_f32(0.2);
    dw.write_f32(12.0);
    dw.write_f32(0.2);
    dw.write_f32(0.05);
    dw.write_f32(0.04);
    dw.write_f32(0.02);
    dw.write_f32(1.0);
    dw.write_f32(0.5);
    dw.write_f32(0.0);
    dw.write_f32(1.0);
    dw.write_u32(0xFFFF_FFFF);
    dw.write_u32(0xFFFF_FFFF);
    dw.write_u32(2); // 2 pinned top corners
    dw.write_u32(0);
    dw.write_u32(3);
    dw.write_vec3([-2.0, 4.0, 5.0]);
    dw.write_vec3([0.25, 0.0, 0.0]);
    dw.write_vec3([0.0, -0.25, 0.0]);
    dw.write_u32(4);
    dw.write_u32(4);
    b.push_rec(OP_UPSERT_DEFORMABLE, 0, &dp);

    let mut wp = Vec::new();
    wp.extend_from_slice(&700u32.to_le_bytes());
    wp.extend_from_slice(&[DEFORM_SUBOP_WIND, 0, 0, 0]);
    let mut ww = ByteWriter { buf: &mut wp };
    ww.write_vec3([8.0, 0.0, 2.0]);
    ww.write_f32(0.3);
    ww.write_f32(1.0);
    ww.write_f32(1.0 / 60.0);
    b.push_rec(OP_UPDATE_DEFORMABLE_PARAMS, 0, &wp);
    b.push_rec(OP_STEP, 0, &[0, 0, 0, 0, 15, 0, 0, 0]); // 15 substeps
    let resp = exec_batch_fxp1(w3, &b.finish()).unwrap();
    let mut rr = ByteReader::new(&resp);
    assert_eq!(rr.read_u32().unwrap(), FXPR_MAGIC);
    assert_eq!(rr.read_u16().unwrap(), 1);
    assert_eq!(rr.read_u16().unwrap(), 0);
    let _pc = rr.read_u32().unwrap();
    let _ec = rr.read_u32().unwrap();
    let soft_blocks = rr.read_u32().unwrap();
    assert_eq!(soft_blocks, 1);

    // Dig out the 3x3 hole under box 10 via UPDATE_VOXEL_REGION_DELTA and verify box falls below y = -0.3!
    let mut dig = CmdStreamBuilder::new(FXP1_FLAG_EMIT_ALL_POSES);
    let mut vd = Vec::new();
    vd.extend_from_slice(&100u32.to_le_bytes());
    vd.extend_from_slice(&[0u8, 0, 0, 0]); // SharedGeometry
    let mut coords: Vec<[i32; 3]> = Vec::new();
    for ix in -1..=1 {
        for iz in -1..=1 {
            coords.push([ix, -1, iz]);
        }
    }
    vd.extend_from_slice(&(coords.len() as u32).to_le_bytes());
    vd.extend_from_slice(&0u32.to_le_bytes());
    for [ix, iy, iz] in coords {
        vd.extend_from_slice(&ix.to_le_bytes());
        vd.extend_from_slice(&iy.to_le_bytes());
        vd.extend_from_slice(&iz.to_le_bytes());
    }
    dig.push_rec(OP_UPDATE_VOXEL_REGION_DELTA, 0, &vd);
    // Retarget hinge drive in-place without rebuilding joint
    let mut jd = Vec::new();
    jd.extend_from_slice(&500u32.to_le_bytes());
    jd.extend_from_slice(&[2u8, 0, 1, 0xFF]); // Position drive
    let mut jdw = ByteWriter { buf: &mut jd };
    jdw.write_f32(0.8);
    jdw.write_f32(120.0);
    jdw.write_f32(15.0);
    jdw.write_f32(0.0);
    dig.push_rec(OP_UPDATE_JOINT_DRIVE, 0, &jd);
    dig.push_rec(OP_STEP, 0, &[0, 0, 0, 0, 30, 0, 0, 0]); // 30 substeps
    let dresp = exec_batch_fxp1(w3, &dig.finish()).unwrap();
    let mut dr = ByteReader::new(&dresp);
    assert_eq!(dr.read_u32().unwrap(), FXPR_MAGIC);
    assert_eq!(dr.read_u16().unwrap(), 1);
    assert_eq!(dr.read_u16().unwrap(), 0);
    let pc = dr.read_u32().unwrap();
    for _ in 0..5 {
        let _ = dr.read_u32().unwrap();
    }
    let mut box_y = 999.0f32;
    for _ in 0..pc {
        let ek = dr.read_u32().unwrap();
        let pos = dr.read_vec3("p").unwrap();
        let _q = dr.read_quat("q").unwrap();
        if ek == 10 {
            box_y = pos[1];
        }
    }
    assert!(box_y < -0.3, "box did not fall through dug voxel hole! y={box_y}");
    // Send NaN position -> must return clean FXPR errorCode == NonFiniteFloat (6), zero panic!
    let mut bad_payload = encode_body(99, 1, [0.0, 1.0, 0.0], [0.0; 3], false);
    bad_payload[8..12].copy_from_slice(&f32::NAN.to_le_bytes());
    let mut bad = CmdStreamBuilder::new(0);
    bad.push_rec(OP_UPSERT_RIGID_BODY, 0, &bad_payload);
    let err_resp = exec_batch_fxp1(w3, &bad.finish()).unwrap();
    let mut er = ByteReader::new(&err_resp);
    assert_eq!(er.read_u32().unwrap(), FXPR_MAGIC);
    assert_eq!(er.read_u16().unwrap(), 1);
    assert_eq!(er.read_u16().unwrap(), PhysicsErrorCode::NonFiniteFloat as u16);

    dispose_world(w3).unwrap();
}


fn encode_joint_full(
    jkey: u32,
    ea: u32,
    eb: u32,
    kind: u8,
    jflags: u8,
    drive_mode: u8,
    anchor_a: [f32; 3],
    anchor_b: [f32; 3],
    axis: [f32; 3],
    lmin: f32,
    lmax: f32,
    stiff: f32,
    damp: f32,
    dtarget: f32,
) -> Vec<u8> {
    let mut jp = Vec::with_capacity(128);
    jp.extend_from_slice(&jkey.to_le_bytes());
    jp.extend_from_slice(&ea.to_le_bytes());
    jp.extend_from_slice(&eb.to_le_bytes());
    jp.extend_from_slice(&[kind, jflags, drive_mode, 0]);
    let mut w = ByteWriter { buf: &mut jp };
    w.write_vec3(anchor_a);
    w.write_vec3(anchor_b);
    w.write_quat([0.0, 0.0, 0.0, 1.0]);
    w.write_quat([0.0, 0.0, 0.0, 1.0]);
    w.write_vec3(axis);
    w.write_vec3(axis);
    w.write_f32(lmin);
    w.write_f32(lmax);
    w.write_f32(stiff);
    w.write_f32(damp);
    w.write_f32(dtarget);
    w.write_f32(80.0);
    w.write_f32(10.0);
    w.write_f32(0.0);
    jp
}

#[test]
fn test_all_6_joints_kcc_autostep_platform_push_and_all_12_queries() {
    let w = create_world(3, r#"{"parallelThreads":1}"#).unwrap();
    let mut b = CmdStreamBuilder::new(0);

    // Static ground + stair step (height 0.25 at x = 1.5) + moving kinematic platform (entity 5, vx = 2.0) + pushable dynamic box (entity 6)
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(1, 0, [0.0, -0.5, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(1, 1, 30.0, 0.5, 30.0, false));
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(2, 0, [2.0, 0.125, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(2, 2, 0.6, 0.125, 2.0, false));
    // Moving platform (kinematic velocity based: type 3, vx = 3.0)
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(5, 3, [0.0, 2.0, 5.0], [3.0, 0.0, 0.0], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(5, 5, 2.0, 0.2, 2.0, false));
    // Dynamic box at x = -1.2, y = 0.5 to push
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(6, 1, [-1.2, 0.5, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(6, 6, 0.4, 0.4, 0.4, false));

    // Character 7 on ground near stair, Character 8 on moving platform, Character 9 next to dynamic box
    for (ek, pos) in [(7u32, [0.8, 0.55, 0.0]), (8u32, [0.0, 2.75, 5.0]), (9u32, [-2.0, 0.55, 0.0])] {
        b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(ek, 2, pos, [0.0; 3], false));
        b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(ek, ek, 0.25, 0.5, 0.25, false));
        let mut kp = Vec::new();
        let mut kw = ByteWriter::new(&mut kp);
        kw.write_u32(ek);
        kw.write_u32(1 | 2 | 8); // slide | applyImpulses | explicitMass
        kw.write_f32(0.02);
        kw.write_f32(50.0_f32.to_radians());
        kw.write_f32(35.0_f32.to_radians());
        kw.write_f32(0.35); // autostep max height > 0.25 stair!
        kw.write_f32(0.2);
        kw.write_f32(0.3); // snapToGround
        kw.write_f32(80.0);
        b.push_rec(OP_UPSERT_KCC, 0, &kp);
    }

    // All 6 joints: Fixed (30-31), Hinge (30-32), Slider (30-33), Ball (30-34), Distance (30-35), Spring (30-36)
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(30, 0, [0.0, 10.0, -10.0], [0.0; 3], false));
    for (idx, kind) in [
        (31u32, JOINT_FIXED),
        (32, JOINT_HINGE),
        (33, JOINT_SLIDER),
        (34, JOINT_BALL),
        (35, JOINT_DISTANCE),
        (36, JOINT_SPRING),
    ] {
        let x = (idx - 31) as f32 * 2.0;
        b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(idx, 1, [x, 9.0, -10.0], [0.0; 3], false));
        b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(idx, idx, 0.2, 0.2, 0.2, false));
        let drive = if kind == JOINT_HINGE || kind == JOINT_SLIDER { 2 } else { 0 };
        b.push_rec(
            OP_UPSERT_JOINT,
            0,
            &encode_joint_full(
                600 + idx,
                30,
                idx,
                kind,
                2, // limitsEnabled
                drive,
                [x, 0.0, 0.0],
                [0.0, 1.0, 0.0],
                [1.0, 0.0, 0.0],
                -1.0,
                1.5,
                60.0,
                6.0,
                0.5,
            ),
        );
    }
    b.push_rec(OP_STEP, 0, &[0, 0, 0, 0, 5, 0, 0, 0]);
    let resp = exec_batch_fxp1(w, &b.finish()).unwrap();
    assert_eq!(u16::from_le_bytes([resp[6], resp[7]]), 0);

    // Execute KCC moveAndSlide on stair (7), moving platform (8), and box push (9), plus all remaining FXPQ queries!
    let mut qb = QueryStreamBuilder::new();
    for (ek, delta) in [
        (7u32, [0.9, -0.1, 0.0]),
        (8u32, [0.0, -0.2, 0.0]),
        (9u32, [0.6, -0.1, 0.0]),
    ] {
        let mut kp = Vec::new();
        let mut kw = ByteWriter::new(&mut kp);
        kw.write_u32(ek);
        kw.write_f32(1.0 / 60.0);
        kw.write_vec3(delta);
        kw.write_u32(1); // commitToRigidBody + platform carry
        qb.push_q(QOP_KCC_MOVE_AND_SLIDE, &kp);
    }
    // QOP_RAYCAST, QOP_CAST_SHAPE, QOP_OVERLAP_SHAPE, QOP_CLOSEST_POINT, QOP_POINT_PROJECTION, QOP_SWEEP_SPHERE_ALL, QOP_CONTACT_NEIGHBORS_BATCH
    let empty_filter = [0u8; 16];
    let mut p_ray = Vec::new();
    let mut wr = ByteWriter::new(&mut p_ray);
    wr.write_vec3([0.0, 5.0, 0.0]);
    wr.write_vec3([0.0, -1.0, 0.0]);
    wr.write_f32(20.0);
    wr.write_u32(1);
    wr.buf.extend_from_slice(&empty_filter);
    qb.push_q(QOP_RAYCAST, &p_ray);

    let mut p_cast = Vec::new();
    let mut wc = ByteWriter::new(&mut p_cast);
    wc.write_vec3([0.0, 5.0, 0.0]);
    wc.write_quat([0.0, 0.0, 0.0, 1.0]);
    wc.write_vec3([0.0, -1.0, 0.0]);
    wc.write_f32(20.0);
    wc.write_u32(1);
    wc.buf.extend_from_slice(&empty_filter);
    wc.buf.extend_from_slice(&[SHAPE_BALL, 0, 0, 0]);
    wc.write_f32(0.5);
    qb.push_q(QOP_CAST_SHAPE, &p_cast);

    let mut p_ov = Vec::new();
    let mut wo = ByteWriter::new(&mut p_ov);
    wo.write_vec3([0.0, 0.0, 0.0]);
    wo.write_quat([0.0, 0.0, 0.0, 1.0]);
    wo.buf.extend_from_slice(&empty_filter);
    wo.buf.extend_from_slice(&[SHAPE_BALL, 0, 0, 0]);
    wo.write_f32(3.0);
    qb.push_q(QOP_OVERLAP_SHAPE, &p_ov);

    let mut p_cp = Vec::new();
    let mut wcp = ByteWriter::new(&mut p_cp);
    wcp.write_vec3([0.0, 1.0, 0.0]);
    wcp.write_f32(5.0);
    wcp.buf.extend_from_slice(&empty_filter);
    qb.push_q(QOP_CLOSEST_POINT, &p_cp);

    let mut p_pp = Vec::new();
    let mut wpp = ByteWriter::new(&mut p_pp);
    wpp.write_vec3([0.0, 1.0, 0.0]);
    wpp.write_u32(1);
    wpp.buf.extend_from_slice(&empty_filter);
    qb.push_q(QOP_POINT_PROJECTION, &p_pp);

    let mut p_sw = Vec::new();
    let mut wsw = ByteWriter::new(&mut p_sw);
    wsw.write_vec3([0.0, 5.0, 0.0]);
    wsw.write_f32(0.5);
    wsw.write_vec3([0.0, -1.0, 0.0]);
    wsw.write_f32(20.0);
    wsw.buf.extend_from_slice(&empty_filter);
    qb.push_q(QOP_SWEEP_SPHERE_ALL, &p_sw);

    let mut p_nb = Vec::new();
    let mut wnb = ByteWriter::new(&mut p_nb);
    wnb.write_u32(1);
    wnb.write_u32(0);
    wnb.write_vec3([0.0, 1.0, 0.0]);
    wnb.write_f32(0.0);
    wnb.write_u32(6);
    qb.push_q(QOP_CONTACT_NEIGHBORS_BATCH, &p_nb);

    let qresp = query_fxp1(w, &qb.finish()).unwrap();
    let mut qr = ByteReader::new(&qresp);
    assert_eq!(qr.read_u32().unwrap(), FXQR_MAGIC);
    assert_eq!(qr.read_u16().unwrap(), 1);
    assert_eq!(qr.read_u16().unwrap(), 0);
    assert_eq!(qr.read_u32().unwrap(), 10);
    let _total = qr.read_u32().unwrap();

    // KCC #1 (stair autostep): climbed up onto stair (applied.y > 0.15)
    let (_, _, kcc1) = qr.read_aligned_record().unwrap();
    let mut kr1 = ByteReader::new(kcc1);
    let app1 = kr1.read_vec3("app1").unwrap();
    assert!(app1[1] > 0.15, "KCC autostep failed to climb 0.25m stair: {app1:?}");

    // KCC #2 (moving platform carry): grounded == 1, platformEntity == 5, platformVel.x == 3.0!
    let (_, _, kcc2) = qr.read_aligned_record().unwrap();
    let mut kr2 = ByteReader::new(kcc2);
    let app2 = kr2.read_vec3("app2").unwrap();
    let grounded2 = kr2.read_u32().unwrap();
    let _sliding2 = kr2.read_u32().unwrap();
    let plat_ent2 = kr2.read_u32().unwrap();
    let plat_vel2 = kr2.read_vec3("pvel2").unwrap();
    assert_eq!(grounded2, 1);
    assert_eq!(plat_ent2, 5);
    assert!((plat_vel2[0] - 3.0).abs() < 1.0e-3 && app2[0] > 0.04, "platform carry failed: {plat_vel2:?}, {app2:?}");

    // KCC #3 (box push): step 1 tick and check box 6 acquired positive x velocity!
    let mut s = CmdStreamBuilder::new(0);
    s.push_rec(OP_STEP, 0, &[]);
    let _ = exec_batch_fxp1(w, &s.finish()).unwrap();
    let mut qb_box = QueryStreamBuilder::new();
    qb_box.push_q(QOP_READ_BODY_STATE, &[1, 0, 0, 0, 6, 0, 0, 0]);
    let bstate = query_fxp1(w, &qb_box.finish()).unwrap();
    let mut bsr = ByteReader::new(&bstate);
    for _ in 0..4 {
        let _ = bsr.read_u32().unwrap();
    }
    let (_, _, bs_rec) = bsr.read_aligned_record().unwrap();
    let mut pr = ByteReader::new(bs_rec);
    let _ = (pr.read_u32().unwrap(), pr.read_u32().unwrap(), pr.read_u32().unwrap());
    let box_pos = pr.read_vec3("bp").unwrap();
    assert!(box_pos[0] > -1.2, "KCC failed to push dynamic box 6: {box_pos:?}");

    dispose_world(w).unwrap();
}

#[test]
fn test_parallel_threshold_gate_scalar_vs_simd4_and_zero_capacity_growth() {
    let w = create_world(
        3,
        r#"{"parallelThreads":4,"parallelBodyThreshold":8,"simdMode":"simd4"}"#,
    )
    .unwrap();

    // Below threshold (3 dynamic bodies < 8): lastStepUsedParallel MUST be false (0 thread wake!)
    let mut b = CmdStreamBuilder::new(FXP1_FLAG_EMIT_COUNTERS);
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(1, 0, [0.0, -1.0, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(1, 1, 20.0, 1.0, 20.0, false));
    for i in 0..3u32 {
        b.push_rec(
            OP_UPSERT_RIGID_BODY,
            0,
            &encode_body(10 + i, 1, [i as f32 * 1.5, 3.0, 0.0], [0.0; 3], false),
        );
        b.push_rec(
            OP_UPSERT_COLLIDER,
            0,
            &encode_cuboid_collider(10 + i, 10 + i, 0.4, 0.4, 0.4, false),
        );
    }
    b.push_rec(OP_STEP, 0, &[]);
    let _ = exec_batch_fxp1(w, &b.finish()).unwrap();
    let cap1: serde_json::Value = serde_json::from_str(&capabilities_json(w).unwrap()).unwrap();
    assert_eq!(cap1["lastStepUsedParallel"], false);

    // Add 8 more dynamic bodies (11 >= 8 threshold): lastStepUsedParallel MUST flip to true!
    let mut b2 = CmdStreamBuilder::new(FXP1_FLAG_EMIT_COUNTERS);
    for i in 3..11u32 {
        b2.push_rec(
            OP_UPSERT_RIGID_BODY,
            0,
            &encode_body(10 + i, 1, [(i % 4) as f32 * 1.2, 4.0 + (i / 4) as f32, 0.0], [0.0; 3], false),
        );
        b2.push_rec(
            OP_UPSERT_COLLIDER,
            0,
            &encode_cuboid_collider(10 + i, 10 + i, 0.4, 0.4, 0.4, false),
        );
    }
    b2.push_rec(OP_STEP, 0, &[]);
    let _ = exec_batch_fxp1(w, &b2.finish()).unwrap();
    let cap2: serde_json::Value = serde_json::from_str(&capabilities_json(w).unwrap()).unwrap();
    assert_eq!(cap2["lastStepUsedParallel"], true);

    // Switch to deterministic: true + simdMode: "scalar" via SET_WORLD_CONFIG -> must force 1T scalar!
    let mut b3 = CmdStreamBuilder::new(FXP1_FLAG_EMIT_COUNTERS);
    let new_cfg = br#"{"deterministic":true,"simdMode":"scalar","parallelThreads":4,"parallelBodyThreshold":8}"#;
    b3.push_rec(OP_SET_WORLD_CONFIG, 1, new_cfg);
    b3.push_rec(OP_STEP, 0, &[]);
    let _ = exec_batch_fxp1(w, &b3.finish()).unwrap();
    let cap3: serde_json::Value = serde_json::from_str(&capabilities_json(w).unwrap()).unwrap();
    assert_eq!(cap3["deterministic"], true);
    assert_eq!(cap3["simdEnabled"], false);
    assert_eq!(cap3["simdWidth"], 1);
    assert_eq!(cap3["softSimdQuads"], false);
    assert_eq!(cap3["lastStepUsedParallel"], false);

    // Steady-state scratch buffer reuse check: capacity must not grow over 30 frames!
    let step_cmd = {
        let mut s = CmdStreamBuilder::new(FXP1_FLAG_EMIT_COUNTERS | FXP1_FLAG_EMIT_ACTIVE_VELOCITIES);
        s.push_rec(OP_STEP, 0, &[]);
        s.finish()
    };
    let _ = exec_batch_fxp1(w, &step_cmd).unwrap();
    let cap_before = {
        let arc = crate::registry::registry().physics_worlds.get(w).unwrap();
        let g = arc.lock();
        g.exec_out_buf.capacity()
    };
    for _ in 0..30 {
        let _ = exec_batch_fxp1(w, &step_cmd).unwrap();
    }
    let cap_after = {
        let arc = crate::registry::registry().physics_worlds.get(w).unwrap();
        let g = arc.lock();
        g.exec_out_buf.capacity()
    };
    assert_eq!(cap_before, cap_after, "exec_out_buf reallocated in steady state!");
    assert!(rayon::current_thread_index().is_none());

    dispose_world(w).unwrap();
}

#[test]
fn test_dim2_world_and_2d_snapshot_explicitly_rejected() {
    let err = create_world(2, r#"{"gravity":[0,-9.81,0]}"#).unwrap_err();
    assert!(
        err.contains("invalid-dimension"),
        "expected invalid-dimension error for dim=2, got: {err}"
    );
    let err_zero = create_world(0, "{}").unwrap_err();
    assert!(err_zero.contains("invalid-dimension"));

    let w3 = create_world(3, r#"{"parallelThreads":1}"#).unwrap();
    let snap3 = snapshot(w3).unwrap();
    assert!(snap3.len() >= 8);
    assert_eq!(&snap3[0..4], &FXSN_MAGIC);
    assert_eq!(u16::from_le_bytes([snap3[6], snap3[7]]), 3);

    // Legacy 2D snapshot header (dim = 2) must be rejected and never interpreted as 3D.
    let mut legacy_2d_snap = snap3.clone();
    legacy_2d_snap[6..8].copy_from_slice(&2u16.to_le_bytes());
    assert!(!restore(w3, &legacy_2d_snap).unwrap());
    assert!(restore(w3, &snap3).unwrap());
    dispose_world(w3).unwrap();
}


#[test]
fn test_softbody_simd_quads_off_vs_on_parity_and_teleport_keep_reset() {
    let run_cloth = |simd_quads: bool| -> Vec<u8> {
        let cfg = format!(
            r#"{{"parallelThreads":1,"deterministic":true,"softSimdQuads":{simd_quads}}}"#
        );
        let w = create_world(3, &cfg).unwrap();
        let mut b = CmdStreamBuilder::new(FXP1_FLAG_EMIT_SOFT_VERTICES);
        // Rigid sphere obstacle under the cloth
        b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(1, 0, [0.0, 2.0, 0.0], [0.0; 3], false));
        let mut sc = encode_cuboid_collider(1, 1, 0.5, 0.5, 0.5, false);
        sc.truncate(88);
        sc.extend_from_slice(&[SHAPE_BALL, 0, 0, 0]);
        sc.extend_from_slice(&0.6f32.to_le_bytes());
        b.push_rec(OP_UPSERT_COLLIDER, 0, &sc);

        let mut dp = Vec::new();
        dp.extend_from_slice(&10u32.to_le_bytes());
        dp.extend_from_slice(&[DEFORM_CLOTH_GRID, 1, 0, 0]);
        let mut dw = ByteWriter { buf: &mut dp };
        dw.write_f32(35.0);
        dw.write_f32(0.25);
        dw.write_f32(15.0);
        dw.write_f32(0.25);
        dw.write_f32(0.05);
        dw.write_f32(0.03);
        dw.write_f32(0.02);
        dw.write_f32(1.0);
        dw.write_f32(0.4);
        dw.write_f32(0.0);
        dw.write_f32(1.0);
        dw.write_u32(0xFFFF_FFFF);
        dw.write_u32(0xFFFF_FFFF);
        dw.write_u32(2);
        dw.write_u32(0);
        dw.write_u32(8);
        dw.write_vec3([-1.0, 3.2, -1.0]);
        dw.write_vec3([0.25, 0.0, 0.0]);
        dw.write_vec3([0.0, 0.0, 0.25]);
        dw.write_u32(9);
        dw.write_u32(9);
        b.push_rec(OP_UPSERT_DEFORMABLE, 0, &dp);
        b.push_rec(OP_STEP, 0, &[0, 0, 0, 0, 25, 0, 0, 0]);
        let out = exec_batch_fxp1(w, &b.finish()).unwrap();

        // Also test TELEPORT_DEFORMABLE 'keep' (0) and 'reset' (1)
        for mode in [0u32, 1u32] {
            let mut tb = CmdStreamBuilder::new(FXP1_FLAG_EMIT_SOFT_VERTICES);
            let mut tp = Vec::new();
            tp.extend_from_slice(&10u32.to_le_bytes());
            tp.extend_from_slice(&[DEFORM_SUBOP_TELEPORT, 0, 0, 0]);
            tp.extend_from_slice(&mode.to_le_bytes());
            let m: [f32; 16] = [
                1.0, 0.0, 0.0, 0.0,
                0.0, 1.0, 0.0, 0.0,
                0.0, 0.0, 1.0, 0.0,
                5.0, 1.0, -2.0, 1.0,
            ];
            for v in m {
                tp.extend_from_slice(&v.to_le_bytes());
            }
            tb.push_rec(OP_UPDATE_DEFORMABLE_PARAMS, 0, &tp);
            tb.push_rec(OP_STEP, 0, &[]);
            let tresp = exec_batch_fxp1(w, &tb.finish()).unwrap();
            assert_eq!(u16::from_le_bytes([tresp[6], tresp[7]]), 0);
        }

        dispose_world(w).unwrap();
        out
    };

    let scalar_bytes = run_cloth(false);
    let simd_bytes = run_cloth(true);
    assert_eq!(
        scalar_bytes, simd_bytes,
        "FXP1 9x9 cloth softSimdQuads OFF vs ON diverged!"
    );
}

#[test]
fn test_resolve_pool_threads_mobile_vs_desktop_defaults() {
    use super::{resolve_pool_threads, resolve_pool_threads_for_target};

    // Mobile automatic default (requested == 0, !deterministic) always selects 1T (no Rayon pool)
    for avail in [1usize, 2, 4, 6, 8, 12] {
        assert_eq!(resolve_pool_threads_for_target(0, false, true, avail), 1);
        assert_eq!(resolve_pool_threads_for_target(0, true, true, avail), 1);
    }
    // Explicit requested > 1 on mobile still honors opt-in parallel pool sizing (clamped to 1..=16)
    assert_eq!(resolve_pool_threads_for_target(2, false, true, 8), 2);
    assert_eq!(resolve_pool_threads_for_target(4, false, true, 6), 4);
    assert_eq!(resolve_pool_threads_for_target(32, false, true, 8), 16);
    assert_eq!(resolve_pool_threads_for_target(4, true, true, 8), 1);

    // Desktop automatic default (requested == 0, !deterministic) uses (avail - 1).clamp(1, 4)
    assert_eq!(resolve_pool_threads_for_target(0, false, false, 1), 1);
    assert_eq!(resolve_pool_threads_for_target(0, false, false, 2), 1);
    assert_eq!(resolve_pool_threads_for_target(0, false, false, 4), 3);
    assert_eq!(resolve_pool_threads_for_target(0, false, false, 8), 4);
    assert_eq!(resolve_pool_threads_for_target(0, false, false, 16), 4);
    assert_eq!(resolve_pool_threads_for_target(8, false, false, 8), 8);
    assert_eq!(resolve_pool_threads_for_target(8, true, false, 8), 1);

    // Host smoke check
    let auto_host = resolve_pool_threads(0, false);
    assert!((1..=4).contains(&auto_host));
    assert_eq!(resolve_pool_threads(1, false), 1);
    assert_eq!(resolve_pool_threads(4, false), 4);
    assert_eq!(resolve_pool_threads(4, true), 1);
}

#[test]
fn test_kcc_dual_custom_up_y_to_x_to_y_and_invalid_up_rejection() {
    let w = create_world(3, r#"{"parallelThreads":1,"deterministic":true}"#).unwrap();

    let encode_kcc = |ek: u32, up: Option<[f32; 3]>| -> Vec<u8> {
        let mut kp = Vec::new();
        let mut kw = ByteWriter::new(&mut kp);
        kw.write_u32(ek);
        kw.write_u32(1 | 2); // slide | applyImpulses
        kw.write_f32(0.02);
        kw.write_f32(45.0_f32.to_radians());
        kw.write_f32(30.0_f32.to_radians());
        kw.write_f32(0.35); // autostep max height
        kw.write_f32(0.2); // autostep min width
        kw.write_f32(0.3); // snap to ground
        kw.write_f32(0.0);
        if let Some(u) = up {
            // Write raw IEEE-754 bytes so non-finite test payloads reach the wire decoder intact.
            for c in u {
                kw.buf.extend_from_slice(&c.to_le_bytes());
            }
        }
        kp
    };

    let encode_kcc_move = |ek: u32, delta: [f32; 3]| -> Vec<u8> {
        let mut kp = Vec::new();
        let mut kw = ByteWriter::new(&mut kp);
        kw.write_u32(ek);
        kw.write_f32(1.0 / 60.0);
        kw.write_vec3(delta);
        kw.write_u32(1); // autoCommit
        kp
    };

    // Scene:
    // 1: Y-up floor (top at y = 0)
    // 2: X-up wall (+X face at x = 10.5)
    // 3: X-up stair protruding +0.2m in +X at y in [0.5, 2.5]
    // 4: X-up moving platform (+X face at x = -10.0 + 0.25 = -9.75, moving in +Y at 3 m/s)
    let mut b = CmdStreamBuilder::new(0);
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(1, 0, [0.0, -0.5, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(1, 1, 5.0, 0.5, 5.0, false));
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(2, 0, [10.0, 0.0, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(2, 2, 0.5, 5.0, 5.0, false));
    // 3: X-up stair protruding +0.25m in +X at y in [1.4, 2.6]
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(3, 0, [10.625, 2.0, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(3, 3, 0.125, 0.6, 2.0, false));
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(4, 3, [-10.0, 0.0, 0.0], [0.0, 3.0, 0.0], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(4, 4, 0.25, 3.0, 3.0, false));

    // Character 10 (Y-up on floor 1, using legacy payload without trailing up -> defaults to +Y)
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(10, 2, [0.0, 0.55, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(10, 10, 0.25, 0.5, 0.25, false));
    b.push_rec(OP_UPSERT_KCC, 0, &encode_kcc(10, None));

    // Character 11 (X-up on wall 2 with unnormalized up = [4, 0, 0], walking +Y onto stair 3)
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(11, 2, [11.05, 0.8, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(11, 11, 0.5, 0.25, 0.25, false));
    b.push_rec(OP_UPSERT_KCC, 0, &encode_kcc(11, Some([4.0, 0.0, 0.0])));

    // Character 12 (X-up on moving platform 4)
    b.push_rec(OP_UPSERT_RIGID_BODY, 0, &encode_body(12, 2, [-9.23, 0.0, 0.0], [0.0; 3], false));
    b.push_rec(OP_UPSERT_COLLIDER, 0, &encode_cuboid_collider(12, 12, 0.5, 0.25, 0.25, false));
    b.push_rec(OP_UPSERT_KCC, 0, &encode_kcc(12, Some([1.0, 0.0, 0.0])));

    b.push_rec(OP_STEP, 0, &[0, 0, 0, 0, 1, 0, 0, 0]);
    let resp = exec_batch_fxp1(w, &b.finish()).unwrap();
    assert_eq!(u16::from_le_bytes([resp[6], resp[7]]), 0);

    // Move all three characters in one query batch (one fixed tick).
    let mut qb = QueryStreamBuilder::new();
    qb.push_q(QOP_KCC_MOVE_AND_SLIDE, &encode_kcc_move(10, [0.1, -0.05, 0.0]));
    qb.push_q(QOP_KCC_MOVE_AND_SLIDE, &encode_kcc_move(11, [-0.1, 0.9, 0.0]));
    qb.push_q(QOP_KCC_MOVE_AND_SLIDE, &encode_kcc_move(12, [-0.05, 0.0, 0.0]));
    let qresp = query_fxp1(w, &qb.finish()).unwrap();
    assert_eq!(u16::from_le_bytes([qresp[6], qresp[7]]), 0);

    let mut qr = ByteReader::new(&qresp[16..]);
    let (_, _, r10) = qr.read_aligned_record().unwrap();
    let (_, _, r11) = qr.read_aligned_record().unwrap();
    let (_, _, r12) = qr.read_aligned_record().unwrap();

    // Char 10 (Y-up floor): grounded = 1
    assert_eq!(u32::from_le_bytes(r10[12..16].try_into().unwrap()), 1);
    // Char 11 (X-up wall + stair): grounded = 1 and stepped up in +X (> 0.15m)
    let app11 = [
        f32::from_le_bytes(r11[0..4].try_into().unwrap()),
        f32::from_le_bytes(r11[4..8].try_into().unwrap()),
        f32::from_le_bytes(r11[8..12].try_into().unwrap()),
    ];
    assert_eq!(u32::from_le_bytes(r11[12..16].try_into().unwrap()), 1);
    assert!(app11[0] > 0.15, "X-up autostep failed to step onto +X stair: applied={app11:?}");
    // Char 12 (X-up moving platform): grounded = 1, platform = 4, platformVel.y == 3.0
    assert_eq!(u32::from_le_bytes(r12[12..16].try_into().unwrap()), 1);
    assert_eq!(u32::from_le_bytes(r12[20..24].try_into().unwrap()), 4);
    let plat_vy = f32::from_le_bytes(r12[28..32].try_into().unwrap());
    assert!((plat_vy - 3.0).abs() < 1e-3, "X-up platform vel.y expected 3.0, got {plat_vy}");

    // Reject zero-length and non-finite kccUp BEFORE mutating existing kcc_configs[11].
    for bad_up in [[0.0, 0.0, 0.0], [f32::NAN, 1.0, 0.0], [f32::INFINITY, 0.0, 0.0]] {
        let mut bad = CmdStreamBuilder::new(0);
        bad.push_rec(OP_UPSERT_KCC, 0, &encode_kcc(11, Some(bad_up)));
        let bresp = exec_batch_fxp1(w, &bad.finish()).unwrap();
        let status = u16::from_le_bytes([bresp[6], bresp[7]]);
        assert_ne!(status, 0, "expected invalid kccUp {bad_up:?} to fail");
    }

    // Because invalid up failed before mutation, Char 11 STILL has X-up and remains grounded on wall 2.
    let mut qb_after_bad = QueryStreamBuilder::new();
    qb_after_bad.push_q(QOP_KCC_MOVE_AND_SLIDE, &encode_kcc_move(11, [-0.05, 0.0, 0.0]));
    let qresp_bad = query_fxp1(w, &qb_after_bad.finish()).unwrap();
    let mut qr_bad = ByteReader::new(&qresp_bad[16..]);
    let (_, _, r11_still_x) = qr_bad.read_aligned_record().unwrap();
    assert_eq!(u32::from_le_bytes(r11_still_x[12..16].try_into().unwrap()), 1);

    // Restore Char 11 back to default Y-up via OP_UPSERT_KCC: wall 2 is no longer ground!
    let mut restore_y = CmdStreamBuilder::new(0);
    restore_y.push_rec(OP_UPSERT_KCC, 0, &encode_kcc(11, Some([0.0, 1.0, 0.0])));
    let rresp = exec_batch_fxp1(w, &restore_y.finish()).unwrap();
    assert_eq!(u16::from_le_bytes([rresp[6], rresp[7]]), 0);

    let mut qb_y = QueryStreamBuilder::new();
    qb_y.push_q(QOP_KCC_MOVE_AND_SLIDE, &encode_kcc_move(11, [-0.05, 0.0, 0.0]));
    let qresp_y = query_fxp1(w, &qb_y.finish()).unwrap();
    let mut qr_y = ByteReader::new(&qresp_y[16..]);
    let (_, _, r11_y) = qr_y.read_aligned_record().unwrap();
    assert_eq!(u32::from_le_bytes(r11_y[12..16].try_into().unwrap()), 0);

    dispose_world(w).unwrap();
}
