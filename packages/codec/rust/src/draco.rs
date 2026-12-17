//! Stateless thread-safe native Google Draco 1.5.7 geometry decoder.
//! Decodes meshes and point clouds directly into 4-byte-aligned TypedArray binary buffers
//! with zero WASM and zero WebWorkers (unblocks iOS `--no-workers` Draco GLB loading).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::ffi::{CStr, CString};

#[cfg(forgeax_has_draco)]
#[repr(C)]
struct ForgeaxDracoAttrReq {
    name: *const std::os::raw::c_char,
    attr_id: i32,
    out_type: u32,
}

#[cfg(forgeax_has_draco)]
#[repr(C)]
struct ForgeaxDracoAttrOut {
    name: [std::os::raw::c_char; 64],
    item_size: u32,
    out_type: u32,
    normalized: u32,
    byte_offset: u32,
    byte_length: u32,
}

#[cfg(forgeax_has_draco)]
#[repr(C)]
struct ForgeaxDracoResult {
    ok: i32,
    num_points: u32,
    num_indices: u32,
    index_is_u32: u32,
    index_byte_offset: u32,
    index_byte_length: u32,
    attr_count: u32,
    attrs: *mut ForgeaxDracoAttrOut,
    data: *mut u8,
    data_len: usize,
}

#[cfg(forgeax_has_draco)]
extern "C" {
    fn forgeax_draco_decode(
        input_bytes: *const u8,
        input_len: usize,
        use_unique_ids: u32,
        reqs: *const ForgeaxDracoAttrReq,
        req_count: usize,
        out_res: *mut ForgeaxDracoResult,
    ) -> i32;
    fn forgeax_draco_free_result(res: *mut ForgeaxDracoResult);
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DracoTaskConfig {
    #[serde(default)]
    attribute_ids: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    attribute_types: BTreeMap<String, String>,
    #[serde(default)]
    use_unique_ids: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDracoAttribute {
    pub name: String,
    pub item_size: u32,
    pub array_type: String,
    pub normalized: bool,
    pub byte_offset: u32,
    pub byte_length: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDracoIndexMeta {
    pub count: u32,
    pub array_type: String,
    pub byte_offset: u32,
    pub byte_length: u32,
}

#[derive(Debug, Clone)]
pub struct NativeDecodedDraco {
    pub num_points: u32,
    pub index: Option<NativeDracoIndexMeta>,
    pub attributes: Vec<NativeDracoAttribute>,
    pub data: Vec<u8>,
}

fn map_type_name_to_code(name: Option<&str>) -> u32 {
    match name.unwrap_or("Float32Array") {
        "Int8Array" => 1,
        "Int16Array" => 2,
        "Int32Array" => 3,
        "Uint8Array" => 4,
        "Uint16Array" => 5,
        "Uint32Array" => 6,
        _ => 0, // Float32Array
    }
}

fn map_code_to_type_name(code: u32) -> &'static str {
    match code {
        1 => "Int8Array",
        2 => "Int16Array",
        3 => "Int32Array",
        4 => "Uint8Array",
        5 => "Uint16Array",
        6 => "Uint32Array",
        _ => "Float32Array",
    }
}

fn map_named_attr_id(val: &serde_json::Value) -> Option<i32> {
    if let Some(n) = val.as_i64() {
        return i32::try_from(n).ok();
    }
    match val.as_str()? {
        "POSITION" => Some(0),
        "NORMAL" => Some(1),
        "COLOR" => Some(2),
        "TEX_COORD" => Some(3),
        "GENERIC" => Some(4),
        _ => None,
    }
}

/// Decodes a Draco mesh or point-cloud buffer with optional Three.js-compatible JSON config.
pub fn decode_draco_geometry(
    bytes: &[u8],
    config_json: &str,
) -> Result<NativeDecodedDraco, String> {
    if bytes.is_empty() {
        return Err("draco-decode-failed: empty input buffer".to_owned());
    }
    let cfg: DracoTaskConfig = if config_json.trim().is_empty() {
        DracoTaskConfig::default()
    } else {
        serde_json::from_str(config_json)
            .map_err(|e| format!("draco-decode-failed: invalid config_json: {e}"))?
    };

    #[cfg(forgeax_has_draco)]
    {
        let mut c_names: Vec<CString> = Vec::with_capacity(cfg.attribute_ids.len());
        let mut reqs: Vec<ForgeaxDracoAttrReq> = Vec::with_capacity(cfg.attribute_ids.len());
        for (name, val) in &cfg.attribute_ids {
            let Some(attr_id) = map_named_attr_id(val) else {
                continue;
            };
            let cname = CString::new(name.as_str())
                .map_err(|_| format!("draco-decode-failed: NUL in attribute name '{name}'"))?;
            let out_type = map_type_name_to_code(cfg.attribute_types.get(name).map(String::as_str));
            reqs.push(ForgeaxDracoAttrReq {
                name: cname.as_ptr(),
                attr_id,
                out_type,
            });
            c_names.push(cname);
        }

        let mut raw = ForgeaxDracoResult {
            ok: 0,
            num_points: 0,
            num_indices: 0,
            index_is_u32: 0,
            index_byte_offset: 0,
            index_byte_length: 0,
            attr_count: 0,
            attrs: std::ptr::null_mut(),
            data: std::ptr::null_mut(),
            data_len: 0,
        };
        let rc = unsafe {
            forgeax_draco_decode(
                bytes.as_ptr(),
                bytes.len(),
                if cfg.use_unique_ids { 1 } else { 0 },
                if reqs.is_empty() {
                    std::ptr::null()
                } else {
                    reqs.as_ptr()
                },
                reqs.len(),
                &mut raw,
            )
        };
        drop(c_names);
        if rc != 0 || raw.ok == 0 || raw.data.is_null() {
            unsafe { forgeax_draco_free_result(&mut raw) };
            return Err(format!("draco-decode-failed: rc={rc}"));
        }

        let attr_slice = if raw.attr_count > 0 && !raw.attrs.is_null() {
            unsafe { std::slice::from_raw_parts(raw.attrs, raw.attr_count as usize) }
        } else {
            &[]
        };
        let mut attributes = Vec::with_capacity(attr_slice.len());
        for a in attr_slice {
            let name = unsafe { CStr::from_ptr(a.name.as_ptr()) }
                .to_string_lossy()
                .into_owned();
            attributes.push(NativeDracoAttribute {
                name,
                item_size: a.item_size,
                array_type: map_code_to_type_name(a.out_type).to_owned(),
                normalized: a.normalized != 0,
                byte_offset: a.byte_offset,
                byte_length: a.byte_length,
            });
        }
        let index = if raw.num_indices > 0 {
            Some(NativeDracoIndexMeta {
                count: raw.num_indices,
                array_type: if raw.index_is_u32 != 0 {
                    "Uint32Array".to_owned()
                } else {
                    "Uint16Array".to_owned()
                },
                byte_offset: raw.index_byte_offset,
                byte_length: raw.index_byte_length,
            })
        } else {
            None
        };
        let data = if raw.data_len > 0 {
            unsafe { std::slice::from_raw_parts(raw.data, raw.data_len) }.to_vec()
        } else {
            Vec::new()
        };
        let num_points = raw.num_points;
        unsafe { forgeax_draco_free_result(&mut raw) };

        Ok(NativeDecodedDraco {
            num_points,
            index,
            attributes,
            data,
        })
    }

    #[cfg(not(forgeax_has_draco))]
    {
        let _ = (cfg, map_type_name_to_code, map_code_to_type_name, map_named_attr_id, CStr::from_bytes_with_nul, CString::new::<&str>);
        Err("draco-not-compiled: run `node packages/codec/scripts/fetch-draco.mjs` before building native codec".to_owned())
    }
}
