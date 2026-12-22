//! Real dynamic-library (`dlopen`) ABI integration test verifying `libforgeax_modeling_ext`
//! against `packages/native-runtime/include/forgeax_ext_abi.h` (FORGEAX_EXT_ABI_VERSION = 1).

#[cfg(unix)]
#[test]
fn dlopen_forgeax_modeling_ext_executes_fxm1_and_parallel_zero_copy() {
    use std::ffi::{c_char, c_void, CStr, CString};
    use std::path::PathBuf;

    use forgeax_modeling_ext::{ForgeaxExtDescriptor, ForgeaxExtFreeFn, FORGEAX_EXT_ABI_VERSION};
    use forgeax_modeling_kernel_protocol::wire::*;

    const RTLD_NOW: i32 = 2;
    extern "C" {
        fn dlopen(filename: *const c_char, flag: i32) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn dlerror() -> *const c_char;
    }

    // Locate the cdylib built next to this integration test binary in target/<profile>/.
    let exe = std::env::current_exe().expect("current_exe");
    let target_profile_dir: PathBuf = exe
        .parent()
        .and_then(|p| p.parent())
        .expect("target/<profile> dir")
        .to_path_buf();
    let dylib_name = if cfg!(target_os = "macos") {
        "libforgeax_modeling_ext.dylib"
    } else {
        "libforgeax_modeling_ext.so"
    };
    let dylib_path = target_profile_dir.join(dylib_name);
    assert!(
        dylib_path.exists(),
        "expected compiled cdylib at {}; build crate lib first",
        dylib_path.display()
    );

    let cpath = CString::new(dylib_path.to_str().unwrap()).unwrap();
    let handle = unsafe { dlopen(cpath.as_ptr(), RTLD_NOW) };
    assert!(!handle.is_null(), "dlopen failed: {:?}", unsafe {
        let e = dlerror();
        if e.is_null() {
            String::new()
        } else {
            CStr::from_ptr(e).to_string_lossy().into_owned()
        }
    });

    let sym = unsafe { dlsym(handle, CString::new("forgeax_ext_init").unwrap().as_ptr()) };
    assert!(!sym.is_null(), "missing exported forgeax_ext_init symbol");

    type InitFn = unsafe extern "C" fn() -> *const ForgeaxExtDescriptor;
    let init_fn: InitFn = unsafe { std::mem::transmute(sym) };
    let desc = unsafe { &*init_fn() };
    assert_eq!(desc.abi_version, FORGEAX_EXT_ABI_VERSION);
    assert_eq!(
        unsafe { CStr::from_ptr(desc.name) }.to_str().unwrap(),
        "forgeax.modeling"
    );
    let invoke = desc.invoke.expect("invoke callback");

    let call = |method: &str, input: &[u8]| -> Vec<u8> {
        let mut out_ptr: *mut u8 = std::ptr::null_mut();
        let mut out_len: usize = 0;
        let mut out_free: Option<ForgeaxExtFreeFn> = None;
        let mut out_ctx: *mut c_void = std::ptr::null_mut();
        let mut err = [0i8; 512];
        let rc = unsafe {
            invoke(
                method.as_ptr() as *const c_char,
                method.len(),
                if input.is_empty() {
                    std::ptr::null()
                } else {
                    input.as_ptr()
                },
                input.len(),
                &mut out_ptr,
                &mut out_len,
                &mut out_free,
                &mut out_ctx,
                err.as_mut_ptr(),
                err.len(),
            )
        };
        assert_eq!(rc, 0, "invoke({method}) failed: {:?}", unsafe {
            CStr::from_ptr(err.as_ptr()).to_string_lossy()
        });
        let data = if out_ptr.is_null() || out_len == 0 {
            Vec::new()
        } else {
            let v = unsafe { std::slice::from_raw_parts(out_ptr, out_len) }.to_vec();
            let free_fn = out_free.expect("non-empty native ext output must provide out_free");
            unsafe { free_fn(out_ptr, out_len, out_ctx) };
            v
        };
        data
    };

    // 1. Check info
    let info_json = String::from_utf8(call("info", &[])).unwrap();
    assert!(info_json.contains("\"protocol\":\"FXM1\""));
    assert!(info_json.contains("\"parallel\":true"));

    // 2. Execute an ephemeral FXM1 batch producing FMEX + FXEM
    let mut batch = BinWriter::with_capacity(256);
    batch.push_u32(FXM1_MAGIC);
    batch.push_u32(FXM1_VERSION);
    batch.push_u64(0);
    batch.push_u32(4);

    // OP_BOX
    let mut bp = BinWriter::with_capacity(96);
    for v in [1.0f64, 0.8, 0.6] {
        bp.push_bytes(&v.to_le_bytes());
    }
    for s in [1u32, 1, 1] {
        bp.push_u32(s);
    }
    for c in [0.0f64, 0.0, 0.0] {
        bp.push_bytes(&c.to_le_bytes());
    }
    bp.push_u32(4);
    bp.push_bytes(b"body");
    bp.push_u32(0);
    let bp = bp.finish();
    batch.push_bytes(&OP_BOX.to_le_bytes());
    batch.push_bytes(&0u16.to_le_bytes());
    batch.push_u32(bp.len() as u32);
    batch.push_bytes(&bp);

    // OP_SUBDIVIDE (levels=2 -> 96 faces)
    let mut sp = BinWriter::with_capacity(32);
    sp.push_u32(2);
    sp.push_bytes(&[0u8, 0u8]);
    sp.push_bytes(&0.0f64.to_le_bytes());
    sp.push_u32(100_000);
    let sp = sp.finish();
    batch.push_bytes(&OP_SUBDIVIDE.to_le_bytes());
    batch.push_bytes(&0u16.to_le_bytes());
    batch.push_u32(sp.len() as u32);
    batch.push_bytes(&sp);

    // OP_UV_AUTO
    let mut up = BinWriter::with_capacity(32);
    up.push_bytes(&45.0f64.to_le_bytes());
    up.push_bytes(&[1u8]);
    up.push_u32(512);
    up.push_bytes(&2.0f64.to_le_bytes());
    up.push_bytes(&[1u8, 0u8]);
    let up = up.finish();
    batch.push_bytes(&OP_UV_AUTO.to_le_bytes());
    batch.push_bytes(&0u16.to_le_bytes());
    batch.push_u32(up.len() as u32);
    batch.push_bytes(&up);

    // OP_EXPORT_FMEX
    let ej = br#"{"key":"dlopen-prop","normals":{"mode":"weighted"}}"#;
    batch.push_bytes(&OP_EXPORT_FMEX.to_le_bytes());
    batch.push_bytes(&0u16.to_le_bytes());
    batch.push_u32(ej.len() as u32);
    batch.push_bytes(ej);

    let batch_bytes = batch.finish();
    let rec = call("fxm1.exec", &batch_bytes);
    let mut r = BinReader::new(&rec);
    assert_eq!(r.read_u32().unwrap(), FXR1_MAGIC);
    assert_eq!(r.read_u32().unwrap(), FXM1_VERSION);
    assert_eq!(r.read_u64().unwrap(), 0);
    assert_eq!(r.read_u32().unwrap(), 96);

    // 3. Execute parallel FXP1 envelope with 8 props
    let mut env = BinWriter::with_capacity(batch_bytes.len() * 8 + 64);
    env.push_u32(FXP1_MAGIC);
    env.push_u32(FXM1_VERSION);
    env.push_u32(8);
    for _ in 0..8 {
        env.push_u32(batch_bytes.len() as u32);
        env.push_bytes(&batch_bytes);
    }
    let par = call("fxm1.exec_parallel", &env.finish());
    let mut pr = BinReader::new(&par);
    assert_eq!(pr.read_u32().unwrap(), FXP1_MAGIC);
    assert_eq!(pr.read_u32().unwrap(), FXM1_VERSION);
    assert_eq!(pr.read_u32().unwrap(), 8);
    for _ in 0..8 {
        assert_eq!(pr.read_blob().unwrap(), rec.as_slice());
    }

    // 4. Procedural PBR surface texture generation (always present in runtime-poly)
    let mut pbr = BinWriter::with_capacity(112);
    pbr.push_u32(16); // width
    pbr.push_u32(16); // height
    pbr.push_u8(1); // GEN_BRICK
    pbr.push_u32(7); // seed
    pbr.push_f64(4.0); // scale
    pbr.push_u32(3); // octaves
    for v in [0.35, 0.2, 0.15] {
        pbr.push_f64(v);
    } // base_rgb
    for v in [0.75, 0.55, 0.45] {
        pbr.push_f64(v);
    } // accent_rgb
    pbr.push_f64(0.3); // rough_min
    pbr.push_f64(0.8); // rough_max
    pbr.push_f64(0.05); // metallic
    pbr.push_f64(2.0); // normal_strength
    let pbr_rec = call("surface.generate_pbr", &pbr.finish());
    let mut sr = BinReader::new(&pbr_rec);
    assert_eq!(sr.read_u32().unwrap(), FXR1_MAGIC);
    assert_eq!(sr.read_u32().unwrap(), FXM1_VERSION);
    assert_eq!(sr.read_u64().unwrap(), 0);
    assert_eq!(sr.read_u32().unwrap(), 16);
    assert_eq!(sr.read_u32().unwrap(), 16);
    assert_eq!(sr.read_u32().unwrap(), 4);
    for expected_kind in [10u32, 11, 12, 13] {
        assert_eq!(sr.read_u32().unwrap(), expected_kind);
        let blob = sr.read_blob().unwrap();
        assert_eq!(blob.len(), 16 * 16 * 4);
    }

    // 5. Migrated domain RPC methods over dlopen when built with `--features full`
    #[cfg(feature = "full")]
    {
        // 5a. Compiled RPC route discovery (`rpcRoutes` in info) & retired B-Rep/Font routes
        assert!(info_json.contains("\"rpcRoutes\":["));
        assert!(info_json.contains("\"rpc.quad.\""));
        assert!(!info_json.contains("\"rpc.brep."));
        assert!(!info_json.contains("\"rpc.font."));

        let mut out_ptr: *mut u8 = std::ptr::null_mut();
        let mut out_len: usize = 0;
        let mut out_free: Option<ForgeaxExtFreeFn> = None;
        let mut out_ctx: *mut c_void = std::ptr::null_mut();
        let mut err = [0i8; 512];
        let retired_method = "rpc.brep.build";
        let rc = unsafe {
            invoke(
                retired_method.as_ptr() as *const c_char,
                retired_method.len(),
                std::ptr::null(),
                0,
                &mut out_ptr,
                &mut out_len,
                &mut out_free,
                &mut out_ctx,
                err.as_mut_ptr(),
                err.len(),
            )
        };
        assert_ne!(rc, 0, "retired rpc.brep.build must fail");
        let err_msg = unsafe { CStr::from_ptr(err.as_ptr()).to_string_lossy() };
        assert!(
            err_msg.contains("unknown or disabled"),
            "unexpected error for retired rpc.brep.build: {err_msg}"
        );

        // 5b. Texture float packing (`rpc.tex.pack_f32`)
        let mut tw = BinWriter::with_capacity(80);
        tw.push_u32(2); // width
        tw.push_u32(2); // height
        tw.push_u32(0); // flags (4-channel linear RGBA f32 -> RGBA8)
        for _ in 0..4 {
            for ch in [0.5f32, 0.25, 0.75, 1.0] {
                tw.push_f32(ch);
            }
        }
        let packed_rgba = call("rpc.tex.pack_f32", &tw.finish());
        assert_eq!(packed_rgba.len(), 2 * 2 * 4);

        // 5c. Retained TriangleBvh create + raycast + dispose (`rpc.bvh_draw.*`)
        let mut vw = BinWriter::with_capacity(128);
        vw.push_u32(0); // indexed f64 triangles
        vw.push_u32(9); // 3 vertices * 3 coords
        vw.push_u32(3); // 1 triangle * 3 indices
        for c in [-1.0f64, -1.0, 0.0, 1.0, -1.0, 0.0, 0.0, 1.0, 0.0] {
            vw.push_f64(c);
        }
        for idx in [0u32, 1, 2] {
            vw.push_u32(idx);
        }
        let bvh_h_bytes = call("rpc.bvh_draw.tri_bvh_create", &vw.finish());
        let bvh_handle = u64::from_le_bytes(bvh_h_bytes.try_into().unwrap());
        assert_ne!(bvh_handle, 0);

        let mut rw = BinWriter::with_capacity(80);
        rw.push_u64(bvh_handle);
        for v in [0.0, 0.0, 2.0] {
            rw.push_f64(v);
        } // origin
        for v in [0.0, 0.0, -1.0] {
            rw.push_f64(v);
        } // dir
        rw.push_f64(0.0); // min_t
        rw.push_f64(10.0); // max_t
        rw.push_u32(0); // flags
        let hit = call("rpc.bvh_draw.tri_bvh_raycast", &rw.finish());
        assert!(!hit.is_empty(), "expected raycast hit against z=0 triangle");
        assert_eq!(
            call("rpc.bvh_draw.tri_bvh_dispose", &bvh_handle.to_le_bytes()),
            vec![1]
        );
    }

    if let Some(unload) = desc.on_unload {
        unsafe { unload() };
    }
}
