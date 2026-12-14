//! Canonical JSON serializer matching `packages/rhi-debug/src/protocol/codec.ts:canonicalJson`.
//! Sorts object keys lexicographically by UTF-16 code units at every nesting depth with zero whitespace.

use std::cmp::Ordering;

use serde_json::Value;

fn cmp_utf16(a: &str, b: &str) -> Ordering {
    let mut ia = a.encode_utf16();
    let mut ib = b.encode_utf16();
    loop {
        match (ia.next(), ib.next()) {
            (Some(ca), Some(cb)) => match ca.cmp(&cb) {
                Ordering::Equal => continue,
                non_eq => return non_eq,
            },
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (None, None) => return Ordering::Equal,
        }
    }
}

fn write_escaped_string(s: &str, out: &mut String) {
    let encoded = serde_json::to_string(s).expect("valid UTF-8 JSON string");
    out.push_str(&encoded);
}

fn write_canonical(val: &Value, out: &mut String) {
    match val {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                out.push_str(&u.to_string());
            } else if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    out.push_str("null");
                } else if f == 0.0 {
                    out.push('0');
                } else if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
                    out.push_str(&(f as i64).to_string());
                } else {
                    out.push_str(&serde_json::to_string(&f).unwrap_or_else(|_| "0".to_owned()));
                }
            } else {
                out.push_str(&n.to_string());
            }
        }
        Value::String(s) => write_escaped_string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(ka, _), (kb, _)| cmp_utf16(ka, kb));
            for (idx, (k, v)) in entries.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_escaped_string(k, out);
                out.push(':');
                write_canonical(v, out);
            }
            out.push('}');
        }
    }
}

pub fn canonical_json(val: &Value) -> String {
    let mut out = String::with_capacity(1024);
    write_canonical(val, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::canonical_json;

    #[test]
    fn sorts_nested_keys_deterministically() {
        let v = json!({
            "header": { "rhiCaps": { "z": true, "a": "bgra8unorm" }, "formatVersion": 7, "blobCount": 0, "eventCount": 1 },
            "events": [{ "kind": "frameMark", "frameIdx": 0 }],
            "blobs": [],
            "bootstrap": []
        });
        assert_eq!(
            canonical_json(&v),
            r#"{"blobs":[],"bootstrap":[],"events":[{"frameIdx":0,"kind":"frameMark"}],"header":{"blobCount":0,"eventCount":1,"formatVersion":7,"rhiCaps":{"a":"bgra8unorm","z":true}}}"#
        );
    }
}
