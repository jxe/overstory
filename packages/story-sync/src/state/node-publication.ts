import { installNodeChanges } from "./node-install.ts";
import { realpath, readdir } from "node:fs/promises";
import { dirname, join, relative, isAbsolute } from "node:path";
import { Database } from "bun:sqlite";
import { UpdateCoordinator, prepareNodeScan, verifyAttempt, encodeNodeAttempt, nodeAttemptRequest } from "@ovst/working-tree";
import { ChangeLog, FileControlStore } from "@ovst/working-tree/node";
import { scanNodePlacement } from "@ovst/fs";
import { walkNodeObjects, decodeTreeSnapshotJSON, decodeCanonicalCBOR, decodeNodeResponse, decodeNodeUpdateRequest, encodeCanonicalCBOR,
  type ProtocolNode, type NodeState, encodeNodeDirectory, decodeNodeDirectory, decodeNodeRoot, encodeNodeRoot, hashObject, prepareNodeUpdates, resolveNodeSupply, type NodeCommit, type ProtocolClient, type TreeSnapshot } from "@ovst/protocol";
import type { SharedTreePlacement, RemoteTreeDescriptor, Hash } from "@ovst/protocol";
import type { CollectionProjections } from "./providers/collection-projection.ts";

export type PlacementReset = { behind?: { commitId: string; root: string; snapshot: TreeSnapshot }; previousRoot: string; previousCommit: string; root: string; commitId: string };
/** The host refused the folder's changes: that folder's own trouble, which says nothing about the others. */
export class RefusedScanError extends Error {
  override readonly name = "RefusedScanError";
  constructor(detail: string, readonly repeated = false) { super(detail); }
}

type Base = Pick<NodeCommit, "commitId" | "tree" | "root"> & { objects: TreeSnapshot["objects"] };
type Initial = { tree: string; commitId: null; root: ""; objects: TreeSnapshot["objects"] };
type Transport = Pick<ProtocolClient, "origin" | "submitNodeUpdates">;
type Frozen = { directory: string; origin: string; tree: string; root: string; request: Uint8Array; digest: string; response: Uint8Array | null };

/** A child can already be populated when its parent first starts. Only
 * descend through actual directories leading to a declared placement. */
async function initialFolder(directory: string, nested: ReadonlyMap<string, string>, prefix = ""): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix + "/" + entry.name;
    if (entry.isDirectory()) {
      if (nested.has(path)) continue;
      if ([...nested.keys()].some(child => child.startsWith(path + "/"))) {
        await initialFolder(join(directory, entry.name), nested, path);
        continue;
      }
    }
    throw new Error("Initial placement requires an empty directory or a verified staging commit");
  }
}

function checkNested(snapshot: TreeSnapshot, nested: ReadonlyMap<string, string>) {
  for (const [path, tree] of nested) {
    let node = decodeNodeRoot(snapshot.objects.get(snapshot.root)!);
    const parts = path.slice(1).split("/");
    let matched = false;
    for (const [index, name] of parts.entries()) {
      if (!node.children || node.schema) break;
      const entries = decodeNodeDirectory(snapshot.objects.get(node.children)!);
      const child = Object.hasOwn(entries, name) ? entries[name] : undefined;
      if (!child || "file" in child) break;
      if ("tree" in child) {
        matched = index === parts.length - 1 && child.tree === tree;
        break;
      }
      node = child;
    }
    if (!matched) throw new Error("Nested placement differs from mounted tree at " + path);
  }
}

/** A folder that holds nothing at all is far likelier to be new, unmounted or moved away than
 * a deletion of everything in its tree, and publishing that can't be told from a real one. */
function refuseEmptied(basis: NodeState, scan: NodeState) {
  const blank = (state: NodeState) => {
    const { children, properties, schema } = decodeNodeRoot(state.objects.get(state.root)!);
    return !children && !properties && !schema;
  };
  if (blank(scan) && !blank(basis)) {
    throw new Error("The folder is empty but its tree isn't, so nothing was sent. Put the files back, or remove the placement and place the tree again");
  }
}

/** Carry independent leaf edits over the reset. A missing entry might
 * mean an incomplete checkout, so never infer a deletion at this boundary.
 * The second scan must reproduce this exact graph before metadata advances. */
function recoveredRoot(old: TreeSnapshot, local: Awaited<ReturnType<typeof scanNodePlacement>>, target: TreeSnapshot) {
  const stop = () => { throw new Error("Local changes require recovery before history reset"); };
  if (local.issues.length) return stop();
  if (old.root === local.root) return target.root;
  const root = (graph: NodeState) => decodeNodeRoot(graph.objects.get(graph.root)!);
  const children = (graph: NodeState, node?: ProtocolNode) => new Map(Object.entries(node?.children
    ? decodeNodeDirectory(graph.objects.get(node.children)!) : {}));
  const same = (a: unknown, b: unknown) => Buffer.from(encodeCanonicalCBOR(a ?? null)).equals(encodeCanonicalCBOR(b ?? null));
  function overlay(before: ProtocolNode | undefined, current: ProtocolNode, after: ProtocolNode | undefined): ProtocolNode {
    if (before?.schema || current.schema || after?.schema || !!before !== !!after || before?.id !== after?.id) return stop();
    const { children: _old, ...original } = before ?? {};
    const { children: _local, ...edited } = current;
    const { children: _remote, ...remote } = after ?? {};
    const changed = !same(original, edited);
    if (changed && before && (!same(original, remote) || before.id !== current.id || !current.properties)) return stop();
    const next: ProtocolNode = changed ? edited : after ? { ...after } : edited;
    const prior = children(old, before), disk = children(local, current), merged = children(target, after);
    for (const name of prior.keys()) if (!disk.has(name)) return stop();
    for (const [name, entry] of disk) {
      const previous = prior.get(name), incoming = merged.get(name);
      if (same(previous, entry)) continue;
      if (name.startsWith(".") || "tree" in entry) return stop();
      if ("file" in entry) {
        if (!same(previous, incoming) || (previous && !("file" in previous))) return stop();
        merged.set(name, entry);
      } else {
        if ((previous && !("meta" in previous && !("file" in previous))) ||
            (incoming && !("meta" in incoming && !("file" in incoming)))) return stop();
        merged.set(name, overlay(previous, entry, incoming));
      }
    }
    if (merged.size) next.children = hashObject(encodeNodeDirectory(Object.fromEntries(merged)));
    else delete next.children;
    return next;
  }
  return hashObject(encodeNodeRoot(overlay(root(old), root(local), root(target))));
}

/** One database per converted placement, outside the folder. Keep the
 * request through acceptance, until the caller durably installs its commit.
 * An outstanding request always wins over a newer disk scan. */
export class NodePublication {
  private db: Database;
  constructor(private readonly path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS accepted_objects (
        hash TEXT PRIMARY KEY, bytes BLOB NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS runner_scan (
        id INTEGER PRIMARY KEY CHECK (id = 1), tree TEXT NOT NULL, origin TEXT NOT NULL, directory TEXT NOT NULL,
        change_id TEXT NOT NULL, next_commit TEXT, next_root TEXT, conflicted INTEGER
      );
      CREATE TABLE IF NOT EXISTS reset_scan (
        id INTEGER PRIMARY KEY CHECK (id = 1), at_ms INTEGER NOT NULL, expected TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_install (
        id INTEGER PRIMARY KEY CHECK (id = 1), tree TEXT NOT NULL, origin TEXT NOT NULL, directory TEXT NOT NULL,
        old_commit TEXT NOT NULL, next_commit TEXT NOT NULL, next_root TEXT NOT NULL, conflicted INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_node (
        id INTEGER PRIMARY KEY CHECK (id = 1), directory TEXT NOT NULL, origin TEXT NOT NULL, tree TEXT NOT NULL,
        root TEXT NOT NULL, request BLOB NOT NULL, digest TEXT NOT NULL, response BLOB
      )`);
  }
  close() { this.db.close(); }
  /** Keep only the last installed graph. Never reconstruct accepted bytes
   * from a folder that may have changed while the daemon was stopped. */
  private cachedRoot?: string;
  private stageAccepted(snapshot: TreeSnapshot) {
    if (snapshot.root === this.cachedRoot) return false;
    this.cachedRoot = undefined;
    const write = this.db.query("INSERT OR REPLACE INTO accepted_objects VALUES (?, ?)");
    this.db.transaction(() => {
      this.db.run("CREATE TEMP TABLE IF NOT EXISTS reachable (hash TEXT PRIMARY KEY) WITHOUT ROWID");
      this.db.run("DELETE FROM reachable");
      const mark = this.db.query("INSERT INTO reachable VALUES (?)");
      const existing = this.db.query("SELECT 1 FROM accepted_objects WHERE hash = ?");
      for (const [hash, bytes] of snapshot.objects) {
        mark.run(hash);
        if (!existing.get(hash)) write.run(hash, bytes);
      }
    })();
    return true;
  }

  private pruneAccepted(snapshot: TreeSnapshot) {
    this.db.run("DELETE FROM accepted_objects WHERE hash NOT IN (SELECT hash FROM reachable)");
    this.cachedRoot = snapshot.root;
  }

  // A crash on either side of the metadata write must leave the graph
  // named by that metadata readable, even if the host goes offline.
  private async saveAccepted(snapshot: TreeSnapshot, next: SharedTreePlacement, save: (next: SharedTreePlacement) => Promise<void>) {
    if (next.ref !== snapshot.root) throw new Error("Accepted graph differs from placement");
    const staged = this.stageAccepted(snapshot);
    await save(next);
    if (staged) this.pruneAccepted(snapshot);
  }

  acceptedBytes(hash: string): Uint8Array | undefined {
    const row = this.db.query("SELECT bytes FROM accepted_objects WHERE hash = ?").get(hash) as { bytes: Uint8Array } | null;
    if (!row) return;
    if (hashObject(row.bytes) === hash) return row.bytes;
    this.cachedRoot = undefined;
    this.db.run("DELETE FROM accepted_objects WHERE hash = ?", [hash]);
    return;
  }

  // The placement names the accepted root even across restarts. Only use
  // its local graph if every referenced object verifies, including children.
  private async acceptedBasis(client: ProtocolClient, tree: string, root: string): Promise<TreeSnapshot> {
    const missing = new Error("Incomplete accepted graph");
    try {
      const objects = await walkNodeObjects(root, async hash => {
        const bytes = this.acceptedBytes(hash);
        if (!bytes) throw missing;
        return bytes;
      });
      return { root, objects };
    } catch (error) {
      if (error !== missing) throw error;
      this.cachedRoot = undefined;
      return client.snapshot(tree, root);
    }
  }

  /** The change the host refused while this journal was open, and its head then. */
  private refused?: { change: string; head: string | null };
  private previewed?: { root: string; update: string; directory: string; at: number; candidate: string };

  private async scanForPublication(directory: string, basis: TreeSnapshot, update: string, projections: CollectionProjections) {
    const prior = this.previewed;
    const scan = (at: number) => scanNodePlacement(directory, at, projections.readNode.bind(projections), basis);
    if (prior && prior.root === basis.root && prior.update === update && prior.directory === directory) {
      const current = await scan(prior.at);
      if (current.root === prior.candidate && !current.issues.length) return { at: prior.at, scan: current };
      this.previewed = undefined;
    }
    const at = Date.now();
    const fresh = await scan(at);
    refuseEmptied(basis, fresh);
    return { at, scan: fresh };
  }

  /** Preview uses the same scan and encoding as admission. The timestamp
   * matters because a new entry's times participate in the root hash. */
  async preview(placement: SharedTreePlacement, directory: string, graph: TreeSnapshot,
    nested: ReadonlyMap<string, string>, projections: CollectionProjections) {
    const { tree, ref, update } = placement;
    if (!ref || !update || graph.root !== ref) throw new Error("Pending scan needs an installed basis");
    directory = await realpath(directory);
    const home = this.path + ".runner";
    const control = await new FileControlStore(home).load();
    verifyAttempt(control);
    if (control.attempt) {
      const attempt = control.attempt;
      if (attempt.tree !== tree || attempt.base.root !== ref || attempt.base.update !== update) {
        throw new Error("Pending request differs from placement");
      }
      return nodeAttemptRequest(attempt);
    }
    if (this.db.query("SELECT 1 FROM pending_install").get()) throw new Error("Placement installation in progress");
    const frozen = this.pending();
    if (frozen) {
      if (frozen.tree !== tree || frozen.directory !== directory || frozen.root !== ref ||
          hashObject(frozen.request) !== frozen.digest) throw new Error("Pending publication does not match placement");
      return decodeNodeUpdateRequest(tree, decodeCanonicalCBOR(frozen.request), "cbor");
    }
    const pending = (await new ChangeLog(tree, home).retained()).filter(record => !control.settled.includes(record.change));
    const base = { update, root: ref };
    if (pending.length) {
      const [record] = pending;
      if (pending.length !== 1 || !record?.nodeSnapshot || record.basis.kind !== "accepted" ||
          record.basis.root !== ref || record.basis.update !== update) throw new Error("Pending scan differs from placement");
      return nodeAttemptRequest(encodeNodeAttempt(tree, base, [record.update]));
    }
    if (placement.readOnly || placement.access !== "write") return null;
    const { at, scan } = await this.scanForPublication(directory, graph, update, projections);
    if (scan.issues.length) throw new Error("Conflicting placement representations: " + scan.issues[0]!.kind);
    if (scan.root === ref) return null;
    checkNested(scan, nested);
    this.previewed = { root: ref, update, directory, at, candidate: scan.root };
    const record = prepareNodeScan(tree, { kind: "accepted", ...base }, graph, scan, new Date(at).toISOString());
    return nodeAttemptRequest(encodeNodeAttempt(tree, base, [record.update]));
  }

  private pending() {
    return this.db.query("SELECT * FROM pending_node WHERE id = 1").get() as Frozen | null;
  }

  /** The metadata write and the journal live in different stores. Complete
   * an interrupted install before treating any bytes on disk as new work. */
  async synchronize(client: ProtocolClient, placement: SharedTreePlacement, remote: RemoteTreeDescriptor | undefined,
    directory: string, projections: CollectionProjections, save: (next: SharedTreePlacement) => Promise<void>,
    nested: ReadonlyMap<string, string> = new Map(), reset?: PlacementReset, held: () => boolean = () => false): Promise<TreeSnapshot | undefined> {
    const { tree, ref, update } = placement;
    if ((remote && tree !== remote.id) || Boolean(ref) !== Boolean(update)) throw new Error("Invalid placement identity");
    if (!remote && (ref || placement.readOnly || placement.kind === "tree-configuration")) throw new Error("Tree is unavailable");
    directory = await realpath(directory);
    const location = relative(directory, await realpath(this.path));
    if (location !== ".." && !location.startsWith("../") && !isAbsolute(location)) throw new Error("Publication database inside placement");
    if ((!ref || !update) && this.db.query("SELECT 1 FROM runner_scan").get())
      throw new Error("Placement lost the basis of a retained scan");
    const installing = this.db.query("SELECT * FROM pending_install").get() as {
      tree: string; origin: string; directory: string; old_commit: string; next_commit: string; next_root: string; conflicted: number;
    } | null;
    // Old and new commit numbers alone do not identify an incarnation.
    // Only resume an installation bound to this exact folder and reset.
    const behind = reset?.behind?.commitId === update && reset?.behind?.root === ref ? reset?.behind : undefined;
    if (reset && update && !behind && update !== reset.previousCommit && /^[1-9][0-9]*$/.test(update) &&
        BigInt(update) < BigInt(reset.commitId)) throw new Error("Stage the earlier placement basis before history reset");
    if (reset && update && (behind || update === reset.previousCommit || ref === reset.previousRoot)) {
      if (this.pending() || this.db.query("SELECT 1 FROM runner_scan").get() || placement.conflicted || !remote ||
          (!behind && (update !== reset.previousCommit || ref !== reset.previousRoot)) ||
          (installing && (!behind || installing.tree !== tree || installing.origin !== client.origin ||
            installing.directory !== directory || installing.old_commit !== update || installing.next_commit !== reset.commitId ||
            installing.next_root !== reset.root || installing.conflicted)) ||
          (remote.update === reset.commitId && (remote.root !== reset.root || remote.conflicted))) {
        throw new Error("Placement does not match the history reset");
      }
      if (remote.update !== reset.commitId) {
        // Verify the old cursor and root together. A retained root alone
        // cannot show that it belongs to this particular commit.
        const events = client.watchNodes(tree, reset.commitId, { objects: "none", signal: AbortSignal.timeout(15_000) });
        try {
          const frame = await events.next();
          if (frame.done || frame.value.kind !== "tree.update" ||
              (frame.value.from ?? frame.value.commit.previous)?.root !== reset.root) {
            throw new Error("History reset is no longer available on this host");
          }
        } finally { await events.return(undefined); }
      }
      const basis = await this.acceptedBasis(client, tree, reset.root);
      checkNested(basis, nested);
      const previous = behind?.snapshot ?? basis;
      checkNested(previous, nested);
      const editable = !!behind && placement.kind !== "tree-configuration" && !placement.readOnly &&
        placement.access === "write" && remote.access === "write";
      const saved = installing ? this.db.query("SELECT at_ms, expected FROM reset_scan WHERE id = 1").get() as
        { at_ms: number; expected: string } | null : null;
      const now = saved?.at_ms ?? Date.now();
      const scan = () => scanNodePlacement(directory, now, projections.readNode.bind(projections), basis);
      let expected: string = saved?.expected ?? basis.root;
      if (!installing) {
        const local = await scanNodePlacement(directory, now, projections.readNode.bind(projections), previous);
        if (editable) expected = recoveredRoot(previous, local, basis);
        else if (local.issues.length || local.root !== previous.root) throw new Error("Local changes require recovery before history reset");
        if (behind) this.db.transaction(() => {
          this.db.run("INSERT OR REPLACE INTO reset_scan VALUES (1, ?, ?)", [now, expected]);
          this.db.run("INSERT INTO pending_install VALUES (1, ?, ?, ?, ?, ?, ?, 0)",
            [tree, client.origin, directory, update, reset.commitId, reset.root]);
        })();
      }
      if (!editable && expected !== basis.root) throw new Error("Write access lost during recovery");
      if (behind) await installNodeChanges(directory, dirname(this.path), previous, basis, projections);
      const verified = await scan();
      if (verified.issues.length || verified.root !== expected) throw new Error("Local changes require recovery before history reset");
      const adopted: SharedTreePlacement = { ...placement, ref: reset.root, update: reset.commitId, cursor: reset.commitId,
        access: placement.readOnly ? "read" : remote.access, canonicalPath: remote.canonical?.path,
        canonicalURL: remote.canonical?.url, conflicted: false };
      await this.saveAccepted(basis, adopted, save);
      if (behind) this.db.exec("DELETE FROM pending_install; DELETE FROM reset_scan");
      if (remote.update !== reset.commitId || expected !== basis.root) {
        return this.synchronize(client, adopted, remote, directory, projections, save, nested, undefined, held);
      }
      return basis;
    }
    const finish = () => this.db.transaction(() => {
      this.db.run("DELETE FROM pending_install");
      this.db.run("DELETE FROM reset_scan");
      this.db.run("DELETE FROM pending_node");
    })();
    if (installing) {
      if (installing.tree !== tree || installing.origin !== client.origin || installing.directory !== directory)
        throw new Error("Installation belongs to another placement");
      if (installing.next_commit === update && installing.next_root === ref) { finish(); return; }
      if (installing.old_commit !== (update ?? "")) throw new Error("Placement changed during installation");
    }
    const writable = !placement.readOnly && (!remote || remote.access === "write");
    const pending = this.pending();
    if (pending && !writable) throw new Error("Write access lost with an outstanding publication");
    const activating = !remote || pending?.root === "";
    let basis: Base | Initial;
    if (ref && update) {
      basis = { ...await this.acceptedBasis(client, tree, ref), tree, root: ref as Hash, commitId: update };
      checkNested(basis, nested);
    } else {
      if (activating && nested.size) throw new Error("Activate the parent before placing nested trees");
      if (!activating && !installing) await initialFolder(directory, nested);
      basis = { tree, root: "", commitId: null, objects: new Map() };
    }
    if (basis.commitId && remote && !pending && !installing) {
      const coordinated = await this.coordinate(client, placement, remote, directory, projections, save, nested, basis, writable, held);
      if (coordinated) return coordinated;
    }
    if (!pending && !installing && activating && held()) return;
    const accepted = writable && (pending || (activating && !installing))
      ? await this.publish(client, basis, directory, projections) : null;
    if (!remote) remote = (await client.descriptor(tree)).tree;
    const commitId = accepted?.commitId ?? installing?.next_commit ?? remote.update;
    const root = accepted?.root ?? installing?.next_root ?? remote.root;
    const conflicted = accepted?.conflicted ?? (installing ? !!installing.conflicted : remote.conflicted);
    if (!accepted && !installing && commitId === update && root === ref && basis.commitId !== null) {
      if (this.stageAccepted(basis)) this.pruneAccepted(basis);
      return basis;
    }
    const snapshot = accepted ?? await client.snapshot(tree, root);
    checkNested(snapshot, nested);
    if (!installing) this.db.run("INSERT INTO pending_install VALUES (1, ?, ?, ?, ?, ?, ?, ?)",
      [tree, client.origin, directory, update ?? "", commitId, root, Number(conflicted)]);
    else if (installing.next_commit !== commitId || installing.next_root !== root) throw new Error("Inconsistent pending install");
    const empty = encodeNodeRoot({ meta: { created: 0, modified: 0 } });
    const initial = { root: hashObject(empty), objects: new Map([[hashObject(empty), empty]]) };
    await installNodeChanges(directory, dirname(this.path), accepted?.authored ?? (basis.commitId ? basis : initial), snapshot, projections);
    await this.saveAccepted(snapshot, { ...placement, ref: root, update: commitId, cursor: commitId, conflicted, access: writable ? "write" : "read",
      canonicalPath: remote.canonical?.path, canonicalURL: remote.canonical?.url }, save);
    finish();
    return snapshot;
  }

  /** A placed folder authors one scan at a time. Only the runner schedules a POST
   * or settles the record. The placement journal protects the filesystem side
   * of the install until both metadata and control are durable. */
  private async coordinate(client: ProtocolClient, placement: SharedTreePlacement, remote: RemoteTreeDescriptor,
    directory: string, projections: CollectionProjections, save: (next: SharedTreePlacement) => Promise<void>,
    nested: ReadonlyMap<string, string>, basis: Base, writable: boolean, held: () => boolean): Promise<TreeSnapshot | undefined> {
    const state = dirname(this.path);
    const home = this.path + ".runner";
    const tree = placement.tree;
    const log = new ChangeLog(tree, home);
    const store = new FileControlStore(home);
    const binding = this.db.query("SELECT * FROM runner_scan WHERE id = 1").get() as {
      tree: string; origin: string; directory: string; change_id: string; next_commit: string | null;
      next_root: string | null; conflicted: number | null;
    } | null;
    const control = await store.load();
    verifyAttempt(control);
    const pending = (await log.retained()).filter(record => !control.settled.includes(record.change));
    if (binding && (binding.tree !== tree || binding.origin !== client.origin || binding.directory !== directory))
      throw new Error("Retained scan belongs to another placement");
    if (pending.length > 1 || (pending.length && pending[0]!.change !== binding?.change_id) ||
        (control.attempt && control.attemptTip !== pending[0]?.change)) throw new Error("Inconsistent retained scan");
    let record = pending[0];
    if (record && control.held && !binding?.next_commit && writable) {
      // The host refused this scan, so nothing of it was accepted. Repeating
      // it can't help until something has changed: the folder, the host's
      // head, or this process (and perhaps the host) since. Then scan afresh.
      const now = Date.parse(record.update.at);
      const scan = await scanNodePlacement(directory, now, projections.readNode.bind(projections), basis);
      const same = scan.root === record.candidate.root;
      if (same && this.refused?.change === record.change && this.refused.head === remote.update) {
        throw new RefusedScanError(control.held.detail ?? control.held.reason, true);
      }
      delete control.attempt;
      delete control.attemptTip;
      delete control.held;
      await store.write(control, "current");
      await log.discard(new Set([record.change]));
      record = undefined;
    }
    if (!record) {
      // An interruption before admission leaves only the binding. After settlement
      // the durable control already records incorporation of the local change.
      if (binding) this.db.run("DELETE FROM runner_scan");
      if (!writable) return;
      const { at: now, scan } = await this.scanForPublication(directory, basis, basis.commitId, projections);
      // Hold a dirty scan locally. Clean folders can still install remote
      // commits. Already retained attempts must finish with their original IDs.
      if (held() && (scan.issues.length || scan.root !== basis.root)) return basis;
      if (scan.issues.length) throw new Error("Conflicting placement representations: " + scan.issues[0]!.kind);
      if (scan.root === basis.root) return;
      checkNested(scan, nested);
      this.previewed = undefined;
      record = prepareNodeScan(tree, { kind: "accepted", root: basis.root, update: basis.commitId },
        basis, scan, new Date(now).toISOString());
      this.db.run("INSERT INTO runner_scan (id, tree, origin, directory, change_id) VALUES (1, ?, ?, ?, ?)",
        [tree, client.origin, directory, record.change]);
      await log.retain(record, new Set(control.settled));
    }
    if (!writable) throw new Error("Write access lost with an outstanding publication");
    if (!record.nodeSnapshot || record.basis.kind !== "accepted" ||
        ((record.basis.update !== basis.commitId || record.basis.root !== basis.root) &&
         (binding?.next_commit !== basis.commitId || binding.next_root !== basis.root)))
      throw new Error("Scan basis differs from installed history");
    let installed: TreeSnapshot = basis;
    let current = { update: basis.commitId, root: String(basis.root), cursor: basis.commitId, conflicted: !!placement.conflicted };
    let before = decodeTreeSnapshotJSON(record.candidate);
    const install = async (update: string, root: string, conflicted: boolean) => {
      if (current.update === update && current.root === root && before.root === root) return;
      const graph = before.root === root ? before : await client.snapshot(tree, root);
      checkNested(graph, nested);
      this.db.run("UPDATE runner_scan SET next_commit = ?, next_root = ?, conflicted = ? WHERE id = 1",
        [update, root, Number(conflicted)]);
      await installNodeChanges(directory, state, before, graph, projections);
      await this.saveAccepted(graph, { ...placement, ref: root, update, cursor: update, conflicted, access: remote.access,
        canonicalPath: remote.canonical?.path, canonicalURL: remote.canonical?.url }, save);
      current = { root, update, cursor: update, conflicted };
      installed = before = graph;
    };
    if (binding?.next_commit && binding.next_root) {
      // Finish the recorded install before a repeated POST can report a newer head.
      if (current.update !== binding.next_commit) await install(binding.next_commit, binding.next_root, !!binding.conflicted);
      else before = basis;
    }
    const runner = new UpdateCoordinator(tree, log, store, client, {
      accepted: async () => current,
      object: async hash => installed.objects.get(hash),
      install: async (next, _source, local) => {
        if (local.pending) throw new Error("Cannot install over pending work");
        await install(next.update, next.root, !!next.conflicted);
      },
      recordAccepted: async next => install(next.update, next.root, !!next.conflicted),
    });
    try {
      const result = await runner.syncOnce();
      const held = runner.heldRequest();
      if (held) {
        this.refused = { change: record.change, head: remote.update };
        throw new RefusedScanError(held.detail ?? held.reason);
      }
      if (result.state !== "current" || result.pending) throw new Error(result.detail ?? result.state);
      this.db.run("DELETE FROM runner_scan");
      return installed;
    } finally { runner.close(); }
  }

  async publish(client: Transport, basis: Base | Initial, directory: string, projections?: CollectionProjections) {
    directory = await realpath(directory);
    const location = relative(directory, await realpath(this.path));
    if (location !== ".." && !location.startsWith("../") && !isAbsolute(location)) throw new Error("Publication database inside placement");
    let frozen = this.pending();
    if (!frozen) {
      const now = Date.now();
      const scan = await scanNodePlacement(directory, now, projections?.readNode.bind(projections), basis.commitId ? basis : undefined);
      if (scan.issues.length) throw new Error("Conflicting placement representations: " + scan.issues[0]!.kind);
      if (scan.root === basis.root) return null;
      if (basis.commitId) refuseEmptied(basis, scan);
      const supply = Array.from(scan.objects).filter(([hash]) => !basis.objects.has(hash)).map(([, bytes]) => ({ bytes }));
      const request = encodeCanonicalCBOR(prepareNodeUpdates(basis.tree, basis.commitId, [{
        authoredAt: new Date(now).toISOString(),
        operations: [{ kind: basis.commitId ? "replace" : "create", at: {}, value: { node: scan.root, supply } }],
      }]));
      this.db.run("INSERT INTO pending_node (id, directory, origin, tree, root, request, digest) VALUES (1, ?, ?, ?, ?, ?, ?)",
        [directory, client.origin, basis.tree, basis.root, request, hashObject(request)]);
      frozen = this.pending()!;
    }
    if (directory !== frozen.directory || client.origin !== frozen.origin || basis.tree !== frozen.tree || basis.root !== frozen.root ||
        hashObject(frozen.request) !== frozen.digest) throw new Error("Pending publication does not match placement");
    const request = decodeNodeUpdateRequest(basis.tree, decodeCanonicalCBOR(frozen.request), "cbor");
    if (request.base !== basis.commitId) throw new Error("Pending publication has another base");
    const raw = frozen.response ?? encodeCanonicalCBOR(await client.submitNodeUpdates(basis.tree, request));
    const response = decodeNodeResponse(basis.tree, request, decodeCanonicalCBOR(raw), "cbor");
    const result = response.results[0]!;
    if (!frozen.response) {
      const saved = this.db.run("UPDATE pending_node SET response = ? WHERE digest = ? AND response IS NULL", [raw, frozen.digest]);
      if (!saved.changes) throw new Error("Publication changed during delivery");
    }
    const op = request.updates[0]!.operations[0]!;
    if (op.kind !== "replace" && op.kind !== "create") throw new Error("Expected a placement snapshot");
    const value = op.value as { node: string; supply: import("@ovst/protocol").SuppliedObject[] };
    const authored = { root: value.node, objects: await resolveNodeSupply(value, basis.objects) };
    const objects = await resolveNodeSupply({ node: result.commit.root, supply: result.supply }, new Map([...basis.objects, ...authored.objects]));
    return { ...result.commit, objects, changeId: result.changeId, authored };
  }

  installed(commit: Pick<NodeCommit, "tree" | "commitId" | "root">) {
    const frozen = this.pending();
    if (!frozen?.response) throw new Error("No accepted publication");
    const request = decodeNodeUpdateRequest(frozen.tree, decodeCanonicalCBOR(frozen.request), "cbor");
    const result = decodeNodeResponse(frozen.tree, request, decodeCanonicalCBOR(frozen.response), "cbor").results[0]!;
    if (commit.tree !== frozen.tree || commit.commitId !== result.commit.commitId || commit.root !== result.commit.root)
      throw new Error("Installed commit differs from publication");
    this.db.run("DELETE FROM pending_node WHERE digest = ?", [frozen.digest]);
  }
}
