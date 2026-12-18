import { parseCanonicalStableKey } from "../model/node-key.ts";
import { decodeWireBytes } from "./json.ts";
import type { Hash } from "../model/identifiers.ts";
import type { NodeAddress, NodeOperation, NodeUpdateRequest, SubmittedNodeUpdate, SuppliedObject } from "./node-update.ts";
import { verifyNodeChangeIds } from "./node-update.ts";
import { pageValueFromJSON } from "../pages.ts";

type Fields = Record<string, unknown>;
function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function string(value: unknown): value is string { return typeof value === "string" && !!value; }
function hash(value: unknown): value is Hash { return string(value) && /^sha256:[a-f0-9]{64}$/.test(value); }
function fields(value: unknown, allowed: string[]): asserts value is Fields {
  requireThat(value && typeof value === "object" && !Array.isArray(value) &&
    !(value instanceof Uint8Array) && Object.keys(value).every(k => allowed.includes(k)), "Invalid or unexpected members");
}
function natural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function time(value: unknown): number {
  requireThat(string(value) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value, "Invalid authoredAt");
  return Date.parse(value);
}
function range(value: unknown): asserts value is [number, number] {
  requireThat(Array.isArray(value) && value.length === 2 && natural(value[0]) && natural(value[1]) &&
    value[0] <= value[1], "Invalid text range");
}

export function validateNodeAddress(value: unknown, index: number): asserts value is NodeAddress {
  fields(value, ["operation", "changeId", "commitId", "conflict", "alternative", "path", "range", "edge", "row", "field", "member"]);
  if ("operation" in value || "changeId" in value) {
    requireThat(natural(value.operation) && value.operation < 1024 &&
      ("changeId" in value ? hash(value.changeId) : value.operation < index), "Invalid operation reference");
  }
  if ("commitId" in value || "conflict" in value || "alternative" in value) {
    requireThat(!("operation" in value) && string(value.commitId) && string(value.conflict) &&
      string(value.alternative), "Invalid alternative reference");
  }
  if ("path" in value) {
    requireThat(Array.isArray(value.path) && value.path.length > 0 && value.path.length <= 256 &&
      value.path.every(n => string(n) && n === n.normalize("NFC") && n !== "." && n !== ".." && !/[\\/\0]/.test(n)) &&
      new TextEncoder().encode(value.path.join("/")).length <= 4096, "Invalid address path");
  }
  if ("range" in value) range(value.range);
  if ("edge" in value) requireThat(value.edge === "before" || value.edge === "after", "Invalid edge");
  if ("range" in value || "edge" in value) {
    requireThat(!("row" in value || "field" in value || "member" in value), "Incompatible text selectors");
  }
  if ("row" in value) {
    fields(value.row, ["table", "key"]);
    requireThat(string(value.row.table) && string(value.row.key) && parseCanonicalStableKey(value.row.key), "Invalid row selector");
  }
  if ("field" in value) requireThat(typeof value.field === "string" && (value.row || value.field !== "id"), "Invalid field");
  if ("member" in value) requireThat(string(value.field), "Membership requires a field");
}

export function decodeSupply(raw: unknown, encoding: "json" | "cbor"): SuppliedObject[] {
  requireThat(Array.isArray(raw), "Expected supply array");
  return raw.map(item => {
    fields(item, ["bytes", "base", "instructions"]);
    if ("bytes" in item) {
      fields(item, ["bytes"]);
      return { bytes: decodeWireBytes(item.bytes, encoding) };
    }
    requireThat(hash(item.base) && Array.isArray(item.instructions) && item.instructions.length, "Invalid delta");
    return { base: item.base, instructions: item.instructions.map(instruction => {
      fields(instruction, ["copy", "insert"]);
      if ("copy" in instruction) {
        const pair = instruction.copy;
        requireThat(!("insert" in instruction) && Array.isArray(pair) && pair.length === 2 &&
          natural(pair[0]) && natural(pair[1]) && pair[1] > 0, "Invalid copy");
        return { copy: [pair[0], pair[1]] as [number, number] };
      }
      const insert = decodeWireBytes(instruction.insert, encoding);
      requireThat(insert.length, "Empty insert");
      return { insert };
    }) };
  });
}

function operation(raw: unknown, i: number, at: number, encoding: "json" | "cbor"): NodeOperation {
  fields(raw, ["kind", "at", "to", "from", "value", "authoredAt", "lineage", "after"]);
  const op = { ...raw };
  if (op.kind === "move" || op.kind === "copy") {
    fields(op, ["kind", "from", "to"]);
    validateNodeAddress(op.from, i);
    validateNodeAddress(op.to, i);
    requireThat(!op.from.edge && !op.from.row && !op.to.row && !("field" in op.from || "field" in op.to), "Invalid transfer");
    if (!op.to.edge) requireThat(op.to.path && !op.to.range && !op.from.range, "Expected directory slot");
    return op as NodeOperation;
  }
  validateNodeAddress(op.at, i);
  const target = { ...op.at };
  op.at = target;
  if (encoding === "json" && !target.row && "member" in target) {
    target.member = pageValueFromJSON(target.member);
    if ("after" in op) op.after = pageValueFromJSON(op.after);
  }
  requireThat(!target.edge, "Unexpected edge");
  if ("authoredAt" in op) {
    requireThat(("field" in target || (target.row && op.kind !== "remove")) && time(op.authoredAt) <= at, "Invalid operation time");
  }
  if (op.kind === "reorder") {
    fields(op, ["kind", "at", "after", "authoredAt"]);
    requireThat("member" in target && "after" in op, "Expected membership and anchor");
  } else if (op.kind === "remove") {
    fields(op, ["kind", "at", "authoredAt"]);
    requireThat(!target.range && Object.keys(target).length, "Cannot remove a range or the root");
  } else {
    requireThat(op.kind === "create" || op.kind === "replace", "Unknown operation");
    fields(op, ["kind", "at", "value", "lineage", "authoredAt"]);
    requireThat(("member" in target) ? (op.kind === "create") !== ("value" in op) : "value" in op, "Wrong value presence");
    if ("lineage" in op) {
      requireThat(target.range && Array.isArray(op.lineage) && op.lineage.length <= 1024, "Invalid lineage");
      let end = 0;
      for (const part of op.lineage) {
        fields(part, ["from", "range"]);
        validateNodeAddress(part.from, i);
        range(part.range);
        requireThat(!part.from.edge && !part.from.row && !("field" in part.from) && end <= part.range[0], "Invalid lineage source");
        end = part.range[1];
      }
    }
    if (target.range) {
      requireThat(op.kind === "replace" && typeof op.value === "string" && new TextEncoder().encode(op.value).length <= 1048576, "Invalid text replacement");
    } else if ("field" in target || target.row) {
      if (encoding === "json" && !target.row && "value" in op) op.value = pageValueFromJSON(op.value);
    } else {
      const entry = op.value;
      fields(entry, ["node", "file", "supply"]);
      requireThat("node" in entry ? hash(entry.node) && !("file" in entry) : hash(entry.file) && Object.keys(target).length, "Expected entry value");
      if ("supply" in entry) op.value = { ...entry, supply: decodeSupply(entry.supply, encoding) };
    }
  }
  return op as NodeOperation;
}

export function decodeNodeUpdateRequest(tree: string, raw: unknown, encoding: "json" | "cbor"): NodeUpdateRequest {
  fields(raw, ["base", "updates"]);
  requireThat((raw.base === null || string(raw.base)) && Array.isArray(raw.updates) && raw.updates.length, "Invalid request");
  let previous = -Infinity;
  const updates = raw.updates.map((value): SubmittedNodeUpdate => {
    fields(value, ["authoredAt", "onlyIfHeadIs", "operations", "resolves", "changeId"]);
    const at = time(value.authoredAt);
    requireThat(at >= previous && hash(value.changeId), "Invalid update time or ID");
    previous = at;
    requireThat(!("onlyIfHeadIs" in value) || string(value.onlyIfHeadIs), "Invalid head guard");
    const resolves = "resolves" in value ? value.resolves : [];
    requireThat(Array.isArray(resolves), "Invalid resolutions");
    for (const declaration of resolves) {
      fields(declaration, ["commitId", "conflict", "alternatives"]);
      requireThat(string(declaration.commitId) && string(declaration.conflict) && Array.isArray(declaration.alternatives) &&
        declaration.alternatives.length && declaration.alternatives.every(string) &&
        new Set(declaration.alternatives).size === declaration.alternatives.length, "Invalid resolution");
    }
    requireThat(Array.isArray(value.operations) && value.operations.length <= 1024 && (value.operations.length || resolves.length), "Invalid operation count");
    const operations = value.operations.map((op, i) => operation(op, i, at, encoding));
    return { ...value, operations } as SubmittedNodeUpdate;
  });
  const request = { base: raw.base, updates };
  verifyNodeChangeIds(tree, request);
  return request;
}

export interface NodeCommit {
  commitId: string;
  tree: string;
  root: Hash;
  previous: { commitId: string; root: Hash } | null;
  acceptedAt: number;
  submittedBy: string | null;
  conflicted: boolean;
}

function decodeCommit(raw: unknown, tree: string): NodeCommit {
  fields(raw, ["commitId", "tree", "root", "previous", "acceptedAt", "submittedBy", "conflicted"]);
  requireThat(raw.tree === tree && string(raw.commitId) && hash(raw.root) && natural(raw.acceptedAt) &&
    (raw.submittedBy === null || string(raw.submittedBy)) && typeof raw.conflicted === "boolean", "Invalid commit");
  if (raw.previous !== null) {
    fields(raw.previous, ["commitId", "root"]);
    requireThat(string(raw.previous.commitId) && raw.previous.commitId !== raw.commitId && hash(raw.previous.root), "Invalid predecessor");
  }
  return raw as unknown as NodeCommit;
}

export function decodeNodeResponse(tree: string, request: NodeUpdateRequest, raw: unknown, encoding: "json" | "cbor") {
  fields(raw, ["head", "results"]);
  requireThat(Array.isArray(raw.results) && raw.results.length === request.updates.length, "Wrong result count");
  const head = decodeCommit(raw.head, tree);
  const results = raw.results.map((value, i) => {
    fields(value, ["changeId", "commit", "outcome", "supply"]);
    const changeId = request.updates[i]!.changeId;
    requireThat(value.changeId === changeId, "Unexpected result changeId");
    const outcome = value.outcome;
    requireThat(outcome === "accepted" || outcome === "unchanged", "Unexpected outcome");
    return { changeId, outcome: outcome as "accepted" | "unchanged", commit: decodeCommit(value.commit, tree),
      supply: "supply" in value ? decodeSupply(value.supply, encoding) : [] };
  });
  return { head, results };
}

export function decodeNodeEvent(tree: string, cursor: string, raw: unknown) {
  fields(raw, ["commit", "from", "changeId", "supply", "access", "canonical"]);
  const commit = decodeCommit(raw.commit, tree);
  requireThat(commit.commitId === cursor && (raw.access === "read" || raw.access === "write"), "Invalid watch cursor or access");
  if ("changeId" in raw) requireThat(hash(raw.changeId), "Invalid watch change ID");
  let from;
  if ("from" in raw) {
    fields(raw.from, ["commitId", "root"]);
    requireThat(string(raw.from.commitId) && raw.from.commitId !== cursor && hash(raw.from.root), "Invalid watch basis");
    from = { commitId: raw.from.commitId, root: raw.from.root };
  }
  const canonical = raw.canonical;
  if (canonical !== null) {
    fields(canonical, ["origin", "path", "parentTree", "url"]);
    requireThat(string(canonical.origin) && /^https?:/.test(canonical.origin) &&
      new URL(canonical.origin).origin === canonical.origin && string(canonical.path) && canonical.path.startsWith("/") &&
      (canonical.parentTree === null || string(canonical.parentTree)) &&
      (!("url" in canonical) || string(canonical.url)), "Invalid canonical location");
  }
  return { commit, from, changeId: raw.changeId as Hash | undefined, canonical: canonical as
    { origin: string; path: string; parentTree: string | null; url?: string } | null, access: raw.access as "read" | "write",
    supply: "supply" in raw ? decodeSupply(raw.supply, "json") : [] };
}

export type NodeDecision = {
  id: string;
  kind: "file" | "text" | "property" | "field" | "typed-node";
  affected: [{ path?: string[]; range?: [number, number] }];
  property?: string;
  child?: { table: string; key: string; field: string | null };
  selected: string;
  alternatives: {
    id: string;
    revision: string;
    value: { file: string } | { text: string } | { absent: true } | { value: unknown };
    placement?: { path: string[] };
    contributions: { changeId: string; operation: number | null }[];
  }[];
  dependencies: string[];
};

export type NodeDecisionPage = {
  tree: string; commitId: string; root: string; conflicted: boolean; decisions: NodeDecision[]; next: string | null;
};

export function decodeNodeDecisionPage(raw: unknown, tree: string, commitId: string, root: string): NodeDecisionPage {
  fields(raw, ["tree", "commitId", "root", "conflicted", "decisions", "next"]);
  requireThat(raw.tree === tree && raw.commitId === commitId && raw.root === root && hash(root) &&
    typeof raw.conflicted === "boolean" && Array.isArray(raw.decisions) &&
    (raw.next === null || (string(raw.next) && raw.decisions.length)) &&
    (raw.conflicted || (!raw.decisions.length && raw.next === null)), "Invalid decision page");
  const seen = new Set<string>();
  for (const d of raw.decisions) {
    fields(d, ["id", "kind", "affected", "property", "child", "selected", "alternatives", "dependencies"]);
    requireThat(hash(d.id) && !seen.has(d.id) && string(d.kind) &&
      ["file", "text", "property", "field", "typed-node"].includes(d.kind), "Invalid decision");
    seen.add(d.id);
    requireThat(Array.isArray(d.affected) && d.affected.length === 1, "Expected affected address");
    fields(d.affected[0], ["path", "range"]);
    validateNodeAddress(d.affected[0], 0);
    requireThat(("property" in d) === (d.kind === "property") && ("child" in d) === (d.kind === "field"),
      "Wrong decision selector");
    if ("property" in d) requireThat(string(d.property) && d.property !== "id", "Invalid property");
    if ("child" in d) {
      fields(d.child, ["table", "key", "field"]);
      requireThat(string(d.child.table) && string(d.child.key) && parseCanonicalStableKey(d.child.key) &&
        (d.child.field === null || string(d.child.field)), "Invalid child");
    }
    requireThat(Array.isArray(d.dependencies) && d.dependencies.every(hash) && !d.dependencies.includes(d.id) &&
      new Set(d.dependencies).size === d.dependencies.length, "Invalid dependencies");
    requireThat(Array.isArray(d.alternatives) && d.alternatives.length >= 2, "Expected alternatives");
    const ids = new Set<string>();
    for (const a of d.alternatives) {
      fields(a, ["id", "revision", "value", "placement", "contributions"]);
      requireThat(hash(a.id) && hash(a.revision) && !ids.has(a.id), "Invalid alternative");
      ids.add(a.id);
      fields(a.value, ["file", "text", "absent", "value"]);
      requireThat(Object.keys(a.value).length === 1 && (a.value.absent === true ||
        (d.kind === "file" ? hash(a.value.file) : d.kind === "text" ? typeof a.value.text === "string" : "value" in a.value)),
        "Invalid alternative value");
      if ("placement" in a) {
        fields(a.placement, ["path"]);
        requireThat("file" in a.value && "path" in a.placement, "Invalid alternative placement");
        validateNodeAddress(a.placement, 0);
      }
      requireThat(Array.isArray(a.contributions), "Expected contributions");
      const sources = new Set<string>();
      for (const c of a.contributions) {
        fields(c, ["changeId", "operation"]);
        requireThat(hash(c.changeId) && (c.operation === null || (natural(c.operation) && c.operation < 1024)),
          "Invalid contribution");
        const key = c.changeId + ":" + c.operation;
        requireThat(!sources.has(key), "Duplicate contribution");
        sources.add(key);
      }
    }
    requireThat(hash(d.selected) && ids.has(d.selected), "Missing selected alternative");
  }
  return raw as NodeDecisionPage;
}
