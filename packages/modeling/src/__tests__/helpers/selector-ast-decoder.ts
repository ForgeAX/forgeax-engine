import { ok, type Result } from '@forgeax/engine-types';
import { invalidArgument, type ModelingError } from '../../errors';
import type { Tuple3 } from '../../geom';
import {
  type Cardinality,
  FXSL_AXES,
  FXSL_DOMAINS,
  FXSL_HIT_RULES,
  FXSL_INCLUSIONS,
  FXSL_MAGIC,
  FXSL_OP,
  FXSL_SIGNED_AXES,
  FXSL_VERSION,
  type SelectorAst,
} from '../../selectors';

const textDecoder = new TextDecoder();

class ByteReader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private offset = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.byteLength - this.offset;
  }

  u8(): number | undefined {
    if (this.remaining < 1) return undefined;
    const v = this.view.getUint8(this.offset);
    this.offset += 1;
    return v;
  }

  u32(): number | undefined {
    if (this.remaining < 4) return undefined;
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  f64(): number | undefined {
    if (this.remaining < 8) return undefined;
    const v = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return v;
  }

  vec3(): Tuple3 | undefined {
    const x = this.f64();
    const y = this.f64();
    const z = this.f64();
    if (x === undefined || y === undefined || z === undefined) return undefined;
    return [x, y, z];
  }

  str(): string | undefined {
    const len = this.u32();
    if (len === undefined || this.remaining < len) return undefined;
    const slice = this.bytes.subarray(this.offset, this.offset + len);
    this.offset += len;
    return textDecoder.decode(slice);
  }
}

function decodeError(reason: string): Result<never, ModelingError> {
  return invalidArgument(`valid FXSL v1 selector bytes: ${reason}`, { reason });
}

function readFaceLeaf(code: number, r: ByteReader): Result<SelectorAst, ModelingError> | undefined {
  if (code === FXSL_OP.all) {
    const d = r.u8();
    const domain = d === undefined ? undefined : FXSL_DOMAINS[d];
    return domain === undefined ? decodeError('invalid domain') : ok({ op: 'all', domain });
  }
  if (code === FXSL_OP.tag) {
    const name = r.str();
    return name === undefined ? decodeError('invalid tag name') : ok({ op: 'tag', name });
  }
  if (code === FXSL_OP.createdBy) {
    const label = r.str();
    const hasRole = r.u8();
    if (label === undefined || (hasRole !== 0 && hasRole !== 1))
      return decodeError('invalid createdBy');
    if (hasRole === 0) return ok({ op: 'createdBy', label });
    const role = r.str();
    return role === undefined
      ? decodeError('invalid createdBy role')
      : ok({ op: 'createdBy', label, role });
  }
  if (code === FXSL_OP.material) {
    const slot = r.str();
    return slot === undefined ? decodeError('invalid material slot') : ok({ op: 'material', slot });
  }
  if (code === FXSL_OP.mirrored) return ok({ op: 'mirrored' });
  return undefined;
}

function readAxisSpatialLeaf(
  code: number,
  r: ByteReader,
): Result<SelectorAst, ModelingError> | undefined {
  if (code === FXSL_OP.facing) {
    const a = r.u8();
    const axis = a === undefined ? undefined : FXSL_SIGNED_AXES[a];
    const degrees = r.f64();
    return axis === undefined || degrees === undefined
      ? decodeError('invalid facing')
      : ok({ op: 'facing', axis, degrees });
  }
  if (code === FXSL_OP.extreme) {
    const a = r.u8();
    const axis = a === undefined ? undefined : FXSL_SIGNED_AXES[a];
    return axis === undefined ? decodeError('invalid extreme') : ok({ op: 'extreme', axis });
  }
  if (code === FXSL_OP.thin) {
    const maxWidth = r.f64();
    return maxWidth === undefined ? decodeError('invalid thin') : ok({ op: 'thin', maxWidth });
  }
  return undefined;
}

function readVolumeSpatialLeaf(
  code: number,
  r: ByteReader,
): Result<SelectorAst, ModelingError> | undefined {
  if (code === FXSL_OP.inBox) {
    const min = r.vec3();
    const max = r.vec3();
    const b = r.u8();
    const by = b === undefined ? undefined : FXSL_HIT_RULES[b];
    return min === undefined || max === undefined || by === undefined
      ? decodeError('invalid inBox')
      : ok({ op: 'inBox', min, max, by });
  }
  if (code === FXSL_OP.side) {
    const point = r.vec3();
    const normal = r.vec3();
    const b = r.u8();
    const by = b === undefined ? undefined : FXSL_HIT_RULES[b];
    return point === undefined || normal === undefined || by === undefined
      ? decodeError('invalid side')
      : ok({ op: 'side', point, normal, by });
  }
  if (code === FXSL_OP.near) {
    const point = r.vec3();
    const count = r.u32();
    return point === undefined || count === undefined
      ? decodeError('invalid near')
      : ok({ op: 'near', point, count });
  }
  return undefined;
}

function readEdgeLeaf(code: number, r: ByteReader): Result<SelectorAst, ModelingError> | undefined {
  if (code === FXSL_OP.dihedral) {
    const c = r.u8();
    const degrees = r.f64();
    if ((c !== 0 && c !== 1) || degrees === undefined) return decodeError('invalid dihedral');
    return ok({ op: 'dihedral', compare: c === 0 ? '>' : '<', degrees });
  }
  if (code === FXSL_OP.meshBoundary) return ok({ op: 'meshBoundary' });
  if (code === FXSL_OP.parallel || code === FXSL_OP.perpendicular) {
    const a = r.u8();
    const axis = a === undefined ? undefined : FXSL_AXES[a];
    const degrees = r.f64();
    if (axis === undefined || degrees === undefined) return decodeError('invalid axis angle op');
    return ok({ op: code === FXSL_OP.parallel ? 'parallel' : 'perpendicular', axis, degrees });
  }
  if (code === FXSL_OP.concave) return ok({ op: 'concave' });
  if (code === FXSL_OP.sharp) return ok({ op: 'sharp' });
  if (code === FXSL_OP.seam) return ok({ op: 'seam' });
  return undefined;
}

const SIMPLE_UNARY: Readonly<
  Record<number, 'largest' | 'smallest' | 'boundary' | 'toFaces' | 'loop' | 'ring'>
> = {
  [FXSL_OP.largest]: 'largest',
  [FXSL_OP.smallest]: 'smallest',
  [FXSL_OP.boundary]: 'boundary',
  [FXSL_OP.toFaces]: 'toFaces',
  [FXSL_OP.loop]: 'loop',
  [FXSL_OP.ring]: 'ring',
};

function readUnaryNode(
  code: number,
  r: ByteReader,
): Result<SelectorAst, ModelingError> | undefined {
  const simple = SIMPLE_UNARY[code];
  if (simple !== undefined) {
    const src = readAstNode(r);
    return src.ok ? ok({ op: simple, src: src.value }) : src;
  }
  if (code === FXSL_OP.not) {
    const d = r.u8();
    const domain = d === undefined ? undefined : FXSL_DOMAINS[d];
    if (domain === undefined) return decodeError('invalid not domain');
    const src = readAstNode(r);
    return src.ok ? ok({ op: 'not', domain, src: src.value }) : src;
  }
  if (code === FXSL_OP.grow || code === FXSL_OP.shrink) {
    const steps = r.u32();
    if (steps === undefined) return decodeError('invalid grow/shrink steps');
    const src = readAstNode(r);
    return src.ok
      ? ok({ op: code === FXSL_OP.grow ? 'grow' : 'shrink', steps, src: src.value })
      : src;
  }
  return undefined;
}

function readConversionNode(
  code: number,
  r: ByteReader,
): Result<SelectorAst, ModelingError> | undefined {
  if (code === FXSL_OP.connected) {
    const a = r.u8();
    if (a !== 0 && a !== 1) return decodeError('invalid connected across');
    const src = readAstNode(r);
    return src.ok
      ? ok({ op: 'connected', across: a === 0 ? 'any' : 'smooth', src: src.value })
      : src;
  }
  if (code === FXSL_OP.toEdges || code === FXSL_OP.toVerts) {
    const inc = r.u8();
    const include = inc === undefined ? undefined : FXSL_INCLUSIONS[inc];
    if (include === undefined) return decodeError('invalid inclusion');
    const src = readAstNode(r);
    return src.ok
      ? ok({ op: code === FXSL_OP.toEdges ? 'toEdges' : 'toVerts', include, src: src.value })
      : src;
  }
  return undefined;
}

function readBinary(code: number, r: ByteReader): Result<SelectorAst, ModelingError> {
  if (code === FXSL_OP.and || code === FXSL_OP.or || code === FXSL_OP.minus) {
    const d = r.u8();
    const domain = d === undefined ? undefined : FXSL_DOMAINS[d];
    if (domain === undefined) return decodeError('invalid set op domain');
    const a = readAstNode(r);
    if (!a.ok) return a;
    const b = readAstNode(r);
    if (!b.ok) return b;
    const op = code === FXSL_OP.and ? 'and' : code === FXSL_OP.or ? 'or' : 'minus';
    return ok({ op, domain, a: a.value, b: b.value });
  }
  return decodeError(`unknown opcode ${code}`);
}

function readAstNode(r: ByteReader): Result<SelectorAst, ModelingError> {
  const code = r.u8();
  if (code === undefined) return decodeError('unexpected end of input');
  return (
    readFaceLeaf(code, r) ??
    readAxisSpatialLeaf(code, r) ??
    readVolumeSpatialLeaf(code, r) ??
    readEdgeLeaf(code, r) ??
    readUnaryNode(code, r) ??
    readConversionNode(code, r) ??
    readBinary(code, r)
  );
}

/** Decode FXSL v1 selector bytes back into a pure-data SelectorAst and cardinality. */
export function decodeSelectorAst(
  bytes: Uint8Array,
): Result<{ readonly ast: SelectorAst; readonly cardinality: Cardinality }, ModelingError> {
  const r = new ByteReader(bytes);
  const magic = r.u32();
  if (magic !== FXSL_MAGIC) return decodeError('invalid magic');
  const version = r.u8();
  if (version !== FXSL_VERSION) return decodeError(`unsupported version ${version}`);
  const cKind = r.u8();
  let cardinality: Cardinality;
  if (cKind === 0) {
    cardinality = { kind: 'nonEmpty' };
  } else if (cKind === 1 || cKind === 2) {
    const count = r.u32();
    if (count === undefined) return decodeError('missing cardinality count');
    cardinality = { kind: cKind === 1 ? 'exactly' : 'atLeast', count };
  } else {
    return decodeError('invalid cardinality kind');
  }
  const ast = readAstNode(r);
  if (!ast.ok) return ast;
  if (r.remaining !== 0) return decodeError(`trailing ${r.remaining} bytes`);
  return ok({ ast: ast.value, cardinality });
}
