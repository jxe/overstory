import { installNodeChanges } from "./node-install.ts";
import { realpath, readdir } from "node:fs/promises";
import { dirname, relative, isAbsolute } from "node:path";
import { Database } from "bun:sqlite";
import { scanNodePlacement } from "@ovst/fs";
import { decodeCanonicalCBOR, decodeNodeResponse, decodeNodeUpdateRequest, encodeCanonicalCBOR,
  encodeNodeRoot, hashObject, prepareNodeUpdates, resolveNodeSupply, type NodeCommit, type ProtocolClient, type TreeSnapshot } from "@ovst/protocol";
import type { SharedTreePlacement, RemoteTreeDescriptor, Hash } from "@ovst/protocol";
import type { CollectionProjections } from "./providers/collection-projection.ts";

type Base = Pick<NodeCommit, "commitId" | "tree" | "root"> & { objects: TreeSnapshot["objects"] };
type Initial = { tree: string; commitId: null; root: ""; objects: TreeSnapshot["objects"] };
type Transport = Pick<ProtocolClient, "origin" | "submitNodeUpdates">;
type Frozen = { directory: string; origin: string; tree: string; root: string; request: Uint8Array; digest: string; response: Uint8Array | null };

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
    directory: string, projections: CollectionProjections, save: (next: SharedTreePlacement) => Promise<void>) {
    const { tree, ref, update } = placement;
    if ((remote && tree !== remote.id) || Boolean(ref) !== Boolean(update)) throw new Error("Invalid placement identity");
    if (!remote && (ref || placement.readOnly || placement.kind === "tree-configuration")) throw new Error("Tree is unavailable");
    directory = await realpath(directory);
    const location = relative(directory, await realpath(this.path));
    if (location !== ".." && !location.startsWith("../") && !isAbsolute(location)) throw new Error("Publication database inside placement");
    const installing = this.db.query("SELECT * FROM pending_install").get() as {
      tree: string; origin: string; directory: string; old_commit: string; next_commit: string; next_root: string; conflicted: number;
    } | null;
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
    } else {
      if (!activating && !installing && (await readdir(directory)).length) {
        throw new Error("Initial placement requires an empty directory or a verified staging commit");
      }
      basis = { tree, root: "", commitId: null, objects: new Map() };
    }
    const accepted = writable && (update || activating) && (!installing || pending)
      ? await this.publish(client, basis, directory, projections) : null;
    if (!remote) remote = (await client.descriptor(tree)).tree;
    const commitId = accepted?.commitId ?? installing?.next_commit ?? remote.update;
    const root = accepted?.root ?? installing?.next_root ?? remote.root;
    const conflicted = accepted?.conflicted ?? (installing ? !!installing.conflicted : remote.conflicted);
    if (!accepted && !installing && commitId === update && root === ref) return;
    const snapshot = accepted ?? await client.snapshot(tree, root);
    if (!installing) this.db.run("INSERT INTO pending_install VALUES (1, ?, ?, ?, ?, ?, ?, ?)",
      [tree, client.origin, directory, update ?? "", commitId, root, Number(conflicted)]);
    else if (installing.next_commit !== commitId || installing.next_root !== root) throw new Error("Inconsistent pending install");
    const empty = encodeNodeRoot({ meta: { created: 0, modified: 0 } });
    const initial = { root: hashObject(empty), objects: new Map([[hashObject(empty), empty]]) };
    await installNodeChanges(directory, dirname(this.path), accepted?.authored ?? (basis.commitId ? basis : initial), snapshot, projections);
    await save({ ...placement, ref: root, update: commitId, cursor: commitId, conflicted, access: writable ? "write" : "read",
      canonicalPath: remote.canonical?.path, canonicalURL: remote.canonical?.url });
    finish();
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
