import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { serveHost } from "@ovst/overstoryd";
import { decodeProtocolDirectory, encodeProtocolDirectory, hashObject } from "@ovst/protocol";
import { deviceClient, testAccount } from "../../../../tests/helpers/devices.ts";
import { collectionDirectory, idRow } from "../../../../tests/support/collection-trees.ts";
import { runBatch } from "../tools/batch.ts";
import { heads, nodeRoots } from "./steps/035-node-roots.ts";
import { rehearseHost } from "./run.ts";

test("reset a stopped host copy including a typed collection, preserving the source and rolling back failed verification", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "arbor-034-"));
  try {
    const host = await serveHost({ dataRoot: fixture, hostname: "127.0.0.1", port: 0,
      publicOrigin: "http://127.0.0.1:0", accounts: [testAccount("owner", "migration-test", { communityWriter: true })] });
    try {
      const client = await deviceClient(host.url, "migration-test");
      const tree = (await client.account()).account.community.id;
      const head = (await client.descriptor(tree)).tree;
      const { objects } = await client.snapshot(tree, head.root);
      const top = decodeProtocolDirectory(objects.get(head.root)!);
      const games = collectionDirectory("main table Game:\n  name: Text\n", { Game: [idRow("g", { name: "Go" })] }, objects);
      const entries = [...top.entries, { name: "games", directory: games }].sort((a,b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
      const bytes = encodeProtocolDirectory({ ...top, entries });
      const root = hashObject(bytes);
      objects.set(root, bytes);
      await client.submitUpdate(tree, head.update, { root, objects });
    } finally {
      host.server.stop(true);
      await host.overstoryd[Symbol.asyncDispose]();
    }
    const db = new Database(join(fixture, "overstoryd.sqlite3"), { readonly: true });
    try {
      const original = heads(db);
      const history = () => db.query("SELECT * FROM accepted_updates ORDER BY ordinal").all();
      const before = history();
      const result = await rehearseHost(fixture);
      expect(result.batch).toMatchObject({ migrated: true, from: 34, to: 35 });
      expect(result.previousCommits).toBeGreaterThan(original.length);
      expect(result.trees.map(t => t.id)).toEqual(original.map(t => t.id));
      expect((await rehearseHost(fixture)).trees).toEqual(result.trees);
      expect(history()).toEqual(before);
      const plans = original.map(h => ({ ...h, root: h.ref, change: "test", entry: h.ref }));
      expect(() => runBatch(fixture, [nodeRoots(plans.slice(1))])).toThrow("inventory");
      expect(() => runBatch(fixture, [nodeRoots(plans.map(p => ({ ...p, ordinal: 0 })))])).toThrow("Stale");
      expect(() => runBatch(fixture, [{ ...nodeRoots(plans), verify() { throw new Error("injected failure"); } }])).toThrow("injected failure");
      expect(heads(db)).toEqual(original);
      expect(history()).toEqual(before);
      expect(db.query("SELECT value FROM meta WHERE key='schema_version'").get()).toEqual({ value: "34" });
    } finally { db.close(); }
  } finally { await rm(fixture, { recursive: true, force: true }); }
});
