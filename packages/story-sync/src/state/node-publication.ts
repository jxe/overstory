import { realpath } from "node:fs/promises";
import { relative, isAbsolute } from "node:path";
import { Database } from "bun:sqlite";
import { scanNodePlacement } from "@ovst/fs";
import { decodeCanonicalCBOR, decodeNodeResponse, decodeNodeUpdateRequest, encodeCanonicalCBOR,
  hashObject, prepareNodeUpdates, resolveNodeSupply, type NodeCommit, type ProtocolClient, type TreeSnapshot } from "@ovst/protocol";
import type { CollectionProjections } from "./providers/collection-projection.ts";

type Base = Pick<NodeCommit, "commitId" | "tree" | "root"> & { objects: TreeSnapshot["objects"] };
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
      CREATE TABLE IF NOT EXISTS pending_node (
        id INTEGER PRIMARY KEY CHECK (id = 1), directory TEXT NOT NULL, origin TEXT NOT NULL, tree TEXT NOT NULL,
        root TEXT NOT NULL, request BLOB NOT NULL, digest TEXT NOT NULL, response BLOB
      )`);
  }
  close() { this.db.close(); }
  private pending() {
    return this.db.query("SELECT * FROM pending_node WHERE id = 1").get() as Frozen | null;
  }

  async publish(client: Transport, basis: Base, directory: string, projections?: CollectionProjections) {
    directory = await realpath(directory);
    const location = relative(directory, await realpath(this.path));
    if (location !== ".." && !location.startsWith("../") && !isAbsolute(location)) throw new Error("Publication database inside placement");
    let frozen = this.pending();
    if (!frozen) {
      const now = Date.now();
      const scan = await scanNodePlacement(directory, now, projections?.readNode.bind(projections), basis);
      if (scan.issues.length) throw new Error("Conflicting placement representations: " + scan.issues[0]!.kind);
      if (scan.root === basis.root) return null;
      const supply = Array.from(scan.objects).filter(([hash]) => !basis.objects.has(hash)).map(([, bytes]) => ({ bytes }));
      const request = encodeCanonicalCBOR(prepareNodeUpdates(basis.tree, basis.commitId, [{
        authoredAt: new Date(now).toISOString(),
        operations: [{ kind: "replace", at: {}, value: { node: scan.root, supply } }],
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
    const objects = await resolveNodeSupply({ node: result.commit.root, supply: result.supply }, basis.objects);
    if (!frozen.response) {
      const saved = this.db.run("UPDATE pending_node SET response = ? WHERE digest = ? AND response IS NULL", [raw, frozen.digest]);
      if (!saved.changes) throw new Error("Publication changed during delivery");
    }
    return { ...result.commit, objects, changeId: result.changeId };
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
