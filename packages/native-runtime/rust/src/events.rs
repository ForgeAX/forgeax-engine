//! Window and input events and their `FXE1` wire form.
//!
//! One batch per poll: magic, version, `u32` count, then per event a kind opcode
//! (`EVENT_KIND_OTHER` is followed by the kind name), a `u32` presence mask over
//! the schema's field table, and the present fields in table order. Integers and
//! floats are little-endian; strings are a `u32` byte length and UTF-8 bytes.
//! This module has no feature gate, so the encoder is checked in every build.

use crate::abi_generated::*;
use serde::Serialize;

#[cfg_attr(feature = "napi-binding", napi_derive::napi(object))]
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JsWindowEvent {
    pub kind: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub scale_factor: Option<f64>,
    pub focused: Option<bool>,
    pub visible: Option<bool>,
    pub code: Option<String>,
    pub key: Option<String>,
    pub text: Option<String>,
    pub repeat: Option<bool>,
    pub shift_key: Option<bool>,
    pub ctrl_key: Option<bool>,
    pub alt_key: Option<bool>,
    pub meta_key: Option<bool>,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub dx: Option<f64>,
    pub dy: Option<f64>,
    pub button: Option<String>,
    pub generation: Option<u32>,
    pub wheel_lines: Option<bool>,
    pub magnification: Option<f64>,
}

fn put_str(out: &mut Vec<u8>, value: &str) {
    out.extend_from_slice(&(value.len() as u32).to_le_bytes());
    out.extend_from_slice(value.as_bytes());
}

struct Fields<'a> {
    out: &'a mut Vec<u8>,
    mask: u32,
    body: Vec<u8>,
}

impl Fields<'_> {
    fn u32(&mut self, bit: u32, value: Option<u32>) {
        if let Some(v) = value {
            self.mask |= bit;
            self.body.extend_from_slice(&v.to_le_bytes());
        }
    }
    fn f64(&mut self, bit: u32, value: Option<f64>) {
        if let Some(v) = value {
            self.mask |= bit;
            self.body.extend_from_slice(&v.to_le_bytes());
        }
    }
    fn bool(&mut self, bit: u32, value: Option<bool>) {
        if let Some(v) = value {
            self.mask |= bit;
            self.body.push(u8::from(v));
        }
    }
    fn str(&mut self, bit: u32, value: Option<&str>) {
        if let Some(v) = value {
            self.mask |= bit;
            put_str(&mut self.body, v);
        }
    }
    fn finish(self) {
        self.out.extend_from_slice(&self.mask.to_le_bytes());
        self.out.extend_from_slice(&self.body);
    }
}

/// Encode one poll's events. Field order here is the schema's field table order.
pub fn encode_window_events(events: &[JsWindowEvent]) -> Vec<u8> {
    let mut out = Vec::with_capacity(9 + events.len() * 32);
    out.extend_from_slice(&EVENT_BATCH_MAGIC);
    out.push(EVENT_BATCH_VERSION);
    out.extend_from_slice(&(events.len() as u32).to_le_bytes());
    for event in events {
        let opcode = event_kind_opcode(&event.kind);
        out.push(opcode);
        if opcode == EVENT_KIND_OTHER {
            put_str(&mut out, &event.kind);
        }
        let mut fields = Fields { out: &mut out, mask: 0, body: Vec::new() };
        fields.u32(EVENT_FIELD_WIDTH, event.width);
        fields.u32(EVENT_FIELD_HEIGHT, event.height);
        fields.f64(EVENT_FIELD_SCALE_FACTOR, event.scale_factor);
        fields.bool(EVENT_FIELD_FOCUSED, event.focused);
        fields.bool(EVENT_FIELD_VISIBLE, event.visible);
        fields.str(EVENT_FIELD_CODE, event.code.as_deref());
        fields.str(EVENT_FIELD_KEY, event.key.as_deref());
        fields.str(EVENT_FIELD_TEXT, event.text.as_deref());
        fields.bool(EVENT_FIELD_REPEAT, event.repeat);
        fields.bool(EVENT_FIELD_SHIFT_KEY, event.shift_key);
        fields.bool(EVENT_FIELD_CTRL_KEY, event.ctrl_key);
        fields.bool(EVENT_FIELD_ALT_KEY, event.alt_key);
        fields.bool(EVENT_FIELD_META_KEY, event.meta_key);
        fields.f64(EVENT_FIELD_X, event.x);
        fields.f64(EVENT_FIELD_Y, event.y);
        fields.f64(EVENT_FIELD_DX, event.dx);
        fields.f64(EVENT_FIELD_DY, event.dy);
        fields.str(EVENT_FIELD_BUTTON, event.button.as_deref());
        fields.u32(EVENT_FIELD_GENERATION, event.generation);
        fields.bool(EVENT_FIELD_WHEEL_LINES, event.wheel_lines);
        fields.f64(EVENT_FIELD_MAGNIFICATION, event.magnification);
        fields.finish();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same bytes are decoded by `src/__tests__/event-batch.unit.test.ts`.
    #[test]
    fn encodes_the_shared_fixture() {
        let events = [
            JsWindowEvent {
                kind: "resized".to_owned(),
                width: Some(800),
                height: Some(600),
                ..Default::default()
            },
            JsWindowEvent {
                kind: "key-down".to_owned(),
                code: Some("KeyA".to_owned()),
                key: Some("a".to_owned()),
                repeat: Some(false),
                shift_key: Some(true),
                ..Default::default()
            },
            JsWindowEvent {
                kind: "surface-lost".to_owned(),
                generation: Some(7),
                ..Default::default()
            },
        ];
        let hex: String = encode_window_events(&events)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(hex, include_str!("../../src/__tests__/fixtures/event-batch.hex").trim());
    }
}
