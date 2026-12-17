//! Thin N-API async wrapper around `forgeax-codec-native` (Zero-WASM multi-threaded
//! KTX2/Zstd/Draco/Meshopt decoding executed on libuv's OS worker threadpool) plus
//! Phase 1 N-API exposure for the Game Native Extension Registry SPI.

use forgeax_codec_native::{
    decode_draco_geometry, decode_meshopt_buffer, decompress_zstd, transcode_ktx2,
    unpack_native_ktx2, NativeDecodedDraco, NativeTranscodedKtx2,
};
use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi(object)]
pub struct JsTranscodedMip {
    pub level: u32,
    pub width: u32,
    pub height: u32,
    pub byte_offset: u32,
    pub byte_length: u32,
}

#[napi(object)]
pub struct JsTranscodedKtx2 {
    pub format: String,
    pub width: u32,
    pub height: u32,
    pub is_srgb: bool,
    pub has_alpha: bool,
    pub levels: Vec<JsTranscodedMip>,
    pub data: Buffer,
}

fn to_js_ktx2(output: NativeTranscodedKtx2) -> JsTranscodedKtx2 {
    JsTranscodedKtx2 {
        format: output.format,
        width: output.width,
        height: output.height,
        is_srgb: output.is_srgb,
        has_alpha: output.has_alpha,
        levels: output
            .levels
            .into_iter()
            .map(|m| JsTranscodedMip {
                level: m.level,
                width: m.width,
                height: m.height,
                byte_offset: m.byte_offset,
                byte_length: m.byte_length,
            })
            .collect(),
        data: Buffer::from(output.data),
    }
}

pub struct TranscodeKtx2Task {
    bytes: Vec<u8>,
    target_format: String,
}

impl napi::Task for TranscodeKtx2Task {
    type Output = NativeTranscodedKtx2;
    type JsValue = JsTranscodedKtx2;

    fn compute(&mut self) -> Result<Self::Output> {
        transcode_ktx2(&self.bytes, &self.target_format).map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(to_js_ktx2(output))
    }
}

/// Multi-threaded Zero-WASM Basis Universal KTX2 transcode on the OS worker threadpool.
#[napi(catch_unwind)]
pub fn transcode_ktx2_native_async(
    bytes: Uint8Array,
    target_format: String,
) -> AsyncTask<TranscodeKtx2Task> {
    AsyncTask::new(TranscodeKtx2Task {
        bytes: bytes.as_ref().to_vec(),
        target_format,
    })
}

pub struct UnpackNativeKtx2Task {
    bytes: Vec<u8>,
}

impl napi::Task for UnpackNativeKtx2Task {
    type Output = NativeTranscodedKtx2;
    type JsValue = JsTranscodedKtx2;

    fn compute(&mut self) -> Result<Self::Output> {
        unpack_native_ktx2(&self.bytes).map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(to_js_ktx2(output))
    }
}

/// Multi-threaded Zero-WASM non-Basis pre-compressed Zstd KTX2 unpack on OS threadpool.
#[napi(catch_unwind)]
pub fn unpack_native_ktx2_async(bytes: Uint8Array) -> AsyncTask<UnpackNativeKtx2Task> {
    AsyncTask::new(UnpackNativeKtx2Task {
        bytes: bytes.as_ref().to_vec(),
    })
}

/// Synchronous native Zstd decompression (via vendored C `zstddeclib.c`).
#[napi(catch_unwind)]
pub fn decompress_zstd_native_sync(bytes: Uint8Array) -> Result<Buffer> {
    decompress_zstd(bytes.as_ref())
        .map(Buffer::from)
        .map_err(Error::from_reason)
}

pub struct DecompressZstdTask {
    bytes: Vec<u8>,
}

impl napi::Task for DecompressZstdTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        decompress_zstd(&self.bytes).map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

/// Async OS threadpool native Zstd decompression.
#[napi(catch_unwind)]
pub fn decompress_zstd_native_async(bytes: Uint8Array) -> AsyncTask<DecompressZstdTask> {
    AsyncTask::new(DecompressZstdTask {
        bytes: bytes.as_ref().to_vec(),
    })
}

/// Synchronous native Meshopt vertex/index/filter decode.
#[napi(catch_unwind)]
pub fn decode_meshopt_native_sync(
    count: u32,
    stride: u32,
    source: Uint8Array,
    mode: String,
    filter: Option<String>,
) -> Result<Buffer> {
    decode_meshopt_buffer(
        count,
        stride,
        source.as_ref(),
        &mode,
        filter.as_deref().unwrap_or("NONE"),
    )
    .map(Buffer::from)
    .map_err(Error::from_reason)
}

pub struct DecodeMeshoptTask {
    count: u32,
    stride: u32,
    source: Vec<u8>,
    mode: String,
    filter: String,
}

impl napi::Task for DecodeMeshoptTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        decode_meshopt_buffer(
            self.count,
            self.stride,
            &self.source,
            &self.mode,
            &self.filter,
        )
        .map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

/// Async OS threadpool native Meshopt vertex/index/filter decode.
#[napi(catch_unwind)]
pub fn decode_meshopt_native_async(
    count: u32,
    stride: u32,
    source: Uint8Array,
    mode: String,
    filter: Option<String>,
) -> AsyncTask<DecodeMeshoptTask> {
    AsyncTask::new(DecodeMeshoptTask {
        count,
        stride,
        source: source.as_ref().to_vec(),
        mode,
        filter: filter.unwrap_or_else(|| "NONE".to_owned()),
    })
}

#[napi(object)]
pub struct JsDracoAttribute {
    pub name: String,
    pub item_size: u32,
    pub array_type: String,
    pub normalized: bool,
    pub byte_offset: u32,
    pub byte_length: u32,
}

#[napi(object)]
pub struct JsDracoIndex {
    pub count: u32,
    pub array_type: String,
    pub byte_offset: u32,
    pub byte_length: u32,
}

#[napi(object)]
pub struct JsDecodedDraco {
    pub num_points: u32,
    pub index: Option<JsDracoIndex>,
    pub attributes: Vec<JsDracoAttribute>,
    pub data: Buffer,
}

pub struct DecodeDracoTask {
    bytes: Vec<u8>,
    config_json: String,
}

impl napi::Task for DecodeDracoTask {
    type Output = NativeDecodedDraco;
    type JsValue = JsDecodedDraco;

    fn compute(&mut self) -> Result<Self::Output> {
        decode_draco_geometry(&self.bytes, &self.config_json).map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(JsDecodedDraco {
            num_points: output.num_points,
            index: output.index.map(|idx| JsDracoIndex {
                count: idx.count,
                array_type: idx.array_type,
                byte_offset: idx.byte_offset,
                byte_length: idx.byte_length,
            }),
            attributes: output
                .attributes
                .into_iter()
                .map(|a| JsDracoAttribute {
                    name: a.name,
                    item_size: a.item_size,
                    array_type: a.array_type,
                    normalized: a.normalized,
                    byte_offset: a.byte_offset,
                    byte_length: a.byte_length,
                })
                .collect(),
            data: Buffer::from(output.data),
        })
    }
}

/// Multi-threaded Zero-WASM / Zero-Worker native Draco geometry decode on OS threadpool.
#[napi(catch_unwind)]
pub fn decode_draco_native_async(
    bytes: Uint8Array,
    config_json: Option<String>,
) -> AsyncTask<DecodeDracoTask> {
    AsyncTask::new(DecodeDracoTask {
        bytes: bytes.as_ref().to_vec(),
        config_json: config_json.unwrap_or_else(|| "{}".to_owned()),
    })
}

/// Loads a game native extension dynamic library exporting `forgeax_ext_init`.
#[napi(catch_unwind)]
pub fn ext_load_library_native(path: String) -> Result<String> {
    crate::ext_registry::load_extension_library(&path).map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn ext_list_json_native() -> String {
    crate::ext_registry::list_extensions_json()
}

#[napi(catch_unwind)]
pub fn ext_has_native(name: String) -> bool {
    crate::ext_registry::has_extension(&name)
}

#[napi(catch_unwind)]
pub fn ext_unregister_native(name: String) -> bool {
    crate::ext_registry::unregister_extension(&name)
}

#[napi(catch_unwind)]
pub fn ext_invoke_native(name: String, method: String, payload: Uint8Array) -> Result<Buffer> {
    let owned = crate::ext_registry::invoke_extension(&name, &method, payload.as_ref())
        .map_err(Error::from_reason)?;
    let bytes = if owned.ptr.is_null() || owned.len == 0 {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(owned.ptr, owned.len) }.to_vec()
    };
    unsafe { crate::abi_types::forgeax_native_bytes_release(owned.release_ctx) };
    Ok(Buffer::from(bytes))
}
