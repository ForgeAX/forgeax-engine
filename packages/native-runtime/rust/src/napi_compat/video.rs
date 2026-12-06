use forgeax_codec_native::video::VideoStream;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::path::Path;

#[napi(object)]
pub struct JsVideoFrame {
    pub time_ms: f64,
    pub width: u32,
    pub height: u32,
    pub rgba: Uint8Array,
}

#[napi]
pub struct NativeVideoDecoder {
    stream: Option<VideoStream>,
}

#[napi]
impl NativeVideoDecoder {
    #[napi(constructor, catch_unwind)]
    pub fn new(path: String, looping: bool) -> Result<Self> {
        let stream = VideoStream::open(Path::new(&path), looping)
            .map_err(|error| Error::from_reason(error.to_string()))?;
        Ok(Self {
            stream: Some(stream),
        })
    }

    #[napi(catch_unwind)]
    pub fn poll(&mut self, time_ms: f64) -> Result<Option<JsVideoFrame>> {
        let stream = self
            .stream
            .as_mut()
            .ok_or_else(|| Error::from_reason("Native video decoder is closed"))?;
        stream
            .poll(time_ms)
            .map(|frame| {
                frame.map(|frame| JsVideoFrame {
                    time_ms: frame.time_ms,
                    width: frame.width,
                    height: frame.height,
                    rgba: frame.rgba.into(),
                })
            })
            .map_err(|error| Error::from_reason(error.to_string()))
    }

    #[napi]
    pub fn close(&mut self) {
        self.stream = None;
    }
}
