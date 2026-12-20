import { checkPreviousPublications } from "../../../story-sync/src/folder-sync.ts";
import { runSwiftClient } from "./swift-rehearsal.ts";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveHost } from "@ovst/overstoryd";
import { ChangeLog, FileControlStore } from "@ovst/working-tree/node";
import { UpdateCoordinator, prepareNodeScan, type AcceptedTree, TreeSession, browseSettings, alongsideStorySyncSettings, replicaSettings } from "@ovst/working-tree";
import { memorySource } from "@ovst/object-store/sources";
import { materializeTree, scanNodePlacement } from "@ovst/fs";
import { savePlacementSyncMetadata } from "@ovst/story-sync/state";
import { decodeProtocolDirectory, encodeProtocolDirectory, decodeNodeUpdateRequest, storySyncHeaders, encodeCanonicalCBOR, ProtocolTransportError, ProtocolClient, hashObject, prepareNodeUpdates, treeConfigurationID } from "@ovst/protocol";
import { StorySyncDaemon, serveStorySyncControl } from "@ovst/story-sync";
import { deviceSession, deviceClient, testAccount, testDevice } from "../../../../tests/helpers/devices.ts";
import { installAccountHome } from "../../../../tests/helpers/account-home.ts";
import { rehearseOffline, readResets } from "./rehearse.ts";

test("converted daemon publishes a staged folder and installs peer edits across restart", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "node-daemon-"));
  const home = join(sandbox, "home"), folder = join(sandbox, "community", "~owner"), source = join(sandbox, "source");
  const previous = { STORY_HOME: process.env.STORY_HOME, STORY_CREDENTIAL_STORE: process.env.STORY_CREDENTIAL_STORE };
  const local = { hostname: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0" };
  const label = "sync-converted";
  try {
    await mkdir(home);
    const owner = testAccount("owner", label, { communityWriter: true });
    const tree = owner.profileTree!;
    const configuration = treeConfigurationID(tree);
    const bases = new Map<string, { root: string; commitId: string }>();
    let community: string;
    const parent = join(sandbox, "community");
    const initial = await serveHost({ ...local, dataRoot: source, accounts: [owner] });
    try {
      const device = testDevice(label);
      const localClient = await deviceClient(initial.url, label);
      community = (await localClient.account()).account.community.id;
      await installAccountHome(home, localClient, device.device, device.seed, { [folder]: tree, [parent]: community });
      const profile = (await localClient.descriptor(tree)).tree;
      const snapshot = await localClient.snapshot(tree, profile.root);
      await materializeTree(folder, profile.root, async hash => snapshot.objects.get(hash)!);
      await savePlacementSyncMetadata(tree, { ref: profile.root, update: profile.update }, configuration);
      bases.set(tree, { root: profile.root, commitId: profile.update });
      // This device goes offline one legacy commit before the reset.
      const top = decodeProtocolDirectory(snapshot.objects.get(profile.root)!);
      const bytes = new TextEncoder().encode("before cutover");
      const file = hashObject(bytes);
      snapshot.objects.set(file, bytes);
      const entries = [...top.entries, { name: "peer.txt", file, created: 1, modified: 1 }]
        .sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
      const encoded = encodeProtocolDirectory({ ...top, entries });
      const root = hashObject(encoded);
      snapshot.objects.set(root, encoded);
      await localClient.submitUpdate(tree, profile.update, { root, objects: snapshot.objects });
    } finally {
      initial.server.stop(true);
      await initial.overstoryd[Symbol.asyncDispose]();
    }
    await expect(rehearseOffline(source, source)).rejects.toThrow("outside the source");
    await expect(rehearseOffline(source, sandbox, new Map([[tree, { commitId: bases.get(tree)!.commitId,
      root: hashObject(new Uint8Array()) }]]))).rejects.toThrow("Unknown or conflicted recovery basis");
    await expect(rehearseOffline(source, sandbox, bases)).rejects.toThrow("frozen host head");
    const report = await rehearseOffline(source, sandbox, bases, true);
    if (!report.bundle || !report.resetDigest) throw new Error("Staging did not produce a reset inventory");
    const selected = new Set([tree, community, configuration]);
    await expect(readResets(report.bundle, report.inventory, selected)).rejects.toThrow("Invalid reset inventory");
    const resets = await readResets(report.bundle, report.resetDigest, selected);
    expect(resets.size).toBe(selected.size);
    const dataRoot = join(report.bundle, "host");
    {
      const host = await serveHost({ ...local, dataRoot, nodeRoots: true });
      const client = await deviceClient(host.url, label);
      let offline = false;
      const staged = {
        convertedTrees: selected,
        resetFor: placement => placement.configurationTree === configuration && placement.endpoint === initial.url
          ? resets.get(placement.tree) : undefined,
        connections: {
          accountClientFor: async () => {
            if (offline) throw new Error("Host disconnected");
            return { client, origin: host.url, authenticated: true };
          },
          tokenFor: async () => undefined, forgetSession: async () => false,
        },
      } satisfies NonNullable<Parameters<typeof serveStorySyncControl>[1]>;
      const open = (autoSync = false) => StorySyncDaemon.openControl({ ...staged, autoSync, syncIntervalMs: 60_000 });
      let daemon: StorySyncDaemon | undefined;
      try {
        const bytes = new TextEncoder().encode("accepted during cutover");
        await client.submitNodeUpdates(tree, prepareNodeUpdates(tree, resets.get(tree)!.commitId, [{
          authoredAt: new Date().toISOString(), operations: [{ kind: "create", at: { path: ["incoming.txt"] },
            value: { file: hashObject(bytes), supply: [{ bytes }] } }],
        }]));
        const beforeRecovery = (await client.descriptor(tree)).tree;
        const parentHead = (await client.descriptor(community)).tree;
        await mkdir(folder, { recursive: true });
        const configHead = resets.get(configuration)!;
        const localEdit = join(home, "configurations", configuration, "offline.md");
        const dirty = join(folder, "peer.txt");
        await writeFile(dirty, "offline version");
        await writeFile(localEdit, "recover this");
        daemon = await open();
        await expect(daemon.synchronizeNow()).rejects.toThrow("Local changes require recovery");
        expect(daemon.trees.placementFor(configuration)?.update).toBe(configHead.previousCommit);
        expect(await readFile(localEdit, "utf8")).toBe("recover this");
        expect((await client.descriptor(configuration)).tree.update).toBe(configHead.commitId);
        await rm(localEdit);
        await expect(daemon.synchronizeNow()).rejects.toThrow("Local changes require recovery");
        expect(daemon.trees.placementFor(tree)?.update).toBe(bases.get(tree)!.commitId);
        expect(await readFile(dirty, "utf8")).toBe("offline version");
        expect((await client.descriptor(tree)).tree.update).toBe(beforeRecovery.update);
        await rm(dirty);
        await mkdir(join(folder, "offline"));
        await writeFile(join(folder, "offline", "entry.md"), "independent local work");
        await daemon.synchronizeNow();
        expect(daemon.trees.placementFor(configuration)?.update).toBe(resets.get(configuration)!.commitId);
        expect((await readFile(join(folder, "_index.md"), "utf8")).length).toBeGreaterThan(0);
        const head = (await client.descriptor(tree)).tree;
        expect(head.update).not.toBe(beforeRecovery.update);
        expect(head.conflicted).toBe(false);
        expect(await readFile(join(folder, "offline", "entry.md"), "utf8")).toBe("independent local work");
        expect(daemon.trees.placementFor(tree)?.ref).toBe(head.root);
        expect(await readFile(join(folder, "peer.txt"), "utf8")).toBe("before cutover");
        expect(await readFile(join(folder, "incoming.txt"), "utf8")).toBe("accepted during cutover");
        expect((await client.descriptor(tree)).tree.update).toBe(head.update);
        await daemon.pauseFolder(tree);
        await writeFile(join(folder, "local.md"), "First");
        await daemon[Symbol.asyncDispose]();
        daemon = await open();
        await daemon.synchronizeNow();
        expect((await client.descriptor(tree)).tree.update).toBe(head.update);
        expect(await readFile(join(folder, "local.md"), "utf8")).toBe("First");
        const preview = await daemon.pendingUpdate(tree);
        expect(preview.paused).toBe(true);
        const request = decodeNodeUpdateRequest(tree, preview.request, "json");
        expect(request.base).toBe(head.update);
        expect((await client.descriptor(tree)).tree.update).toBe(head.update);
        await daemon.resumeFolder(tree);
        const published = (await client.descriptor(tree)).tree;
        expect(published.root).not.toBe(head.root);
        expect(request.updates[0]!.operations[0]).toMatchObject({ kind: "replace", value: { node: published.root } });
        expect((await daemon.pendingUpdate(tree)).request).toBeNull();
        await daemon[Symbol.asyncDispose]();
        const control = await serveStorySyncControl({ port: 0, syncIntervalMs: 60_000 }, staged);
        daemon = control.service;
        try {
          const story = async (command: string, ...args: string[]) => {
            const cli = Bun.spawn([process.execPath, join(import.meta.dir, "../../../cli/src/index.ts"), "sync", command, folder, ...args], {
              env: { ...process.env, STORY_HOME: home, STORY_REQUIRE_HOME: "1", STORY_CREDENTIAL_STORE: "file", STORY_SYNC_URL: control.url },
              stdout: "pipe", stderr: "pipe",
            });
            const [code, output, errors] = await Promise.all([cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text()]);
            expect(code, errors).toBe(0);
            return output;
          };
          expect(await story("pause")).toContain("Paused");
          await writeFile(join(folder, "local.md"), "CLI preview");
          const summary = await story("pending");
          expect(summary).toContain("replace root sha256:");
          const pending = decodeNodeUpdateRequest(tree, JSON.parse(await story("pending", "--json")), "json");
          expect(pending.base).toBe(published.update);
          expect(summary).toContain(pending.updates[0]!.changeId);
          expect((await client.descriptor(tree)).tree.update).toBe(published.update);
          await writeFile(join(folder, "local.md"), "First");
          expect(await story("resume")).toContain("Resumed");
          expect(await story("pending")).toContain("Nothing pending");
          const local = new ProtocolClient(control.url, control.token);
          await expect(new ProtocolClient(control.url).descriptor(tree)).rejects.toThrow();
          offline = true;
          const descriptor = (await local.descriptor(tree)).tree;
          expect(descriptor.update).toBe(published.update);
          expect(descriptor.root).toBe(published.root);
          const graph = await local.snapshot(tree, descriptor.root);
          expect(graph.objects.has(descriptor.root)).toBe(true);
          const path = await local.pathRead(tree, descriptor.root, "/local");
          expect(path.has(descriptor.root)).toBe(true);
          expect(path.size).toBeLessThan(graph.objects.size);
          if (process.env.STORY_REHEARSE_SWIFT === "1") {
            await runSwiftClient("convertedAlongsideSession", {
              STORY_LOOPBACK_URL: control.url, STORY_LOOPBACK_TOKEN: control.token, STORY_LOOPBACK_TREE: tree, STORY_LOOPBACK_ROOT: descriptor.root,
            }, "OverstoryClient");
          }
          for (const settings of [browseSettings(), alongsideStorySyncSettings(local, tree), replicaSettings(memorySource(new Map()))]) {
            const session = await TreeSession.open(tree, local, settings);
            const opened = await session.openPage("/local");
            expect(opened.has(descriptor.root)).toBe(true);
            expect(await session.index.entry("/local")).toHaveProperty("node");
            expect((await session.index.entry("/incoming.txt"))?.file).toBe(hashObject(bytes));
          }
          offline = false;
          const follower = await TreeSession.open(tree, local, browseSettings(), { tree: head });
          const stop = new AbortController();
          await follower.follow(AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]), () => stop.abort())
            .catch(error => { if (!stop.signal.aborted) throw error; });
          expect(follower.current.tree.update).toBe(published.update);
          expect((await follower.openPage("/local")).has(published.root)).toBe(true);
          for (const objects of [undefined, "none"] as const) {
            const events = local.watchNodes(tree, head.update, { objects, signal: AbortSignal.timeout(5000) });
            try {
              const event = (await events.next()).value;
              if (!event || event.kind !== "tree.update") throw new Error("Missing loopback watch frame");
              expect(event.commit.commitId).toBe(descriptor.update);
              expect(event.supply.length > 0).toBe(objects !== "none");
            } finally { await events.return(undefined); }
          }
        } finally { control.server.stop(true); }
        expect(daemon.trees.placementFor(tree)?.update).toBe(published.update);
        await daemon[Symbol.asyncDispose]();
        offline = true;
        await writeFile(join(folder, "local.md"), "Unpublished");
        daemon = await open();
        expect((await daemon.acceptedTree(tree)).tree.root).toBe(published.root);
        const cold = await daemon.snapshot(tree, published.root);
        expect(cold.objects.has(published.root)).toBe(true);
        expect(await readFile(join(folder, "local.md"), "utf8")).toBe("Unpublished");
        await writeFile(join(folder, "local.md"), "First");
        await daemon[Symbol.asyncDispose]();
        offline = false;
        daemon = await open(true);
        expect(daemon.trees.placementFor(configuration)?.update).toBe(configHead.commitId);
        await daemon.synchronizeNow();
        const peer = await client.submitNodeUpdates(tree, prepareNodeUpdates(tree, published.update, [{
          authoredAt: new Date().toISOString(), operations: [
            { kind: "replace", at: { path: ["local"], range: [0, 5] }, value: "Peer" },
          ],
        }]));
        for (let i = 0; i < 100 && daemon.trees.placementFor(tree)?.update !== peer.head.commitId; i++) await Bun.sleep(50);
        expect(await readFile(join(folder, "local.md"), "utf8")).toBe("Peer");
        expect(daemon.trees.placementFor(tree)?.update).toBe(peer.head.commitId);
        await writeFile(join(folder, "local.md"), "Another");
        for (let i = 0; i < 100 && daemon.trees.placementFor(tree)?.update === peer.head.commitId; i++) await Bun.sleep(50);
        const current = (await client.descriptor(tree)).tree;
        expect(current.update).not.toBe(peer.head.commitId);
        await daemon[Symbol.asyncDispose]();
        daemon = undefined;
        await mkdir(join(folder, "note"));
        await writeFile(join(folder, "note", "_index.md"), "Offline");
        await client.submitNodeUpdates(tree, prepareNodeUpdates(tree, current.update, [{
          authoredAt: new Date().toISOString(), operations: [
            { kind: "replace", at: { path: ["local"], range: [0, 7] }, value: "Remote" },
          ],
        }]));
        // Restart through the actual helper, with the remote and local
        // changes both pending. Its authenticated control API drives sync.
        // The preload lives only in the disposable child. Kill it between
        // preserving the old inode and linking the merged replacement.
        const fault = join(sandbox, "interrupt.mjs");
        await writeFile(fault, `
          Bun.plugin({ name: "interrupt-install", setup(build) {
            build.onLoad({ filter: /node-install[.]ts$/ }, async ({ path }) => {
              const source = await Bun.file(path).text();
              const contents = source.replace("await rename(dest, original);",
                'await rename(dest, original); if (path === "local.md") process.kill(process.pid, "SIGKILL");');
              return { loader: "ts", contents };
            });
          } });
        `);
        const runHelper = async (interrupt: boolean) => {
          const helper = Bun.spawn([process.execPath, ...(interrupt ? ["--preload", fault] : []), join(import.meta.dir, "../../../story-sync/src/cli.ts"),
            "--control", "--staged", "--port", "0"], {
            env: { ...process.env, STORY_HOME: home, STORY_CREDENTIAL_STORE: "file", STORY_REQUIRE_HOME: "1" },
            stdin: new Blob([JSON.stringify({ bundle: report.bundle, digest: report.resetDigest, trees: [...selected],
              configurationTree: configuration, endpoint: initial.url, origin: host.url, token: await deviceSession(host.url, label) })]),
            stdout: "pipe", stderr: "inherit",
          });
          let timedOut = false;
          const timeout = setTimeout(() => { timedOut = true; helper.kill("SIGKILL"); }, 20000);
          try {
            let output = "", synchronized = false;
            for await (const chunk of helper.stdout) {
              output += new TextDecoder().decode(chunk);
              const url = output.match(/listening at (http:\/\/127\.0\.0\.1:\d+)(?=\s)/)?.[1];
              if (!url) continue;
              const response = await fetch(url + "/v1/sync", { method: "POST", headers: await storySyncHeaders(home) }).catch(error => {
                if (!interrupt) throw error;
                return null;
              });
              if (!response) break;
              expect(await response.json()).toEqual({ synchronized: true });
              synchronized = true;
              break;
            }
            if (interrupt) {
              expect(synchronized).toBe(false);
              await helper.exited;
              expect(timedOut).toBe(false);
              expect(helper.signalCode).toBe("SIGKILL");
              expect(await Bun.file(join(folder, "local.md")).exists()).toBe(false);
            } else expect(synchronized).toBe(true);
          } finally {
            helper.kill();
            await helper.exited;
            clearTimeout(timeout);
          }
        };
        await runHelper(true);
        const interrupted = (await client.descriptor(tree)).tree;
        await runHelper(false);
        expect((await client.descriptor(tree)).tree.update).toBe(interrupted.update);
        daemon = await open();
        const merged = (await client.descriptor(tree)).tree;
        expect(merged.conflicted).toBe(false);
        expect(await readFile(join(folder, "local.md"), "utf8")).toBe("Remote");
        expect(await readFile(join(folder, "note", "_index.md"), "utf8")).toBe("Offline");
        expect(daemon.trees.placementFor(tree)?.update).toBe(merged.update);
        await daemon.synchronizeNow();
        expect((await client.descriptor(tree)).tree.update).toBe(merged.update);
        expect(daemon.trees.placementFor(community)?.ref).toBe(parentHead.root);
        expect((await client.descriptor(community)).tree.update).toBe(parentHead.update);
        await writeFile(join(folder, "note.md"), "Collision");
        await expect(daemon.synchronizeNow()).rejects.toThrow("shadowed-body");
        expect((await client.descriptor(tree)).tree.update).toBe(merged.update);
        await daemon[Symbol.asyncDispose]();
        daemon = undefined;
        await rm(join(folder, "note.md"));
        const journal = join(sandbox, "coordinator");
        const graph = await client.snapshot(tree, merged.root);
        await writeFile(join(folder, "one.md"), "First scan");
        const first = await scanNodePlacement(folder, Date.now(), undefined, graph);
        expect(first.issues).toEqual([]);
        const base = { root: merged.root, update: merged.update, cursor: merged.update };
        const scan = prepareNodeScan(tree, { kind: "accepted", ...base }, graph, first, new Date().toISOString());
        const log = new ChangeLog(tree, journal);
        await log.retain(scan);
        await expect(checkPreviousPublications(tree, journal)).rejects.toThrow("previous publication journal");
        const installed: AcceptedTree = {
          accepted: async () => base,
          object: async hash => graph.objects.get(hash),
          install: async (next, source) => {
            expect(hashObject(await source.object(next.root))).toBe(next.root);
            Object.assign(base, next);
          },
          recordAccepted: async next => { Object.assign(base, next); },
        };
        const bodies: Uint8Array[] = [];
        const start = () => new UpdateCoordinator(tree, new ChangeLog(tree, journal), new FileControlStore(journal), {
          descriptor: client.descriptor.bind(client),
          submitUpdates: async () => { throw new Error("Tried legacy publication"); },
          submitNodeUpdates: async (id, request, options) => {
            bodies.push(encodeCanonicalCBOR(request));
            const reply = await client.submitNodeUpdates(id, request, options);
            if (bodies.length === 1) throw new ProtocolTransportError("lost reply", undefined);
            return reply;
          },
        }, installed);
        let runner = start();
        try {
          const lost = await runner.syncOnce();
          expect(lost.state, lost.detail).toBe("offline");
          await expect(checkPreviousPublications(tree, journal)).rejects.toThrow("previous publication outcome");
          expect<string>((await client.descriptor(tree)).tree.root).toBe(first.root);
          runner.close();
          await writeFile(join(folder, "two.md"), "Second scan");
          const second = await scanNodePlacement(folder, Date.now(), undefined, first);
          await log.retain(prepareNodeScan(tree, { kind: "authored", change: scan.change }, first, second, new Date().toISOString()));
          runner = start();
          const done = await runner.syncOnce();
          expect(done.state, done.detail).toBe("current");
          expect(done.pending).toBe(0);
          const retained = await new ChangeLog(tree, journal).retained();
          expect(retained.length).toBeGreaterThan(0);
          await checkPreviousPublications(tree, journal);
          expect(await new ChangeLog(tree, journal).retained()).toEqual(retained);
          expect(bodies.length).toBe(3);
          expect(bodies[1]).toEqual(bodies[0]);
          expect<string>(base.root).toBe(second.root);
          expect<string>((await client.descriptor(tree)).tree.root).toBe(second.root);
        } finally { runner.close(); }
      } finally {
        await daemon?.[Symbol.asyncDispose]();
        host.server.stop(true);
        await host.overstoryd[Symbol.asyncDispose]();
      }
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(sandbox, { recursive: true, force: true });
  }
}, 180_000);
