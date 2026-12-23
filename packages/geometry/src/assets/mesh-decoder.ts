import {
  type ArtifactDescriptor,
  type AssetArtifactReader,
  type AssetCodec,
  type AssetDecoder,
  type AssetDecoderContribution,
  type AssetKind,
  type AssetLoadError,
  err,
  type MeshAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { prepareMeshData } from '../mesh-data';
import {
  decodeMeshDistanceFieldAttachment,
  MESH_GEOMETRIC_DISTANCE_FIELD_CODEC,
} from '../mesh-distance-field-product';
import { interleavedMesh } from '../mesh-storage';
import { decodeMeshBinary, normalizeMeshPayload } from './mesh-binary';

const meshAssetKind: AssetKind<MeshAsset, 'mesh'> = {
  kind: 'mesh',
} as AssetKind<MeshAsset, 'mesh'>;

function isMeshDistanceFieldCodec(codec: AssetCodec | undefined): codec is AssetCodec {
  return (
    codec?.name === MESH_GEOMETRIC_DISTANCE_FIELD_CODEC.name &&
    codec.version === MESH_GEOMETRIC_DISTANCE_FIELD_CODEC.version &&
    codec.profile === MESH_GEOMETRIC_DISTANCE_FIELD_CODEC.profile
  );
}

function snapshotFieldArtifact(descriptor: ArtifactDescriptor | undefined) {
  if (descriptor === undefined) return undefined;
  return {
    assetCodec: descriptor.assetCodec === undefined ? undefined : { ...descriptor.assetCodec },
    integrity: descriptor.integrity === undefined ? undefined : { ...descriptor.integrity },
  };
}

async function attachDecodedDistanceField(
  mesh: MeshAsset,
  distanceField: unknown,
  fieldDescriptor: ArtifactDescriptor | undefined,
  fieldSnapshot: ReturnType<typeof snapshotFieldArtifact>,
  artifacts: AssetArtifactReader,
  invalid: (reason: string) => Result<MeshAsset, AssetLoadError>,
): Promise<Result<MeshAsset, AssetLoadError>> {
  if (distanceField === undefined && fieldDescriptor === undefined)
    return ok(mesh.attributeStorage === 'static-streams' ? mesh : interleavedMesh(mesh));
  if (fieldDescriptor === undefined || fieldSnapshot === undefined)
    return invalid('mesh distance field artifact is missing');
  const { assetCodec, integrity } = fieldSnapshot;
  if (!isMeshDistanceFieldCodec(assetCodec))
    return invalid('unsupported mesh distance field artifact codec');
  if (integrity === undefined) return invalid('mesh distance field artifact integrity is missing');
  const artifact = { integrity, assetCodec };
  const read = await artifacts.read(fieldDescriptor);
  if (!read.ok) return read;
  const canonical = interleavedMesh(mesh);
  const attached = await decodeMeshDistanceFieldAttachment(canonical, distanceField, read.value);
  if (!attached.ok) return invalid(attached.error.detail.reason);
  const field = attached.value;
  if (artifact.assetCodec.profile !== MESH_GEOMETRIC_DISTANCE_FIELD_CODEC.profile)
    return invalid('mesh distance field codec policy mismatch');
  return ok({ ...canonical, distanceField: { ...field, artifact } });
}

async function attachDecodedClusterLod(
  mesh: MeshAsset,
  descriptor: ArtifactDescriptor,
  artifacts: AssetArtifactReader,
  invalid: (reason: string) => Result<MeshAsset, AssetLoadError>,
): Promise<Result<MeshAsset, AssetLoadError>> {
  const { assetCodec, integrity } = descriptor;
  if (assetCodec?.name !== 'forgeax-cluster-lod' || assetCodec.version !== '1') {
    return invalid('unsupported mesh cluster-lod artifact codec');
  }
  if (integrity === undefined) return invalid('mesh cluster-lod artifact integrity is missing');
  const read = await artifacts.read(descriptor);
  if (!read.ok) return read;
  return ok({ ...interleavedMesh(mesh), clusterLod: read.value });
}

async function attachDecodedClusterLodRootPack(
  mesh: MeshAsset,
  descriptor: ArtifactDescriptor,
  artifacts: AssetArtifactReader,
  invalid: (reason: string) => Result<MeshAsset, AssetLoadError>,
): Promise<Result<MeshAsset, AssetLoadError>> {
  const { assetCodec, integrity } = descriptor;
  if (assetCodec?.name !== 'forgeax-cluster-lod-root' || assetCodec.version !== '1') {
    return invalid('unsupported mesh cluster-lod-root artifact codec');
  }
  if (integrity === undefined) {
    return invalid('mesh cluster-lod-root artifact integrity is missing');
  }
  const read = await artifacts.read(descriptor);
  if (!read.ok) return read;
  return ok({ ...interleavedMesh(mesh), clusterLodRootPack: read.value });
}

function decodeInlineMeshPayload(
  payload: Record<string, unknown>,
  guid: string,
  refs: readonly string[],
  invalid: (reason: string) => Result<MeshAsset | undefined, AssetLoadError>,
): Result<MeshAsset | undefined, AssetLoadError> {
  if (payload.vertices instanceof Float32Array) {
    const prepared = prepareMeshData(payload as unknown as MeshAsset, guid);
    if (!prepared.ok) return invalid(prepared.error.actual);
    return ok(payload as unknown as MeshAsset);
  }
  return ok(normalizeMeshPayload(payload, refs));
}

/** Geometry validates mesh payload shape before any render owner consumes it. */
export const meshAssetDecoder: AssetDecoder<MeshAsset> = {
  async decode({ envelope, artifacts }): Promise<Result<MeshAsset, AssetLoadError>> {
    const invalid = (reason: string): Result<MeshAsset, AssetLoadError> =>
      err({
        code: 'asset-package-invalid',
        expected: 'one validated Mesh geometry with complete matching attachments',
        hint: 'recook and publish the mesh with its complete source dependency closure',
        detail: { guid: envelope.guid, reason },
      });
    if (
      envelope.payload === null ||
      typeof envelope.payload !== 'object' ||
      Array.isArray(envelope.payload)
    )
      return invalid('mesh payload must be an object');
    const { distanceField, ...payload } = envelope.payload;
    const body = envelope.artifacts.body;
    if (body !== undefined && Object.keys(payload).some((key) => key !== 'kind'))
      return invalid('native mesh data and a geometry body artifact cannot coexist');
    let mesh: MeshAsset | undefined;
    if (body !== undefined) {
      const bytes = await artifacts.read(body);
      if (!bytes.ok) return err<AssetLoadError>(bytes.error);
      mesh = decodeMeshBinary(bytes.value, envelope.refs, 'native');
      if (mesh === undefined) return invalid('mesh binary decode failed');
    } else {
      const inline = decodeInlineMeshPayload(payload, envelope.guid, envelope.refs, invalid);
      if (!inline.ok) return inline;
      mesh = inline.value;
    }
    if (mesh === undefined) return invalid('mesh geometry validation failed');
    const clusterDescriptor = envelope.artifacts['cluster-lod.bin'];
    const clusterRootDescriptor = envelope.artifacts['cluster-lod-root.bin'];
    const fieldDescriptor = envelope.artifacts['distance-field.bin'];
    const fieldSnapshot = snapshotFieldArtifact(fieldDescriptor);
    let nextMesh = mesh;
    if (clusterDescriptor !== undefined) {
      const withCluster = await attachDecodedClusterLod(
        nextMesh,
        clusterDescriptor,
        artifacts,
        invalid,
      );
      if (!withCluster.ok) return withCluster;
      nextMesh = withCluster.value;
    }
    if (clusterRootDescriptor !== undefined) {
      const withRoot = await attachDecodedClusterLodRootPack(
        nextMesh,
        clusterRootDescriptor,
        artifacts,
        invalid,
      );
      if (!withRoot.ok) return withRoot;
      nextMesh = withRoot.value;
    }
    return attachDecodedDistanceField(
      nextMesh,
      distanceField,
      fieldDescriptor,
      fieldSnapshot,
      artifacts,
      invalid,
    );
  },
};

export const meshAssetContribution: AssetDecoderContribution<MeshAsset, 'mesh'> = {
  kind: meshAssetKind,
  decoder: meshAssetDecoder,
  consumer: 'Geometry',
};
