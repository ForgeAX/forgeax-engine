import UpstreamMaterialReferenceNode from 'three/src/nodes/accessors/MaterialReferenceNode.js';
import UpstreamCodeNode, { type CodeNodeInclude } from 'three/src/nodes/code/CodeNode.js';
import UpstreamFunctionNode, {
  type FunctionNodeArguments,
} from 'three/src/nodes/code/FunctionNode.js';
import UpstreamAssignNode from 'three/src/nodes/core/AssignNode.js';
import UpstreamAttributeNode from 'three/src/nodes/core/AttributeNode.js';
import type Node from 'three/src/nodes/core/Node.js';
import type NodeBuilder from 'three/src/nodes/core/NodeBuilder.js';
import UpstreamInput from 'three/src/nodes/core/NodeFunctionInput.js';
import UpstreamStackTrace from 'three/src/nodes/core/StackTrace.js';
import UpstreamStructNode from 'three/src/nodes/core/StructNode.js';
import type StructTypeNode from 'three/src/nodes/core/StructTypeNode.js';
import type UniformGroupNode from 'three/src/nodes/core/UniformGroupNode.js';
import type OriginalFunction from 'three/src/nodes/parsers/GLSLNodeFunction.js';
import OriginalParser from 'three/src/nodes/parsers/GLSLNodeParser.js';
import UpstreamOverloadingNode from 'three/src/nodes/utils/FunctionOverloadingNode.js';
import type { Material } from 'three/src/Three.Core.js';
import type { NodeConstructor } from './node-authoring';

// Actual r187 data fields and optional CPU inspection parameters; no runtime wrappers.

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

/** Actual r187 fields and nullable array count omitted by the pinned declarations. */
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
/** r187 calls split() on this input; its declared Error overload does not work. */
export const StackTrace = UpstreamStackTrace as {
  new (message?: string | null): StackTrace;
};

/** Parsed inputs have the same real fields as the public CPU input descriptor. */
export interface GLSLNodeParser extends Omit<OriginalParser, 'parseFunction'> {
  parseFunction(source: string): Omit<OriginalFunction, 'inputs'> & { inputs: NodeFunctionInput[] };
}
export const GLSLNodeParser = OriginalParser as unknown as NodeConstructor<
  typeof OriginalParser,
  GLSLNodeParser,
  []
>;
