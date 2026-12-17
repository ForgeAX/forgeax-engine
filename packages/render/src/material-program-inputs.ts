import type {
  MaterialProgramAbi,
  MaterialProgramSystemInputs,
  ShaderEntryPointReads,
} from '@forgeax/engine-types';

export interface MaterialProgramInputs {
  readonly gbuffer?: MaterialProgramAbi['gbuffer'];
  readonly forwardFog?: 'height-vertex/1';
  readonly entryPoints: readonly ShaderEntryPointReads[];
  readonly systemInputs?: MaterialProgramSystemInputs;
}

/** Keep actual compiled reads paired with certification from that same artifact. */
export function materialProgramInputs(artifact: {
  readonly program: {
    readonly entryPoints?: readonly ShaderEntryPointReads[] | undefined;
    readonly forwardFog?: 'height-vertex/1' | undefined;
  };
  readonly receipt?: MaterialProgramAbi | undefined;
}): MaterialProgramInputs | undefined {
  const entryPoints = artifact.program.entryPoints ?? artifact.receipt?.entryPoints;
  if (entryPoints === undefined) return undefined;
  const systemInputs = artifact.receipt?.systemInputs;
  const forwardFog = artifact.program.forwardFog ?? artifact.receipt?.forwardFog;
  const gbuffer = artifact.receipt?.gbuffer;
  return Object.freeze({
    entryPoints,
    ...(gbuffer === undefined ? {} : { gbuffer }),
    ...(systemInputs === undefined ? {} : { systemInputs }),
    ...(forwardFog === undefined ? {} : { forwardFog }),
  });
}

export function waterProgramEntryPoints(
  inputs: MaterialProgramInputs | undefined,
): readonly ShaderEntryPointReads[] | undefined {
  return inputs?.systemInputs?.water === 'water-frame/3' ? inputs.entryPoints : undefined;
}
