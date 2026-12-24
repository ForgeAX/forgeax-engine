/** WGSL host-shareable scalar and float-vector byte layout; struct padding is caller-owned. */
export const WGSL_NUMERIC_LAYOUT = /* @__PURE__ */ Object.freeze({
  f32: /* @__PURE__ */ Object.freeze({ size: 4, alignment: 4 }),
  i32: /* @__PURE__ */ Object.freeze({ size: 4, alignment: 4 }),
  u32: /* @__PURE__ */ Object.freeze({ size: 4, alignment: 4 }),
  'vec2<f32>': /* @__PURE__ */ Object.freeze({ size: 8, alignment: 8 }),
  'vec3<f32>': /* @__PURE__ */ Object.freeze({ size: 12, alignment: 16 }),
  'vec4<f32>': /* @__PURE__ */ Object.freeze({ size: 16, alignment: 16 }),
} as const);
