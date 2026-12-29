import brdfSource from '../../brdf.wgsl?raw';
import physicalSheenSource from '../../material/physical/sheen.wgsl?raw';
import {
  preprocessWgslDefines,
  shaderSection,
  withoutImportPath,
} from '../../wgsl-slice-helpers.js';

const brdfDirectLobes = () =>
  shaderSection(brdfSource, 'struct DirectLobes {', 'fn standardOpaqueSpecularFromView(');

const brdfFresnelSchlick = () =>
  shaderSection(brdfSource, 'fn specularF90(', 'struct DirectDfgTerms {');

/** Single-authority `ClothBxDF` inverse-GGX fuzz lobe (`CLOTH_SHADING_MODEL` on) from `material/physical/sheen.wgsl`. */
export const PHYSICAL_CLOTH_WGSL = /*#__PURE__*/ (() =>
  preprocessWgslDefines(
    withoutImportPath(physicalSheenSource),
    new Set(['CLOTH_SHADING_MODEL']),
  ))();

/** Single-authority Marschner R/TT/TRT hair fiber scattering from `brdf.wgsl`. */
export const HAIR_SHADING_WGSL = /*#__PURE__*/ (() =>
  [
    brdfDirectLobes(),
    preprocessWgslDefines(
      brdfSource.slice(brdfSource.indexOf('#ifdef HAIR_SHADING_MODEL')),
      new Set(['HAIR_SHADING_MODEL']),
    ),
  ].join('\n'))();

/** Single-authority cornea reflection + iris caustic eye shading model from `brdf.wgsl`. */
export const EYE_SHADING_WGSL = /*#__PURE__*/ (() =>
  [
    brdfFresnelSchlick(),
    brdfDirectLobes(),
    preprocessWgslDefines(
      shaderSection(brdfSource, '#ifdef EYE_SHADING_MODEL', '#ifdef HAIR_SHADING_MODEL'),
      new Set(['EYE_SHADING_MODEL']),
    ),
  ].join('\n'))();

/** Single-authority wrap + back-scatter subsurface transmission (`PREINTEGRATED_SKIN` off) from `brdf.wgsl`. */
export const SUBSURFACE_SHADING_WGSL = /*#__PURE__*/ (() =>
  preprocessWgslDefines(
    shaderSection(brdfSource, 'struct SubsurfaceMaterial {', 'struct DirectLobes {'),
    new Set(),
  ))();

/** Single-authority 297-entry preintegrated skin transfer LUT + subsurface transmission from `brdf.wgsl`. */
export const PREINTEGRATED_SKIN_WGSL = /*#__PURE__*/ (() =>
  preprocessWgslDefines(
    shaderSection(brdfSource, 'struct SubsurfaceMaterial {', 'struct DirectLobes {'),
    new Set(['PREINTEGRATED_SKIN_SHADING_MODEL']),
  ))();
