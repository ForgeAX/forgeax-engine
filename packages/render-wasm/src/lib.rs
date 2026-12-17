// packages/render-wasm/src/lib.rs — merged wgpu + naga wasm-bindgen entry point.
//
// One wasm artefact carries two wasm-bindgen surfaces, re-exported at the crate root so
// wasm-bindgen generates a single flat JS module:
//
//   - kernel.rs — scene planning, frame recording and device execution on a device the
//                 kernel requests and owns. Consumed by @forgeax/engine-render-kernel.
//   - naga.rs   — naga 30 three-phase shader pipeline (parse / validate / emit_reflection)
//                 with opaque ParsedModule / ValidatedModule handles. Consumed by
//                 @forgeax/engine-naga.
//
// `console_error_panic_hook` is installed on entry so a Rust panic surfaces in the JS
// console as a structured trace.

use wasm_bindgen::prelude::*;

mod compose;
mod kernel;
mod naga;

pub use crate::compose::*;
pub use crate::kernel::*;
pub use crate::naga::*;

#[wasm_bindgen(start)]
pub fn start() {
    console_error_panic_hook::set_once();
}
