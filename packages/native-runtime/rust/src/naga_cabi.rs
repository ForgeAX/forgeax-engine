//! Zero-WASM Layer 1 Naga WGSL/GLSL composition, validation, and reflection C-ABI bridge.
//!
//! Shares the exact single-source Rust implementation from `packages/render-wasm/src/{naga,compose}.rs`
//! via `build.rs` so Android and iOS (`--jitless`, `v8_enable_webassembly = false`) produce
//! byte-identical WGSL, ABI verification, and reflection JSON without any `.wasm` artifact.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use parking_lot::Mutex;
use serde::Deserialize;

pub mod wasm_shim {
    #[derive(Debug, Clone)]
    pub struct JsError(pub String);

    impl JsError {
        pub fn new(msg: &str) -> Self {
            Self(msg.to_owned())
        }
    }

    #[derive(Debug, Clone)]
    pub struct JsValue(Option<String>);

    impl JsValue {
        pub const UNDEFINED: Self = Self(None);

        pub fn from_str(s: &str) -> Self {
            Self(Some(s.to_owned()))
        }

        pub fn as_string(&self) -> Option<String> {
            self.0.clone()
        }
    }

    pub mod js_sys {
        use super::JsValue;

        pub struct Function(pub Box<dyn Fn(&str) -> Result<String, String>>);

        impl Function {
            pub fn call1(&self, _this: &JsValue, arg: &JsValue) -> Result<JsValue, String> {
                let s = arg.as_string().unwrap_or_default();
                (self.0)(&s).map(|out| JsValue::from_str(&out))
            }
        }
    }
}

#[allow(dead_code, clippy::all)]
mod naga {
    include!(concat!(env!("OUT_DIR"), "/naga_shared.rs"));

    pub fn verify_normalized_wgsl(original: &str, normalized: &str) -> Result<String, String> {
        let orig_mod = ::naga::front::wgsl::parse_str(original)
            .map_err(|e| format!("WGSL writer output failed to parse: {e}"))?;
        let orig_info = ::naga::valid::Validator::new(
            ::naga::valid::ValidationFlags::all(),
            ::naga::valid::Capabilities::all(),
        )
        .validate(&orig_mod)
        .map_err(|e| format!("WGSL writer output failed validation: {e}"))?;
        let xform = super::wasm_shim::js_sys::Function(Box::new({
            let target = normalized.to_owned();
            move |_| Ok(target.clone())
        }));
        write_checked_wgsl_with_transform(&orig_mod, &orig_info, Some(&xform))
            .map_err(|e| format!("shader-compile-failed: {e}"))
    }
}

#[allow(dead_code, clippy::all)]
mod compose {
    include!(concat!(env!("OUT_DIR"), "/compose_shared.rs"));
}

static NEXT_HANDLE: AtomicU64 = AtomicU64::new(1);

fn parsed_table() -> &'static Mutex<HashMap<u64, naga::ParsedModule>> {
    static TABLE: OnceLock<Mutex<HashMap<u64, naga::ParsedModule>>> = OnceLock::new();
    TABLE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn validated_table() -> &'static Mutex<HashMap<u64, naga::ValidatedModule>> {
    static TABLE: OnceLock<Mutex<HashMap<u64, naga::ValidatedModule>>> = OnceLock::new();
    TABLE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum NagaRequest {
    ComposeShader {
        entry: String,
        imports_json: String,
        defines_json: String,
    },
    VerifyNormalized {
        original: String,
        normalized: String,
    },
    Parse {
        source: String,
    },
    FreeParsed {
        id: u64,
    },
    Validate {
        id: u64,
    },
    FreeValidated {
        id: u64,
    },
    ValidateRenderEntries {
        id: u64,
        vertex: String,
        fragment: Option<String>,
        formats_json: Option<String>,
    },
    EmitReflection {
        id: u64,
        options_json: String,
    },
    SpecializeComputeEntries {
        source: String,
        entries_json: String,
    },
    TranslateGlslStage {
        source: String,
        options_json: String,
    },
    TranslateGlslProgram {
        vertex: String,
        fragment: String,
        options_json: String,
    },
}

pub fn call_json(request_json: &str) -> Result<String, String> {
    let req: NagaRequest =
        serde_json::from_str(request_json).map_err(|e| format!("naga_call_json invalid request: {e}"))?;
    match req {
        NagaRequest::ComposeShader {
            entry,
            imports_json,
            defines_json,
        } => compose::compose_shader(&entry, &imports_json, &defines_json, None).map_err(|e| e.0),
        NagaRequest::VerifyNormalized {
            original,
            normalized,
        } => naga::verify_normalized_wgsl(&original, &normalized),
        NagaRequest::Parse { source } => {
            let parsed = naga::parse(&source).map_err(|e| e.0)?;
            let id = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
            parsed_table().lock().insert(id, parsed);
            Ok(id.to_string())
        }
        NagaRequest::FreeParsed { id } => {
            parsed_table().lock().remove(&id);
            Ok(String::new())
        }
        NagaRequest::Validate { id } => {
            let parsed = parsed_table()
                .lock()
                .remove(&id)
                .ok_or_else(|| format!("unknown or already-consumed ParsedModule handle {id}"))?;
            let validated = naga::validate(parsed).map_err(|e| e.0)?;
            let vid = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
            validated_table().lock().insert(vid, validated);
            Ok(vid.to_string())
        }
        NagaRequest::FreeValidated { id } => {
            validated_table().lock().remove(&id);
            Ok(String::new())
        }
        NagaRequest::ValidateRenderEntries {
            id,
            vertex,
            fragment,
            formats_json,
        } => {
            let guard = validated_table().lock();
            let validated = guard
                .get(&id)
                .ok_or_else(|| format!("unknown ValidatedModule handle {id}"))?;
            naga::validate_render_entries(validated, &vertex, fragment, formats_json)
                .map(|()| String::new())
                .map_err(|e| e.0)
        }
        NagaRequest::EmitReflection { id, options_json } => {
            let guard = validated_table().lock();
            let validated = guard
                .get(&id)
                .ok_or_else(|| format!("unknown ValidatedModule handle {id}"))?;
            naga::emit_reflection(validated, &options_json).map_err(|e| e.0)
        }
        NagaRequest::SpecializeComputeEntries {
            source,
            entries_json,
        } => naga::specialize_compute_entries(&source, &entries_json).map_err(|e| e.0),
        NagaRequest::TranslateGlslStage {
            source,
            options_json,
        } => naga::translate_glsl_stage(&source, &options_json).map_err(|e| e.0),
        NagaRequest::TranslateGlslProgram {
            vertex,
            fragment,
            options_json,
        } => naga::translate_glsl_program(&vertex, &fragment, &options_json).map_err(|e| e.0),
    }
}
