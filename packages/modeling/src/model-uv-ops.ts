import { err, type Result } from '@forgeax/engine-types';
import { projectUvLoops } from '@forgeax/modeling-kernel';
import type { ModelingError } from './errors';
import type { CornerChannelName, EditMesh } from './mesh';
import { kernelErrorToModelingError, type RustEditMeshStore } from './mesh-store-rust';
import { describePlan, describeSeams, type OpReport, trimArgs } from './model-helpers';
import { rustUvProject } from './model-rust';
import {
  type Attribution,
  type OpDiagnostic,
  type ProjectOptions,
  type RoleCounts,
  requirePositive,
  uvProjectionReport,
} from './ops';
import { type PlanSeamsOptions, planSeams } from './seams';
import type { FaceSelector } from './selectors';
import {
  type AutoUvOptions,
  autoUv,
  type PackOptions,
  packUv,
  type StraightenOptions,
  type SwatchUvOptions,
  seamSelection,
  straightenUv,
  swatchUv,
  type TrimUvOptions,
  trimUv,
  type UnwrapOptions,
  type UvContext,
  unwrapUv,
} from './uv';
import {
  type Carrier,
  type ChannelOptions,
  channelOp,
  type LightmapOptions,
  lightmapUv,
} from './uv-channel';
import { type FromPatchOptions, uvFromPatch } from './uv-patch';

export interface ModelUvHost {
  getTolerance(): number;
  hasRustMesh(): boolean;
  getMesh(): EditMesh;
  hasSurfaces(): boolean;
  domainChannel(): CornerChannelName;
  setDomainChannel(channel: CornerChannelName): void;
  carrier(): Carrier;
  uvContext(): UvContext;
  noteCarrierWrite(
    op: string,
    ids: readonly number[],
    channel: CornerChannelName | undefined,
    diagnostics: OpDiagnostic[],
  ): void;
  ensureRustAuthority(): void;
  runRust(
    op: string,
    args: unknown,
    placement: object,
    body: (
      store: RustEditMeshStore,
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
  run(
    op: string,
    args: unknown,
    placement: object,
    body: (
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
  runOn(
    op: string,
    faces: FaceSelector,
    args: object,
    body: (
      ids: number[],
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
}

/**
 * Write UVs by projecting positions via the Rust kernel (`projectUvLoops`).
 */
function projectUv(
  mesh: EditMesh,
  faces: readonly number[],
  options: ProjectOptions,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const s = requirePositive('scale', options.scale);
  if (!s.ok) return s;
  const channel = options.channel ?? 'uv0';
  const count = faces.reduce((sum, f) => sum + (mesh.fLen[f] as number), 0);
  const points = new Float64Array(count * 3);
  const halves = new Int32Array(count);
  const endOfFace = new Uint32Array(faces.length);
  let corner = 0;
  for (const [i, face] of faces.entries()) {
    for (const h of mesh.faceHalves(face)) {
      const offset = (mesh.hVert[h] as number) * 3;
      points.set(mesh.pos.subarray(offset, offset + 3), corner * 3);
      halves[corner++] = h;
    }
    endOfFace[i] = corner;
  }
  const result = projectUvLoops(points, endOfFace, options, tolerance);
  if (!result.ok) return err(kernelErrorToModelingError(result.error));
  const { corners, flat } = result.value;
  for (let i = 0; i < count; i++) {
    mesh.setCorner(channel, halves[i] as number, corners.subarray(i * 2, i * 2 + 2));
  }
  return uvProjectionReport(faces.length, flat, diagnostics);
}

/** Construct the `model.uv` operator facade bound to a `Model` session host. */
export function createModelUvOps(host: ModelUvHost) {
  const keepRust = (report: OpReport): OpReport => {
    if (report.status === 'ok') host.ensureRustAuthority();
    return report;
  };
  return {
    project: (options: ProjectOptions & { readonly faces?: FaceSelector }): OpReport => {
      const faces = options.faces;
      if (host.hasRustMesh() && !host.hasSurfaces()) {
        return host.runRust('uv.project', options, {}, (store, _attr, diagnostics) =>
          rustUvProject(store, options, host.getTolerance(), diagnostics),
        );
      }
      if (faces === undefined) {
        return keepRust(
          host.run('uv.project', options, {}, (_attribution, diagnostics) => {
            host.noteCarrierWrite(
              'uv.project',
              host.getMesh().faces(),
              options.channel,
              diagnostics,
            );
            return projectUv(
              host.getMesh(),
              host.getMesh().faces(),
              options,
              host.getTolerance(),
              diagnostics,
            );
          }),
        );
      }
      return keepRust(
        host.runOn('uv.project', faces, options, (ids, _attribution, diagnostics) => {
          host.noteCarrierWrite('uv.project', ids, options.channel, diagnostics);
          return projectUv(host.getMesh(), ids, options, host.getTolerance(), diagnostics);
        }),
      );
    },
    unwrap: (options: UnwrapOptions & { readonly faces?: FaceSelector } = {}): OpReport => {
      const args =
        options.seams === undefined ? options : { ...options, seams: describeSeams(options.seams) };
      const faces = options.faces;
      const body = (ids: number[], diagnostics: OpDiagnostic[]) => {
        host.noteCarrierWrite('uv.unwrap', ids, options.channel, diagnostics);
        const seams = seamSelection(host.getMesh(), options.seams);
        if (!seams.ok) return seams;
        return unwrapUv(host.getMesh(), ids, options, seams.value, host.uvContext(), diagnostics);
      };
      if (faces === undefined) {
        return keepRust(
          host.run('uv.unwrap', args, {}, (_attribution, diagnostics) =>
            body(host.getMesh().faces(), diagnostics),
          ),
        );
      }
      return keepRust(
        host.runOn('uv.unwrap', faces, args, (ids, _attribution, diagnostics) =>
          body(ids, diagnostics),
        ),
      );
    },
    plan: (options: PlanSeamsOptions & { readonly faces?: FaceSelector } = {}): OpReport => {
      const body = (ids: number[], diagnostics: OpDiagnostic[]) =>
        planSeams(host.getMesh(), ids, options, host.uvContext(), diagnostics);
      const args = describePlan(options);
      const faces = options.faces;
      if (faces === undefined) {
        return keepRust(
          host.run('uv.plan', args, {}, (_attribution, diagnostics) =>
            body(host.getMesh().faces(), diagnostics),
          ),
        );
      }
      return keepRust(
        host.runOn('uv.plan', faces, args, (ids, _attribution, diagnostics) =>
          body(ids, diagnostics),
        ),
      );
    },
    fromPatch: (options: FromPatchOptions & { readonly faces?: FaceSelector }): OpReport => {
      const read = (ids: number[], diagnostics: OpDiagnostic[]) =>
        uvFromPatch(host.getMesh(), ids, options, diagnostics, host.domainChannel());
      const faces = options.faces;
      if (faces === undefined) {
        return host.run('uv.fromPatch', options, {}, (_attribution, diagnostics) =>
          read(host.getMesh().faces(), diagnostics),
        );
      }
      return host.runOn('uv.fromPatch', faces, options, (ids, _attribution, diagnostics) =>
        read(ids, diagnostics),
      );
    },
    channel: (options: ChannelOptions & { readonly faces?: FaceSelector }): OpReport => {
      const body = (ids: number[]) => channelOp(host.getMesh(), ids, options, host.carrier());
      const faces = options.faces;
      if (faces === undefined)
        return host.run('uv.channel', options, {}, () => body(host.getMesh().faces()));
      return host.runOn('uv.channel', faces, options, (ids) => body(ids));
    },
    lightmap: (options: LightmapOptions): OpReport => {
      return keepRust(
        host.run('uv.lightmap', options, {}, (_attribution, diagnostics) =>
          lightmapUv(
            host.getMesh(),
            host.getMesh().faces(),
            options,
            host.uvContext(),
            diagnostics,
            host.carrier(),
            (channel) => host.setDomainChannel(channel),
          ),
        ),
      );
    },
    straighten: (options: StraightenOptions & { readonly faces?: FaceSelector } = {}): OpReport => {
      const body = (ids: number[], diagnostics: OpDiagnostic[]) => {
        host.noteCarrierWrite('uv.straighten', ids, options.channel, diagnostics);
        const edges =
          options.edges === undefined ? undefined : options.edges.resolve(host.getMesh());
        if (edges !== undefined && !edges.ok) return edges;
        return straightenUv(
          host.getMesh(),
          ids,
          options,
          edges?.value,
          host.uvContext(),
          diagnostics,
        );
      };
      const args =
        options.edges === undefined ? options : { ...options, edges: options.edges.description };
      const faces = options.faces;
      if (faces === undefined) {
        return keepRust(
          host.run('uv.straighten', args, {}, (_attribution, diagnostics) =>
            body(host.getMesh().faces(), diagnostics),
          ),
        );
      }
      return keepRust(
        host.runOn('uv.straighten', faces, args, (ids, _attribution, diagnostics) =>
          body(ids, diagnostics),
        ),
      );
    },
    pack: (options: PackOptions & { readonly faces?: FaceSelector }): OpReport => {
      const faces = options.faces;
      if (faces === undefined) {
        return keepRust(
          host.run('uv.pack', options, {}, (_attribution, diagnostics) => {
            host.noteCarrierWrite('uv.pack', host.getMesh().faces(), options.channel, diagnostics);
            return packUv(
              host.getMesh(),
              host.getMesh().faces(),
              options,
              host.uvContext(),
              diagnostics,
            );
          }),
        );
      }
      return keepRust(
        host.runOn('uv.pack', faces, options, (ids, _attribution, diagnostics) => {
          host.noteCarrierWrite('uv.pack', ids, options.channel, diagnostics);
          return packUv(host.getMesh(), ids, options, host.uvContext(), diagnostics);
        }),
      );
    },
    auto: (options: AutoUvOptions & { readonly faces?: FaceSelector }): OpReport => {
      const faces = options.faces;
      if (faces === undefined) {
        return keepRust(
          host.run('uv.auto', options, {}, (_attribution, diagnostics) => {
            host.noteCarrierWrite('uv.auto', host.getMesh().faces(), options.channel, diagnostics);
            return autoUv(
              host.getMesh(),
              host.getMesh().faces(),
              options,
              host.uvContext(),
              diagnostics,
            );
          }),
        );
      }
      return keepRust(
        host.runOn('uv.auto', faces, options, (ids, _attribution, diagnostics) => {
          host.noteCarrierWrite('uv.auto', ids, options.channel, diagnostics);
          return autoUv(host.getMesh(), ids, options, host.uvContext(), diagnostics);
        }),
      );
    },
    trim: (options: TrimUvOptions & { readonly faces: FaceSelector }): OpReport => {
      return host.runOn(
        'uv.trim',
        options.faces,
        trimArgs(options),
        (ids, _attribution, diagnostics) => {
          host.noteCarrierWrite('uv.trim', ids, options.channel, diagnostics);
          return trimUv(host.getMesh(), ids, options, diagnostics);
        },
      );
    },
    swatch: (options: SwatchUvOptions & { readonly faces: FaceSelector }): OpReport => {
      return host.runOn(
        'uv.swatch',
        options.faces,
        trimArgs(options),
        (ids, _attribution, diagnostics) => {
          host.noteCarrierWrite('uv.swatch', ids, options.channel, diagnostics);
          return swatchUv(host.getMesh(), ids, options, diagnostics);
        },
      );
    },
  };
}
