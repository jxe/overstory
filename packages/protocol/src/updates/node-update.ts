import { canonicalCBORHash } from "../model/cbor.ts";
import type { Hash } from "../model/identifiers.ts";

export type NodeAddress = {
  changeId?: Hash;
  operation?: number;
  commitId?: string;
  conflict?: string;
  alternative?: string;
  path?: string[];
  range?: [number, number];
  edge?: "before" | "after";
  row?: { table: string; key: string };
  field?: string;
  member?: unknown;
};
export type SuppliedObject = { bytes: Uint8Array } | {
  base: Hash;
  instructions: ({ copy: [number, number] } | { insert: Uint8Array })[];
};
export type NodeOperation = { authoredAt?: string } & (
  | { kind: "create"; at: NodeAddress; value?: unknown }
  | { kind: "replace"; at: NodeAddress; value: unknown; lineage?: { from: NodeAddress; range: [number, number] }[] }
  | { kind: "remove"; at: NodeAddress }
  | { kind: "move" | "copy"; from: NodeAddress; to: NodeAddress }
  | { kind: "reorder"; at: NodeAddress; after: unknown }
);
export interface NodeUpdate {
  authoredAt: string;
  operations: NodeOperation[];
  resolves?: { commitId: string; conflict: string; alternatives: string[] }[];
  onlyIfHeadIs?: string;
}
export type SubmittedNodeUpdate = NodeUpdate & { changeId: Hash };
export type NodeUpdateRequest = { base: string | null; updates: SubmittedNodeUpdate[] };
export type ChangeBasis = string | null | { changeId: Hash };

/** Strip transport bytes only for whole-entry values. A property map or
 * typed row may legitimately have fields named node, file and supply. */
export function nodeAuthoredOperation(operation: NodeOperation): NodeOperation {
  if (operation.kind !== "create" && operation.kind !== "replace") return operation;
  const { at, value } = operation;
  if ("row" in at || "field" in at || "range" in at || !value || typeof value !== "object" || !("supply" in value)) return operation;
  const { supply: _supply, ...entry } = value;
  return { ...operation, value: entry };
}

/** Takes the logical wire values, after JSON timestamps have been decoded. */
export function nodeChangeId(tree: string, base: ChangeBasis, update: NodeUpdate): Hash {
  return canonicalCBORHash({
    domain: "overstory-update/3", tree, base, authoredAt: update.authoredAt,
    operations: update.operations.map(nodeAuthoredOperation),
    resolves: update.resolves ?? [], onlyIfHeadIs: update.onlyIfHeadIs ?? null,
  });
}

export function prepareNodeUpdates(tree: string, base: string | null, updates: readonly NodeUpdate[]): NodeUpdateRequest {
  if (!updates.length) throw new Error("An update request cannot be empty");
  let basis: ChangeBasis = base;
  return { base, updates: updates.map(update => {
    const changeId = nodeChangeId(tree, basis, update);
    basis = { changeId };
    return { ...update, changeId };
  }) };
}

/** Check each submitted hash before consulting replay state. */
export function verifyNodeChangeIds(tree: string, request: NodeUpdateRequest): void {
  const expected = prepareNodeUpdates(tree, request.base, request.updates);
  for (const [index, update] of request.updates.entries()) {
    if (update.changeId !== expected.updates[index]!.changeId) throw new Error("Incorrect changeId at update " + index);
  }
}
