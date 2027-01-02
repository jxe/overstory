import { continuedRange, differingWindow, fragment } from "./node-text.ts";
import { NodeIntentHistory, projectedBindings } from "./node-intent.ts";
import type { MergeTool } from "../merge-tool.ts";
import { MergeRefusal, nodeMergeRules } from "@ovst/merge-protocol";
import { childEditor, validateChildren } from "./node-rows.ts";
import type { Database } from "bun:sqlite";
import type { ObjectStore } from "@ovst/object-store";
import { hiddenDrafts, continueDraft, encodeNodeEntry, nodeDecision, decisionValue, readNodeEntry } from "./node-history.ts";
import { NodeBindings, type BindingRecord, decodeCanonicalCBOR, canonicalCBORHash, encodeBase64, changedNodeObjects, executeNodeChange, nodeAuthoredOperation, hashObject, objectDelta, encodeCanonicalCBOR, type NodeGraphChanges, type AcceptedUpdate, type NodeUpdateRequest } from "@ovst/protocol";
import type { AcceptedUpdateStore } from "./store.ts";

/** A graph on its way to being a tree's head, and how it differs from the head it replaces. */
export type NodeCandidate = { root: string; load: (hash: string) => Promise<Uint8Array>; changes: NodeGraphChanges };

function commit({ id, previous, subject, ...rest }: AcceptedUpdate) {
  return { ...rest, commitId: id, submittedBy: subject,
    previous: previous && { commitId: previous.update, root: previous.root } };
}

type Result = { changeId: string; outcome: "accepted" | "unchanged"; commit: ReturnType<typeof commit>; supply?: { bytes: Uint8Array }[] };

/** Recreate just the referenced results along the accepted branch. A merge
 * has two sets of coordinates, so never guess a mapping through it. */
function retainedBindings(db: Database, tree: string, request: NodeUpdateRequest) {
  const bindings = new NodeBindings();
  const needed = new Set<string>();
  for (const update of request.updates) for (const op of update.operations) {
    const addresses = "from" in op ? [op.from, op.to] : [op.at, ...("lineage" in op ? op.lineage?.map(p => p.from) ?? [] : [])];
    for (const address of addresses) if (address.changeId) needed.add(address.changeId);
  }
  if (!needed.size || !request.base) return bindings;
  const rows = db.query("SELECT change_id, bindings, merged FROM node_changes WHERE tree_id = ? AND ordinal <= ? ORDER BY ordinal, rowid")
    .iterate(tree, Number(request.base)) as Iterable<{ change_id: string; bindings: Uint8Array | null; merged: number }>;
  let tracking = false;
  for (const row of rows) {
    if (row.merged) { bindings.reset(); tracking = false; continue; }
    if (!row.bindings || (!tracking && !needed.has(row.change_id))) continue;
    const record = decodeCanonicalCBOR(row.bindings) as BindingRecord;
    if (!needed.has(row.change_id)) record.results = [];
    bindings.replay(row.change_id, record);
    tracking = true;
  }
  return bindings;
}

/** Called under the tree mailbox on a disposable converted host. Keep the
 * authored chain distinct from the commits returned to the client. */
export async function submitNodes(db: Database, store: AcceptedUpdateStore, vault: ObjectStore, worker: MergeTool,
  tree: string, request: NodeUpdateRequest, subject: string, authorized: () => boolean, omitObjects: boolean,
  prepare: (candidate: NodeCandidate) => Promise<() => void>, notify: (update: AcceptedUpdate) => void,
  requireCurrentBasis = false) {
  const results: Result[] = [];
  const prefix = new Set<string>();
  const start = request.base === null ? null : store.get(request.base);
  if (request.base !== null && start?.tree !== tree) return null;
  const history = new NodeIntentHistory(db, tree, start);
  const bindings = retainedBindings(db, tree, request);
  let basisCommit = start?.id;
  let basis = start?.root;
  let transport = basis;
  const current = () => {
    const head = store.current(tree);
    if (!head) throw new Error("Missing converted head");
    return head;
  };
  const deliver = async (update: AcceptedUpdate, outcome: Result["outcome"], changeId: string) => {
    const result: Result = { changeId, outcome, commit: commit(update) };
    if (!omitObjects) {
      const supply = await graphDifference(vault, transport, update.root);
      if (supply.length) result.supply = supply;
    }
    results.push(result);
    prefix.add(changeId);
    transport = update.root;
  };
  const reject = (reason: string) => ({ rejected: true as const, details: {
    kind: "server-update", completed: results.map(jsonNodeResult), failedIndex: results.length, head: commit(current()),
    conflicts: [{ path: "/", reason }],
  } });
  for (const update of request.updates) {
    if (!authorized()) return null;
    const { changeId } = update;
    const replay = db.query("SELECT ordinal, outcome, authored_root, bindings FROM node_changes WHERE tree_id = ? AND change_id = ?")
      .get(tree, changeId) as { ordinal: number; authored_root: string; bindings: Uint8Array | null; outcome: Result["outcome"] } | null;
    if (replay) {
      const previous = store.get(String(replay.ordinal));
      if (!previous || previous.tree !== tree) throw new Error("Broken change reference");
      await deliver(previous, replay.outcome, changeId);
      const record = replay.bindings ? decodeCanonicalCBOR(replay.bindings) as BindingRecord : undefined;
      if (record) bindings.replay(changeId, record);
      history.append(record);
      basisCommit = previous.id;
      basis = replay.authored_root;
      continue;
    }
    const head = current();
    // Policy updates must chain through the actual commits, including a
    // replayed prefix. Equal roots alone do not establish that ordering.
    if (requireCurrentBasis && basisCommit !== head.id) return reject("Configuration changed");
    if (update.onlyIfHeadIs !== undefined && update.onlyIfHeadIs !== head.id) return reject("Head guard failed");
    if (!basis) return reject("Requires activation");
    const previous = store.entryOf(head.id);
    if (!previous) throw new Error("Missing head evidence");
    const prior = await readNodeEntry(vault, previous, tree);
    const open = new Map(prior.decisions.map(d => [d.id, d]));
    const readAlternative = async (address: import("@ovst/protocol").NodeAddress) => {
      const reviewed = store.get(address.commitId!);
      const hash = reviewed?.tree === tree && store.entryOf(reviewed.id);
      if (!hash) throw new Error("Missing alternative commit");
      const past = await readNodeEntry(vault, hash, tree);
      const decision = past.decisions.find(d => d.id === address.conflict);
      const current = prior.decisions.find(d => d.id === address.conflict);
      if (!decision || !current || canonicalCBORHash(decision) !== canonicalCBORHash(current)) {
        throw new Error("Stale alternative");
      }
      const source = decision.alternatives.find(a => a.id === address.alternative);
      if (!source || !("text" in source.value)) throw new Error("Missing text alternative");
      return source.value.text;
    };
    for (const resolution of update.resolves ?? []) {
      const decision = open.get(resolution.conflict);
      const reviewed = store.get(resolution.commitId);
      const hash = reviewed?.tree === tree && store.entryOf(reviewed.id);
      if (!decision || !hash || decision.alternatives.length !== resolution.alternatives.length ||
        decision.alternatives.some(a => !resolution.alternatives.includes(a.id))) return reject("Invalid resolution");
      const past = await readNodeEntry(vault, hash, tree);
      const match = past.decisions.find(d => d.id === decision.id);
      if (!match || canonicalCBORHash(match) !== canonicalCBORHash(decision)) return reject("Stale resolution");
      // Older Story versions address a replacement at zero even when the
      // reviewed fragment starts later. Never overwrite the page prefix.
      const { path = [], range } = decision.affected[0];
      if (decision.kind === "text" && range && range[0] > 0 && update.operations.length === 1) {
        const op = update.operations[0]!;
        if (op.kind === "replace" && op.at.range?.[0] === 0 && op.at.range[1] === range[1] - range[0] &&
            JSON.stringify(op.at.path ?? []) === JSON.stringify(path)) return reject("Incorrect resolution range");
      }
      open.delete(decision.id);
    }
    const decisions = structuredClone([...open.values()]);
    const draftRanges = { ...prior.draftRanges };
    for (const id of Object.keys(draftRanges)) if (!open.has(id)) delete draftRanges[id];
    // What the head holds was checked when it was accepted, so only what changes is read.
    // A stored object that can't be read is a fault, not something wrong with the update.
    let fault: unknown;
    const stored = (hash: string) => vault.read(hash).catch(error => { fault = error; throw error; });
    const over = (objects: ReadonlyMap<string, Uint8Array>) => async (hash: string) => objects.get(hash) ?? stored(hash);
    let candidate: NodeCandidate;
    let applyProfile: () => void;
    try {
      const { root, changes } = await executeNodeChange({ root: basis, load: stored }, { ...update, resolves: [] }, childEditor(), bindings, readAlternative);
      candidate = { root, load: over(changes.reached), changes };
      await validateChildren(changes.typed, candidate.load);
      applyProfile = await prepare(basis === head.root ? candidate
        : { ...candidate, changes: await changedNodeObjects(head.root, root, candidate.load) });
    } catch (error) {
      if (fault) throw fault;
      // The author needs the cause: a schema the host can't read, most often.
      return reject(`Invalid or unsupported operation: ${error instanceof Error ? error.message : String(error)}`);
    }
    const record = bindings.finish(changeId);
    let resultsAtRoot = encodeCanonicalCBOR(record);
    const authored = candidate;
    const drafts = hiddenDrafts(decisions, prefix);
    for (const [key, { decision, path, draft }] of drafts) {
      const scope = { path, property: "" };
      const before = await decisionValue(basis, scope, stored);
      const range = draftRanges[decision.id];
      const priorValue = range && "text" in before ? { text: fragment(before.text, range) } : before;
      if (canonicalCBORHash(priorValue) !== canonicalCBORHash(draft.value)) {
        drafts.delete(key);
        continue;
      }
      const next = await decisionValue(authored.root, scope, authored.load);
      if (!("text" in next)) return reject("Requires retained alternatives");
      if (canonicalCBORHash(next) === canonicalCBORHash(before)) continue;
      if (!range) {
        continueDraft(draft, path, update, next);
        continue;
      }
      let nextRange = continuedRange(range, path, record.edits, true);
      if (!nextRange) {
        // A suffix reaching outside the original draft needs a wider pair.
        const current = await decisionValue(head.root, scope, hash => vault.read(hash));
        if (!("text" in current)) return reject("Missing visible text");
        const window = differingWindow(current.text, next.text);
        const selected = decision.alternatives.find(a => a.id === decision.selected)!;
        decision.affected[0].range = window.visible;
        selected.value = { text: fragment(current.text, window.visible) };
        selected.revision = canonicalCBORHash([selected.value, selected.contributions, {}]);
        nextRange = window.authored;
      }
      draftRanges[decision.id] = nextRange;
      continueDraft(draft, path, update, { text: fragment(next.text, nextRange) });
    }
    // A committed reorder may have identical bytes, even identical metadata.
    const intent = basisCommit !== head.id || basis !== head.root ? history.question(prefix, record) : undefined;
    if (basis !== head.root || drafts.size || intent) {
      try {
        const merged = await worker.ask({
          nodeIntent: intent,
          nodeRoots: true, base: basis, head: head.root,
          candidate: { root: authored.root, change: changeId, at: Date.parse(update.authoredAt), trace: null, resolves: [] },
          rules: drafts.size ? { ...nodeMergeRules, config: [...drafts.values()].map(d => d.path) } : nodeMergeRules,
        }, authored.changes.added);
        if (!drafts.size && !merged.answer.nodeProperties?.length && !merged.answer.nodeFiles?.length) {
          resultsAtRoot = encodeCanonicalCBOR(projectedBindings(record, intent, merged.answer.projection));
        }
        const root = merged.answer.root;
        const load = async (hash: string) => merged.objects.get(hash) ?? authored.load(hash);
        candidate = { root, load, changes: await changedNodeObjects(head.root, root, load) };
        for (const scope of [...merged.answer.nodeProperties ?? [], ...merged.answer.nodeChildren ?? [], ...merged.answer.nodeFiles ?? []]) {
          if ("property" in scope && scope.property === "" && drafts.has(JSON.stringify(scope.path))) continue;
          const value = await decisionValue(authored.root, scope, authored.load);
          decisions.push(await nodeDecision(vault, prior, scope, update, value, draftRanges, intent));
        }
      } catch (error) {
        if (error instanceof MergeRefusal) return reject("Requires retained alternatives");
        throw error;
      }
      try {
        await validateChildren(candidate.changes.typed, candidate.load);
        applyProfile = await prepare(candidate);
      }
      catch { return reject("Concurrent schema conflict"); }
    }
    for (const decision of decisions) {
      const path = decision.affected[0].path ?? [];
      const scope = decision.kind === "file" ? { path, file: true as const }
        : decision.kind === "text" ? { path, property: "" } : decision.property ? { path, property: decision.property } : { path, child: decision.child ?? null };
      const visible = await decisionValue(candidate.root, scope, candidate.load);
      const selected = decision.alternatives.find(a => a.id === decision.selected)!;
      if (draftRanges[decision.id] && "text" in visible) {
        // New decisions already address the merged projection. Existing
        // decisions follow accepted edits, never a hidden branch's offsets.
        if (!open.has(decision.id) || drafts.has(JSON.stringify(path))) continue;
        const previous = await decisionValue(head.root, scope, hash => vault.read(hash));
        if (!("text" in previous)) return reject("Missing visible text");
        if (basisCommit !== head.id || basis !== head.root) {
          if (previous.text === visible.text) continue;
          return reject("This text has a conflict that is still waiting for a choice. Settle it first, then try again.");
        }
        const range = continuedRange(decision.affected[0].range!, path, record.edits);
        if (!range) return reject("This text has a conflict that is still waiting for a choice. Settle it first, then try again.");
        decision.affected[0].range = range;
        const text = fragment(visible.text, range);
        if (!("text" in selected.value) || text !== selected.value.text) continueDraft(selected, path, update, { text });
        continue;
      }
      if (canonicalCBORHash(visible) === canonicalCBORHash(selected.value)) continue;
      // A writer editing the current projection continues the selected text.
      // A stale basis, even with identical root bytes, cannot establish that.
      if (decision.kind !== "text" || !("text" in visible) || basisCommit !== head.id ||
        basis !== head.root || drafts.has(JSON.stringify(path))) return reject("This text has a conflict that is still waiting for a choice. Settle it first, then try again.");
      continueDraft(selected, path, update, visible);
      decision.affected[0].range = [0, new TextEncoder().encode(visible.text).length];
    }
    const reordered = record.edits.some(edit => "move" in edit && edit.move.start !== edit.move.end &&
      (edit.move.start !== edit.move.offset || JSON.stringify(edit.path) !== JSON.stringify(edit.move.to)));
    const changed = reordered || candidate.root !== head.root || canonicalCBORHash(decisions) !== canonicalCBORHash(prior.decisions);
    const outcome = changed ? "accepted" : "unchanged";
    const bytes = encodeNodeEntry({ tree, previous, root: candidate.root, authoredRoot: authored.root, update, decisions,
      ...(Object.keys(draftRanges).length ? { draftRanges } : {}) });
    const hash = hashObject(bytes);
    const additions = new Map([...authored.changes.added, ...candidate.changes.added]);
    if (changed) additions.set(hash, bytes);
    if (additions.size) await vault.store([...additions].map(([hash, bytes]) => ({ hash, bytes })));
    if (!authorized()) return null;
    const accepted = db.transaction(() => {
      if (current().id !== head.id) return null;
      const next = changed ? store.advance({
        tree, root: candidate.root, previousRoot: head.root, acceptedAt: Date.now(), subject,
        change: changeId, entry: { hash, conflicted: decisions.length > 0 }, entryChanges: { set: [], removed: [], collections: [] },
      }) : head;
      if (!next) throw new Error("Inconsistent converted head");
      if (changed) applyProfile();
      db.run("INSERT INTO node_changes (tree_id, change_id, ordinal, outcome, authored_root, bindings, merged, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [tree, changeId, Number(next.id), outcome, authored.root, resultsAtRoot, Number(basis !== head.root || !!intent), encodeCanonicalCBOR({ ...update, operations: update.operations.map(nodeAuthoredOperation) })]);
      return next;
    })();
    if (!accepted) return reject("Head moved");
    if (changed) notify(accepted);
    history.append(record);
    await deliver(accepted, outcome, changeId);
    basisCommit = accepted.id;
    basis = authored.root;
  }
  if (!authorized()) return null;
  return { rejected: false as const, results, head: commit(current()) };
}


export function jsonNodeResult(result: Result) {
  if (!result.supply) return result;
  return { ...result, supply: result.supply.map(({ bytes }) => ({ bytes: encodeBase64(bytes) })) };
}

async function graphDifference(vault: ObjectStore, from: string | undefined, to: string) {
  if (from === to) return [];
  const { added } = await changedNodeObjects(from, to, hash => vault.read(hash));
  return [...added.values()].map(bytes => ({ bytes }));
}

export async function nodeTransition(db: Database, store: AcceptedUpdateStore, vault: ObjectStore, tree: string,
  after: string, through: string, subject: string | undefined, omitObjects: boolean) {
  const start = store.get(after), end = store.get(through);
  if (start?.tree !== tree || end?.tree !== tree || Number(after) >= Number(through)) return null;
  const change = subject && subject === end.subject ? db.query(
    "SELECT change_id FROM accepted_updates WHERE ordinal = ? AND tree_id = ?"
  ).get(Number(through), tree) as { change_id: string | null } : null;
  const changes = omitObjects ? null : await changedNodeObjects(start.root, end.root, hash => vault.read(hash));
  const supply = [];
  for (const [hash, bytes] of changes?.added ?? []) {
    const base = changes!.replaced.get(hash);
    supply.push((base && delta(base, await vault.read(base), bytes)) ?? { bytes: encodeBase64(bytes) });
  }
  return {
    commit: commit(end),
    ...(end.previous?.update === after ? {} : { from: { commitId: after, root: start.root } }),
    ...(change?.change_id ? { changeId: change.change_id } : {}),
    ...(supply.length ? { supply } : {}),
  };
}

/** One object as what differs from the object it replaces, when that is smaller. An edit changes a
 * few bytes of a folder's long listing, or of a page's text and the length written before it. */
export function delta(base: string, before: Uint8Array, after: Uint8Array) {
  // Looking for the shared parts of two files this long would hold up everyone else.
  if (before.length > 1_000_000 || after.length > 1_000_000) return undefined;
  // Naming the base costs about 100 bytes, and each range about 20.
  let size = 100;
  const instructions = objectDelta(before, after).map(part => {
    size += 20;
    if ("copy" in part) return { copy: [part.copy.offset, part.copy.length] as [number, number] };
    const insert = encodeBase64(part.insert);
    size += insert.length;
    return { insert };
  });
  return size < after.length * 4 / 3 ? { base, instructions } : undefined;
}
