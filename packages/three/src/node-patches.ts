import UpstreamNodeLoader from 'three/src/loaders/nodes/NodeLoader.js';
import UpstreamNodeMaterialLoader from 'three/src/loaders/nodes/NodeMaterialLoader.js';
import UpstreamNodeObjectLoader from 'three/src/loaders/nodes/NodeObjectLoader.js';
import type PhysicalMaterial from 'three/src/materials/nodes/MeshPhysicalNodeMaterial.js';
import OriginalObserver from 'three/src/materials/nodes/manager/NodeMaterialObserver.js';
import type NodeMaterial from 'three/src/materials/nodes/NodeMaterial.js';
import UpstreamInstance from 'three/src/materials/nodes/NodeMaterialInstance.js';
import type SpriteNodeMaterial from 'three/src/materials/nodes/SpriteNodeMaterial.js';
import UpstreamMaterialReferenceNode from 'three/src/nodes/accessors/MaterialReferenceNode.js';
import OriginalBase from 'three/src/nodes/accessors/ReferenceBaseNode.js';
import OriginalReference from 'three/src/nodes/accessors/ReferenceNode.js';
import UpstreamStorageBufferNode from 'three/src/nodes/accessors/StorageBufferNode.js';
import OriginalUserData, { type NodeUserData } from 'three/src/nodes/accessors/UserDataNode.js';
import UpstreamCodeNode, { type CodeNodeInclude } from 'three/src/nodes/code/CodeNode.js';
import UpstreamFunctionNode, {
  type FunctionNodeArguments,
} from 'three/src/nodes/code/FunctionNode.js';
import UpstreamAssignNode from 'three/src/nodes/core/AssignNode.js';
import UpstreamAttributeNode from 'three/src/nodes/core/AttributeNode.js';
import type Node from 'three/src/nodes/core/Node.js';
import type { NodeJSONIntermediateOutputData } from 'three/src/nodes/core/Node.js';
import type NodeBuilder from 'three/src/nodes/core/NodeBuilder.js';
import UpstreamNodeFrame from 'three/src/nodes/core/NodeFrame.js';
import UpstreamInput from 'three/src/nodes/core/NodeFunctionInput.js';
import UpstreamStackTrace from 'three/src/nodes/core/StackTrace.js';
import UpstreamStructNode from 'three/src/nodes/core/StructNode.js';
import type StructTypeNode from 'three/src/nodes/core/StructTypeNode.js';
import type UniformGroupNode from 'three/src/nodes/core/UniformGroupNode.js';
import UpstreamComputeNode from 'three/src/nodes/gpgpu/ComputeNode.js';
import UpstreamPointShadowNode from 'three/src/nodes/lighting/PointShadowNode.js';
import UpstreamShadowNode from 'three/src/nodes/lighting/ShadowNode.js';
import type OriginalFunction from 'three/src/nodes/parsers/GLSLNodeFunction.js';
import OriginalParser from 'three/src/nodes/parsers/GLSLNodeParser.js';
import UpstreamEventNode from 'three/src/nodes/utils/EventNode.js';
import UpstreamOverloadingNode from 'three/src/nodes/utils/FunctionOverloadingNode.js';
import UpstreamJoinNode from 'three/src/nodes/utils/JoinNode.js';
import UpstreamMemberNode from 'three/src/nodes/utils/MemberNode.js';
import OriginalRTT from 'three/src/nodes/utils/RTTNode.js';
import UpstreamSetNode from 'three/src/nodes/utils/SetNode.js';
import UpstreamStorageArrayElementNode from 'three/src/nodes/utils/StorageArrayElementNode.js';
import UpstreamIndirect from 'three/src/renderers/common/IndirectStorageBufferAttribute.js';
import OriginalLighting from 'three/src/renderers/common/Lighting.js';
import UpstreamStorage from 'three/src/renderers/common/StorageBufferAttribute.js';
import UpstreamInstanced from 'three/src/renderers/common/StorageInstancedBufferAttribute.js';
import OriginalBasic from 'three/src/renderers/webgpu/nodes/BasicNodeLibrary.js';
import OriginalStandard from 'three/src/renderers/webgpu/nodes/StandardNodeLibrary.js';
import {
  type BufferAttribute,
  type Light,
  type LightShadow,
  type Loader,
  type LoadingManager,
  type Material,
  type MaterialLoader,
  type Object3D,
  type Object3DEventMap,
  type ObjectLoader,
  AnimationClip as OriginalAnimationClip,
  type RenderTarget,
  type Texture,
  type TypedArray,
  type TypedArrayConstructor,
  Sprite as UpstreamSprite,
} from 'three/src/Three.Core.js';

export type NodeConstructor<
  Source extends abstract new (
    ...args: never[]
  ) => unknown,
  Instance,
  Args extends unknown[] = ConstructorParameters<Source>,
> = Omit<Source, 'prototype'> & {
  new (...args: Args): Instance;
  readonly prototype: Instance;
};

export type AnimationClip = OriginalAnimationClip;
export const AnimationClip = OriginalAnimationClip as typeof OriginalAnimationClip & {
  CreateFromMorphTargetSequence(
    name: string,
    targets: readonly { name: string }[],
    fps: number,
    noLoop?: boolean,
  ): AnimationClip;
  CreateClipsFromMorphTargetSequences(
    targets: readonly { name: string }[],
    fps: number,
    noLoop?: boolean,
  ): AnimationClip[];
};

export interface NodeFrame extends UpstreamNodeFrame {
  updateAfterNode(node: Node): void;
}
export const NodeFrame = UpstreamNodeFrame as {
  new (): NodeFrame;
  readonly prototype: NodeFrame;
};
export type JoinNode<TNodeType = unknown> = UpstreamJoinNode<TNodeType>;
export const JoinNode = UpstreamJoinNode as {
  new <TNodeType = unknown>(nodes?: Node[], nodeType?: string | null): JoinNode<TNodeType>;
  readonly type: 'JoinNode';
  readonly prototype: JoinNode;
};
export interface MemberNode extends Omit<UpstreamMemberNode, 'node'> {
  structNode: Node;
}
export const MemberNode = UpstreamMemberNode as unknown as NodeConstructor<
  typeof UpstreamMemberNode,
  MemberNode,
  [structNode: Node, property: string]
>;
export interface SetNode extends Omit<UpstreamSetNode, 'components'> {
  components: string | string[];
}
export const SetNode = UpstreamSetNode as unknown as NodeConstructor<
  typeof UpstreamSetNode,
  SetNode,
  [sourceNode: Node, components: string | string[], targetNode: Node]
>;
export type EventNodeType =
  | typeof UpstreamEventNode.OBJECT
  | typeof UpstreamEventNode.MATERIAL
  | typeof UpstreamEventNode.FRAME
  | typeof UpstreamEventNode.AFTER_OBJECT
  | typeof UpstreamEventNode.BEFORE_OBJECT
  | typeof UpstreamEventNode.BEFORE_MATERIAL
  | typeof UpstreamEventNode.BEFORE_FRAME
  | typeof UpstreamEventNode.BEFORE_RENDER_PIPELINE
  | typeof UpstreamEventNode.AFTER_RENDER_PIPELINE;
export interface EventNode extends Omit<UpstreamEventNode, 'eventType' | 'callback'> {
  eventType: EventNodeType;
  callback: (frame: NodeFrame) => void;
}
export const EventNode = UpstreamEventNode as unknown as NodeConstructor<
  typeof UpstreamEventNode,
  EventNode,
  [eventType: EventNodeType, callback: (frame: NodeFrame) => void]
>;

export interface StructNode extends Omit<UpstreamStructNode, 'values'> {
  structTypeNode: StructTypeNode;
  values: Node[] | Record<string, Node>;
}
export const StructNode = UpstreamStructNode as unknown as NodeConstructor<
  typeof UpstreamStructNode,
  StructNode,
  [structTypeNode: StructTypeNode, values: Node[] | Record<string, Node>]
>;
export type AttributeNode = UpstreamAttributeNode & {
  getAttributeName(builder?: NodeBuilder): string;
};
export const AttributeNode = UpstreamAttributeNode as {
  new (name: string, nodeType?: string | null): AttributeNode;
  readonly type: string;
  readonly prototype: AttributeNode;
};
export interface CodeNode extends UpstreamCodeNode {
  includes: CodeNodeInclude[];
  getIncludes(builder?: NodeBuilder): CodeNodeInclude[];
}
export const CodeNode = UpstreamCodeNode as unknown as {
  new (code?: string, includes?: CodeNodeInclude[], language?: string): CodeNode;
  readonly type: string;
  readonly prototype: CodeNode;
} & typeof UpstreamCodeNode;
export type FunctionNode<P extends FunctionNodeArguments = FunctionNodeArguments> =
  UpstreamFunctionNode<P> & CodeNode;
export const FunctionNode = UpstreamFunctionNode as unknown as {
  new <P extends FunctionNodeArguments = FunctionNodeArguments>(
    code?: string,
    includes?: CodeNodeInclude[],
    language?: string,
  ): FunctionNode<P>;
  readonly type: string;
  readonly prototype: FunctionNode;
};
export interface FunctionOverloadingNode
  extends Omit<UpstreamOverloadingNode, 'functionNodes' | 'parameterNodes'> {
  functionNodes: unknown[];
  parametersNodes: Node[];
}
export const FunctionOverloadingNode = UpstreamOverloadingNode as unknown as NodeConstructor<
  typeof UpstreamOverloadingNode,
  FunctionOverloadingNode,
  [functionNodes?: unknown[], ...parametersNodes: Node[]]
>;
export interface AssignNode extends UpstreamAssignNode {
  targetNode: Node;
  sourceNode: Node;
}
export const AssignNode = UpstreamAssignNode as {
  new (targetNode: Node, sourceNode: Node): AssignNode;
  readonly prototype: AssignNode;
} & typeof UpstreamAssignNode;
export type MaterialReferenceNode<T = unknown> = Omit<
  UpstreamMaterialReferenceNode,
  keyof Node<unknown> | 'setGroup'
> &
  Omit<Node<T>, 'setName' | 'label' | 'setGroup'> & {
    material: Material | null;
    setGroup(group: UniformGroupNode): MaterialReferenceNode<T>;
    setName(name: string): MaterialReferenceNode<T>;
    label(name: string): MaterialReferenceNode<T>;
  };
export const MaterialReferenceNode = UpstreamMaterialReferenceNode as unknown as Omit<
  typeof UpstreamMaterialReferenceNode,
  'prototype'
> & {
  new <T extends string>(
    property: string,
    inputType: T,
    material?: Material | null,
  ): MaterialReferenceNode<T>;
  new (property: string, inputType: string, material?: Material | null): MaterialReferenceNode;
  readonly prototype: MaterialReferenceNode;
};
export interface NodeFunctionInput extends Omit<UpstreamInput, 'isNodeFunctionInput'> {
  type: string;
  name: string;
}
export const NodeFunctionInput = UpstreamInput as unknown as {
  readonly isNodeFunctionInput: true;
  new (
    type: string,
    name: string,
    count?: number | null,
    qualifier?: string,
    isConst?: boolean,
  ): NodeFunctionInput;
};
export interface StackTrace extends UpstreamStackTrace {
  getLocation(): string;
  getError(message: string): string;
}
export const StackTrace = UpstreamStackTrace as { new (message?: string | null): StackTrace };
export interface GLSLNodeParser extends Omit<OriginalParser, 'parseFunction'> {
  parseFunction(source: string): Omit<OriginalFunction, 'inputs'> & { inputs: NodeFunctionInput[] };
}
export const GLSLNodeParser = OriginalParser as unknown as NodeConstructor<
  typeof OriginalParser,
  GLSLNodeParser,
  []
>;

export interface ComputeNode
  extends Omit<UpstreamComputeNode, 'setCount' | 'getCount' | 'setName' | 'label' | 'onInit'> {
  setName(name: string): this;
  label(name: string): this;
  onInit(callback: UpstreamComputeNode['onInitFunction']): this;
}
export const ComputeNode = UpstreamComputeNode as unknown as {
  new (computeNode: Node, workgroupSize: number[]): ComputeNode;
  readonly prototype: ComputeNode;
};
export type StorageBufferNode<T = unknown> = Omit<
  UpstreamStorageBufferNode<T>,
  | 'value'
  | 'setAtmoic'
  | 'bufferObject'
  | 'element'
  | 'setAccess'
  | 'setPBO'
  | 'toReadOnly'
  | 'toAtomic'
  | 'setName'
  | 'label'
> & {
  value: BufferAttribute;
  setAtomic(value: boolean): StorageBufferNode<T>;
  setAccess(value: UpstreamStorageBufferNode<T>['access']): StorageBufferNode<T>;
  setPBO(value: boolean): StorageBufferNode<T>;
  toReadOnly(): StorageBufferNode<T>;
  toAtomic(): StorageBufferNode<T>;
  setName(name: string): StorageBufferNode<T>;
  label(name: string): StorageBufferNode<T>;
  element(index: Node | number): StorageArrayElementNode<T>;
};
export const StorageBufferNode = UpstreamStorageBufferNode as unknown as {
  new <T = unknown>(
    value: BufferAttribute,
    bufferType?: ConstructorParameters<typeof UpstreamStorageBufferNode>[1],
    bufferCount?: number,
  ): StorageBufferNode<T>;
  readonly prototype: StorageBufferNode;
};
export type StorageArrayElementNode<T = unknown> = Omit<
  UpstreamStorageArrayElementNode<T>,
  'node'
> & { node: StorageBufferNode<T> };
export const StorageArrayElementNode = UpstreamStorageArrayElementNode as unknown as {
  new <T = unknown>(
    storageBufferNode: StorageBufferNode<T>,
    indexNode: Node,
  ): StorageArrayElementNode<T>;
  readonly prototype: StorageArrayElementNode;
};

export interface BasicNodeLibrary extends Omit<OriginalBasic, 'fromMaterial'> {
  fromMaterial(material: Material): NodeMaterial | null;
}
export const BasicNodeLibrary = OriginalBasic as unknown as NodeConstructor<
  typeof OriginalBasic,
  BasicNodeLibrary,
  []
>;
export interface StandardNodeLibrary extends Omit<OriginalStandard, 'fromMaterial'> {
  fromMaterial(material: Material): NodeMaterial | null;
}
export const StandardNodeLibrary = OriginalStandard as unknown as NodeConstructor<
  typeof OriginalStandard,
  StandardNodeLibrary,
  []
>;
export interface Lighting
  extends Omit<OriginalLighting, 'getNode' | 'beginRender' | 'finishRender'> {
  getNode(scene: Object3D): ReturnType<OriginalLighting['getNode']>;
  beginRender(scene: Object3D): void;
  finishRender(scene: Object3D): void;
}
export const Lighting = OriginalLighting as unknown as NodeConstructor<
  typeof OriginalLighting,
  Lighting,
  []
>;
export interface NodeMaterialObserverContext {
  readonly material: Material;
  readonly object: Object3D;
  readonly context: {
    readonly modelViewMatrix?: unknown;
    readonly modelNormalViewMatrix?: unknown;
    readonly getAO?: unknown;
    readonly getShadow?: unknown;
    readonly getGI?: unknown;
  };
}
export interface NodeMaterialObserver extends Omit<OriginalObserver, 'containsNode'> {
  containsNode(context: NodeMaterialObserverContext | NodeBuilder): boolean;
}
export const NodeMaterialObserver = OriginalObserver as unknown as NodeConstructor<
  typeof OriginalObserver,
  NodeMaterialObserver,
  [context: NodeMaterialObserverContext | NodeBuilder]
>;

type NodeTypesMap = Record<string, new (...args: never[]) => Node>;
type NodeMaterialTypesMap = Record<string, new (...args: never[]) => NodeMaterial>;
interface NodeLoaderContract extends Loader<Node> {
  nodes: NodeTypesMap;
  textures: Record<string, Texture>;
  setNodes(value: NodeTypesMap): this;
  setTextures(value: Record<string, Texture>): this;
  parseNodes(input: unknown): Record<string, Node>;
  parse(input: unknown): Node;
  createNodeFromType(type: string): Node;
}
interface NodeMaterialLoaderContract extends MaterialLoader {
  nodes: Record<string, Node>;
  nodeMaterials: NodeMaterialTypesMap;
  setNodes(value: Record<string, Node>): this;
  setNodeMaterials(value: NodeMaterialTypesMap): this;
}
interface NodeObjectLoaderContract extends ObjectLoader {
  nodes: NodeTypesMap;
  nodeMaterials: NodeMaterialTypesMap;
  setNodes(value: NodeTypesMap): this;
  setNodeMaterials(value: NodeMaterialTypesMap): this;
  parseNodes(input: unknown, textures: Record<string, Texture>): Record<string, Node>;
}
type SerializedNode = NodeJSONIntermediateOutputData & { type: string };
function normalizeMaterialJson(input: unknown): unknown {
  const json = input as Record<string, unknown>;
  return json.type === 'MeshPhysicalNodeMaterial' && json.attenuationDistance === null
    ? { ...json, attenuationDistance: Infinity }
    : input;
}
export class NodeMaterialLoader extends (UpstreamNodeMaterialLoader as unknown as {
  new (manager?: LoadingManager): NodeMaterialLoaderContract;
}) {
  override parse(json: unknown): Material {
    return super.parse(normalizeMaterialJson(json));
  }
}
export class NodeLoader extends (UpstreamNodeLoader as unknown as {
  new (manager?: LoadingManager): NodeLoaderContract;
}) {
  private restoreIdentity(json: SerializedNode): Node {
    const node = this.createNodeFromType(json.type);
    Reflect.set(node, '_uuid', json.uuid);
    return node;
  }
  private hydrate(node: Node, json: SerializedNode, nodes: Record<string, Node>): void {
    node.deserialize({ ...json, meta: { nodes, textures: this.textures } });
  }
  override parseNodes(input: unknown): Record<string, Node> {
    const nodes: Record<string, Node> = {};
    if (input === undefined) return nodes;
    const json = input as SerializedNode[];
    for (const entry of json) nodes[entry.uuid] = this.restoreIdentity(entry);
    for (const entry of json) {
      const node = nodes[entry.uuid];
      if (node !== undefined) this.hydrate(node, entry, nodes);
    }
    return nodes;
  }
  override parse(input: unknown): Node {
    const json = input as SerializedNode;
    const node = this.restoreIdentity(json);
    this.hydrate(node, json, this.parseNodes(json.nodes));
    return node;
  }
}
export class NodeObjectLoader extends (UpstreamNodeObjectLoader as unknown as {
  new (manager?: LoadingManager): NodeObjectLoaderContract;
}) {
  override parseMaterials(
    json: unknown,
    textures: Record<string, Texture>,
  ): Record<string, Material> {
    const input = json === undefined ? undefined : (json as unknown[]).map(normalizeMaterialJson);
    return super.parseMaterials(input, textures);
  }
  override parseNodes(json: unknown, textures: Record<string, Texture>): Record<string, Node> {
    return new NodeLoader(this.manager).setNodes(this.nodes).setTextures(textures).parseNodes(json);
  }
}

type NonMethodData<T> = {
  [K in keyof T as T[K] extends (...args: never[]) => unknown ? never : K]: T[K];
};
type CopiedInstanceData<T> = T extends PhysicalMaterial
  ? Record<never, never>
  : T extends SpriteNodeMaterial
    ? Omit<NonMethodData<T>, 'sizeAttenuation'>
    : NonMethodData<T>;
type NodePropKeys<T> = Extract<keyof NonMethodData<T>, `${string}Node`>;
export type NodeMaterialInstance<T extends NodeMaterial = NodeMaterial> = Omit<
  UpstreamInstance,
  'nodeMaterial' | 'copy' | 'clone' | 'fromJSON'
> &
  Omit<CopiedInstanceData<T>, keyof UpstreamInstance | NodePropKeys<T>> &
  Readonly<Pick<NonMethodData<T>, NodePropKeys<T>>> & {
    nodeMaterial: T;
    copy<U extends NodeMaterial>(source: NodeMaterialInstance<U>): NodeMaterialInstance<U>;
    copy(source: UpstreamInstance): NodeMaterialInstance;
    clone(): NodeMaterialInstance<T>;
    fromJSON(...args: Parameters<UpstreamInstance['fromJSON']>): NodeMaterialInstance<T>;
  };
export const NodeMaterialInstance = UpstreamInstance as unknown as Omit<
  typeof UpstreamInstance,
  'prototype'
> & {
  readonly prototype: NodeMaterialInstance;
  new <T extends NodeMaterial>(material: T): NodeMaterialInstance<T>;
  new (material: NodeMaterial): NodeMaterialInstance;
};
export type Sprite<T extends Object3DEventMap = Object3DEventMap> = UpstreamSprite<T>;
export const Sprite = UpstreamSprite as typeof UpstreamSprite & {
  new <T extends Object3DEventMap = Object3DEventMap>(
    material: NodeMaterialInstance<SpriteNodeMaterial>,
  ): UpstreamSprite<T>;
};

export interface RTTNode extends Omit<OriginalRTT, 'renderTarget'> {
  renderTarget: RenderTarget;
}
export const RTTNode = OriginalRTT as unknown as NodeConstructor<typeof OriginalRTT, RTTNode>;
export interface ShadowNode extends UpstreamShadowNode {
  shadow: LightShadow | undefined;
  shadowMap: RenderTarget | null;
  depthLayer: number;
}
export interface PointShadowNode extends UpstreamPointShadowNode, ShadowNode {}
export const ShadowNode = UpstreamShadowNode as unknown as NodeConstructor<
  typeof UpstreamShadowNode,
  ShadowNode,
  [light: Light, shadow?: LightShadow | null]
>;
export const PointShadowNode = UpstreamPointShadowNode as unknown as NodeConstructor<
  typeof UpstreamPointShadowNode,
  PointShadowNode,
  [light: Light, shadow?: LightShadow | null]
>;

type ReferenceData<T, O> = Omit<
  OriginalReference<unknown, O>,
  keyof Node<unknown> | 'object' | 'setGroup'
> &
  Node<T> & { object: O | null };
export type ReferenceNode<T = unknown, O = unknown> = Omit<
  ReferenceData<T, O>,
  'setName' | 'label' | 'setGroup'
> & {
  name: string | null;
  setGroup(group: UniformGroupNode): ReferenceNode<T, O>;
  setName(name: string): ReferenceNode<T, O>;
  label(name: string): ReferenceNode<T, O>;
};
export const ReferenceNode = OriginalReference as unknown as Omit<
  typeof OriginalReference,
  'prototype'
> & {
  new <T extends string, O = object>(
    property: string,
    type: T,
    object?: O | null,
    count?: number | null,
  ): ReferenceNode<T, O>;
  readonly prototype: ReferenceNode;
};
export type ReferenceBaseNode<O = unknown, T = unknown> = ReferenceData<T, O> & {
  setGroup(group: UniformGroupNode): ReferenceBaseNode<O, T>;
};
export const ReferenceBaseNode = OriginalBase as unknown as Omit<
  typeof OriginalBase,
  'prototype'
> & {
  new <O = object, T extends string = string>(
    property: string,
    type: T,
    object?: O | null,
    count?: number | null,
  ): ReferenceBaseNode<O, T>;
  readonly prototype: ReferenceBaseNode;
};
export type UserDataNode<T = unknown> = Omit<
  ReferenceData<T, NodeUserData>,
  'setName' | 'label' | 'setGroup'
> & {
  name: string | null;
  setGroup(group: UniformGroupNode): UserDataNode<T>;
  setName(name: string): UserDataNode<T>;
  label(name: string): UserDataNode<T>;
  userData: NodeUserData | null;
};
export const UserDataNode = OriginalUserData as unknown as Omit<
  typeof OriginalUserData,
  'prototype'
> & {
  new <T extends string>(
    property: string,
    type: T,
    userData?: NodeUserData | null,
  ): UserDataNode<T>;
  readonly prototype: UserDataNode;
};

export const StorageBufferAttribute = UpstreamStorage as typeof UpstreamStorage & {
  new (
    count: number | TypedArray,
    itemSize: number,
    typeClass?: TypedArrayConstructor,
  ): UpstreamStorage;
};
export type StorageBufferAttribute = UpstreamStorage;
export const StorageInstancedBufferAttribute = UpstreamInstanced as typeof UpstreamInstanced & {
  new (
    count: number | TypedArray,
    itemSize: number,
    typeClass?: TypedArrayConstructor,
  ): UpstreamInstanced;
};
export type StorageInstancedBufferAttribute = UpstreamInstanced;
export const IndirectStorageBufferAttribute = UpstreamIndirect as typeof UpstreamIndirect & {
  new (count: number | Uint32Array, itemSize: number): UpstreamIndirect;
};
export type IndirectStorageBufferAttribute = UpstreamIndirect;
