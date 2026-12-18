import { installNodeChanges } from "./node-install.ts";
import { realpath, readdir } from "node:fs/promises";
import { dirname, join, relative, isAbsolute } from "node:path";
import { Database } from "bun:sqlite";
import { scanNodePlacement } from "@ovst/fs";
import { decodeCanonicalCBOR, decodeNodeResponse, decodeNodeUpdateRequest, encodeCanonicalCBOR,
  decodeNodeDirectory, decodeNodeRoot, encodeNodeRoot, hashObject, prepareNodeUpdates, resolveNodeSupply, type NodeCommit, type ProtocolClient, type TreeSnapshot } from "@ovst/protocol";
import type { SharedTreePlacement, RemoteTreeDescriptor, Hash } from "@ovst/protocol";
import type { CollectionProjections } from "./providers/collection-projection.ts";

export type PlacementReset = { previousRoot: string; previousCommit: string; root: string; commitId: string };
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

/** One database per converted placement, outside the folder. Keep the
 * request through acceptance, until the caller durably installs its commit.
 * An outstanding request always wins over a newer disk scan. */
export class NodePublication {
  private db: Database;
  constructor(private readonly path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec(`PRAGMA synchronous=FULL;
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
  private pending() {
    return this.db.query("SELECT * FROM pending_node WHERE id = 1").get() as Frozen | null;
  }

  /** The metadata write and the journal live in different stores. Complete
   * an interrupted install before treating any bytes on disk as new work. */
  async synchronize(client: ProtocolClient, placement: SharedTreePlacement, remote: RemoteTreeDescriptor | undefined,
    directory: string, projections: CollectionProjections, save: (next: SharedTreePlacement) => Promise<void>,
    nested: ReadonlyMap<string, string> = new Map(), reset?: PlacementReset): Promise<TreeSnapshot | undefined> {
    const { tree, ref, update } = placement;
    if ((remote && tree !== remote.id) || Boolean(ref) !== Boolean(update)) throw new Error("Invalid placement identity");
    if (!remote && (ref || placement.readOnly || placement.kind === "tree-configuration")) throw new Error("Tree is unavailable");
    directory = await realpath(directory);
    const location = relative(directory, await realpath(this.path));
    if (location !== ".." && !location.startsWith("../") && !isAbsolute(location)) throw new Error("Publication database inside placement");
    const installing = this.db.query("SELECT * FROM pending_install").get() as {
      tree: string; origin: string; directory: string; old_commit: string; next_commit: string; next_root: string; conflicted: number;
    } | null;
    // A reset changes the identity of the basis. Only adopt it after a
    // complete scan reproduces the converted snapshot without publishing.
    if (reset && update && (update === reset.previousCommit || ref === reset.previousRoot)) {
      if (installing || this.pending() || placement.conflicted || !remote ||
          update !== reset.previousCommit || ref !== reset.previousRoot ||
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
      const basis = await client.snapshot(tree, reset.root);
      checkNested(basis, nested);
      const scan = await scanNodePlacement(directory, Date.now(), projections.readNode.bind(projections), basis);
      if (scan.issues.length || scan.root !== reset.root) throw new Error("Local changes require recovery before history reset");
      const adopted: SharedTreePlacement = { ...placement, ref: reset.root, update: reset.commitId, cursor: reset.commitId,
        access: placement.readOnly ? "read" : remote.access, canonicalPath: remote.canonical?.path,
        canonicalURL: remote.canonical?.url, conflicted: false };
      await save(adopted);
      if (remote.update !== reset.commitId) {
        return this.synchronize(client, adopted, remote, directory, projections, save, nested);
      }
      return basis;
    }
    const finish = () => this.db.transaction(() => {
      this.db.run("DELETE FROM pending_install");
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
      basis = { ...await client.snapshot(tree, ref), tree, root: ref as Hash, commitId: update };
      checkNested(basis, nested);
    } else {
      if (activating && nested.size) throw new Error("Activate the parent before placing nested trees");
      if (!activating && !installing) await initialFolder(directory, nested);
      basis = { tree, root: "", commitId: null, objects: new Map() };
    }
    const accepted = writable && (update || activating) && (!installing || pending)
      ? await this.publish(client, basis, directory, projections) : null;
    if (!remote) remote = (await client.descriptor(tree)).tree;
    const commitId = accepted?.commitId ?? installing?.next_commit ?? remote.update;
    const root = accepted?.root ?? installing?.next_root ?? remote.root;
    const conflicted = accepted?.conflicted ?? (installing ? !!installing.conflicted : remote.conflicted);
    if (!accepted && !installing && commitId === update && root === ref) return basis;
    const snapshot = accepted ?? await client.snapshot(tree, root);
    checkNested(snapshot, nested);
    if (!installing) this.db.run("INSERT INTO pending_install VALUES (1, ?, ?, ?, ?, ?, ?, ?)",
      [tree, client.origin, directory, update ?? "", commitId, root, Number(conflicted)]);
    else if (installing.next_commit !== commitId || installing.next_root !== root) throw new Error("Inconsistent pending install");
    const empty = encodeNodeRoot({ meta: { created: 0, modified: 0 } });
    const initial = { root: hashObject(empty), objects: new Map([[hashObject(empty), empty]]) };
    await installNodeChanges(directory, dirname(this.path), accepted?.authored ?? (basis.commitId ? basis : initial), snapshot, projections);
    await save({ ...placement, ref: root, update: commitId, cursor: commitId, conflicted, access: writable ? "write" : "read",
      canonicalPath: remote.canonical?.path, canonicalURL: remote.canonical?.url });
    finish();
    return snapshot;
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
