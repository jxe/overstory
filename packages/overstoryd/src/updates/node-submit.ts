import { childEditor, validateChildren } from "./node-rows.ts";
import type { Database } from "bun:sqlite";
import type { ObjectStore } from "@ovst/object-store";
import { validatedLogEntry, LOG_ENTRY_FORMAT } from "@ovst/merge-protocol";
import { encodeBase64, executeNodeUpdate, nodeAuthoredOperation, hashObject, walkNodeObjects, encodeCanonicalCBOR, type AcceptedUpdate, type NodeUpdateRequest } from "@ovst/protocol";
import type { AcceptedUpdateStore } from "./store.ts";

function commit({ id, previous, subject, ...rest }: AcceptedUpdate) {
  return { ...rest, commitId: id, submittedBy: subject,
    previous: previous && { commitId: previous.update, root: previous.root } };
}

type Result = { changeId: string; outcome: "accepted" | "unchanged"; commit: ReturnType<typeof commit>; supply?: { bytes: Uint8Array }[] };

/** Called under the tree mailbox on a disposable converted host. Refuse
 * divergent histories until the merge worker understands node evidence. */
export async function submitNodes(db: Database, store: AcceptedUpdateStore, vault: ObjectStore,
  tree: string, request: NodeUpdateRequest, subject: string, authorized: () => boolean, omitObjects: boolean, notify: (update: AcceptedUpdate) => void) {
  const results: Result[] = [];
  let basis = request.base;
  const current = () => {
    const head = store.current(tree);
    if (!head) throw new Error("Missing converted head");
    return head;
  };
  const deliver = async (update: AcceptedUpdate, outcome: Result["outcome"], changeId: string) => {
    const result: Result = { changeId, outcome, commit: commit(update) };
    if (!omitObjects && outcome === "accepted") {
      const supply = await graphDifference(vault, update.previous?.root, update.root);
      if (supply.length) result.supply = supply;
    }
    results.push(result);
  };
  const reject = (reason: string) => ({ rejected: true as const, details: {
    kind: "server-update", completed: results.map(jsonNodeResult), failedIndex: results.length, head: commit(current()),
    conflicts: [{ path: "/", reason }],
  } });
  for (const update of request.updates) {
    if (!authorized()) return null;
    const { changeId } = update;
    const replay = db.query("SELECT ordinal, outcome FROM node_changes WHERE tree_id = ? AND change_id = ?")
      .get(tree, changeId) as { ordinal: number; outcome: Result["outcome"] } | null;
    if (replay) {
      const previous = store.get(String(replay.ordinal));
      if (!previous || previous.tree !== tree) throw new Error("Broken change reference");
      await deliver(previous, replay.outcome, changeId);
      basis = previous.id;
      continue;
    }
    const head = current();
    if (update.onlyIfHeadIs !== undefined && update.onlyIfHeadIs !== head.id) return reject("Head guard failed");
    if (head.id !== basis || head.conflicted) return reject("Requires merge");
    const objects = await walkNodeObjects(head.root, hash => vault.read(hash));
    let candidate;
    try {
      candidate = await executeNodeUpdate({ root: head.root, objects }, update, childEditor());
      await validateChildren(candidate);
    } catch {
      return reject("Invalid or unsupported operation");
    }
    const changed = candidate.root !== head.root;
    const outcome = changed ? "accepted" : "unchanged";
    const previous = store.entryOf(head.id);
    if (!previous) throw new Error("Missing head evidence");
    const { bytes } = validatedLogEntry({ format: LOG_ENTRY_FORMAT, tree, previous, root: candidate.root,
      change: changeId, at: Date.parse(update.authoredAt), trace: null, resolves: [], decisions: [] });
    const hash = hashObject(bytes);
    if (changed) {
      const additions = [...candidate.objects].filter(([h]) => !objects.has(h)).map(([hash, bytes]) => ({ hash, bytes }));
      await vault.store([...additions, { hash, bytes }]);
    }
    if (!authorized()) return null;
    const accepted = db.transaction(() => {
      if (current().id !== head.id) return null;
      const next = changed ? store.advance({
        tree, root: candidate.root, previousRoot: head.root, acceptedAt: Date.now(), subject,
        change: changeId, entry: { hash, conflicted: false }, entryChanges: { set: [], removed: [], collections: [] },
      }) : head;
      if (!next) throw new Error("Inconsistent converted head");
      db.run("INSERT INTO node_changes (tree_id, change_id, ordinal, outcome, evidence) VALUES (?, ?, ?, ?, ?)",
        [tree, changeId, Number(next.id), outcome, encodeCanonicalCBOR({ ...update, operations: update.operations.map(nodeAuthoredOperation) })]);
      return next;
    })();
    if (!accepted) return reject("Head moved");
    if (changed) notify(accepted);
    await deliver(accepted, outcome, changeId);
    basis = accepted.id;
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
  const load = (hash: string) => vault.read(hash);
  const before = from ? await walkNodeObjects(from, load) : new Map();
  const after = await walkNodeObjects(to, load);
  return [...after].filter(([hash]) => !before.has(hash)).map(([, bytes]) => ({ bytes }));
}

export async function nodeTransition(db: Database, store: AcceptedUpdateStore, vault: ObjectStore, tree: string,
  after: string, through: string, subject: string | undefined, omitObjects: boolean) {
  const start = store.get(after), end = store.get(through);
  if (start?.tree !== tree || end?.tree !== tree || Number(after) >= Number(through)) return null;
  const change = subject && subject === end.subject ? db.query(
    "SELECT change_id FROM accepted_updates WHERE ordinal = ? AND tree_id = ?"
  ).get(Number(through), tree) as { change_id: string | null } : null;
  const supply = omitObjects ? [] : await graphDifference(vault, start.root, end.root);
  return {
    commit: commit(end),
    ...(end.previous?.update === after ? {} : { from: { commitId: after, root: start.root } }),
    ...(change?.change_id ? { changeId: change.change_id } : {}),
    ...(supply.length ? { supply: supply.map(({ bytes }) => ({ bytes: encodeBase64(bytes) })) } : {}),
  };
}
