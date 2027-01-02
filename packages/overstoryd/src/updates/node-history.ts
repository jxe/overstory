import type { NodeDecision } from "@ovst/protocol";
import { sharedCollectionSchemaCache, loadChildState, plainTables } from "@ovst/collection-schema";
import { fragment, textWindow } from "./node-text.ts";
import type { NodeChildScope, NodeIntent } from "@ovst/merge-protocol";
import type { ObjectStore } from "@ovst/object-store";
import { canonicalCBORHash, logicalRowKey, type Hash, decodeCanonicalCBOR, decodeNodeDirectory, decodeNodeProperties, decodeNodeRoot,
  encodeCanonicalCBOR, hashObject, nodeAuthoredOperation, pageValueJSON, type SubmittedNodeUpdate } from "@ovst/protocol";

type Scope = { path: string[]; file: true } | { path: string[]; property: string } | NodeChildScope;
type Value = NodeDecision["alternatives"][number]["value"];
type Source = NodeDecision["alternatives"][number]["contributions"][number];
type Entry = {
  tree: string; root: string; previous: string | null; authoredRoot: string; update: SubmittedNodeUpdate;
  decisions: NodeDecision[];
  // The unselected fragment has coordinates in its own authored branch.
  draftRanges?: Record<string, [number, number]>;
};

export function encodeNodeEntry(entry: Entry) {
  const update = { ...entry.update, operations: entry.update.operations.map(nodeAuthoredOperation) };
  return encodeCanonicalCBOR({ format: "overstory-node-entry/1", ...entry, update });
}

export async function readNodeEntry(vault: ObjectStore, hash: string, tree: string): Promise<Entry> {
  const bytes = await vault.read(hash);
  const entry = decodeCanonicalCBOR(bytes, { tags: [0, 1004] }) as Entry & { format: string };
  if (hashObject(bytes) !== hash || entry.format !== "overstory-node-entry/1" || entry.tree !== tree ||
    !entry.update.changeId || !Array.isArray(entry.decisions)) throw new Error("Invalid node history");
  return entry;
}

export async function decisionValue(root: string, scope: Scope, read: (hash: string) => Promise<Uint8Array>): Promise<Value> {
  let node = decodeNodeRoot(await read(root));
  for (const [i, name] of scope.path.entries()) {
    if (!node.children || node.schema) return { absent: true };
    const entries = decodeNodeDirectory(await read(node.children));
    const entry = Object.hasOwn(entries, name) ? entries[name] : undefined;
    if ("file" in scope && i === scope.path.length - 1 && entry && "file" in entry) return { file: entry.file };
    if (!entry || "tree" in entry || "file" in entry) return { absent: true };
    node = entry;
  }
  if ("file" in scope) return { absent: true };
  if ("child" in scope) {
    if (!node.schema) return { absent: true };
    const schema = sharedCollectionSchemaCache.compileLogical(await read(node.schema));
    const state = await loadChildState(schema, node.children as Hash | undefined, read);
    const tables = plainTables(schema, state);
    if (!scope.child) return { value: tables };
    const { table, key, field } = scope.child;
    const row = tables[table]?.find(r => logicalRowKey(r) === key);
    if (!row || (field !== null && !Object.hasOwn(row.fields, field))) return { absent: true };
    return { value: field === null ? row : row.fields[field] };
  }
  if (scope.property === "") {
    const body = node.properties ? decodeNodeProperties(await read(node.properties), node.id).body : new Uint8Array();
    return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body) };
  }
  if (!node.properties) return { absent: true };
  const pair = decodeNodeProperties(await read(node.properties), node.id).properties.find(([name]) => name === scope.property);
  return pair ? { value: pageValueJSON(pair[1]) } : { absent: true };
}

function source(update: SubmittedNodeUpdate, scope: Scope): Source {
  const index = update.operations.findLastIndex(op => {
    const matches = (path?: string[]) => JSON.stringify(path ?? []) === JSON.stringify(scope.path);
    if ("file" in scope) return "at" in op ? matches(op.at.path) :
      matches(op.to.path) || (op.kind === "move" && matches(op.from.path));
    if (!("at" in op)) return "property" in scope && scope.property === "" &&
      (matches(op.to.path) || (op.kind === "move" && matches(op.from.path)));
    if (!matches(op.at.path)) return false;
    if ("property" in scope && scope.property === "" && op.at.range) return true;
    if ("property" in scope) return !op.at.row && op.at.field === scope.property;
    const { row, field } = op.at;
    return !!row && (!scope.child || (scope.child.table === row.table && scope.child.key === row.key &&
      (field === undefined || field === scope.child.field)));
  });
  return { changeId: update.changeId, operation: index < 0 ? null : index };
}

export async function nodeDecision(vault: ObjectStore, current: Entry, scope: Scope, update: SubmittedNodeUpdate,
  proposed: Value, draftRanges: Record<string, [number, number]>, intent?: NodeIntent): Promise<NodeDecision> {
  const read = (hash: string) => vault.read(hash);
  let visible = await decisionValue(current.root, scope, read);
  const digest = canonicalCBORHash(visible);
  if (digest === canonicalCBORHash(proposed)) throw new Error("False decision");
  let origin = current;
  while (origin.previous) {
    const previous = await readNodeEntry(vault, origin.previous, current.tree);
    if (canonicalCBORHash(await decisionValue(previous.root, scope, read)) !== digest) break;
    origin = previous;
  }
  const id = canonicalCBORHash([current.tree, scope, current.update.changeId, update.changeId]);
  function alternative(value: Value, from: SubmittedNodeUpdate, index: number) {
    const contributions = [source(from, scope)];
    const placement = "file" in value ? { placement: { path: scope.path } } : {};
    return { id: canonicalCBORHash([id, index]), revision: canonicalCBORHash([value, contributions, placement]),
      value, contributions, ...placement };
  }
  const affected: NodeDecision["affected"][0] = scope.path.length ? { path: scope.path } : {};
  if ("text" in visible && "text" in proposed) {
    const window = textWindow(visible.text, proposed.text, scope.path, intent);
    affected.range = window.visible;
    draftRanges[id] = window.authored;
    visible = { text: fragment(visible.text, window.visible) };
    proposed = { text: fragment(proposed.text, window.authored) };
  }
  const selected = alternative(visible, origin.update, 0);
  const target = "file" in scope ? { kind: "file" as const }
    : "property" in scope && scope.property === "" ? { kind: "text" as const }
    : "property" in scope ? { kind: "property" as const, property: scope.property }
    : scope.child ? { kind: "field" as const, child: scope.child } : { kind: "typed-node" as const };
  return { id, ...target, affected: [affected],
    selected: selected.id, alternatives: [selected, alternative(proposed, update, 1)], dependencies: [] };
}

// A batch advances through authored roots, even after a conflict. Only the
// latest contributor can establish lineage. Replaying an older prefix must
// never overwrite an alternative that another branch has since extended.
export function hiddenDrafts(decisions: NodeDecision[], prefix: ReadonlySet<string>) {
  const drafts = new Map<string, { decision: NodeDecision; path: string[]; draft: NodeDecision["alternatives"][number] }>();
  for (const decision of decisions) {
    if (decision.kind !== "text") continue;
    for (const alternative of decision.alternatives) {
      const last = alternative.contributions.at(-1);
      if (alternative.id !== decision.selected && last && prefix.has(last.changeId)) {
        const path = decision.affected[0].path ?? [];
        drafts.set(JSON.stringify(path), { decision, path, draft: alternative });
      }
    }
  }
  return drafts;
}

export function continueDraft(draft: NodeDecision["alternatives"][number], path: string[],
  update: SubmittedNodeUpdate, value: Value) {
  draft.value = value;
  draft.contributions.push(source(update, { path, property: "" }));
  draft.revision = canonicalCBORHash([value, draft.contributions, {}]);
}
