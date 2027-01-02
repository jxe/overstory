import { fixturePath, rehearseEditor } from "./editor-rehearsal.ts";
import { runSwiftClient } from "./swift-rehearsal.ts";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { serveHost } from "@ovst/overstoryd";
import { encodeProtocolPage, prepareNodeUpdates, decodeProtocolDirectory, encodeProtocolDirectory, hashObject } from "@ovst/protocol";
import { deviceClient, deviceSession, testAccount } from "../../../../tests/helpers/devices.ts";
import { collectionDirectory, idRow } from "../../../../tests/support/collection-trees.ts";
import { rehearseHost } from "./run.ts";

async function* events(response: Response): AsyncGenerator<{ event: string; data: any }> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = /^event: (.*)$/m.exec(frame)?.[1];
        const data = /^data: (.*)$/m.exec(frame)?.[1];
        if (event && data) yield { event, data: JSON.parse(data) };
      }
    }
  } finally { await reader.cancel().catch(() => {}); }
}

async function nextResult(stream: AsyncGenerator<{ event: string; data: any }>): Promise<any> {
  const timeout = Bun.sleep(10_000).then(() => { throw new Error("Timed out waiting for a view result"); });
  while (true) {
    const next = await Promise.race([stream.next(), timeout]);
    if (next.done) throw new Error("The view stream closed");
    if (next.value.event === "result") return next.value.data;
  }
}

test("converted schema subscriptions follow accepted child changes", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "arbor-034-"));
  try {
    let community = "";
    const host = await serveHost({ dataRoot: fixture, hostname: "127.0.0.1", port: 0,
      publicOrigin: "http://127.0.0.1:0", accounts: [testAccount("owner", "migration-test", { communityWriter: true })] });
    try {
      const client = await deviceClient(host.url, "migration-test");
      const tree = (await client.account()).account.community.id;
      community = tree;
      const head = (await client.descriptor(tree)).tree;
      const { objects } = await client.snapshot(tree, head.root);
      const top = decodeProtocolDirectory(objects.get(head.root)!);
      const games = collectionDirectory("main table Game:\n  name: unique Text\n  lists: List[]\n\ntable List:\n  name: Text as title and path\n  about: Markdown?\n  games: ordered Game[] (inverse Game.lists[])\n\nmutation describe(l: List, about: Markdown?):\n  l.about = about\n\nmutation renameList(l: List, name: Text):\n  l.name = name\n\nview Games() {\n  games: { name } for={g in Game} orderBy={g.name}\n}\n\nmutation rename(g: Game, name: Text):\n  g.name = name\n\nview(tab) for g in Game where g.name != \"Hex\":\n  <Column>\n    <Text style=\"heading\">Page of {g.name}</Text>\n    <Link to={l} for={l in g.lists}>{l.name}</Link>\n    <Text>{tab ?? \"no tab\"}</Text>\n  </Column>\n\ntable Person:\n  ...\n  nickname: Text?\n  seen: Int = 0\n\nmutation nick(name: Text):\n  me.nickname = name\n\nview for p in Person where p = me:\n  <Column>\n    <Text>Me: {p.nickname ?? \"none\"}, seen {p.seen}</Text>\n    <Link to={p}>mine</Link>\n    <Link to={p.profile}>profile</Link>\n  </Column>\n", { Game: [idRow("g", { name: "Go" }), idRow("h", { name: "Hex" })], List: [idRow("f", { name: "Favorites" })] }, objects);
      const feed = new TextEncoder().encode("import games/schema.beetle\n\nview():\n  <Row>\n    <Text>Standalone</Text>\n    <Link to={g} for={g in Game}>{g.name}</Link>\n  </Row>\n\nview List(wanted: Text) {\n  names: { name } for={g in Game} where={g.name == wanted}\n}\n");
      const today = encodeProtocolPage({ type: "page", id: "today", properties: [],
        body: new TextEncoder().encode("# Today\n\n```view\n<Text>Today: {count(page.children)}</Text>\n```\n") });
      objects.set(hashObject(feed), feed);
      objects.set(hashObject(today), today);
      const note = encodeProtocolPage({ type: "page", id: "note", properties: [],
        body: new TextEncoder().encode("Nested note") });
      objects.set(hashObject(note), note);
      const archive = encodeProtocolDirectory({ type: "directory", entries: [
        { name: "Note.md", page: hashObject(note), created: 1, modified: 1 },
      ] });
      objects.set(hashObject(archive), archive);
      const sample = new Uint8Array([0, 1, 255]);
      objects.set(hashObject(sample), sample);
      const entries = [...top.entries,
        { name: "sample.bin", file: hashObject(sample), created: 1, modified: 1 },
        { name: "Archive", directory: hashObject(archive) },
        { name: "Feeds.beetle", file: hashObject(feed), created: 1, modified: 1 },
        { name: "Today.md", page: hashObject(today), created: 1, modified: 1 }, { name: "games", directory: games }].sort((a,b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
      const bytes = encodeProtocolDirectory({ ...top, entries });
      const root = hashObject(bytes);
      objects.set(root, bytes);
      await client.submitUpdate(tree, head.update, { root, objects });
    } finally {
      host.server.stop(true);
      await host.overstoryd[Symbol.asyncDispose]();
    }
    await rehearseHost(fixture, async dataRoot => {
      const open = () => serveHost({ dataRoot, hostname: "127.0.0.1", port: 0,
        publicOrigin: "http://127.0.0.1:0", nodeRoots: true });
      let converted = await open();
      const controller = new AbortController();
      try {
        const client = await deviceClient(converted.url, "migration-test");
        const head = (await client.descriptor(community)).tree;
        const path = "/games/schema.beetle";
        const { version } = await converted.beetle!.check(head.root, path);
        const handle = { tree: community, path, version, name: "Games" };
        let token = await deviceSession(converted.url, "migration-test");
        const mount = async (path: string, name: string) => ({
          tree: community, path, name, version: (await converted.beetle!.check(head.root, path)).version,
        });
        const feed = await mount("/Feeds.beetle", "List");
        const today = await mount("/Today", "#1");
        const get = (path: string) => fetch(converted.url + path, { headers: { authorization: "Bearer " + token } });
        const base = "/@@" + community;
        const resolution = (path: string) => fetch(converted.url + path, {
          headers: { accept: "application/vnd.overstory.resolution+json", authorization: "Bearer " + token },
        });
        expect((await client.resolve("/Today")).ref).toEqual({ tree: community, path: "/Today", stableKey: '[["id","today"]]' });
        expect(await (await resolution(base + "~" + head.root.slice(7) + "/@today")).json()).toMatchObject({
          revision: head.root, ref: { tree: community, path: "/Today", stableKey: '[["id","today"]]' },
        });
        expect(await (await resolution("/games/@(id:g)")).json()).toMatchObject({ ref: { stableKey: '[["id","g"]]' } });
        expect((await resolution("/games/@(id:missing)")).status).toBe(404);
        expect((await resolution("/@missing")).status).toBe(404);
        expect((await client.resolve("/sample.bin")).ref.stableKey).toBeNull();
        expect((await client.resolve("/games/schema.beetle")).ref.path).toBe("/games/schema.beetle");
        const pin = base + "~" + head.root.slice(7);
        for (const [from, to] of [[base + "/Today", "/Today"], ["/@today", "/Today"],
          [base + "/@today", "/Today"], [pin + "/@today", pin + "/Today"]] as const) {
          const response = await fetch(converted.url + from + "?mode=print", { redirect: "manual",
            headers: { accept: "text/html", authorization: "Bearer " + token } });
          expect(response.status).toBe(302);
          expect(new URL(response.headers.get("location")!, converted.url).href).toBe(converted.url + to + "?mode=print");
        }
        const wildcard = await get("/Today");
        expect(wildcard.headers.get("content-type")).toContain("text/html");
        for (const asset of ["story-icon.png", "story-card.png"]) {
          const response = await fetch(converted.url + "/.overstory/assets/" + asset);
          expect(response.status).toBe(200);
          expect(response.headers.get("content-type")).toBe("image/png");
          await response.arrayBuffer();
        }
        const presenceRoute = "/.overstory/trees/" + community + "/presence";
        const joined = await get(presenceRoute);
        expect(joined.status).toBe(200);
        const roster = events(joined);
        const ready = (await roster.next()).value!;
        expect(ready.event).toBe("presence.ready");
        const post = (path: string, body: unknown) => fetch(converted.url + presenceRoute + path, {
          method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body),
        });
        const self = encodeURIComponent(ready.data.self);
        expect((await post("/" + self, { page: { path: "/Today", stableKey: null } })).status).toBe(204);
        const phone = events(await get(presenceRoute + "?visible=false"));
        const from = (await phone.next()).value!.data.self;
        expect((await post("/" + encodeURIComponent(from) + "/messages", { to: ready.data.self, body: { kind: "stop", run: "r1" } })).status).toBe(204);
        expect((await roster.next()).value).toEqual({ event: "presence.message", data: { from, body: { kind: "stop", run: "r1" } } });
        await phone.return(undefined);
        await roster.return(undefined);
        expect((await get("/.overstory/trees/" + community + "/watch")).status).toBe(405);
        const unsupported = (path: string) => fetch(converted.url + path, {
          headers: { accept: "application/vnd.overstory.snapshot+cbor", authorization: "Bearer " + token },
        });
        const unavailable = await unsupported("/Today");
        expect(unavailable.status).toBe(406);
        expect(unavailable.headers.get("vary")).toContain("Accept");
        expect((await unsupported("/Missing")).status).toBe(404);
        expect((await unsupported(base + "~" + "0".repeat(64) + "/Today")).status).toBe(404);
        const standalone = await fetch(converted.url + base + "/Feeds.beetle", {
          headers: { accept: "text/html", authorization: "Bearer " + token },
        });
        const standing = await standalone.text();
        expect(standing).toContain(">Standalone</");
        expect(standing).toContain(`href="${base}/games/@(id:g)"`);
        expect(standing).toContain("<title>Feeds</title>");
        // A row's own address draws the schema's view for it, and its plain page when none matches.
        const page = (path: string) => fetch(converted.url + path, { headers: { accept: "text/html", authorization: "Bearer " + token } });
        const row = await page("/games/@(id:g)?tab=log");
        expect(new URL(row.url).pathname).toBe("/games/g");
        const drawn = await row.text();
        expect(drawn).toContain("Page of Go");
        expect(drawn).toContain("<title>Go</title>");
        expect(drawn).toContain(">log<");
        const plain = await (await page("/games/h")).text();
        expect(plain).toContain("Hex");
        expect(plain).not.toContain("Page of");
        expect(await (await page("/games")).text()).toContain("<strong>Go</strong>");
        // A person has a page there by handle, with no row of their own yet.
        const me = (await client.account()).account.id;
        const mine = await page("/games/Person/@(id:" + me + ")");
        expect(new URL(mine.url).pathname).toBe("/games/Person/owner");
        const shown = await mine.text();
        expect(shown).toContain("Me: none, seen 0");
        expect(shown).toContain(`href="${base}/games/Person/@(id:${me})"`);
        expect(shown).toContain(`href="/@@${me}"`);
        expect((await page("/games/Person/nobody")).status).toBe(404);
        const other = await fetch(converted.url + "/games/Person/@(id:" + community + ")", { redirect: "manual", headers: { accept: "text/html", authorization: "Bearer " + token } });
        expect(new URL(other.headers.get("location")!, converted.url).pathname).toBe("/games/Person/" + community);
        expect((await fetch(converted.url + "/games/Person/" + community, { redirect: "manual", headers: { accept: "text/html", authorization: "Bearer " + token } })).headers.get("location")).toBe("/@@" + community);
        // A live page's children are links to the live tree; a snapshot's stay in it.
        expect(await (await page("/Archive")).text()).toContain(`href="${base}/@note"`);
        expect(await (await page(pin + "/Archive")).text()).toContain(`href="${pin}/@note"`);
        expect(await (await page("/games/List/Favorites")).text()).toContain("Favorites");
        expect(await (await get("/games/g")).text()).toContain("Page of Go");
        expect(await (await fetch(converted.url + "/games/g", { headers: { accept: "text/markdown", authorization: "Bearer " + token } })).text()).toContain("# Go");
        for (const path of ["/Today", base + "/@today", base + "~" + head.root.slice(7) + "/Today"]) {
          const response = await fetch(converted.url + path, { headers: { accept: "text/html", authorization: "Bearer " + token } });
          const html = await response.text();
          expect(html).toContain("Today: 0");
          expect(html).not.toContain("count(page.children)");
        }
        expect(await (await get("/games/schema.beetle")).text()).toContain("view Games");
        expect((await get("/games/schema.beetle?view=Games")).status).toBe(404);
        expect(await (await get("/games?view=Games")).json()).toEqual({ games: [{ name: "Go" }, { name: "Hex" }] });
        expect(await (await get(base + "/Feeds.beetle?view=List&wanted=Go")).json()).toEqual({ names: [{ name: "Go" }] });
        const subscribe = (views: unknown[]) => fetch(converted.url + "/@@" + community, {
          method: "QUERY", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ views }), signal: controller.signal,
        });
        const stale = await subscribe([{ id: "obsolete", handle: { ...handle, version: "sha256:" + "0".repeat(64) } }]);
        expect(stale.status).toBe(404);
        const response = await subscribe([{ id: "games", handle }, { id: "feed", handle: feed, input: { wanted: "Go" } },
          { id: "second", handle: feed, input: { wanted: "Chess" } }, { id: "page", handle: today }]);
        if (!response.ok) throw new Error(await response.text());
        const stream = events(response);
        const hashes = new Map<string, string>();
        const results = async (count: number) => {
          const values = new Map();
          for (let i = 0; i < count; i++) {
            const result = await nextResult(stream);
            expect(result.error).toBeUndefined();
            hashes.set(result.id, result.outputHash);
            values.set(result.id, result.value);
          }
          return values;
        };
        const initial = await results(4);
        expect(initial.get("second")).toEqual({ names: [] });
        expect(JSON.stringify(initial.get("page"))).toContain("Today");
        for (const id of ["games", "feed"]) expect(JSON.stringify(initial.get(id))).toContain('"Go"');
        // Rows' own pages, live: one that a view matches, and one that none does until it changes.
        const rowPages = events(await subscribe(["g", "h"].map(id => (
          { id, handle: { tree: community, path: "/games/schema.beetle", name: "for:Game" }, input: { for: JSON.stringify([["id", id]]), tab: "log" }, form: "tree" }))));
        const pages = new Map<string, any>();
        for (let i = 0; i < 2; i++) { const result = await nextResult(rowPages); pages.set(result.id, result); }
        expect(JSON.stringify(pages.get("g").value)).toContain("Page of ");
        expect(pages.get("h").error.code).toBe("no-view");
        const at = { path: ["games"], row: { table: "Game", key: JSON.stringify([["id", "g"]]) }, field: "name" };
        await client.submitNodeUpdates(community, prepareNodeUpdates(community, head.update, [{
          authoredAt: new Date().toISOString(), operations: [{ kind: "replace", at, value: "Chess" }],
        }]));
        const changed = await results(3);
        expect(changed.get("feed")).toEqual({ names: [] });
        for (const id of ["games", "second"]) expect(JSON.stringify(changed.get(id))).toContain('"Chess"');
        expect(await (await get(base + "/games?view=Games")).json()).toEqual({ games: [{ name: "Chess" }, { name: "Hex" }] });
        expect(await (await get(base + "~" + head.root.slice(7) + "/games?view=Games")).json()).toEqual({ games: [{ name: "Go" }, { name: "Hex" }] });
        const renamed = await nextResult(rowPages);
        expect([renamed.id, JSON.stringify(renamed.value).includes("Chess")]).toEqual(["g", true]);
        await rowPages.return(undefined);
        await stream.return(undefined);
        const knownOutputHash = hashes.get("games");
        expect(knownOutputHash).toBeDefined();
        const resumed = events(await subscribe([{ id: "games", handle, knownOutputHash }]));
        const first = await resumed.next();
        expect(first.value).toMatchObject({ event: "ready", data: { views: [{ id: "games", outputHash: knownOutputHash }] } });
        await resumed.return(undefined);
        const rename = (url: string, name = "Shogi", code = version) => fetch(converted.url + url + "?mutation=rename", {
          method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ version: code, mutationID: "rename-1", input: { g: "g", name } }),
        });
        expect((await rename(base + "~" + head.root.slice(7) + "/games")).status).toBe(405);
        expect((await rename("/games", "Shogi", "sha256:" + "0".repeat(64))).status).toBe(404);
        const firstWrite = await rename("/games");
        if (!firstWrite.ok) throw new Error(await firstWrite.text());
        const receipt = await firstWrite.json();
        const latest = (await client.descriptor(community)).tree.update;
        expect(receipt).toMatchObject({ affected: { tree: community, commitId: latest } });
        // Reproduce a process exit after the accepted write but before
        // the separate mutation database received the response.
        converted.server.stop(true);
        await converted.overstoryd[Symbol.asyncDispose]();
        const db = new Database(join(dataRoot, "beetle", "receipts.sqlite3"));
        try {
          expect(db.query("UPDATE receipts SET receipt_json = NULL WHERE mutation_id = 'rename-1' AND request_json IS NOT NULL").run().changes).toBe(1);
        } finally { db.close(); }
        converted = await open();
        token = await deviceSession(converted.url, "migration-test");
        expect(await (await rename(base + "/games")).json()).toEqual(receipt);
        expect(await (await rename("/games")).json()).toEqual(receipt);
        expect((await rename("/games", "Checkers")).status).toBe(409);
        if (process.env.STORY_REHEARSE_SWIFT === "1") {
          await runSwiftClient("convertedMutation", { STORY_MUTATION_URL: converted.url, STORY_MUTATION_TREE: community,
              STORY_MUTATION_TOKEN: token, STORY_MUTATION_VERSION: version, STORY_MUTATION_COMMIT: latest });
        }
        const restarted = await deviceClient(converted.url, "migration-test");
        expect(await restarted.invokeMutation({ handle: { ...handle, name: "rename" }, mutationID: "rename-1",
          input: { g: "g", name: "Shogi" } })).toEqual(receipt);
        expect((await restarted.descriptor(community)).tree.update).toBe(latest);
        // Writing a person's field here makes the row that holds it.
        const nick = async (name: string) => fetch(converted.url + "/games?mutation=nick", {
          method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ version, mutationID: "nick-" + name, input: { name } }),
        });
        for (const name of ["Jo", "Joey"]) {
          const wrote = await nick(name);
          if (!wrote.ok) throw new Error(await wrote.text());
          expect(await (await page("/games/Person/owner")).text()).toContain(`Me: ${name}, seen 0`);
        }
        // A text given with what it was keeps what others wrote in it since.
        const call = (name: string, input: Record<string, unknown>, mutationID: string, more: Record<string, unknown> = {}) => fetch(converted.url + "/games?mutation=" + name, {
          method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ version, mutationID, input, ...more }),
        });
        const described = (about: string, mutationID: string, was?: unknown) => call("describe", { l: "f", about }, mutationID, was === undefined ? {} : { was });
        const favorites = async (name = "Favorites") => (await fetch(converted.url + "/games/List/" + name, { headers: { accept: "text/markdown", authorization: "Bearer " + token } })).text();
        expect((await described("one\n\ntwo\n", "about-1")).status).toBe(200);
        expect((await described("one!\n\ntwo\n", "about-2", { about: "one\n\ntwo\n" })).status).toBe(200);
        expect((await described("one\n\ntwo\n\nthree\n", "about-3", { about: "one\n\ntwo\n" })).status).toBe(200);
        expect(await favorites()).toContain("one!\\n\\ntwo\\n\\nthree");
        const clash = await described("one?\n\ntwo\n", "about-4", { about: "one\n\ntwo\n" });
        expect([clash.status, (await clash.json()).error]).toEqual([409, "conflict"]);
        expect((await described("x", "about-5", "one")).status).toBe(400);
        // Its stable address outlives its name.
        expect((await call("renameList", { l: "f", name: "Best" }, "rename-list")).status).toBe(200);
        expect(new URL((await page("/games/List/@(id:f)")).url).pathname).toBe("/games/List/Best");
        expect((await page("/games/List/Favorites")).status).toBe(404);
        expect(await (await get("/games?view=Games")).json()).toEqual({ games: [{ name: "Hex" }, { name: "Shogi" }] });
        if (process.env.STORY_REHEARSE_SWIFT === "1") {
          await runSwiftClient("convertedReplicaEdit", { STORY_REPLICA_URL: converted.url,
            STORY_REPLICA_TREE: community, STORY_REPLICA_TOKEN: token }, "OverstoryWorkingTree");
          await runSwiftClient("convertedBrowseSession", { STORY_REPLICA_URL: converted.url,
            STORY_EDITOR_FIXTURES: fixturePath,
            STORY_REPLICA_TREE: community, STORY_REPLICA_TOKEN: token }, "OverstoryClient");
          const page = await fetch(converted.url + base + "/Today", { headers: { authorization: "Bearer " + token, accept: "text/markdown" } });
          const source = await page.text();
          expect(source).toContain("score: 4");
          expect(source).not.toContain("temporary");
          expect(source).toContain("Café in Berlin");
          expect(source).toContain("restart after\nrestart againFirst! noteSecond note (noterestart!tart — res)");
          const origin = await fetch(converted.url + base + "/Archive/Note", { headers: { authorization: "Bearer " + token, accept: "text/markdown" } });
          expect(origin.status).toBe(200);
          expect((await origin.text()).trimEnd().split("\n").at(-1)).toBe("first and second");
          expect(source).toContain("Native edit\nNative successor\nEarlier\nLater");
          const rootPage = await fetch(converted.url + base, { headers: { authorization: "Bearer " + token, accept: "text/markdown" } });
          expect(await rootPage.text()).toContain("still here");
          expect(await (await get("/games?view=Games")).json()).toEqual({ games: [{ name: "Chess" }, { name: "Go" }] });
        }
        await rehearseEditor(restarted, community, fixture);
        // The reply to the first offline edit is lost. Retry the prefix
        // with another keystroke after a host restart. Both A's have the
        // same bytes, but only the first moved to the end.
        const authoredAt = new Date().toISOString();
        const pagePath = ["Today"];
        const seed = (await restarted.descriptor(community)).tree.update;
        await restarted.submitNodeUpdates(community, prepareNodeUpdates(community, seed, [{
          authoredAt, operations: [{ kind: "replace", at: { path: pagePath, range: [0, 0] }, value: "AAB\n" }],
        }]));
        const common = (await restarted.descriptor(community)).tree.update;
        await restarted.submitNodeUpdates(community, prepareNodeUpdates(community, common, [{
          authoredAt, operations: [{ kind: "move", from: { path: pagePath, range: [0, 1] },
            to: { path: pagePath, range: [2, 3], edge: "after" } }],
        }]));
        const offline = prepareNodeUpdates(community, common, [
          { authoredAt, operations: [{ kind: "replace", at: { path: pagePath, range: [0, 1] }, value: "X" }] },
          { authoredAt, operations: [{ kind: "replace", at: { path: pagePath, range: [0, 1] }, value: "YZ" }] },
        ]);
        await restarted.submitNodeUpdates(community, { ...offline, updates: offline.updates.slice(0, 1) });
        const partial = (await restarted.descriptor(community)).tree;
        expect(partial.conflicted).toBe(false);
        converted.server.stop(true);
        await converted.overstoryd[Symbol.asyncDispose]();
        converted = await open();
        token = await deviceSession(converted.url, "migration-test");
        const recovered = await deviceClient(converted.url, "migration-test");
        await recovered.submitNodeUpdates(community, offline);
        const settled = (await recovered.descriptor(community)).tree;
        expect(settled.conflicted).toBe(false);
        expect(settled.update).not.toBe(partial.update);
        const mergedPage = await fetch(converted.url + base + "/Today", {
          headers: { authorization: "Bearer " + token, accept: "text/markdown" },
        });
        expect(await mergedPage.text()).toContain("ABYZ\n");
        await recovered.submitNodeUpdates(community, offline);
        expect((await recovered.descriptor(community)).tree.update).toBe(settled.update);
        // Swapping adjacent identical occurrences changes their identity
        // order without changing the projected text at all.
        for (const moveFirst of [true, false]) {
          const previous = (await recovered.descriptor(community)).tree;
          await recovered.submitNodeUpdates(community, prepareNodeUpdates(community, previous.update, [{
            authoredAt, operations: [{ kind: "replace", at: { path: pagePath, range: [0, 0] }, value: "AA\n" }],
          }]));
          const baseId = (await recovered.descriptor(community)).tree.update;
          const swap = prepareNodeUpdates(community, baseId, [{
            authoredAt, operations: [{ kind: "move", from: { path: pagePath, range: [0, 1] },
              to: { path: pagePath, range: [1, 2], edge: "after" } }],
          }]);
          const edit = prepareNodeUpdates(community, baseId, [{
            authoredAt, operations: [{ kind: "replace", at: { path: pagePath, range: [0, 1] }, value: "Z" }],
          }]);
          for (const request of moveFirst ? [swap, edit] : [edit, swap]) {
            await recovered.submitNodeUpdates(community, request);
          }
          const result = await fetch(converted.url + base + "/Today", {
            headers: { authorization: "Bearer " + token, accept: "text/markdown" },
          });
          expect((await result.text()).split("---\n").at(-1)?.startsWith("AZ\n")).toBe(true);
          expect((await recovered.descriptor(community)).tree.conflicted).toBe(false);
        }
        // The transfer is accepted against an already shifted source. A
        // third writer still names the original occurrence after restart.
        const commonHead = (await recovered.descriptor(community)).tree.update;
        await recovered.submitNodeUpdates(community, prepareNodeUpdates(community, commonHead, [{
          authoredAt, operations: [{ kind: "replace", at: { path: pagePath, range: [0, 0] }, value: "Ahead\n" }],
        }]));
        await recovered.submitNodeUpdates(community, prepareNodeUpdates(community, commonHead, [{
          authoredAt, operations: [{ kind: "move", from: { path: pagePath, range: [0, 3] },
            to: { range: [0, 0], edge: "before" } }],
        }]));
        converted.server.stop(true);
        await converted.overstoryd[Symbol.asyncDispose]();
        converted = await open();
        token = await deviceSession(converted.url, "migration-test");
        const later = await deviceClient(converted.url, "migration-test");
        await later.submitNodeUpdates(community, prepareNodeUpdates(community, commonHead, [{
          authoredAt, operations: [{ kind: "replace", at: { path: pagePath, range: [1, 2] }, value: "fter" }],
        }]));
        const body = async (path: string) => {
          const res = await fetch(converted.url + base + path, {
            headers: { authorization: "Bearer " + token, accept: "text/markdown" },
          });
          expect(res.status).toBe(200);
          return (await res.text()).split("---\n").at(-1)!;
        };
        expect((await body("/Today")).slice(0, 9)).toBe("Ahead\nAZ\n");
        expect((await body("")).startsWith("After\n")).toBe(true);
        expect((await later.descriptor(community)).tree.conflicted).toBe(false);
        const audit = await get("/.overstory/integrity");
        expect(audit.status).toBe(200);
        expect(await audit.json()).toMatchObject({ status: "ok" });
      } finally {
        controller.abort();
        converted.server.stop(true);
        await converted.overstoryd[Symbol.asyncDispose]();
      }
    });
  } finally { await rm(fixture, { recursive: true, force: true }); }
}, 180_000);
