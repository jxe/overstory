import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSnapshot, snapshotDirectory } from "@ovst/fs";
import { hostTree } from "../../../../tests/helpers/tree-config.ts";
import { CollectionProjections, NodePublication } from "@ovst/story-sync/state";
import { serveStorySyncControl, StorySyncDaemon } from "@ovst/story-sync";
import { accountProtocolClient, claimHostAccountBootstrap, connectPlacementAccount, createInvitation, pendingInvitations, ProfileIdentityStore } from "@ovst/client";
import { serveHost, type HostBootstrapAccount } from "@ovst/overstoryd";
import { HostAccountStore, HostPlacementStore, canonicalCBORHash, encodeNodeRoot, hashObject, hasNodeRoot, prepareNodeUpdates, ProtocolClient,
  resolveLogicalURL, treeConfigurationID } from "@ovst/protocol";
import { deviceClient, deviceSession, testAccount } from "../../../../tests/helpers/devices.ts";
import { testProfileIdentity } from "../../../../tests/helpers/profile-identity.ts";
import { rehearseHost } from "./run.ts";
import { applyReset } from "./apply.ts";

async function converted(dataRoot: string, accounts: HostBootstrapAccount[],
  setup?: (host: Awaited<ReturnType<typeof serveHost>>) => Promise<void>) {
  const local = { hostname: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0" };
  const initial = await serveHost({ ...local, dataRoot, accounts });
  try { await setup?.(initial); } finally { await stop(initial); }
  let resetDigest = "";
  await rehearseHost(dataRoot, async (_, __, resets) => {
    resetDigest = canonicalCBORHash({ from: 34, to: 35, heads: Array.from(resets, ([tree, head]) => ({ tree, ...head })) });
  });
  await applyReset(dataRoot, resetDigest);
  const open = () => serveHost({ ...local, dataRoot, nodeRoots: true, resetDigest,
    publicOrigin: initial.url, port: Number(new URL(initial.url).port) });
  return open;
}

async function stop(host: Awaited<ReturnType<typeof serveHost>>) {
  host.server.stop(true);
  await host.overstoryd[Symbol.asyncDispose]();
}

test("a converted placement host admits the invited home profile and activates its private root", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "placement-035-"));
  const identity = testProfileIdentity();
  const { profileTree } = identity;
  try {
    const other = testProfileIdentity();
    const openHome = await converted(join(sandbox, "home"), [
      { ...testAccount("ada", "ada-device"), profileTree },
      { ...testAccount("bob", "bob-device"), profileTree: other.profileTree },
    ]);
    let group = "";
    const openPlacement = await converted(join(sandbox, "placement"), [testAccount("owner", "placement-owner")], async initial => {
      const client = await deviceClient(initial.url, "placement-owner");
      const { account } = await client.account();
      const folder = await mkdtemp(join(sandbox, "crew-"));
      await writeFile(join(folder, "_index.md"), `---\ntype: group\nmembers:\n  - profile: ${account.profileTree}\n---\n# Crew\n`);
      group = await hostTree(client, await resolveSnapshot(await snapshotDirectory(folder)),
        { parent: { tree: account.community.id, name: "~crew", kind: "group" } });
    });
    const home = await openHome();
    let host = await openPlacement();
    try {
      const owner = await deviceClient(host.url, "placement-owner");
      const client = new ProtocolClient(host.url);
      const profile = home.url + "/~ada";
      const link = resolveLogicalURL("/", (await createInvitation(owner, "guest", { tree: "/~crew" })).link);
      if (link?.kind !== "overstory" || !link.invite) throw new Error("Missing code");
      const inviteCode = link.invite;
      const challenge = await client.createAccountChallenge({ profileTree, inviteCode, profile });
      const request = { challenge, inviteCode, publicKey: identity.publicKey, signature: identity.sign(challenge) };
      await expect(client.acceptInvitationAsPlacement({ ...request, inviteCode: "invalidInviteCode_1234" })).rejects.toThrow();
      expect((await pendingInvitations(owner)).map(item => item.handle)).toEqual(["guest"]);
      const wrong = await client.createAccountChallenge({ profileTree: other.profileTree, inviteCode, profile });
      await expect(client.acceptInvitationAsPlacement({ challenge: wrong, inviteCode,
        publicKey: other.publicKey, signature: other.sign(wrong) })).rejects.toThrow("does not name the profile");
      expect(host.overstoryd.account(profileTree)).toBeNull();
      const account = await client.acceptInvitationAsPlacement(request);
      const id = account.placementRoot.id;
      expect(account).toMatchObject({ profileTree, homeHost: home.url, handle: "guest", placementRoot: { path: "/~guest", tree: null } });
      expect((await client.acceptInvitationAsPlacement(request)).placementRoot.id).toBe(id);
      expect(await pendingInvitations(owner)).toEqual([]);
      expect(host.overstoryd.pinnedProfile(group, profile)).toBe(profileTree);
      expect(host.overstoryd.profileCard(group).members).toContainEqual({ handle: "guest", profile });
      const guest = new ProtocolClient(host.url, await deviceSession(host.url, "ada-device", profileTree));
      const config = (await guest.descriptor(treeConfigurationID(id))).tree;
      expect(hasNodeRoot(config.root, (await guest.snapshot(config.id, config.root)).objects)).toBe(true);
      await expect(guest.descriptor(treeConfigurationID(profileTree))).rejects.toThrow();
      const bytes = encodeNodeRoot({ meta: { created: 0, modified: 0 } });
      const update = prepareNodeUpdates(id, null, [{ authoredAt: new Date().toISOString(),
        operations: [{ kind: "create", at: {}, value: { node: hashObject(bytes), supply: [{ bytes }] } }] }]);
      await expect(owner.submitNodeUpdates(id, update)).rejects.toThrow();
      const folder = await mkdtemp(join(sandbox, "folder-"));
      await writeFile(join(folder, "_index.md"), "# Ada's shared notes");
      const journal = new NodePublication(join(sandbox, "publication.sqlite3"));
      try {
        await journal.synchronize(guest, { tree: id, path: folder, configurationTree: treeConfigurationID(profileTree),
          endpoint: host.url, access: "write" }, undefined, folder, new CollectionProjections(), async next => {
          expect(next.tree).toBe(id);
          expect(next.update).toBeTruthy();
        });
      } finally { journal.close(); }
      expect((await guest.resolve("/~guest")).ref.tree).toBe(id);
      await stop(host);
      host = await openPlacement();
      expect((await guest.placementAccount()).account.placementRoot.tree?.id).toBe(id);
      const community = (await owner.account()).account.community;
      expect(host.overstoryd.pinnedProfile(community.id, profile)).toBe(profileTree);
      // A community administrator may also reserve the locator directly.
      const member = { handle: "visitor", profile: home.url + "/~bob" };
      const edit = async (kind: "create" | "remove") => {
        const head = (await owner.descriptor(community.id)).tree;
        return owner.submitNodeUpdates(head.id, prepareNodeUpdates(head.id, head.update, [{
          authoredAt: new Date().toISOString(), onlyIfHeadIs: head.update,
          operations: [{ kind, at: { field: "members", member } }],
        }]));
      };
      await edit("create");
      const visitor = new ProtocolClient(host.url, await deviceSession(host.url, "bob-device", other.profileTree));
      expect((await visitor.placementAccount()).account.placementRoot.path).toBe("/~visitor");
      await edit("remove");
      await expect(visitor.placementAccount()).rejects.toThrow();
      expect(host.overstoryd.pinnedProfile(community.id, member.profile)).toBeNull();
    } finally { await stop(host); await stop(home); }
  } finally { await rm(sandbox, { recursive: true, force: true }); }
}, 30000);

for (const reserved of [false, true]) test(`story place across converted hosts with ${reserved ? "first-use enrollment and reset control" : "an invitation"}`, async () => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), "placement-client-")));
  const previous = { STORY_HOME: process.env.STORY_HOME, STORY_CREDENTIAL_STORE: process.env.STORY_CREDENTIAL_STORE };
  process.env.STORY_HOME = join(sandbox, "state");
  process.env.STORY_CREDENTIAL_STORE = "file";
  try {
    const { profileTree } = await new ProfileIdentityStore().create(join(sandbox, "profile"));
    const configurationTree = treeConfigurationID(profileTree);

    const openHome = await converted(join(sandbox, "home"), [testAccount("founder", "home-owner")]);
    const openPlacement = await converted(join(sandbox, "host"), [testAccount("owner", "host-owner")]);
    const home = await openHome();
    const host = await openPlacement();
    try {
      const store = new HostAccountStore(configurationTree);
      const invitation = await createInvitation(await deviceClient(home.url, "home-owner"), "ada");
      const ref = resolveLogicalURL("/", invitation.link);
      if (ref?.kind !== "overstory" || !ref.invite) throw new Error("Missing invitation");
      await claimHostAccountBootstrap({
        trees: { async openSession() { return { tree: profileTree }; }, async refreshConfiguration() {}, invalidateDescriptors() {} },
        events: { emit() {} },
      }, home.url + "/~ada", join(sandbox, "profile"), "Ada", ref.invite);
      const before = await store.safe();
      const owner = await deviceClient(host.url, "host-owner");
      const account = host.url + "/~visitor";
      if (reserved) {
        const { community } = (await owner.account()).account;
        const member = { handle: "visitor", profile: home.url + "/~ada" };
        await owner.submitNodeUpdates(community.id, prepareNodeUpdates(community.id, community.update, [{
          authoredAt: new Date().toISOString(), operations: [{ kind: "create", at: { field: "members", member } }],
        }]));
      } else {
        const { link } = await createInvitation(owner, "visitor");
        await connectPlacementAccount(link);
      }
      const folder = await mkdtemp(join(sandbox, "notes-"));
      await writeFile(join(folder, "_index.md"), "# Visitor notes\n");
      const story = async (...args: string[]) => {
        const daemon = await serveStorySyncControl({ port: 0 }, reserved ? {
          resetOrigin: home.url, convertedTrees: new Set([configurationTree, profileTree]), resetFor: () => undefined,
        } : undefined);
        try {
          const child = Bun.spawn(["bun", "packages/cli/src/index.ts", ...args], {
            env: { ...process.env, STORY_SYNC_URL: args[0] === "agent" ? undefined : daemon.url, CLAUDE_CONFIG_DIR: join(sandbox, "claude"),
              STORY_CLOUD_HOME: join(sandbox, "cloud-sessions") }, stdout: "pipe", stderr: "pipe",
          });
          expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
          return await new Response(child.stdout).text();
        } finally { daemon.server.stop(true); await daemon.service[Symbol.asyncDispose](); }
      };
      expect(await story("place", folder, account)).toContain(folder);
      const record = (await new HostPlacementStore(configurationTree, host.url).safe())!;
      expect(record).toMatchObject({ origin: host.url, account, homeHost: home.url, configurationTree, profileTree });
      expect((await connectPlacementAccount(host.url)).record.placementRoot).toBe(record.placementRoot);
      expect(host.overstoryd.get(record.placementRoot)?.canonicalPath).toBe("/~visitor");
      const { client } = await accountProtocolClient({ configurationTree, origin: host.url }, { required: true });
      const firstRoot = (await client.descriptor(record.placementRoot)).tree.root;
      await writeFile(join(folder, "_index.md"), "# Edited notes\n");
      expect(await story("place", folder, record.account)).toContain(folder);
      expect((await client.descriptor(record.placementRoot)).tree.root).not.toBe(firstRoot);
      const childPath = await mkdtemp(join(sandbox, "child-"));
      await writeFile(join(childPath, "_index.md"), "# Child\n");
      expect(await story("place", childPath, record.account + "/child")).toContain(childPath);
      const child = (await client.resolve("/~visitor/child")).ref.tree;
      const head = (await client.descriptor(child)).tree;
      expect(head.canonical?.path).toBe("/~visitor/child");
      const bytes = new TextEncoder().encode("From the host\n");
      await client.submitNodeUpdates(child, prepareNodeUpdates(child, head.update, [{
        authoredAt: new Date().toISOString(), operations: [{ kind: "create", at: { path: ["remote.txt"] },
          value: { file: hashObject(bytes), supply: [{ bytes }] } }],
      }]));
      // A new run knows the tree holds node roots before it has asked any host.
      const restarted = await StorySyncDaemon.openControl({ autoSync: false });
      expect(restarted.usesNodeRoots(child)).toBe(true);
      await restarted[Symbol.asyncDispose]();
      const communityPath = await mkdtemp(join(sandbox, "community-"));
      expect(await story("place", host.url + "/", communityPath)).toContain(communityPath);
      expect(await readFile(join(childPath, "remote.txt"), "utf8")).toBe("From the host\n");
      expect(await readFile(join(communityPath, "_index.md"), "utf8")).toContain(home.url + "/~ada");
      if (!reserved) {
        // An agent's own checkout is ready, and its work sent, against a host that serves node roots.
        const notes = await mkdtemp(join(sandbox, "agent-"));
        await writeFile(join(notes, "_index.md"), "# Before the run\n");
        await story("place", notes, home.url + "/~ada/agent");
        const bundle = (await story("agent", "create", "--place", home.url + "/~ada/agent", "checkout")).trim();
        expect(await story("agent", "run", bundle, "--root", join(sandbox, "run"), "--timeout", "15s", "--",
          "sh", "-c", "cat checkout/_index.md; echo '# From the agent' > checkout/new.md")).toContain("# Before the run");
        const agent = await accountProtocolClient({ configurationTree, origin: home.url }, { required: true });
        const { ref } = await agent.client.resolve("/~ada/agent");
        const { root } = (await agent.client.descriptor(ref.tree)).tree;
        expect([...(await agent.client.snapshot(ref.tree, root)).objects.values()]
          .some(bytes => new TextDecoder().decode(bytes).includes("# From the agent"))).toBe(true);
      }
      expect(await store.safe()).toEqual(before);
      expect(host.overstoryd.get(configurationTree)).toBeNull();
    } finally { await stop(host); await stop(home); }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(sandbox, { recursive: true, force: true });
  }
}, 30000);

test("a staged copy refuses remote reservations before looking up the home host", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "placement-staged-"));
  const local = { hostname: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0" };
  let requests = 0;
  const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;
    return new Response(null, { status: 404 });
  } });
  try {
    await stop(await serveHost({ dataRoot, ...local, accounts: [testAccount("owner", "staged-owner")] }));
    await rehearseHost(dataRoot, async scratch => {
      const staged = await serveHost({ ...local, dataRoot: scratch, nodeRoots: true });
      try {
        const owner = await deviceClient(staged.url, "staged-owner");
        const { community } = (await owner.account()).account;
        const member = { handle: "visitor", profile: peer.url.origin + "/~ada" };
        await expect(owner.submitNodeUpdates(community.id, prepareNodeUpdates(community.id, community.update, [{
          authoredAt: new Date().toISOString(), operations: [{ kind: "create", at: { field: "members", member } }],
        }]))).rejects.toThrow();
        expect(requests).toBe(0);
        expect((await owner.descriptor(community.id)).tree.update).toBe(community.update);
      } finally { await stop(staged); }
    });
  } finally { peer.stop(true); await rm(dataRoot, { recursive: true, force: true }); }
}, 30000);
