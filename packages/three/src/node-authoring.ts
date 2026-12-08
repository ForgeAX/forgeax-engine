import type Node from 'three/src/nodes/core/Node.js';
import UpstreamNodeFrame from 'three/src/nodes/core/NodeFrame.js';
import UpstreamEventNode from 'three/src/nodes/utils/EventNode.js';
import UpstreamJoinNode from 'three/src/nodes/utils/JoinNode.js';
import UpstreamMemberNode from 'three/src/nodes/utils/MemberNode.js';
import UpstreamSetNode from 'three/src/nodes/utils/SetNode.js';

// Runtime identities stay upstream; these declarations admit actual r187 authoring data.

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

// r187 has nine actual event phases. @types only admits OBJECT and MATERIAL.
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

/** Upstream static exports with the constructor and prototype of the corrected r187 instance. */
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
