import { declareConfiguredTree, editRemoteTreeConfig } from "../../../cli/src/tree-config.ts";
import { Database } from "bun:sqlite";
import { runSwiftClient } from "./swift-rehearsal.ts";
import { expect, test } from "bun:test";
import { CollectionProjections, NodePublication } from "@ovst/story-sync/state";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveHost } from "@ovst/overstoryd";
import { ProtocolClient, decodeNodeDirectory, decodeNodeRoot, generateOverstoryID, directoryStamper, snapshotTreeConfig, treeConfigurationID, encodeNodeRoot, hashObject, prepareNodeUpdates } from "@ovst/protocol";
import { deviceClient, deviceSession, testAccount, testDevice } from "../../../../tests/helpers/devices.ts";
import { convertRoot } from "./convert-root.ts";
import { rehearseHost } from "./run.ts";

test("reserve, activate and move a mounted tree on a converted host", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "activation-"));
  const local = { hostname: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0" };
  try {
    const owner = testAccount("owner", "activation", { communityWriter: true });
    const initial = await serveHost({ dataRoot: fixture, ...local, accounts: [owner, testAccount("other", "unrelated")] });
    initial.server.stop(true);
    await initial.overstoryd[Symbol.asyncDispose]();
    await rehearseHost(fixture, async dataRoot => {
      // Exercise the executable on the same staged database the API opens below.
      const processHost = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/cli.ts"), "serve", "--staged", dataRoot],
        { stdout: "pipe", stderr: "inherit" });
      const timeout = setTimeout(() => processHost.kill(), 15000);
      try {
        let output = "";
        let authenticated = false;
        for await (const bytes of processHost.stdout) {
          output += new TextDecoder().decode(bytes);
          const url = output.match(/http:\/\/127\.0\.0\.1:\d+(?=\s)/)?.[0];
          if (!url) continue;
          const health = await fetch(url + "/.overstory/health");
          expect(health.status).toBe(200);
          expect(await health.json()).toMatchObject({ status: "ok" });
          const localClient = await deviceClient(url, "activation");
          const { account } = await localClient.account();
          expect(account.profileURL).toBe(url + "/~owner");
          expect(account.configuration.kind).toBe("tree-configuration");
          expect(account.configuration.update).toBe((await localClient.descriptor(account.configuration.id)).tree.update);
          expect(account.community.canonical?.endpoint).toBe(url + "/@@" + account.community.id);
          expect((await localClient.directory()).people.length).toBeGreaterThan(0);
          expect((await fetch(url + "/.overstory/account")).status).toBe(401);
          authenticated = true;
          break;
        }
        expect(authenticated).toBe(true);
      } finally {
        clearTimeout(timeout);
        processHost.kill();
        await processHost.exited;
      }
      const host = await serveHost({ dataRoot, ...local, nodeRoots: true });
      try {
        const client = await deviceClient(host.url, "activation");
        const other = await deviceClient(host.url, "unrelated");
        const profile = (await client.account()).account.profileTree;
        const resolved = await client.resolveConfiguration("/~owner");
        expect(resolved.ref.tree).toBe(treeConfigurationID(profile!));
        expect(resolved.enclosingTree?.kind).toBe("tree-configuration");
        await expect(other.resolveConfiguration("/~owner")).rejects.toThrow();
        await expect(client.resolveConfiguration("/~owner/missing")).rejects.toThrow();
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
        const parent = owner.profileTree!;
        const parentConfig = treeConfigurationID(parent);
        const mount = async (path: string) => {
          const head = (await client.descriptor(parentConfig)).tree.update;
          const bytes = new TextEncoder().encode(path ? path + ": " + tree + "\n" : "{}\n");
          return client.submitNodeUpdates(parentConfig, prepareNodeUpdates(parentConfig, head, [{
            authoredAt: new Date().toISOString(), onlyIfHeadIs: head,
            operations: [{ kind: "replace", at: { path: ["mounts.yaml"] }, value: { file: hashObject(bytes), supply: [{ bytes }] } }],
          }]));
        };
        const originalParent = (await client.descriptor(parent)).tree;
        const base = (await client.descriptor(parentConfig)).tree.update;
        const configBatch = prepareNodeUpdates(parentConfig, base, ["initial", "shelf/games"].map(path => {
          const bytes = new TextEncoder().encode(path + ": " + tree + "\n");
          return { authoredAt: new Date().toISOString(), operations: [{ kind: "replace" as const, at: { path: ["mounts.yaml"] },
            value: { file: hashObject(bytes), supply: [{ bytes }] } }] };
        }));
        const reserved = await client.submitNodeUpdates(parentConfig, configBatch);
        expect(reserved.results).toHaveLength(2);
        expect(await client.submitNodeUpdates(parentConfig, configBatch)).toEqual(reserved);
        const stale = prepareNodeUpdates(parentConfig, base, configBatch.updates.map(({ changeId, ...update }, i) =>
          i === 0 ? update : { ...update, authoredAt: "2020-01-01T00:00:00.000Z" }));
        await expect(client.submitNodeUpdates(parentConfig, stale)).rejects.toThrow();
        expect((await client.descriptor(parentConfig)).tree.update).toBe(reserved.head.commitId);
        expect((await client.descriptor(parent)).tree.root).toBe(originalParent.root);
        expect(host.overstoryd.get(tree)).toBeNull();
        const activated = await client.submitNodeUpdates(tree, activation);
        expect((await client.descriptor(tree)).tree.canonical?.path).toBe("/~owner/shelf/games");
        expect((await client.descriptor(parent)).tree.root).not.toBe(originalParent.root);
        const children = async () => {
          const current = (await client.descriptor(parent)).tree;
          const { objects } = await client.snapshot(parent, current.root);
          const node = decodeNodeRoot(objects.get(current.root)!);
          return node.children ? decodeNodeDirectory(objects.get(node.children)!) : {};
        };
        const shelf = (await children()).shelf;
        expect(shelf && "children" in shelf && !!shelf.children).toBe(true);
        const outer = join(dataRoot, "outer");
        const inner = join(outer, "shelf/games");
        await mkdir(inner, { recursive: true });
        await writeFile(join(inner, "private.md"), "child only");
        const parentJournal = new NodePublication(join(dataRoot, "parent.sqlite3"));
        try {
          let localParent: import("@ovst/protocol").SharedTreePlacement = {
            tree: parent, path: outer, configurationTree: parentConfig, endpoint: host.url, access: "write",
          };
          const syncParent = async (id: string) => parentJournal.synchronize(client, localParent,
            (await client.descriptor(parent)).tree, outer, new CollectionProjections(),
            async next => { localParent = next; }, new Map([["/shelf/games", id]]));
          await expect(syncParent(parent)).rejects.toThrow("Nested placement differs");
          await syncParent(tree);
          expect(localParent.ref).toBe((await client.descriptor(parent)).tree.root);
          await mount("other");
          await expect(syncParent(tree)).rejects.toThrow("Nested placement differs");
          expect(await readFile(join(inner, "private.md"), "utf8")).toBe("child only");
        } finally { parentJournal.close(); }
        expect((await children()).shelf).toBeUndefined();
        expect((await children()).other).toEqual({ tree });
        expect((await client.descriptor(tree)).tree.canonical?.path).toBe("/~owner/other");
        const prior = (await client.descriptor(parent)).tree.update;
        const file = new Uint8Array([1, 2]);
        await client.submitNodeUpdates(parent, prepareNodeUpdates(parent, prior, [{
          authoredAt: new Date().toISOString(), operations: [{ kind: "create", at: { path: ["occupied"] },
            value: { file: hashObject(file), supply: [{ bytes: file }] } }],
        }]));
        const preserved = (await client.descriptor(parentConfig)).tree;
        await expect(mount("occupied")).rejects.toThrow();
        expect((await client.descriptor(parentConfig)).tree).toEqual(preserved);
        expect((await children()).occupied).toMatchObject({ file: hashObject(file) });
        expect((await children()).other).toEqual({ tree });
        await editRemoteTreeConfig(client, parent, values => ({ ...values, mounts: {} }));
        expect((await children()).other).toBeUndefined();
        expect((await client.descriptor(tree)).tree.canonical).toBeNull();
        // A swap is one commit. A collision on the third move must roll
        // back both earlier moves, including the temporary name.
        const pair = ["left", "right"].map((id, index) => {
          const bytes = encodeNodeRoot({ id, meta: { created: index, modified: index } });
          return { kind: "create" as const, at: { path: [id] }, value: { node: hashObject(bytes), supply: [{ bytes }] } };
        });
        const beforeSwap = await client.submitNodeUpdates(parent, prepareNodeUpdates(parent, (await client.descriptor(parent)).tree.update,
          [{ authoredAt: new Date().toISOString(), operations: pair }]));
        const beforeEntries = await children();
        const swap = (last: string) => prepareNodeUpdates(parent, beforeSwap.head.commitId, [{
          authoredAt: new Date().toISOString(), onlyIfHeadIs: beforeSwap.head.commitId,
          operations: [
            { kind: "move", from: { path: ["left"] }, to: { path: ["temporary"] } },
            { kind: "move", from: { path: ["right"] }, to: { path: ["left"] } },
            { kind: "move", from: { operation: 0 }, to: { path: [last] } },
          ],
        }]);
        await expect(client.submitNodeUpdates(parent, swap("occupied"))).rejects.toThrow();
        expect((await client.descriptor(parent)).tree.update).toBe(beforeSwap.head.commitId);
        expect(await children()).toEqual(beforeEntries);
        const request = swap("right");
        const swapped = await client.submitNodeUpdates(parent, request);
        expect(swapped.head.previous?.commitId).toBe(beforeSwap.head.commitId);
        expect(await children()).toEqual({ ...beforeEntries, left: beforeEntries.right!, right: beforeEntries.left! });
        expect(await client.submitNodeUpdates(parent, request)).toEqual(swapped);
        if (process.env.STORY_REHEARSE_SWIFT === "1") {
          const snapshot = (root: string, objects: Map<string, Uint8Array>) => JSON.stringify({
            root, objects: Array.from(objects, ([hash, bytes]) => ({ hash, bytes: Buffer.from(bytes).toString("base64") })),
          });
          await runSwiftClient("convertedActivation", { STORY_ACTIVATION_URL: host.url, STORY_ACTIVATION_TREE: tree,
              STORY_ACTIVATION_TOKEN: await deviceSession(host.url, "activation"),
              STORY_ACTIVATION_CONFIG: snapshot(graph.root, graph.objects), STORY_ACTIVATION_CONTENT: snapshot(root, objects),
              STORY_ACTIVATION_CONFIG_HEAD: declared.head.commitId, STORY_ACTIVATION_CONTENT_HEAD: activated.head.commitId });
        }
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

        const fresh = generateOverstoryID("tr");
        await declareConfiguredTree(client, parent, fresh, { access: [{ who: { profile: parent }, allow: ["admin"] }], mounts: {} });
        const folder = join(dataRoot, "placement");
        await mkdir(folder);
        await writeFile(join(folder, "start.md"), "Original");
        const placement = { tree: fresh, path: folder, configurationTree: parentConfig, endpoint: host.url, access: "write" as const };
        const path = join(dataRoot, "publication.sqlite3");
        let journal = new NodePublication(path);
        try {
          await expect(journal.synchronize(client, placement, undefined, folder, new CollectionProjections(),
            async () => { throw new Error("Stopped before metadata"); })).rejects.toThrow("Stopped before metadata");
          journal.close();
          await writeFile(join(folder, "start.md"), "Later edit");
          journal = new NodePublication(path);
          const activated = (await client.descriptor(fresh)).tree;
          let installed: import("@ovst/protocol").SharedTreePlacement = placement;
          const save = async (next: typeof installed) => { installed = next; };
          await journal.synchronize(client, placement, activated, folder, new CollectionProjections(), save);
          expect(installed.update).toBe(activated.update);
          await journal.synchronize(client, installed, activated, folder, new CollectionProjections(), save);
          expect(installed.update).not.toBe(activated.update);
          expect(installed.ref).toBe((await client.descriptor(fresh)).tree.root);
          const prior = (await client.descriptor(fresh)).tree;
          journal.close();
          journal = new NodePublication(path);
          const snapshot = client.snapshot;
          try {
            client.snapshot = async () => { throw new Error("Redownloaded an installed graph"); };
            await journal.synchronize(client, installed, prior, folder, new CollectionProjections(), save);
          } finally { client.snapshot = snapshot; }
          await writeFile(join(folder, "start.md"), "Accepted before interruption");
          await expect(journal.synchronize(client, installed, prior, folder, new CollectionProjections(),
            async () => { throw new Error("Stopped during coordinator install"); })).rejects.toThrow();
          journal.close();
          const advanced = (await client.descriptor(fresh)).tree;
          expect(advanced.update).not.toBe(prior.update);
          expect(installed.update).toBe(prior.update);
          await writeFile(join(folder, "start.md"), "Written after interruption");
          journal = new NodePublication(path);
          expect(journal.acceptedBytes(prior.root)).toBeDefined();
          expect(journal.acceptedBytes(advanced.root)).toBeDefined();
          await journal.synchronize(client, installed, advanced, folder, new CollectionProjections(), save);
          expect(installed.update).toBe(advanced.update);
          expect(journal.acceptedBytes(prior.root)).toBeUndefined();
          expect(journal.acceptedBytes(advanced.root)).toBeDefined();
          expect(await readFile(join(folder, "start.md"), "utf8")).toBe("Written after interruption");
          await journal.synchronize(client, installed, advanced, folder, new CollectionProjections(), save);
          expect(installed.update).not.toBe(advanced.update);
          expect(installed.ref).toBe((await client.descriptor(fresh)).tree.root);
        } finally { journal.close(); }
        await host.overstoryd.verifyIntegrity();
        const db = new Database(join(dataRoot, "overstoryd.sqlite3"), { readwrite: true, create: false });
        try {
          db.run("UPDATE accepted_updates SET previous_ordinal = NULL WHERE ordinal = (SELECT MAX(ordinal) FROM accepted_updates WHERE tree_id = ?)", [fresh]);
          await expect(host.overstoryd.verifyIntegrity()).rejects.toThrow("differs from its retained history");
        } finally { db.close(); }
      } finally {
        host.server.stop(true);
        await host.overstoryd[Symbol.asyncDispose]();
      }
    });
  } finally { await rm(fixture, { recursive: true, force: true }); }
}, 180_000);

test("a converted profile serves its verified domain without prefixing TreeID reads", async () => {
  const { editTreeFile } = await import("@ovst/client");
  const fixture = await mkdtemp(join(tmpdir(), "domain-reset-"));
  const local = { hostname: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0" };
  const owner = testAccount("owner", "domain-reset", { communityWriter: true });
  try {
    const initial = await serveHost({ dataRoot: fixture, ...local, accounts: [owner] });
    const port = Number(new URL(initial.url).port);
    const domain = "localhost:" + port;
    try {
      const client = await deviceClient(initial.url, "domain-reset");
      await editTreeFile(client, owner.profileTree!, "_index.md", source =>
        source.replace(/^---\n/, "---\ndomains: [" + domain + "]\n"));
    } finally {
      initial.server.stop(true);
      await initial.overstoryd[Symbol.asyncDispose]();
    }
    await rehearseHost(fixture, async dataRoot => {
      const host = await serveHost({ ...local, dataRoot, nodeRoots: true });
      try {
        const { customDomains } = host.overstoryd;
        const assigned = "localhost:" + new URL(host.url).port;
        const client = await deviceClient(host.url, "domain-reset");
        const profile = (await client.descriptor(owner.profileTree!)).tree;
        await client.submitNodeUpdates(profile.id, prepareNodeUpdates(profile.id, profile.update, [{
          authoredAt: new Date().toISOString(), operations: [{ kind: "replace", at: { field: "domains" },
            value: [assigned] }],
        }]));
        await customDomains.refresh();
        expect(customDomains.list()).toEqual([{ domain: assigned, profile: profile.id, prefix: "/~owner" }]);
        const { fetchRootFrontmatter } = await import("../../src/remote-groups.ts");
        const { resolveProfileLocator } = await import("../../src/locator-pins.ts");
        expect(await resolveProfileLocator(host.url + "/~owner", host.url)).toBe(profile.id);
        expect(await fetchRootFrontmatter(host.url, profile.id)).toMatchObject({ domains: [assigned] });
        expect((await client.publishedDeviceKeys(profile.id)).devices.length).toBeGreaterThan(0);
        const offer = await client.createPairing();
        const phone = testDevice("converted-phone");
        const enrollment = { id: phone.device, key: phone.key, label: "Phone" };
        const anonymous = new ProtocolClient(host.url);
        const claim = await anonymous.claimPairing(offer.code, enrollment);
        expect(await anonymous.claimPairing(offer.code, enrollment)).toEqual(claim);
        const phoneClient = await deviceClient(host.url, "converted-phone", { profileTree: profile.id });
        expect((await phoneClient.account()).account.profileTree).toBe(profile.id);
        expect((await anonymous.publishedDeviceKeys(profile.id)).devices.map(d => d.id)).toContain(phone.device);
        const url = "http://" + assigned;
        expect((await client.descriptor(profile.id)).tree.canonical?.url).toBe(url + "/");
        const redirect = await fetch(host.url + "/~owner?q=1", { headers: { accept: "text/html" }, redirect: "manual" });
        expect(redirect.headers.get("location")).toBe(url + "/?q=1");
        const community = (await client.account()).account.community;
        const response = await fetch(url + "/@@" + community.id, { headers: { accept: "application/vnd.overstory.resolution+json" } });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ enclosingTree: { id: community.id } });
      } finally {
        host.server.stop(true);
        await host.overstoryd[Symbol.asyncDispose]();
      }
    });
  } finally { await rm(fixture, { recursive: true, force: true }); }
});
