import { checkPlacements } from "./check-placements.ts";
import { resetControl } from "../../../story-sync/src/cli.ts";
import { compareReset } from "./compare.ts";
import { applyReset } from "./apply.ts";
import { expect, test } from "bun:test";
import { parseDocument } from "yaml";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveHost } from "@ovst/overstoryd";
import { placementsFilePath } from "@ovst/client";
import { storySyncHeaders, hashObject, ProtocolTransportError, treeConfigurationID } from "@ovst/protocol";
import { serveStorySyncControl, StorySyncDaemon } from "@ovst/story-sync";
import { savePlacementSyncMetadata } from "@ovst/story-sync/state";
import { scanNodePlacement } from "@ovst/fs";
import { FileControlStore } from "@ovst/working-tree/node";
import { checkPreviousPublications, folderStateRoot } from "../../../story-sync/src/folder-sync.ts";
import { deviceClient, testAccount, testDevice } from "../../../../tests/helpers/devices.ts";
import { installAccountHome } from "../../../../tests/helpers/account-home.ts";
import { rehearseOffline, readResets } from "./rehearse.ts";

test("an uncertain legacy publication settles under its original identity before resetting history", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "recover-"));
  const home = join(sandbox, "home"), folder = join(sandbox, "folder"), dataRoot = join(sandbox, "source");
  const previous = { STORY_HOME: process.env.STORY_HOME, STORY_CREDENTIAL_STORE: process.env.STORY_CREDENTIAL_STORE };
  const local = { hostname: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0" };
  const label = "recover-device", owner = testAccount("owner", label, { communityWriter: true });
  const tree = owner.profileTree!, configuration = treeConfigurationID(tree);
  try {
    const bases = new Map<string, { commitId: string; root: string }>();
    const host = await serveHost({ ...local, dataRoot, accounts: [owner] });
    const origin = host.url;
    try {
      const client = await deviceClient(host.url, label), device = testDevice(label);
      await installAccountHome(home, client, device.device, device.seed, { [folder]: tree });
      const state = folderStateRoot(tree);
      const manifest = join(sandbox, "placements.json");
      const exportBases = async () => {
        const command = Bun.spawn([process.execPath, join(import.meta.dir, "placement-bases.ts"), host.url, manifest], {
          env: { ...process.env, STORY_REQUIRE_HOME: "1" }, stdout: "ignore", stderr: "pipe",
        });
        return { code: await command.exited, error: await new Response(command.stderr).text() };
      };
      const submit = client.submitUpdates.bind(client);
      let lost = false;
      const attempts: string[] = [];
      client.submitUpdates = async (id, request, options) => {
        if (id === tree) attempts.push(JSON.stringify(request));
        const reply = await submit(id, request, options);
        if (id === tree && !lost) throw new ProtocolTransportError("lost reply", undefined);
        return reply;
      };
      const open = () => StorySyncDaemon.openControl({ autoSync: false, connections: {
        accountClientFor: async () => ({ client, authenticated: true, origin: host.url }),
        tokenFor: async () => undefined, forgetSession: async () => false,
      } });
      const first = await open();
      try {
        await first.synchronizeNow();
        await writeFile(join(folder, "work.md"), "first");
        for (let pass = 0; pass < 5 && !attempts.length; pass++) {
          try { await first.synchronizeNow(); } catch (error) {
            if (!attempts.length) throw error;
          }
        }
        expect(attempts).toHaveLength(1);
        await expect(checkPreviousPublications(tree, state)).rejects.toThrow("previous publication outcome");
      } finally { await first[Symbol.asyncDispose](); }
      const blocked = await exportBases();
      expect(blocked.code).not.toBe(0);
      expect(blocked.error).toContain("previous publication outcome");
      expect(await Bun.file(manifest).exists()).toBe(false);
      const frozen = (await new FileControlStore(state).load()).attempt;
      expect(frozen?.tree).toBe(tree);
      const accepted = (await client.descriptor(tree)).tree;
      lost = true;
      const resumed = await open();
      try {
        await resumed.synchronizeNow();
        expect(attempts.at(-1)).toBe(attempts[0]);
        expect(attempts.length).toBeGreaterThan(1);
        expect((await client.descriptor(tree)).tree.update).toBe(accepted.update);
        expect(resumed.trees.placementFor(tree)?.update).toBe(accepted.update);
        await checkPreviousPublications(tree, state);
      } finally { await resumed[Symbol.asyncDispose](); }
      const exported = await exportBases();
      expect(exported.code, exported.error).toBe(0);
      const rows = await Bun.file(manifest).json();
      expect(rows).toHaveLength(2);
      for (const row of rows) bases.set(row.tree, { commitId: row.update, root: row.ref });
      expect(rows).toContainEqual({ tree, ref: accepted.root, update: accepted.update });
    } finally { host.server.stop(true); await host.overstoryd[Symbol.asyncDispose](); }
    async function manifest(name: string) {
      const path = join(sandbox, name);
      const writer = Bun.spawn([process.execPath, join(import.meta.dir, "../tools/authored-manifest.ts"), "write", path, folder],
        { stdout: "ignore", stderr: "inherit" });
      expect(await writer.exited).toBe(0);
      return path;
    }
    const before = await manifest("before.json");
    const report = await rehearseOffline(dataRoot, sandbox, bases);
    const paths = join(sandbox, "folders.json");
    const offline = join(sandbox, "offline.json");
    const inventory = Bun.spawn([process.execPath, join(import.meta.dir, "placement-bases.ts"), "--single-home", offline, paths], {
      env: { ...process.env, STORY_HOME: home, STORY_REQUIRE_HOME: "1", STORY_CREDENTIAL_STORE: "file" }, stderr: "inherit",
    });
    expect(await inventory.exited).toBe(0);
    expect(await Bun.file(offline).json()).toHaveLength(2);
    const folders = await Bun.file(paths).json();
    expect(await checkPlacements(report.bundle!, report.resetDigest!, folders)).toEqual({ verified: 2 });
    const selected = new Set([tree, configuration]);
    const resets = await readResets(report.bundle!, report.resetDigest!, selected);
    const rollback = join(sandbox, "rollback");
    await cp(dataRoot, rollback, { recursive: true });
    const wrong = hashObject(new Uint8Array());
    await expect(applyReset(dataRoot, wrong)).rejects.toThrow("differ from rehearsal");
    const result = await applyReset(dataRoot, report.resetDigest!);
    expect(result.migrated).toBe(true);
    expect((await applyReset(dataRoot, report.resetDigest!)).migrated).toBe(false);
    await expect(applyReset(dataRoot, wrong)).rejects.toThrow("another reset");
    expect((await compareReset(rollback, dataRoot)).trees).toBe(report.trees);
    await expect(serveHost({ ...local, dataRoot, nodeRoots: true, resetDigest: wrong })).rejects.toThrow("approved reset");
    const converted = await serveHost({ ...local, port: Number(new URL(origin).port), publicOrigin: origin, dataRoot, nodeRoots: true, resetDigest: report.resetDigest! });
    try {
      const reportFile = join(sandbox, "report.json");
      await writeFile(reportFile, JSON.stringify(result));
      const client = await deviceClient(converted.url, label);
      const bundle = join(home, ".state", "reset-035");
      expect(await resetControl()).toBeUndefined();
      await cp(join(report.bundle!, "reset.json"), join(bundle, "reset.json"));
      const config = join(bundle, "control.json");
      await writeFile(config, JSON.stringify({ origin, digest: wrong }));
      await expect(resetControl()).rejects.toThrow("Invalid reset inventory");
      await writeFile(config, JSON.stringify({ origin, digest: report.resetDigest }));
      const options = await resetControl();
      expect(options?.convertedTrees).toEqual(selected);
      {
        await using daemon = await StorySyncDaemon.openControl({ autoSync: false, ...options });
        await writeFile(join(folder, "work.md"), "edited during freeze");
        await expect(checkPlacements(report.bundle!, report.resetDigest!, folders)).rejects.toThrow("Placement differs");
        await expect(daemon.synchronizeNow()).rejects.toThrow("Local changes require recovery");
        expect(await readFile(join(folder, "work.md"), "utf8")).toBe("edited during freeze");
        expect((await client.descriptor(tree)).tree.update).toBe(resets.get(tree)!.commitId);
        await writeFile(join(folder, "work.md"), "first");
        await daemon.synchronizeNow();
        expect(daemon.trees.placementFor(tree)?.update).toBe(resets.get(tree)!.commitId);
        expect((await client.descriptor(tree)).tree.update).toBe(resets.get(tree)!.commitId);
        expect(await readFile(join(folder, "work.md"), "utf8")).toBe("first");
      }
      const app = process.env.STORY_REHEARSE_MAC_APP;
      const cli = process.env.STORY_REHEARSE_CLI;
      const command = cli ? [cli, "daemon", "run"] : app
        ? [join(app, "Contents/MacOS/story-sync"), join(app, "Contents/Resources/story-sync/story-sync.js")]
        : [process.execPath, join(import.meta.dir, "../../../story-sync/src/cli.ts")];
      const helper = Bun.spawn([...command, "--control", "--port", "0"], {
        env: { ...process.env, STORY_HOME: home, STORY_REQUIRE_HOME: "1", STORY_CREDENTIAL_STORE: "file", STORY_SYNC_RUNNER: "0" },
        stdout: "pipe", stderr: "inherit",
      });
      const timeout = setTimeout(() => helper.kill("SIGKILL"), 20000);
      try {
        let output = "";
        const reader = helper.stdout.getReader();
        while (!output.includes("listening at ") || !output.endsWith("\n")) {
          const { done, value } = await reader.read();
          if (done) throw new Error("Control helper exited during startup");
          output += new TextDecoder().decode(value);
        }
        const url = output.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
        if (!url) throw new Error("Missing loopback address");
        const synchronize = async () => {
          const response = await fetch(url + "/v1/sync", { method: "POST", headers: await storySyncHeaders(home) });
          expect(await response.json()).toEqual({ synchronized: true });
        };
        await synchronize();
        const verify = Bun.spawn([process.execPath, join(import.meta.dir, "../tools/verify.ts"), converted.url, reportFile, "--sync", url,
          "--bases", join(sandbox, "placements.json"), "--manifest", before, await manifest("after.json")],
          { env: { ...process.env, STORY_HOME: home, STORY_REQUIRE_HOME: "1" }, stdout: "pipe", stderr: "inherit" });
        const verification = await new Response(verify.stdout).text();
        expect(await verify.exited, verification).toBe(0);
        expect(JSON.parse(verification).publicReads).toBeGreaterThan(0);
        expect(JSON.parse(verification).localReads).toBeGreaterThan(0);
        const probe = join(folder, "roundtrip.md");
        const pageURL = origin + "/@@" + tree + "/roundtrip";
        const read = () => fetch(pageURL, { headers: { accept: "text/markdown" } });
        await writeFile(probe, "Rehearsal only");
        await synchronize();
        expect((await client.descriptor(tree)).tree.update).not.toBe(resets.get(tree)!.commitId);
        expect(await (await read()).text()).toContain("Rehearsal only");
        await rm(probe);
        await synchronize();
        expect((await read()).status).toBe(404);
      } finally {
        helper.kill();
        await helper.exited;
        clearTimeout(timeout);
      }
      // A tree placed since the reset isn't in its inventory. It syncs at once, and after a restart.
      const later = join(sandbox, "later");
      await mkdir(later);
      await writeFile(join(later, "_index.md"), "# Later\n");
      const serve = async (run: () => Promise<void>, args = [later, origin + "/~owner/later"]) => {
        const control = await serveStorySyncControl({ port: 0 }, (await resetControl())!);
        try {
          const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../../cli/src/index.ts"), "place", ...args], {
            env: { ...process.env, STORY_SYNC_URL: control.url }, stdout: "ignore", stderr: "pipe",
          });
          expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
          await control.service.synchronizeNow();
          await run();
        } finally { control.server.stop(true); await control.service[Symbol.asyncDispose](); }
      };
      let added = "";
      await serve(async () => {
        added = (await client.resolve("/~owner/later")).ref.tree;
        expect(added).not.toBe(tree);
      });
      await writeFile(join(later, "_index.md"), "# Edited later\n");
      expect((await resetControl())!.convertedTrees).toEqual(selected);
      await serve(async () => {
        const head = (await client.descriptor(added)).tree;
        expect((await scanNodePlacement(later, 1, undefined, await client.snapshot(added, head.root))).root).toBe(head.root);
      });
      // A refused change holds up only its own folder, and only until the folder is put right.
      {
        await using daemon = await StorySyncDaemon.openControl({ autoSync: false, ...(await resetControl())! });
        const before = (await client.descriptor(added)).tree.update;
        await writeFile(join(later, "_index.md"), "# Words an older host can't read\n");
        await writeFile(join(folder, "beside.md"), "Still syncing\n");
        const host = converted.overstoryd, submit = host.submitNodeUpdate;
        let asked = 0;
        const older = async (...args: Parameters<typeof submit>) => {
          if (args[0] !== added) return submit.apply(host, args);
          asked++;
          const head = host.currentUpdate(added)!;
          return { rejected: true as const, details: { kind: "server-update" as const, completed: [], failedIndex: 0,
            head: { tree: added, commitId: head.id, root: head.root, previous: null, acceptedAt: "", conflicted: false },
            conflicts: [{ path: "/", reason: "Unknown word" }] } } as unknown as Awaited<ReturnType<typeof submit>>;
        };
        host.submitNodeUpdate = older;
        for (let i = 0; i < 2; i++) await daemon.synchronizeNow();
        // Asked once: nothing has changed since.
        expect(asked).toBe(1);
        expect((await client.descriptor(added)).tree.update).toBe(before);
        expect((await (await fetch(origin + "/@@" + tree + "/beside", { headers: { accept: "text/markdown" } })).text())).toContain("Still syncing");
        await writeFile(join(later, "_index.md"), "# Another try\n");
        await daemon.synchronizeNow();
        expect(asked).toBe(2);
        host.submitNodeUpdate = submit;
        await writeFile(join(later, "_index.md"), "# Words every host can read\n");
        await daemon.synchronizeNow();
        const fixed = (await client.descriptor(added)).tree.update;
        expect(fixed).not.toBe(before);
        // Once the host is updated, a restart asks again with the folder as it is.
        host.submitNodeUpdate = older;
        await writeFile(join(later, "_index.md"), "# Edited later\n");
        await daemon.synchronizeNow();
        host.submitNodeUpdate = submit;
      }
      {
        await using daemon = await StorySyncDaemon.openControl({ autoSync: false, ...(await resetControl())! });
        await rm(join(folder, "beside.md"));
        await daemon.synchronizeNow();
        const head = (await client.descriptor(added)).tree;
        expect((await scanNodePlacement(later, 1, undefined, await client.snapshot(added, head.root))).root).toBe(head.root);
      }
      // An emptied folder never empties its tree.
      const accepted = (await client.descriptor(added)).tree;
      await rm(join(later, "_index.md"));
      {
        await using daemon = await StorySyncDaemon.openControl({ autoSync: false, ...(await resetControl())! });
        await expect(daemon.synchronizeNow()).rejects.toThrow("The folder is empty but its tree isn't");
      }
      // Nor does placing the tree again somewhere else: it is checked out there.
      const placements = placementsFilePath();
      const document = parseDocument(await readFile(placements, "utf8"));
      expect(document.deleteIn([configuration, await realpath(later)])).toBe(true);
      await writeFile(placements, document.toString());
      const again = join(sandbox, "again");
      await serve(async () => {
        expect(await readFile(join(again, "_index.md"), "utf8")).toContain("# Edited later");
      }, [origin + "/~owner/later", again]);
      expect((await client.descriptor(added)).tree).toMatchObject({ root: accepted.root, update: accepted.update });
      // One last synced before the reset still holds the older format, so it is refused.
      await savePlacementSyncMetadata(added, { ref: resets.get(tree)!.previousRoot, update: resets.get(tree)!.previousCommit }, configuration);
      await expect(resetControl()).rejects.toThrow("Missing placement in reset inventory");
    } finally { converted.server.stop(true); await converted.overstoryd[Symbol.asyncDispose](); }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(sandbox, { recursive: true, force: true });
  }
}, 60000);
