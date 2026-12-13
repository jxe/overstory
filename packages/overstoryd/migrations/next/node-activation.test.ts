import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveHost } from "@ovst/overstoryd";
import { generateOverstoryID, directoryStamper, snapshotTreeConfig, treeConfigurationID, encodeNodeRoot, hashObject, prepareNodeUpdates } from "@ovst/protocol";
import { deviceClient, testAccount } from "../../../../tests/helpers/devices.ts";
import { convertRoot } from "./convert-root.ts";
import { rehearseHost } from "./run.ts";

test("declare and activate an unmounted tree on a converted host", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "activation-"));
  const local = { hostname: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0" };
  try {
    const owner = testAccount("owner", "activation", { communityWriter: true });
    const initial = await serveHost({ dataRoot: fixture, ...local, accounts: [owner, testAccount("other", "unrelated")] });
    initial.server.stop(true);
    await initial.overstoryd[Symbol.asyncDispose]();
    await rehearseHost(fixture, async dataRoot => {
      const host = await serveHost({ dataRoot, ...local, nodeRoots: true });
      try {
        const client = await deviceClient(host.url, "activation");
        const other = await deviceClient(host.url, "unrelated");
        const tree = generateOverstoryID("tr");
        const config = treeConfigurationID(tree);
        const route = tree + ";overstory-config";
        const original = snapshotTreeConfig({ access: [{ who: { profile: owner.profileTree! }, allow: ["admin"] }], mounts: {} }, directoryStamper(undefined, 0));
        const graph = convertRoot(original.root, original.objects, 0);
        const create = (id: string, node: string, objects: Map<string, Uint8Array>, time = 1) => prepareNodeUpdates(id, null, [{
          authoredAt: new Date(time).toISOString(), operations: [{ kind: "create", at: {},
            value: { node, supply: Array.from(objects.values(), bytes => ({ bytes })) } }],
        }]);
        const declaration = create(config, graph.root, graph.objects);
        const bytes = encodeNodeRoot({ meta: { created: 0, modified: 0 } });
        const root = hashObject(bytes);
        const objects = new Map([[root, bytes]]);
        const activation = create(tree, root, objects);
        await expect(client.submitNodeUpdates(tree, activation)).rejects.toThrow();
        await expect(other.submitNodeUpdates(route, declaration)).rejects.toThrow();
        const declared = await client.submitNodeUpdates(route, declaration);
        expect(declared.head.tree).toBe(config);
        expect(await client.submitNodeUpdates(route, declaration)).toEqual(declared);
        expect(host.overstoryd.get(tree)).toBeNull();
        await expect(other.submitNodeUpdates(tree, activation)).rejects.toThrow();
        const activated = await client.submitNodeUpdates(tree, activation);
        expect(String(activated.head.root)).toBe(root);
        expect(await client.submitNodeUpdates(tree, activation)).toEqual(activated);
        const second = create(tree, root, objects, 2);
        const unchanged = await client.submitNodeUpdates(tree, second);
        expect(unchanged.results[0]?.outcome).toBe("unchanged");
        expect(unchanged.head).toEqual(activated.head);
        const changed = await client.submitNodeUpdates(tree, prepareNodeUpdates(tree, activated.head.commitId, [{
          authoredAt: new Date().toISOString(), operations: [{ kind: "create", at: { field: "title" }, value: "New" }],
        }]));
        expect(changed.head.root).not.toBe(activated.head.root);
        for (const [request, reply] of [[activation, activated], [second, unchanged]] as const) {
          const retry = await client.submitNodeUpdates(tree, request);
          expect(retry.results).toEqual(reply.results);
          expect(retry.head).toEqual(changed.head);
        }
        await expect(client.submitNodeUpdates(tree, create(tree, root, objects, 3))).rejects.toThrow("Already initialized");
        expect((await client.descriptor(tree)).tree.root).toBe(changed.head.root);
      } finally {
        host.server.stop(true);
        await host.overstoryd[Symbol.asyncDispose]();
      }
    });
  } finally { await rm(fixture, { recursive: true, force: true }); }
});
