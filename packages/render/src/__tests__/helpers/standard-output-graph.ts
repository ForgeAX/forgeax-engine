import {
  DISPLAY_ENCODED_DOMAIN,
  LINEAR_HDR_DOMAIN,
  LINEAR_LDR_DOMAIN,
} from '../../pipeline/standard-output/color-transform';
import type {
  StandardOutputContract,
  StandardOutputLogicalStage,
  StandardOutputPlan,
  StandardOutputRequest,
  StandardOutputStageDomain,
} from '../../pipeline/standard-output/types';

function requestedHdrStages(input: StandardOutputRequest): StandardOutputLogicalStage[] {
  const stages: StandardOutputLogicalStage[] = [];
  if (input.temporal) stages.push('temporal');
  if (input.meter) stages.push('meter');
  if (input.dof === true) stages.push('dof');
  if (input.lightShafts === true) stages.push('light-shafts');
  if (input.chromaticAberration === true) stages.push('chromatic-aberration');
  if (input.bloom) stages.push('bloom');
  if (input.lensFlare === true) stages.push('lens-flare');
  if (input.exposure || input.whiteBalance) stages.push('exposure-white-balance');
  return stages;
}

function requestedLinearStages(
  input: StandardOutputRequest,
  encodedAa: boolean,
): StandardOutputLogicalStage[] {
  const stages: StandardOutputLogicalStage[] = [];
  if (input.lut) stages.push('lut');
  if (encodedAa && input.lensEffects) stages.push('vignette');
  if (input.outline === true) stages.push('outline');
  if (input.smaa === true) stages.push('smaa');
  if (input.barrelDistortion === true) stages.push('barrel-distortion');
  if (!encodedAa && input.fxaa) stages.push('fxaa');
  if (!encodedAa && input.lensEffects === true) stages.push('lens-effects');
  return stages;
}

function requestedStages(input: StandardOutputRequest): StandardOutputLogicalStage[] {
  const encodedAa = input.contract === 'standard-output-v2';
  const stages = requestedHdrStages(input);
  stages.push('tone', ...requestedLinearStages(input, encodedAa), 'output-encoding');
  if (encodedAa && input.fxaa) stages.push('fxaa');
  if (encodedAa && input.sharpen) stages.push('sharpen');
  if (encodedAa && input.lensEffects) stages.push('grain');
  return stages;
}

/** Stages before tone mapping read and write linear HDR. */
function isLinearHdrStage(name: StandardOutputLogicalStage): boolean {
  switch (name) {
    case 'temporal':
    case 'meter':
    case 'bloom':
    case 'lens-flare':
    case 'dof':
    case 'light-shafts':
    case 'chromatic-aberration':
    case 'exposure-white-balance':
      return true;
    default:
      return false;
  }
}

function stageDomains(
  logicalStages: readonly StandardOutputLogicalStage[],
  contract: StandardOutputContract,
): StandardOutputStageDomain[] {
  return logicalStages.map((name) => {
    if (isLinearHdrStage(name))
      return { name, input: LINEAR_HDR_DOMAIN, output: LINEAR_HDR_DOMAIN };
    switch (name) {
      case 'tone':
        return { name, input: LINEAR_HDR_DOMAIN, output: LINEAR_LDR_DOMAIN };
      case 'lut':
      case 'vignette':
      case 'outline':
      case 'barrel-distortion':
      case 'lens-effects':
      case 'smaa':
        return { name, input: LINEAR_LDR_DOMAIN, output: LINEAR_LDR_DOMAIN };
      case 'fxaa': {
        const domain =
          contract === 'standard-output-v2' ? DISPLAY_ENCODED_DOMAIN : LINEAR_LDR_DOMAIN;
        return { name, input: domain, output: domain };
      }
      case 'grain':
      case 'sharpen':
        return { name, input: DISPLAY_ENCODED_DOMAIN, output: DISPLAY_ENCODED_DOMAIN };
      case 'output-encoding':
        return { name, input: LINEAR_LDR_DOMAIN, output: DISPLAY_ENCODED_DOMAIN };
      default:
        throw new Error(`Unknown Standard output stage: ${name}`);
    }
  });
}

function incrementalOutputResources(input: StandardOutputRequest, encodedAa: boolean): string[] {
  return [
    ...(encodedAa && (input.fxaa || input.sharpen) ? ['standard-grade-output'] : []),
    ...(encodedAa && (input.outline || input.barrelDistortion || input.smaa)
      ? ['standard-grade-linear']
      : []),
    ...(input.lightShafts === true
      ? [
          'standard-light-shafts-mask',
          'standard-light-shafts-fine',
          'standard-light-shafts-blur',
          'standard-light-shafts',
        ]
      : []),
    ...(!encodedAa && input.chromaticAberration === true ? ['standard-chromatic-aberration'] : []),
    ...(input.lensFlare === true
      ? ['standard-lens-flare-prefilter', 'standard-lens-flare-bokeh', 'standard-lens-flare']
      : []),
    ...(!encodedAa && input.lut ? ['standard-color-lut'] : []),
    ...(input.barrelDistortion === true ? ['standard-barrel-distortion'] : []),
    ...(!encodedAa && input.lensEffects === true ? ['standard-lens-effects'] : []),
  ];
}

function incrementalOutputBindings(input: StandardOutputRequest, encodedAa: boolean): number {
  return (
    (encodedAa && (input.bloom || input.lensFlare === true) ? 1 : 0) +
    (!encodedAa && input.chromaticAberration === true ? 3 : 0) +
    (input.lightShafts === true ? 15 : 0) +
    (input.lensFlare === true ? 9 + Number(input.bloom) + (encodedAa ? 0 : 1) : 0) +
    (input.lut ? 2 : 0) +
    (input.barrelDistortion === true ? 3 : 0) +
    (!encodedAa && input.lensEffects === true ? 3 : 0)
  );
}

export function createStandardOutputPlan(input: StandardOutputRequest): StandardOutputPlan {
  const contract = input.contract ?? 'standard-output-v1';
  const encodedAa = contract === 'standard-output-v2';
  const logicalStages = requestedStages(input);
  return {
    contract,
    features: {
      temporal: input.temporal,
      meter: input.meter,
      bloom: input.bloom,
      dof: input.dof === true,
      lightShafts: input.lightShafts === true,
      chromaticAberration: input.chromaticAberration === true,
      lensFlare: input.lensFlare === true,
      exposure: input.exposure,
      whiteBalance: input.whiteBalance,
      lut: input.lut,
      outline: input.outline === true,
      barrelDistortion: input.barrelDistortion === true,
      lensEffects: input.lensEffects === true,
      fxaa: input.fxaa,
      smaa: input.smaa === true,
    },
    logicalStages,
    stageDomains: stageDomains(logicalStages, contract),
    incrementalResources: incrementalOutputResources(input, encodedAa),
    incrementalBindings: incrementalOutputBindings(input, encodedAa),
  };
}
