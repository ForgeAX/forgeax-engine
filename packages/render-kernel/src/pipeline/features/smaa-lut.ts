// SMAA 1x Medium shaders and lookup bytes (Area 80x80 RG8, Search 66x33 R8),
// adapted from SMAA v2.8 / Three.js SMAAPass (MIT license).
// Single authority consumed by both `SmaaKernelFeature` and Three.js Direct `SMAANode`.

import { decodeBase64 } from '@forgeax/engine-types';

const SMAA_AREA_ENCODED =
  '*44,Hw*82,Hw*127,D8ACg*79,D8ACg*124,BmAD8AAw*76,BmAD8AAw*122,cgBcAC0AAQ*74,cgBcAC0AAQ*119,HgAagB' +
  'IACI*74,HgAagBIACI*119,B6AHEAWQA6ABs*71,B6AHEAWQA6ABs*117,fAB1AGMASgAwABY*69,fAB1AGMASgAwABY*114' +
  ',HwAeABqAFYAPwAoABM*66,HwAeABqAFYAPwAoABM*111,B9AHkAbgBeAEsANwAjAB*64,B9AHkAbgBeAEsANwAjAB*110,f' +
  'QB6AHIAZABUAEIAMAAfAA4*61,fQB6AHIAZABUAEIAMAAfAA4*106,H4AewB0AGkAWwBLADsAKwAbAA0*58,H4AewB0AGkAW' +
  'wBLADsAKwAbAA0*103,B+AHwAdgBtAGEAUwBEADUAJwAZAAw*55,B+AHwAdgBtAGEAUwBEADUAJwAZAAw*101,fgB8AHcAbw' +
  'BlAFkATAA+ADAAIwAWAAs*53,fgB8AHcAbwBlAFkATAA+ADAAIwAWAAs*98,H4AfQB4AHEAaABeAFIARQA5ACwAIAAVAAo*5' +
  '0,H4AfQB4AHEAaABeAFIARQA5ACwAIAAVAAo*95,B+AH0AeQBzAGsAYgBXAEwAQAA0ACkAHgATAAk*47,B+AH0AeQBzAGsAY' +
  'gBXAEwAQAA0ACkAHgATAAk*93,fgB9AHoAdQBuAGUAWwBRAEYAOwAwACYAGwASAAg*45,fgB9AHoAdQBuAGUAWwBRAEYAOwA' +
  'wACYAGwASAAg*48,fAD8AZgByAHgAegB8AHwAfQB9AH4AfgB+AH4AfgB+AD8APwBmAHIAeAB6AHwAfAB9AH0AfgB+AH4AfgB' +
  '+AH4*42,B8fAD8AZgByAHgAegB8AHwAfQB9AH4AfgB+AH4AfgB+Hx8APwBmAHIAeAB6AHwAfAB9AH0AfgB+AH4AfgB+AH4AA' +
  'AAKAD8AXABqAHEAdQB4AHkAegB7AHwAfAB9AH0AfQA/ABUAPwBcAGoAcQB1AHgAeQB6AHsAfAB8AH0AfQB9*43,/AAoKAD8A' +
  'XABqAHEAdQB4AHkAegB7AHwAfAB9AH0AfT8ACgoAPwBcAGoAcQB1AHgAeQB6AHsAfAB8AH0AfQB9*7,DAC0ASABZAGMAagBu' +
  'AHIAdAB2AHcAeAB5AHoAZgA/AAcALQBIAFkAYwBqAG4AcgB0AHYAdwB4AHkAeg*42,ZgA/AAMDAC0ASABZAGMAagBuAHIAdA' +
  'B2AHcAeAB5AHpmAD8AAwMALQBIAFkAYwBqAG4AcgB0AHYAdwB4AHkAeg*9,BACIAOgBKAFYAXgBkAGkAbQBvAHEAcwB1AHIA' +
  'XAAtAAMAIgA6AEoAVgBeAGQAaQBtAG8AcQBzAHU*42,HIAXAAtAAEBACIAOgBKAFYAXgBkAGkAbQBvAHEAcwB1cgBcAC0AAQ' +
  'EAIgA6AEoAVgBeAGQAaQBtAG8AcQBzAHU*14,BsAMAA/AEsAVABbAGEAZQBoAGsAbgB4AGoASAAiAAEAGwAwAD8ASwBUAFsA' +
  'YQBlAGgAawBu*42,B4AGoASAAiAAAAABsAMAA/AEsAVABbAGEAZQBoAGsAbngAagBIACIAAAAAGwAwAD8ASwBUAFsAYQBlAG' +
  'gAawBu*17,BYAKAA3AEIASwBTAFkAXgBiAGUAegBxAFkAOgAbAAEAFgAoADcAQgBLAFMAWQBeAGIAZQ*42,egBxAFkAOgAbA' +
  'AAAABYAKAA3AEIASwBTAFkAXgBiAGV6AHEAWQA6ABsAAAAAFgAoADcAQgBLAFMAWQBeAGIAZQ*19,BMAIwAwADsARABMAFIA' +
  'VwBbAHwAdQBjAEoAMAAWAAAAEwAjADAAOwBEAEwAUgBXAFs*42,HwAdQBjAEoAMAAWAAAAABMAIwAwADsARABMAFIAVwBbfA' +
  'B1AGMASgAwABYAAAAAEwAjADAAOwBEAEwAUgBXAFs*22,BAAHwArADUAPgBFAEwAUQB8AHgAagBWAD8AKAATAAAAEAAfACsA' +
  'NQA+AEUATABR*42,B8AHgAagBWAD8AKAATAAAAABAAHwArADUAPgBFAEwAUXwAeABqAFYAPwAoABMAAAAAEAAfACsANQA+AE' +
  'UATABR*26,4AGwAnADAAOQBAAEYAfQB5AG4AXgBLADcAIwAQAAAADgAbACcAMAA5AEAARg*42,fQB5AG4AXgBLADcAIwAQ*6' +
  ',4AGwAnADAAOQBAAEZ9AHkAbgBeAEsANwAjAB*6,DgAbACcAMAA5AEAARg*28,0AGQAjACwANAA7AH0AegByAGQAVABCADAA' +
  'HwAOAAAADQAZACMALAA0ADs*42,H0AegByAGQAVABCADAAHwAO*6,0AGQAjACwANAA7fQB6AHIAZABUAEIAMAAfAA4AAAAAD' +
  'QAZACMALAA0ADs*31,wAFgAgACkAMAB+AHsAdABpAFsASwA7ACsAGwANAAAADAAWACAAKQAw*42,B+AHsAdABpAFsASwA7AC' +
  'sAGwAN*6,wAFgAgACkAMH4AewB0AGkAWwBLADsAKwAbAA0AAAAADAAWACAAKQAw*34,sAFQAeACYAfgB8AHYAbQBhAFMARAA' +
  '1ACcAGQAMAAAACwAVAB4AJg*42,fgB8AHYAbQBhAFMARAA1ACcAGQAM*6,sAFQAeACZ+AHwAdgBtAGEAUwBEADUAJwAZAAwA' +
  'AAAACwAVAB4AJg*36,oAEwAbAH4AfAB3AG8AZQBZAEwAPgAwACMAFgALAAAACgATABs*42,H4AfAB3AG8AZQBZAEwAPgAwAC' +
  'MAFgAL*6,oAEwAbfgB8AHcAbwBlAFkATAA+ADAAIwAWAAsAAAAACgATABs*39,kAEgB+AH0AeABxAGgAXgBSAEUAOQAsACAA' +
  'FQAKAAAACQAS*42,B+AH0AeABxAGgAXgBSAEUAOQAsACAAFQAK*6,kAEn4AfQB4AHEAaABeAFIARQA5ACwAIAAVAAoAAAAAC' +
  'QAS*42,gAfgB9AHkAcwBrAGIAVwBMAEAANAApAB4AEwAJAAAAC*43,fgB9AHkAcwBrAGIAVwBMAEAANAApAB4AEwAJ*6,h+A' +
  'H0AeQBzAGsAYgBXAEwAQAA0ACkAHgATAAkAAAAAC*44,H4AfQB6AHUAbgBlAFsAUQBGADsAMAAmABsAEgAI*45,H4AfQB6AH' +
  'UAbgBlAFsAUQBGADsAMAAmABsAEgAIAAAAfgB9AHoAdQBuAGUAWwBRAEYAOwAwACYAGwASAAg*3417,HwA/AGYAcgB4AHoAf' +
  'AB8AH0AfQB+AH4AfgB+AH4AfgAfHz8AZgByAHgAegB8AHwAfQB9AH4AfgB+AH4AfgB+*44,PwA/AGYAcgB4AHoAfAB8AH0Af' +
  'QB+AH4AfgB+AH4AfgAfHz8AZgByAHgAegB8AHwAfQB9AH4AfgB+AH4AfgB+AAAACgA/AFwAagBxAHUAeAB5AHoAewB8AHwAf' +
  'QB9AH0AAD8KCj8AXABqAHEAdQB4AHkAegB7AHwAfAB9AH0AfQ*43,D8AFQA/AFwAagBxAHUAeAB5AHoAewB8AHwAfQB9AH0A' +
  'AD8KCj8AXABqAHEAdQB4AHkAegB7AHwAfAB9AH0AfQ*7,wAtAEgAWQBjAGoAbgByAHQAdgB3AHgAeQB6AABmAD8DAy0ASABZ' +
  'AGMAagBuAHIAdAB2AHcAeAB5AHo*43,BmAD8ABwAtAEgAWQBjAGoAbgByAHQAdgB3AHgAeQB6AABmAD8DAy0ASABZAGMAagB' +
  'uAHIAdAB2AHcAeAB5AHo*10,QAiADoASgBWAF4AZABpAG0AbwBxAHMAdQAAcgBcAC0BASIAOgBKAFYAXgBkAGkAbQBvAHEAc' +
  'wB1*44,cgBcAC0AAwAiADoASgBWAF4AZABpAG0AbwBxAHMAdQAAcgBcAC0BASIAOgBKAFYAXgBkAGkAbQBvAHEAcwB1*15,b' +
  'ADAAPwBLAFQAWwBhAGUAaABrAG4AAHgAagBIACIAABsAMAA/AEsAVABbAGEAZQBoAGsAbg*43,HgAagBIACIAAQAbADAAPwB' +
  'LAFQAWwBhAGUAaABrAG4AAHgAagBIACIAABsAMAA/AEsAVABbAGEAZQBoAGsAbg*17,WACgANwBCAEsAUwBZAF4AYgBlAAB6' +
  'AHEAWQA6ABsAABYAKAA3AEIASwBTAFkAXgBiAGU*43,B6AHEAWQA6ABsAAQAWACgANwBCAEsAUwBZAF4AYgBlAAB6AHEAWQA' +
  '6ABsAABYAKAA3AEIASwBTAFkAXgBiAGU*20,TACMAMAA7AEQATABSAFcAWwAAfAB1AGMASgAwABYAABMAIwAwADsARABMAFI' +
  'AVwBb*44,fAB1AGMASgAwABYAAAATACMAMAA7AEQATABSAFcAWwAAfAB1AGMASgAwABYAABMAIwAwADsARABMAFIAVwBb*23' +
  ',QAB8AKwA1AD4ARQBMAFEAAHwAeABqAFYAPwAoABMAABAAHwArADUAPgBFAEwAUQ*43,HwAeABqAFYAPwAoABMAAAAQAB8AK' +
  'wA1AD4ARQBMAFEAAHwAeABqAFYAPwAoABMAABAAHwArADUAPgBFAEwAUQ*25,OABsAJwAwADkAQABGAAB9AHkAbgBeAEsANw' +
  'AjABAAAA4AGwAnADAAOQBAAEY*43,B9AHkAbgBeAEsANwAjABAAAAAOABsAJwAwADkAQABGAAB9AHkAbgBeAEsANwAjABAAA' +
  'A4AGwAnADAAOQBAAEY*28,NABkAIwAsADQAOwAAfQB6AHIAZABUAEIAMAAfAA4AAA0AGQAjACwANAA7*44,fQB6AHIAZABUA' +
  'EIAMAAfAA4AAAANABkAIwAsADQAOwAAfQB6AHIAZABUAEIAMAAfAA4AAA0AGQAjACwANAA7*31,MABYAIAApADAAAH4AewB0' +
  'AGkAWwBLADsAKwAbAA0AAAwAFgAgACkAM*44,H4AewB0AGkAWwBLADsAKwAbAA0AAAAMABYAIAApADAAAH4AewB0AGkAWwBL' +
  'ADsAKwAbAA0AAAwAFgAgACkAM*34,LABUAHgAmAAB+AHwAdgBtAGEAUwBEADUAJwAZAAwAAAsAFQAeACY*43,B+AHwAdgBtA' +
  'GEAUwBEADUAJwAZAAwAAAALABUAHgAmAAB+AHwAdgBtAGEAUwBEADUAJwAZAAwAAAsAFQAeACY*36,KABMAGwAAfgB8AHcAb' +
  'wBlAFkATAA+ADAAIwAWAAsAAAoAEwAb*44,fgB8AHcAbwBlAFkATAA+ADAAIwAWAAsAAAAKABMAGwAAfgB8AHcAbwBlAFkAT' +
  'AA+ADAAIwAWAAsAAAoAEwAb*39,JABIAAH4AfQB4AHEAaABeAFIARQA5ACwAIAAVAAoAAAkAEg*43,H4AfQB4AHEAaABeAFI' +
  'ARQA5ACwAIAAVAAoAAAAJABIAAH4AfQB4AHEAaABeAFIARQA5ACwAIAAVAAoAAAkAEg*41,IAAB+AH0AeQBzAGsAYgBXAEwA' +
  'QAA0ACkAHgATAAkAAAg*43,B+AH0AeQBzAGsAYgBXAEwAQAA0ACkAHgATAAkAAAAIAAB+AH0AeQBzAGsAYgBXAEwAQAA0ACk' +
  'AHgATAAkAAAg*45,fgB9AHoAdQBuAGUAWwBRAEYAOwAwACYAGwASAAg*45,fgB9AHoAdQBuAGUAWwBRAEYAOwAwACYAGwASA' +
  'AgAAAAAfgB9AHoAdQBuAGUAWwBRAEYAOwAwACYAGwASAAg*45,Hx8/AGYAcgB4AHoAfAB8AH0AfQB+AH4AfgB+AH4Afg*43,' +
  'B8fAD8AZgByAHgAegB8AHwAfQB9AH4AfgB+AH4AfgB+*87,/Cgo/AFwAagBxAHUAeAB5AHoAewB8AHwAfQB9AH0*44,/AAoK' +
  'AD8AXABqAHEAdQB4AHkAegB7AHwAfAB9AH0AfQ*86,ZgA/AwMtAEgAWQBjAGoAbgByAHQAdgB3AHgAeQB6*44,ZgA/AAMDAC' +
  '0ASABZAGMAagBuAHIAdAB2AHcAeAB5AHo*86,HIAXAAtAQEiADoASgBWAF4AZABpAG0AbwBxAHMAdQ*43,HIAXAAtAAEBACI' +
  'AOgBKAFYAXgBkAGkAbQBvAHEAcwB1*86,B4AGoASAAiAAAbADAAPwBLAFQAWwBhAGUAaABrAG4*43,B4AGoASAAiAAAAABsA' +
  'MAA/AEsAVABbAGEAZQBoAGsAbg*86,egBxAFkAOgAbAAAWACgANwBCAEsAUwBZAF4AYgBl*44,egBxAFkAOgAbAAAAABYAKA' +
  'A3AEIASwBTAFkAXgBiAGU*86,HwAdQBjAEoAMAAWAAATACMAMAA7AEQATABSAFcAWw*43,HwAdQBjAEoAMAAWAAAAABMAIwA' +
  'wADsARABMAFIAVwBb*86,B8AHgAagBWAD8AKAATAAAQAB8AKwA1AD4ARQBMAFE*43,B8AHgAagBWAD8AKAATAAAAABAAHwAr' +
  'ADUAPgBFAEwAUQ*86,fQB5AG4AXgBLADcAIwAQAAAOABsAJwAwADkAQABG*44,fQB5AG4AXgBLADcAIwAQ*6,4AGwAnADAAO' +
  'QBAAEY*86,H0AegByAGQAVABCADAAHwAOAAANABkAIwAsADQAOw*43,H0AegByAGQAVABCADAAHwAO*6,0AGQAjACwANAA7*' +
  '86,B+AHsAdABpAFsASwA7ACsAGwANAAAMABYAIAApAD*44,B+AHsAdABpAFsASwA7ACsAGwAN*6,wAFgAgACkAM*87,fgB8A' +
  'HYAbQBhAFMARAA1ACcAGQAMAAALABUAHgAm*44,fgB8AHYAbQBhAFMARAA1ACcAGQAM*6,sAFQAeACY*86,H4AfAB3AG8AZQ' +
  'BZAEwAPgAwACMAFgALAAAKABMAGw*43,H4AfAB3AG8AZQBZAEwAPgAwACMAFgAL*6,oAEwAb*86,B+AH0AeABxAGgAXgBSAE' +
  'UAOQAsACAAFQAKAAAJABI*43,B+AH0AeABxAGgAXgBSAEUAOQAsACAAFQAK*6,kAEg*86,fgB9AHkAcwBrAGIAVwBMAEAANA' +
  'ApAB4AEwAJAAAI*44,fgB9AHkAcwBrAGIAVwBMAEAANAApAB4AEwAJ*6,g*86,H4AfQB6AHUAbgBlAFsAUQBGADsAMAAmABs' +
  'AEgAI*45,H4AfQB6AHUAbgBlAFsAUQBGADsAMAAmABsAEgAI*47,=';

const SMAA_SEARCH_ENCODED =
  '*1849,QEAAQEAAAEBAAEB*13,QEAAQEAAAEBAAEBAQE*7,EB*33,QEAAQEAAAEBAAEB*13,QEAAQEAAAEBAAEBAQE*7,EB*1' +
  '21,QEAAQEAAAEBAAEB*13,QEAAQEAAAEBAAEBAQE*7,EB*33,QEAAQEAAAEBAAEB*13,QEAAQEAAAEBAAEBAQE*7,EB*209,' +
  'gIAAQEAAAICAAEB*13,QEAAQEAAAEBAAEBAgE*7,EB*33,gIAAQEAAAICAAEB*13,QEAAQEAAAEBAAEBAgE*7,EB*121,gIA' +
  'AQEAAAICAAEB*13,QEAAQEAAAEBAAEBAgE*7,EB*33,gIAAQEAAAICAAEB*13,QEAAQEAAAEBAAEBAgE*7,EB*32,';

function expandEncodedLut(encoded: string): Uint8Array {
  return decodeBase64(encoded.replace(/\*(\d+),/g, (_, n) => 'A'.repeat(Number(n))));
}

export const SMAA_AREA_WIDTH = 80;
export const SMAA_AREA_HEIGHT = 80;
export const SMAA_SEARCH_WIDTH = 66;
export const SMAA_SEARCH_HEIGHT = 33;

export function buildSmaaLookupData(): { readonly area: Uint8Array; readonly search: Uint8Array } {
  return {
    area: expandEncodedLut(SMAA_AREA_ENCODED),
    search: expandEncodedLut(SMAA_SEARCH_ENCODED),
  };
}

const SMAA_FULLSCREEN_VS = /* wgsl */ `
struct SmaaVsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> SmaaVsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return SmaaVsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}
`;

/** Pass 1: SMAA 1x Medium color edge detection with discard-driven stencil mask write. */
export const SMAA_EDGES_WGSL = /* wgsl */ `
${SMAA_FULLSCREEN_VS}
@group(0) @binding(0) var smaa_source: texture_2d<f32>;

fn smaa_color(uv: vec2<f32>, size: vec2<i32>) -> vec3<f32> {
  let p = clamp(vec2<i32>(uv * vec2<f32>(size)), vec2<i32>(0), size - 1);
  return textureLoad(smaa_source, p, 0).rgb;
}

fn smaa_delta(a: vec3<f32>, b: vec3<f32>) -> f32 {
  let d = abs(a - b);
  return max(max(d.r, d.g), d.b);
}

@fragment
fn fs_main(in: SmaaVsOut) -> @location(0) vec4<f32> {
  let size = vec2<i32>(textureDimensions(smaa_source));
  let dx = vec2<f32>(dpdx(in.uv.x), 0.0);
  let dy = vec2<f32>(0.0, dpdy(in.uv.y));
  let uv = in.uv;
  let c = smaa_color(uv, size);
  let d = vec2<f32>(smaa_delta(c, smaa_color(uv - dx, size)), smaa_delta(c, smaa_color(uv - dy, size)));
  var edge = step(vec2<f32>(0.1), d);
  if (dot(edge, vec2<f32>(1.0)) == 0.0) { discard; }
  let opposite = vec2<f32>(smaa_delta(c, smaa_color(uv + dx, size)), smaa_delta(c, smaa_color(uv + dy, size)));
  let distant = vec2<f32>(smaa_delta(c, smaa_color(uv - 2.0 * dx, size)), smaa_delta(c, smaa_color(uv - 2.0 * dy, size)));
  let contrast = max(max(d, opposite), distant);
  edge *= step(vec2<f32>(0.5 * max(contrast.x, contrast.y)), d);
  if (dot(edge, vec2<f32>(1.0)) == 0.0) { discard; }
  return vec4<f32>(edge, 0.0, 0.0);
}
`;

/** Pass 2: SMAA 1x Medium blending weight calculation (stencil-masked to detected edge pixels). */
export const SMAA_WEIGHTS_WGSL = /* wgsl */ `
${SMAA_FULLSCREEN_VS}
@group(0) @binding(0) var smaa_edges: texture_2d<f32>;
@group(0) @binding(1) var smaa_sampler: sampler;
@group(0) @binding(2) var smaa_area_tex: texture_2d<f32>;
@group(0) @binding(3) var smaa_search_tex: texture_2d<f32>;

fn smaa_edge(uv: vec2<f32>) -> vec2<f32> {
  return textureSampleLevel(smaa_edges, smaa_sampler, uv, 0.0).rg;
}

fn smaa_search_length(e: vec2<f32>, positive: bool) -> f32 {
  let uv = vec2<f32>(select(0.0, 0.5, positive) + 0.5 * e.x, e.y);
  let size = vec2<i32>(textureDimensions(smaa_search_tex));
  let p = clamp(vec2<i32>(uv * vec2<f32>(size)), vec2<i32>(0), size - 1);
  return 255.0 * textureLoad(smaa_search_tex, p, 0).r;
}

fn smaa_search(start: vec2<f32>, vertical: bool, positive: bool, pixel: vec2<f32>) -> f32 {
  let axis = select(vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0), vertical);
  let direction = select(-1.0, 1.0, positive);
  var uv = start;
  var e = vec2<f32>(0.0, 1.0);
  for (var i = 0; i < 8; i++) {
    let sampled = smaa_edge(uv);
    e = select(sampled, sampled.gr, vertical);
    uv += 2.0 * direction * axis * pixel;
    if (e.y <= 0.8281 || e.x != 0.0) { break; }
  }
  let coordinate = select(uv.x, uv.y, vertical);
  let step_size = select(pixel.x, pixel.y, vertical);
  return coordinate + direction * step_size * (smaa_search_length(e, positive) - 3.25);
}

fn smaa_area_lookup(distance: vec2<f32>, crossing: vec2<f32>) -> vec2<f32> {
  let p = 16.0 * floor(4.0 * crossing + 0.5) + sqrt(abs(distance));
  return textureSampleLevel(smaa_area_tex, smaa_sampler, (p + 0.5) / 80.0, 0.0).rg;
}

@fragment
fn fs_main(in: SmaaVsOut) -> @location(0) vec4<f32> {
  let pixel = 1.0 / vec2<f32>(textureDimensions(smaa_edges));
  let uv = in.uv;
  let e = textureLoad(smaa_edges, vec2<i32>(in.position.xy), 0).rg;
  var result = vec4<f32>(0.0);
  if (e.g > 0.0) {
    let left = smaa_search(uv + pixel * vec2<f32>(-0.25, -0.125), false, false, pixel);
    let right = smaa_search(uv + pixel * vec2<f32>(1.25, -0.125), false, true, pixel);
    let y = uv.y - 0.25 * pixel.y;
    let crossing = vec2<f32>(smaa_edge(vec2<f32>(left, y)).r, smaa_edge(vec2<f32>(right + pixel.x, y)).r);
    let a = smaa_area_lookup((vec2<f32>(left, right) - uv.x) / pixel.x, crossing);
    result.r = a.x;
    result.g = a.y;
  }
  if (e.r > 0.0) {
    let top = smaa_search(uv + pixel * vec2<f32>(-0.125, -0.25), true, false, pixel);
    let bottom = smaa_search(uv + pixel * vec2<f32>(-0.125, 1.25), true, true, pixel);
    let x = uv.x - 0.25 * pixel.x;
    let crossing = vec2<f32>(smaa_edge(vec2<f32>(x, top)).g, smaa_edge(vec2<f32>(x, bottom + pixel.y)).g);
    let a = smaa_area_lookup((vec2<f32>(top, bottom) - uv.y) / pixel.y, crossing);
    result.b = a.x;
    result.a = a.y;
  }
  return result;
}
`;

/** Pass 3: SMAA 1x Medium neighborhood blending. */
export const SMAA_BLEND_PASS_WGSL = /* wgsl */ `
${SMAA_FULLSCREEN_VS}
@group(0) @binding(0) var smaa_source: texture_2d<f32>;
@group(0) @binding(1) var smaa_weights: texture_2d<f32>;

fn smaa_weight(p: vec2<i32>) -> vec4<f32> {
  let dims = vec2<i32>(textureDimensions(smaa_weights)) - 1;
  return textureLoad(smaa_weights, clamp(p, vec2<i32>(0), dims), 0);
}

@fragment
fn fs_main(in: SmaaVsOut) -> @location(0) vec4<f32> {
  let p = vec2<i32>(in.position.xy);
  let current = smaa_weight(p);
  let a = vec4<f32>(
    current.r,
    smaa_weight(p + vec2<i32>(0, 1)).g,
    current.b,
    smaa_weight(p + vec2<i32>(1, 0)).a,
  );
  let color = textureLoad(smaa_source, p, 0);
  if (dot(a, vec4<f32>(1.0)) < 0.00001) { return color; }
  var offset = vec2<f32>(select(-a.b, a.a, a.a > a.b), select(-a.r, a.g, a.g > a.r));
  if (abs(offset.x) > abs(offset.y)) { offset.y = 0.0; } else { offset.x = 0.0; }
  let dims = vec2<i32>(textureDimensions(smaa_source)) - 1;
  let q = clamp(p + vec2<i32>(sign(offset)), vec2<i32>(0), dims);
  return mix(color, textureLoad(smaa_source, q, 0), max(abs(offset.x), abs(offset.y)));
}
`;
