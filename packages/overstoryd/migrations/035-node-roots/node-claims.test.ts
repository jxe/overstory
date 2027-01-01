import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileIdentityStore, claimHostAccountBootstrap, cancelInvitation, createInvitation, pendingInvitations, renewInvitation } from "@ovst/client";
import { resolveSnapshot, snapshotDirectory, scanNodePlacement } from "@ovst/fs";
import { serveHost } from "@ovst/overstoryd";
import { generateInviteCode, activationElement, directoryStamper, hasNodeRoot, initialPersonConfig, prepareNodeUpdates,
  ProtocolClient, resolveLogicalURL, snapshotTreeConfig } from "@ovst/protocol";
import { deviceClient, deviceSession, newTestDevice, testAccount } from "../../../../tests/helpers/devices.ts";
import { testProfileIdentity } from "../../../../tests/helpers/profile-identity.ts";
import { hostTree } from "../../../../tests/helpers/tree-config.ts";
import { rehearseHost } from "./run.ts";

test("converted host invites, claims once and activates the new member's profile", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "node-claims-"));
  const local = { hostname: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0" };
  try {
    const initial = await serveHost({ dataRoot: fixture, ...local, accounts: [testAccount("owner", "owner", { communityWriter: true })] });
    const creator = await deviceClient(initial.url, "owner");
    const { account } = await creator.account();
    const crew = await mkdtemp(join(fixture, "crew-"));
    await writeFile(join(crew, "_index.md"), `---\ntype: group\nmembers:\n  - profile: ${account.profileTree}\n---\n# Crew\n`);
    const group = await hostTree(creator, await resolveSnapshot(await snapshotDirectory(crew)),
      { parent: { tree: account.community.id, name: "~crew", kind: "group" } });
    initial.server.stop(true);
    await initial.overstoryd[Symbol.asyncDispose]();
    await rehearseHost(fixture, async dataRoot => {
      const host = await serveHost({ dataRoot, ...local, nodeRoots: true });
      try {
        const owner = await deviceClient(host.url, "owner");
        const client = new ProtocolClient(host.url);
        const identity = testProfileIdentity();
        const code = (link: string) => {
          const ref = resolveLogicalURL("/", link);
          if (ref?.kind !== "overstory" || !ref.invite) throw new Error("Missing code");
          return ref.invite;
        };
        await createInvitation(owner, "withdrawn");
        await cancelInvitation(owner, "withdrawn");
        const workspace = { tree: "/~crew" };
        const first = await createInvitation(owner, "ada", workspace);
        const inviteCode = code((await renewInvitation(owner, "ada", workspace)).link);
        expect((await pendingInvitations(owner)).map(item => item.handle)).toEqual(["ada"]);
        const open = (path: string, accept = "text/html,application/xhtml+xml,*/*;q=0.8") => fetch(host.url + path, { headers: { accept } });
        // The invitation page, for a browser and for `story`'s probe of the address.
        for (const accept of [undefined, "*/*"]) {
          const invited = await open("/~ada", accept);
          expect(invited.status).toBe(200);
          expect(invited.headers.get("overstory-profile-state")).toBe("reserved");
          expect(await invited.text()).toContain("Open in Story");
        }
        // A private tree and a name nobody holds look the same to a browser.
        const pages = await Promise.all(["/~crew", "/~nobody", "/~ada/notes"].map(async path => {
          const page = await open(path);
          expect(page.headers.get("content-type")).toStartWith("text/html");
          return [page.status, await page.text()];
        }));
        expect(pages[0]![0]).toBe(404);
        expect(pages[1]).toEqual(pages[0]!);
        expect(pages[2]).toEqual(pages[0]!);
        expect((await (await open("/~crew", "text/markdown")).json()).error).toBe("not-found");
        const profileTree = identity.profileTree;
        await expect(client.createAccountChallenge({ profileTree, inviteCode: code(first.link) })).rejects.toThrow();
        const challenge = await client.createAccountChallenge({ profileTree, inviteCode });
        const key = newTestDevice();
        const device = { id: key.device, key: key.key, label: "Test" };
        const claim = { challenge, inviteCode, publicKey: identity.publicKey, signature: identity.sign(challenge), device,
          configuration: activationElement(snapshotTreeConfig(initialPersonConfig(profileTree, device), directoryStamper(undefined, 0))) };
        await expect(client.joinAccount({ ...claim, inviteCode: code(first.link) })).rejects.toThrow();
        expect((await pendingInvitations(owner)).map(item => item.handle)).toEqual(["ada"]);
        const result = await client.joinAccount(claim);
        expect(host.overstoryd.profileCard(group).members).toContainEqual({ profile: `overstory://${profileTree}/`, handle: "ada" });
        expect(await client.joinAccount(claim)).toEqual(result);
        expect(await pendingInvitations(owner)).toEqual([]);
        expect((await open("/~ada")).headers.get("overstory-profile-state")).toBe("linked");
        const joined = new ProtocolClient(host.url, await deviceSession(host.url, key.name, profileTree));
        const config = (await joined.account()).account.configuration;
        expect(hasNodeRoot(config.root, (await joined.snapshot(config.id, config.root)).objects)).toBe(true);
        const folder = await mkdtemp(join(tmpdir(), "profile-"));
        try {
          await writeFile(join(folder, "_index.md"), "---\ntype: person\n---\n# Ada\n");
          const profile = await scanNodePlacement(folder, Date.now());
          const supply = Array.from(profile.objects.values(), bytes => ({ bytes }));
          await joined.submitNodeUpdates(profileTree, prepareNodeUpdates(profileTree, null, [{
            authoredAt: new Date().toISOString(), operations: [{ kind: "create", at: {}, value: { node: profile.root, supply } }],
          }]));
          expect((await joined.resolve("/~ada")).ref.tree).toBe(profileTree);
          expect((await open("/~ada")).headers.get("overstory-profile-state")).toBeNull();
        } finally { await rm(folder, { recursive: true, force: true }); }
      } finally {
        host.server.stop(true);
        await host.overstoryd[Symbol.asyncDispose]();
      }
    });
  } finally { await rm(fixture, { recursive: true, force: true }); }
}, 30000);

test("the first writer bootstraps a profile and runs story invite on a converted host", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "node-founder-"));
  const home = join(sandbox, "home");
  const fixture = join(sandbox, "host");
  const previous = { STORY_HOME: process.env.STORY_HOME, STORY_CREDENTIAL_STORE: process.env.STORY_CREDENTIAL_STORE };
  process.env.STORY_HOME = home;
  process.env.STORY_CREDENTIAL_STORE = "file";
  const local = { hostname: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0" };
  try {
    const profile = join(sandbox, "profile");
    const { profileTree } = await new ProfileIdentityStore().create(profile);
    const inviteCode = generateInviteCode();
    const initial = await serveHost({ dataRoot: fixture, ...local,
      community: { name: "Garden", handle: "garden", firstWriter: { handle: "joe", inviteCode } } });
    initial.server.stop(true);
    await initial.overstoryd[Symbol.asyncDispose]();
    await rehearseHost(fixture, async dataRoot => {
      const host = await serveHost({ dataRoot, ...local, nodeRoots: true });
      try {
        await claimHostAccountBootstrap({
          trees: { async openSession() { return { tree: profileTree }; }, async refreshConfiguration() {}, invalidateDescriptors() {} },
          events: { emit() {} },
        }, host.url + "/~joe", profile, "Joe", inviteCode);
        expect(host.overstoryd.get(profileTree)?.canonicalPath).toBe("/~joe");
        expect(host.overstoryd.founding()).toBe(false);
        const child = Bun.spawn(["bun", "packages/cli/src/index.ts", "invite", host.url + "/~ada"], {
          env: { ...process.env, STORY_SYNC_URL: "http://127.0.0.1:9" }, stdout: "pipe", stderr: "pipe",
        });
        expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
        expect(await new Response(child.stdout).text()).toContain("/~ada#overstory-invite=");
      } finally {
        host.server.stop(true);
        await host.overstoryd[Symbol.asyncDispose]();
      }
    });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(sandbox, { recursive: true, force: true });
  }
}, 30000);
