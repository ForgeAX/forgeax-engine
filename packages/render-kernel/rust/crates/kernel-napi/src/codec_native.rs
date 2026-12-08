//! Thin N-API async wrapper around `forgeax-codec-native` (Zero-WASM multi-threaded
//! Basis Universal KTX2 transcoding executed on libuv's OS worker threadpool).
//!
//! Co-located in the single native `.node` / `.so` / `.framework` binary so mobile hosts
//! do not manage multiple dynamic libraries, while keeping `kernel-core` and `kernel-wgpu`
//! 100% free of codec or texture-container logic.

use forgeax_codec_native::{transcode_ktx2, NativeTranscodedKtx2};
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
        Ok(JsTranscodedKtx2 {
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
        })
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
