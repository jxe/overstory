// Apps 015 steps 2 and 4: Beetle views and mutations run on the host, in process. Done
import { entryText } from "../helpers/entry-text.ts";
// when: a `.beetle` view streams its tree over the accepted rows and answers again when a
// mutation or a device's edit changes them; a data view streams its JSON and follows a
// profile edit; a schema's own view streams too; views read the host's SQLite copy of
// the collection; a mutation commits as one row-only update guarded on the head it read,
// with its receipt and retry; its public errors reach the caller with their codes; and a
// handle with another code version is refused.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { StorySyncDaemon } from "@ovst/story-sync";
import { CollectionProjections } from "@ovst/story-sync/state";
import { serveHost } from "@ovst/overstoryd";
import { resolveSnapshot, snapshotDirectory } from "@ovst/fs";
import { decodeProtocolDirectory, encodeProtocolDirectory, hashObject, HostAccountStore, type HandleRef, type MutationCallRequest, type ObjectHash, type ViewsRequest, encodeProtocolPage, parsePage } from "@ovst/protocol";
import { loadDirectoryCollection } from "@ovst/collection-schema";
import { READ_ONLY, StoreSchema } from "@ovst/beetle";
import { rowsFromLogical } from "@ovst/beetle/tables";
import { CollectionDatabase } from "../../packages/overstoryd/src/collection-databases.ts";
import { installAccountHome } from "../helpers/account-home.ts";
import { hostTree, readTreeConfig } from "../helpers/tree-config.ts";
import { deviceClient, deviceSession, testAccount, testDevice } from "../helpers/devices.ts";

const token = "beetle-host-owner";
const EXAMPLES = join(import.meta.dir, "../../packages/beetle/examples/supplies");
const LIST = "10000000-0000-4000-8000-000000000001";
let sandbox: string, state: string, folder: string, dataRoot: string, tree: string, me: string;
let host: Awaited<ReturnType<typeof serveHost>>;
let minutes = 0;
/** When set, every mutation runs at this minute: edits in the same millisecond as the last. */
let frozen: number | undefined;

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "story-beetle-host-"));
  state = join(sandbox, "home");
  process.env.STORY_HOME = state;
  folder = join(sandbox, "tree");
  dataRoot = join(sandbox, "host");
  await mkdir(join(folder, "supplies", "data"), { recursive: true });
  for (const name of ["List.beetle", "Practice.beetle", "Practices.beetle", "Home.beetle", "Feeds.beetle", "mutations.beetle", "parts"]) {
    await cp(join(EXAMPLES, name), join(folder, "supplies", name), { recursive: true });
  }
  for (const name of ["schema.beetle", "_store.sqlite3"]) await cp(join(EXAMPLES, "data", name), join(folder, "supplies", "data", name));
  // A page with a view block that reads its page, and two children.
  await mkdir(join(folder, "supplies", "Today"), { recursive: true });
  await writeFile(join(folder, "supplies", "Today.md"), "---\ntitle: Today's lists\n---\n# Today\n\n```view\n<Text>{page.title}: {count(page.children)}</Text>\n```\n");
  await writeFile(join(folder, "supplies", "Broken.md"), "---\ntitle: Broken\n---\n\n```view\n<Text>{page.title}</Text>\n```\n\n```view\n<Text>{nothing}</Text>\n```\n\n```view\n<Text>{1 + }</Text>\n```\n\n```view\n<Text>still here</Text>\n```\n");
  await writeFile(join(folder, "supplies", "Import.md"), "```view\nfrom data/schema.beetle import List, Lisst\n\n<Text>{count(List)}</Text>\n```\n\n```view\n<Text>{count(List)} lists</Text>\n```\n\n```view\n<Text>plain</Text>\n```\n");
  await writeFile(join(folder, "supplies", "Names.md"), "# Names\n\n```view\nfrom data/schema.beetle import List\n\n<TextField do={l.name = _} for={l in List} orderBy={l.id} />\n```\n");
  for (const name of ["a", "b"]) await writeFile(join(folder, "supplies", "Today", `${name}.md`), `---\ndone: true\n---\n# ${name}\n`);
  host = await serveHost({
    dataRoot, accounts: [testAccount("owner", token, { communityWriter: true })],
    publicOrigin: "http://127.0.0.1:0", hostname: "127.0.0.1", port: 0,
    // Each mutation a minute after the last, so an edit's time differs from its row's creation.
    beetle: { now: () => new Date(Date.UTC(2026, 10, 11, 12, frozen ?? minutes++, 0)) },
  });
  const owner = await deviceClient(host.url, token);
  me = (await owner.account()).account.profileTree!;
  const stores = new CollectionProjections();
  tree = await hostTree(owner, await resolveSnapshot(await snapshotDirectory(folder, new Map(), [], (root, names) => stores.read(root, names))),
    { parent: { tree: me, name: "beetle", kind: "person" } });
  // The folder is this device's copy of the tree, so Story Sync can send its edits.
  const { values } = await readTreeConfig(owner, me, "person");
  const device = Object.values(values.devices!).find((candidate) => candidate.administrator)!.id;
  await installAccountHome(state, owner, device, testDevice(token).seed, { [folder]: tree });
});

afterAll(async () => {
  for (const account of await HostAccountStore.list()) await new HostAccountStore(account.configurationTree).remove();
  host.server.stop(true);
  await host.overstoryd[Symbol.asyncDispose]();
  await rm(sandbox, { recursive: true, force: true });
});

/** A handle at the tree's head, with the code version the host checks it at. */
async function handle(path: string, name = ""): Promise<HandleRef> {
  const head = host.overstoryd.currentUpdate(tree)!;
  const { version } = await host.beetle!.check(head.root as ObjectHash, path);
  return { tree, path, name, version };
}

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

async function requestViews(controller: AbortController, views: ViewsRequest["views"]) {
  const session = await deviceSession(host.url, token);
  return fetch(`${host.url}/@@${tree}`, {
    method: "QUERY",
    headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
    body: JSON.stringify({ views } satisfies ViewsRequest),
    signal: controller.signal,
  });
}

async function mutate(name: string, input: unknown, mutationID: string, at?: HandleRef) {
  const session = await deviceSession(host.url, token);
  const request: MutationCallRequest = { handle: at ?? await handle("/supplies/mutations.beetle", name), mutationID, input };
  const response = await fetch(`${host.url}/.overstory/trees/${tree}/mutate`, {
    method: "POST",
    headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  return { status: response.status, body: await response.json() as any };
}

/** Two practices' ids, from the copy's rows. */
async function practices(): Promise<string[]> {
  const file = join(dataRoot, "collections", tree, encodeURIComponent("/supplies/data"), "_store.sqlite3");
  const db = new Database(file, { readonly: true });
  try {
    return (db.query(`select id from "Practice" order by id limit 2`).all() as Array<{ id: string }>).map((r) => r.id);
  } finally {
    db.close();
  }
}

/** Every node of a view tree, depth first. */
function nodes(tree: any[]): any[] {
  return tree.flatMap((n) => (typeof n === "string" ? [] : [n, ...nodes(n.children)]));
}

describe.serial("Beetle on the host", () => {
  test("a device's edit to the rows reaches an open view, and a schema's own view answers with it", async () => {
    process.env.STORY_HOME = state;
    const controller = new AbortController();
    const daemon = await StorySyncDaemon.openControl({ autoSync: false });
    try {
      await daemon.synchronizeNow();
      const response = await requestViews(controller, [
        { id: "list", handle: await handle("/supplies/List.beetle"), input: { id: LIST } },
        { id: "byOwner", handle: await handle("/supplies/data/schema.beetle", "ByOwner") },
      ]);
      expect(response.status).toBe(200);
      const stream = events(response);
      const latest = new Map<string, any>();
      const until = async (done: () => boolean) => { while (!done()) { const result = await nextResult(stream); latest.set(result.id, result); } };
      const title = () => latest.get("list")?.value?.[0]?.children?.[0]?.children?.join("");
      const rows = () => JSON.stringify(latest.get("byOwner")?.value ?? null);
      await until(() => latest.has("list") && latest.has("byOwner"));
      expect(latest.get("byOwner").error).toBeUndefined();
      expect(title()).toBe("Community care");
      expect(rows()).toContain("Community care");

      // A device edits the row with sqlite3; the host accepts it as row operations.
      const mine = new Database(join(folder, "supplies", "data", "_store.sqlite3"));
      mine.query("update List set name = 'Neighbors' where id = ?").run(LIST);
      mine.close();
      await daemon.synchronizeNow();
      await until(() => title() === "Neighbors" && rows().includes("Neighbors") && !rows().includes("Community care"));
      // And back, as the later tests expect it.
      const again = new Database(join(folder, "supplies", "data", "_store.sqlite3"));
      again.query("update List set name = 'Community care' where id = ?").run(LIST);
      again.close();
      await daemon.synchronizeNow();
      await until(() => title() === "Community care" && !rows().includes("Neighbors"));
    } finally {
      controller.abort();
      await daemon[Symbol.asyncDispose]();
    }
  }, 30_000);

  test("a mutation commits as one row-only update guarded on the head it read, and its retry returns the same receipt", async () => {
    const submitted: any[] = [];
    const submit = host.overstoryd.submitUpdate.bind(host.overstoryd);
    host.overstoryd.submitUpdate = (id, request, caller) => { submitted.push(request); return submit(id, request, caller); };
    try {
      const before = host.overstoryd.acceptedUpdates(tree).length;
      const first = await mutate("createList", { name: "Made in Beetle", visibility: "Public" }, "beetle-create");
      expect(first.status).toBe(200);
      expect(submitted).toHaveLength(1);
      expect(submitted[0].updates[0].ifCurrent).toBe(submitted[0].base);
      expect(submitted[0].updates[0].trace[0].operations).toEqual([
        expect.objectContaining({ kind: "rowCreate", model: "List", at: "2026-11-11T12:00:00.000Z", values: expect.objectContaining({ name: "Made in Beetle", owner: me, visibility: "Public" }) }),
      ]);
      const accepted = host.overstoryd.acceptedUpdates(tree);
      expect(accepted.length).toBe(before + 1);
      expect(first.body.affected).toEqual({ tree, update: accepted.at(-1)!.id });
      expect(first.body.rows).toEqual([{ table: "List", key: expect.stringMatching(/^"[0-9a-f-]{36}"$/) }]);
      // An exact retry is answered from the receipt; the same identity with other input is a conflict.
      expect((await mutate("createList", { name: "Made in Beetle", visibility: "Public" }, "beetle-create")).body).toEqual(first.body);
      expect(submitted).toHaveLength(1);
      expect((await mutate("createList", { name: "Something else", visibility: "Public" }, "beetle-create")).status).toBe(409);
    } finally {
      host.overstoryd.submitUpdate = submit;
    }
  }, 30_000);

  test("the host runs the call a line is drawn with for moving it to a section", async () => {
    const controller = new AbortController();
    try {
      const response = await requestViews(controller, [{ id: "byOwner", handle: await handle("/supplies/data/schema.beetle", "ByOwner") }]);
      const { value } = await nextResult(events(response));
      const { move } = nodes(value).find((n) => n.type === "Row" && n.props.move).props;
      const owner = Object.values(nodes(value).find((n) => n.props.takes).props.takes as Record<string, { key: string }>)[0]!.key;
      // To the section it is in already, which the host runs like any other, and changes nothing by.
      const moved = await mutate(move.action, { l: move.args.l.key, [move.fills]: owner }, "beetle-move", { tree, path: move.from, name: move.action, version: move.version });
      expect([moved.status, moved.body.error ?? null]).toEqual([200, null]);
    } finally {
      controller.abort();
    }
  });

  test("a retry after its file was edited returns the original receipt, while its caller may still write", async () => {
    process.env.STORY_HOME = state;
    const path = join(folder, "supplies", "mutations.beetle");
    const source = await readFile(path, "utf8");
    const old = await handle("/supplies/mutations.beetle", "createList");
    const input = { name: "Before the edit", visibility: "Public" };
    const first = await mutate("createList", input, "edited-between", old);
    expect(first.status).toBe(200);
    const daemon = await StorySyncDaemon.openControl({ autoSync: false });
    const canWrite = host.overstoryd.canWrite;
    try {
      await writeFile(path, `${source}\n// Edited after the call.\n`);
      await daemon.synchronizeNow();
      expect((await handle("/supplies/mutations.beetle", "createList")).version).not.toBe(old.version);
      const retried = await mutate("createList", input, "edited-between", old);
      expect(retried).toEqual(first);
      // The same identity for another call conflicts, and a new call to the old version is refused.
      expect((await mutate("createList", { ...input, name: "Other" }, "edited-between", old)).status).toBe(409);
      expect((await mutate("createList", input, "edited-between")).status).toBe(409);
      expect((await mutate("createList", input, "after-the-edit", old)).status).toBe(404);
      const caller = { account: { id: me } } as any;
      const request = { handle: old, mutationID: "edited-between", input };
      expect(await host.beetle!.mutate(request, { user: { profile: me }, caller })).toEqual(first.body);
      host.overstoryd.canWrite = () => false;
      await expect(host.beetle!.mutate(request, { user: { profile: me }, caller })).rejects.toMatchObject({ status: 403 });
    } finally {
      host.overstoryd.canWrite = canWrite;
      await writeFile(path, source);
      await daemon.synchronizeNow();
      await daemon[Symbol.asyncDispose]();
    }
  }, 30_000);

  test("a signed-out caller is asked to sign in, in a tree they can read", async () => {
    const before = host.overstoryd.acceptedUpdates(tree).length;
    const call = { handle: await handle("/supplies/mutations.beetle", "toggleListReaction"), mutationID: "beetle-signed-out", input: { l: LIST } };
    const post = (url: string, body: unknown) => fetch(host.url + url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      .then(async (response) => ({ status: response.status, error: ((await response.json()) as any).error }));
    const route = `/.overstory/trees/${tree}/mutate`;
    const page = `/@@${tree}/supplies/mutations.beetle?mutation=toggleListReaction`;
    const body = { version: call.handle.version, mutationID: call.mutationID, input: call.input };
    for (const answer of [await post(route, call), await post(page, body)]) expect(answer).toEqual({ status: 404, error: "not-found" });
    const level = host.overstoryd.accessLevel;
    host.overstoryd.accessLevel = function (account, ...rest) { return account ? level.call(this, account, ...rest) : "read"; };
    try {
      for (const answer of [await post(route, call), await post(page, body)]) expect(answer).toEqual({ status: 401, error: "unauthorized" });
    } finally { host.overstoryd.accessLevel = level; }
    expect(host.overstoryd.acceptedUpdates(tree).length).toBe(before);
  });

  test("a signed-in reader who may not write is told so", async () => {
    const before = host.overstoryd.acceptedUpdates(tree).length;
    const call = { handle: await handle("/supplies/mutations.beetle", "toggleListReaction"), mutationID: "beetle-read-only", input: { l: LIST } };
    const session = await deviceSession(host.url, token);
    const post = (url: string, body: unknown) => fetch(host.url + url, { method: "POST",
      headers: { authorization: `Bearer ${session}`, "content-type": "application/json" }, body: JSON.stringify(body) })
      .then(async (response) => ({ status: response.status, body: await response.json() as any }));
    const level = host.overstoryd.accessLevel, canWrite = host.overstoryd.canWrite;
    host.overstoryd.accessLevel = () => "read";
    host.overstoryd.canWrite = () => false;
    try {
      for (const answer of [
        await post(`/.overstory/trees/${tree}/mutate`, call),
        await post(`/@@${tree}/supplies/mutations.beetle?mutation=toggleListReaction`, { version: call.handle.version, mutationID: call.mutationID, input: call.input }),
      ]) expect(answer).toMatchObject({ status: 403, body: { error: "forbidden", message: READ_ONLY } });
    } finally { host.overstoryd.accessLevel = level; host.overstoryd.canWrite = canWrite; }
    expect(host.overstoryd.acceptedUpdates(tree).length).toBe(before);
  });

  test("public errors reach the caller with their codes and write nothing", async () => {
    const before = host.overstoryd.acceptedUpdates(tree).length;
    const forbidden = await mutate("renameList", { l: LIST, name: "Mine now" }, "beetle-rename-theirs");
    expect(forbidden).toEqual({ status: 403, body: expect.objectContaining({ error: "forbidden", message: "Only the owner can rename this list" }) });
    const missing = await mutate("renameList", { l: "no-such-list", name: "x" }, "beetle-rename-missing");
    expect(missing.status).toBe(404);
    const invalid = await mutate("createList", { name: "x", visibility: "Everyone" }, "beetle-invalid");
    expect(invalid.status).toBe(422);
    // The error names the parameter at fault, so a form can show it at its control.
    expect(invalid.body).toMatchObject({ error: "invalid", details: { fields: { visibility: "Not a Visibility" } } });
    expect(host.overstoryd.acceptedUpdates(tree).length).toBe(before);
  }, 30_000);

  test("a view streams its tree over the accepted rows and answers again when a mutation changes them", async () => {
    const made = await mutate("createList", { name: "Drawn in Beetle", visibility: "Public" }, "beetle-drawn");
    const id = JSON.parse(made.body.rows[0].key) as string;
    const controller = new AbortController();
    try {
      const response = await requestViews(controller, [{ id: "list", handle: await handle("/supplies/List.beetle"), input: { id } }]);
      expect(response.status).toBe(200);
      const stream = events(response);
      const first = await nextResult(stream);
      expect(first.error).toBeUndefined();
      expect(first.value[0]).toMatchObject({ type: "Section", children: [{ type: "Text", children: ["Drawn in Beetle"] }, {}, {}, {}, {}, {}] });
      // Its owner's avatar shows their profile card's name.
      expect(nodes(first.value).some((n) => n.type === "Image")).toBe(true);
      // The like button holds the mutation it runs, with the file that declares it.
      expect(nodes(first.value).find((n) => n.type === "Button").props.action).toEqual({ action: "toggleListReaction", from: "/supplies/mutations.beetle", version: (await handle("/supplies/mutations.beetle")).version, args: { l: { row: "List", key: id } } });

      const renamed = await mutate("renameList", { l: id, name: "Renamed in Beetle" }, "beetle-rename");
      expect(renamed.status).toBe(200);
      expect((await nextResult(stream)).value[0].children[0].children.join("")).toBe("Renamed in Beetle");

      const liked = await mutate("toggleListReaction", { l: id }, "beetle-like");
      expect(liked.body.rows).toEqual([{ table: "List_reactions", key: JSON.stringify({ list: id, person: me }) }]);
      const after = await nextResult(stream);
      expect(nodes(after.value).find((n) => n.type === "Button").children.join("").trim()).toBe("👍 1");
      const unliked = await mutate("toggleListReaction", { l: id }, "beetle-unlike");
      expect(unliked.body.rows).toEqual([{ table: "List_reactions", key: JSON.stringify({ list: id, person: me }), deleted: true }]);
    } finally { controller.abort(); }
  }, 30_000);

  test("a mutation's SQL transaction commits on its copy as the accepted rows, at the accepted directory", async () => {
    const made = await mutate("createList", { name: "Written in SQL", visibility: "Public" }, "sql-create");
    const id = JSON.parse(made.body.rows[0].key) as string;
    for (const [name, input, mutationID] of [
      ["renameList", { l: id, name: "Renamed in SQL" }, "sql-rename"],
      ["toggleListReaction", { l: id }, "sql-like"],
      ["setListPractice", { l: id, p: (await practices())[0], included: true }, "sql-practice-1"],
      ["setListPractice", { l: id, p: (await practices())[1], included: true }, "sql-practice-2"],
      ["reorderList", { l: id, practices: [(await practices())[1], (await practices())[0]] }, "sql-reorder"],
      ["setListPractice", { l: id, p: (await practices())[0], included: false }, "sql-practice-3"],
    ] as const) expect((await mutate(name, input, mutationID)).status).toBe(200);
    const head = host.overstoryd.currentUpdate(tree)!;
    const objects = new Map<string, Uint8Array>((await (await deviceClient(host.url, token)).snapshot(tree, head.root)).objects);
    const load = async (hash: string) => objects.get(hash)!;
    let at = decodeProtocolDirectory(objects.get(head.root)!);
    for (const name of ["supplies", "data"]) at = decodeProtocolDirectory(objects.get(at.entries.find((e) => e.name === name)!.directory!)!);
    const dataHash = hashObject(encodeProtocolDirectory(at));
    const collection = (await loadDirectoryCollection(at, load))!;
    const schema = new StoreSchema(collection.schema.result);
    const file = join(dataRoot, "collections", tree, encodeURIComponent("/supplies/data"), "_store.sqlite3");
    const copy = new Database(file, { readonly: true });
    const fresh = CollectionDatabase.withRows(join(sandbox, "fresh"), schema.layout, rowsFromLogical(schema.result, schema.layout, collection.tables), "s");
    try {
      // The database holds the accepted entry: its transaction committed with the rows the log holds.
      const meta = (key: string) => (copy.query("select value from __overstory_collection where key = ?").get(key) as { value: string }).value;
      expect(meta("directory")).toBe(dataHash);
      expect(meta("head")).toBe(at.collection!.log);
      expect(Number(meta("rows"))).toBe(collection.state.rows);
      // (A join row's own times aren't the tree's: one that stays keeps them, and one read afresh takes its holder's.)
      const dump = (db: Database) => Object.fromEntries(schema.layout.map((t) => [t.name, db.query(`select * from "${t.name}" order by ${t.primaryKey.map((k) => `"${k}"`).join(", ")}`).all()
        .map((row) => (t.ends ? { ...(row as object), created: null, modified: null } : row))]));
      expect(dump(copy)).toEqual(dump(fresh.database));
    } finally {
      copy.close();
      fresh.close();
    }
  }, 30_000);

  test("a data view streams its JSON", async () => {
    const controller = new AbortController();
    try {
      const response = await requestViews(controller, [{ id: "feed", handle: await handle("/supplies/Feeds.beetle", "ListsByOwner"), input: { owner: "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }]);
      expect(response.status).toBe(200);
      const result = await nextResult(events(response));
      expect(result.error).toBeUndefined();
      expect(result.value.lists.map((l: any) => l.name).sort()).toEqual(["Community care", "Quiet experiments"]);
      expect(result.value.lists.find((l: any) => l.name === "Community care").size).toBeGreaterThan(0);
      // It read the collection's database on the host.
      expect(existsSync(join(dataRoot, "collections", tree, encodeURIComponent("/supplies/data"), "_store.sqlite3"))).toBe(true);
    } finally { controller.abort(); }
  }, 30_000);

  test("a view's node path names its .beetle file, and a page's unnamed view block reads its page", async () => {
    const head = host.overstoryd.currentUpdate(tree)!;
    // `List` is the view `List.beetle` supplies (data model §8), at one code version.
    expect((await host.beetle!.check(head.root as ObjectHash, "/supplies/List")).version).toBe((await handle("/supplies/List.beetle")).version);
    const controller = new AbortController();
    try {
      const response = await requestViews(controller, [
        { id: "list", handle: await handle("/supplies/List"), input: { id: LIST } },
        { id: "today", handle: await handle("/supplies/Today", "#1"), input: {} },
      ]);
      expect(response.status).toBe(200);
      const stream = events(response);
      const results = new Map<string, any>();
      while (results.size < 2) { const result = await nextResult(stream); results.set(result.id, result); }
      expect(results.get("list").error).toBeUndefined();
      expect(results.get("today").error).toBeUndefined();
      expect(nodes(results.get("today").value)[0].children.join("")).toBe("Today's lists: 2");
    } finally { controller.abort(); }
  }, 30_000);

  test("a client that draws a view itself is told only whether the host would", async () => {
    const controller = new AbortController();
    try {
      const response = await requestViews(controller, [
        { id: "list", handle: { tree, path: "/supplies/List.beetle", name: "" }, input: { id: LIST }, form: "none" },
        { id: "gone", handle: { tree, path: "/supplies/List.beetle", name: "Nowhere" }, form: "none" },
      ]);
      const stream = events(response);
      const sent: any[] = [];
      for (let next = await stream.next(); !next.done && next.value.event !== "ready"; next = await stream.next()) sent.push(next.value.data);
      expect(sent.find((result) => result.id === "list").value).toBeNull();
      expect(sent.find((result) => result.id === "gone").error.code).toBe("not-found");
      // Its rows change, and it has nothing more to hear.
      expect((await mutate("toggleListReaction", { l: LIST }, crypto.randomUUID())).status).toBe(200);
      const more = await Promise.race([stream.next(), Bun.sleep(300).then(() => null)]);
      expect(more).toBeNull();
      expect((await mutate("toggleListReaction", { l: LIST }, crypto.randomUUID())).status).toBe(200);
    } finally {
      controller.abort();
    }
  });

  test("a mistake in one view block leaves a page's others drawing", async () => {
    const controller = new AbortController();
    try {
      const names = ["#1", "#2", "#3", "#4"];
      const response = await requestViews(controller, names.map((name) => ({ id: name, handle: { tree, path: "/supplies/Broken", name }, form: "tree" })));
      const stream = events(response);
      const results = new Map<string, any>();
      while (results.size < 4) { const result = await nextResult(stream); results.set(result.id, result); }
      expect(nodes(results.get("#1").value)[0].children.join("")).toBe("Broken");
      expect(nodes(results.get("#4").value)[0].children.join("")).toBe("still here");
      expect(results.get("#2").error.message).toBe("Line 1: Nothing named nothing is in scope");
      expect(results.get("#3").error.message).toStartWith("Line 1: ");
    } finally { controller.abort(); }
  }, 30_000);

  test("a view broken by a mistaken import says where the import is", async () => {
    const controller = new AbortController();
    try {
      const names = ["#1", "#2", "#3"];
      const response = await requestViews(controller, names.map((name) => ({ id: name, handle: { tree, path: "/supplies/Import", name }, form: "tree" })));
      const stream = events(response);
      const results = new Map<string, any>();
      while (results.size < 3) { const result = await nextResult(stream); results.set(result.id, result); }
      expect(results.get("#1").error.message).toStartWith("Line 1: ");
      expect(results.get("#1").error.message).toContain("Lisst");
      expect(results.get("#2").error.message).toStartWith("View block 1, line 1: ");
      expect(nodes(results.get("#3").value)[0].children.join("")).toBe("plain");
    } finally { controller.abort(); }
  }, 30_000);

  test("a client that draws answers can leave the code version out, and its buttons carry theirs", async () => {
    const controller = new AbortController();
    try {
      const response = await requestViews(controller, [
        { id: "list", handle: { tree, path: "/supplies/List.beetle", name: "" }, input: { id: LIST }, form: "tree" },
        { id: "today", handle: { tree, path: "/supplies/Today", name: "#1" }, form: "tree" },
        { id: "later", handle: { tree, path: "/supplies/Today", name: "#2" }, form: "tree" },
      ]);
      expect(response.status).toBe(200);
      const stream = events(response);
      const results = new Map<string, any>();
      while (results.size < 3) { const result = await nextResult(stream); results.set(result.id, result); }
      const drawn = nodes(results.get("list").value).find((n) => n.type === "Button");
      const button = drawn.props.action, before = drawn.children.join("");
      expect(button.version).toBe((await handle("/supplies/mutations.beetle", button.action)).version);
      expect(nodes(results.get("today").value)[0].children.join("")).toBe("Today's lists: 2");
      // A block the host hasn't got yet is an error of its own; the others still answer.
      expect(results.get("later").error).toMatchObject({ code: "not-found" });
      const session = await deviceSession(host.url, token);
      const run = (version: string, mutationID: string) =>
        fetch(`${host.url}/@@${tree}${button.from}?mutation=${button.action}`, {
          method: "POST", headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
          body: JSON.stringify({ version, mutationID, input: { l: button.args.l.key } }),
        });
      const receipt = await run(button.version, "beetle-from-button");
      expect(receipt.status).toBe(200);
      expect(nodes((await nextResult(stream)).value).find((n) => n.type === "Button").children.join("")).not.toBe(before);
      expect((await run("sha256:0", "beetle-old-button")).status).toBe(404);
      // A collection's address is its folder's, and its mutations are its schema's.
      const schema = await handle("/supplies/data/schema.beetle", "nope");
      const missing = await fetch(`${host.url}/@@${tree}/supplies/data?mutation=nope`, {
        method: "POST", headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
        body: JSON.stringify({ version: schema.version, mutationID: "beetle-no-such", input: {} }),
      });
      expect(await missing.json()).toMatchObject({ message: "There is no mutation nope" });
      expect((await run(button.version, "beetle-button-undo")).status).toBe(200);
    } finally { controller.abort(); }
  }, 30_000);

  test("a browser gets a view, a page's view blocks and a data view as HTML or JSON", async () => {
    const base = `${host.url}${host.overstoryd.get(tree)!.canonicalPath!}`.replace(/\/$/, "");
    const session = await deviceSession(host.url, token);
    const get = (path: string) => fetch(`${base}${path}`, { headers: { accept: "text/html", authorization: `Bearer ${session}` } });
    const page = await get("/supplies/Today");
    expect(page.status).toBe(200);
    const text = await page.text();
    expect(text).toContain("Today&#39;s lists: 2".replace("&#39;", "'"));
    expect(text).not.toContain("count(page.children)");
    const list = await get(`/supplies/List?id=${LIST}`);
    expect(list.status).toBe(200);
    const drawn = await list.text();
    expect(drawn).toContain('<h1 class="v v-Text v-heading v-title">Community care</h1>');
    expect(drawn).toContain('style="gap:16px"');
    // A card in another folder links from there; the page's link works as it is.
    const link = drawn.match(/href="([^"]*Practice\.beetle\?id=[^"]*)"/)![1]!;
    const practice = await fetch(new URL(link, `${base}/supplies/List?id=${LIST}`), { headers: { accept: "text/html", authorization: `Bearer ${session}` } });
    expect(practice.status).toBe(200);
    expect(await practice.text()).toContain("On these lists");
    expect(drawn).toContain('style="min-width:min(20 * var(--view-em), 100%);max-width:min(20 * var(--view-em), 100%);align-self:flex-start"');
    // Controls show what they hold; changing one needs a client.
    const practices = await (await get("/supplies/Practices")).text();
    expect(practices).toContain('<option selected>name</option><option>authors</option></select>');
    expect(practices).toContain('disabled value="" placeholder="Search"');
    const data = await get("/supplies/Feeds?view=ListsByOwner&owner=tr_aaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(data.headers.get("content-type")).toContain("application/json");
    expect((await data.json() as any).lists.length).toBe(2);
    expect((await get("/supplies/Feeds?view=Nowhere")).status).toBe(404);
  }, 30_000);

  test("a row created and edited in the same millisecond still edits (its modified moves one past)", async () => {
    frozen = 59;
    try {
      const made = await mutate("createList", { name: "Same moment", visibility: "Public" }, "same-ms-create");
      expect(made.status).toBe(200);
      const id = JSON.parse(made.body.rows[0].key) as string;
      const renamed = await mutate("renameList", { l: id, name: "Same moment, renamed" }, "same-ms-rename");
      expect(renamed.status).toBe(200);
      const again = await mutate("renameList", { l: id, name: "Same moment, again" }, "same-ms-rename-2");
      expect(again.status).toBe(200);
    } finally { frozen = undefined; }
  }, 30_000);

  test("a handle with another code version, or a view the file doesn't declare, is refused", async () => {
    const controller = new AbortController();
    try {
      const stale = await requestViews(controller, [{ id: "list", handle: { ...await handle("/supplies/List.beetle"), version: `sha256:${"0".repeat(64)}` }, input: { id: LIST } }]);
      expect(stale.status).toBe(404);
      expect((await stale.json() as any).message).toContain("not active");
      const missing = await requestViews(controller, [{ id: "list", handle: await handle("/supplies/Feeds.beetle", "Nowhere") }]);
      expect(missing.status).toBe(200);
      expect((await nextResult(events(missing))).error).toMatchObject({ code: "not-found" });
    } finally { controller.abort(); }
  }, 30_000);
  test("a view reads its people's profile cards as its caller may, and follows a profile edit", async () => {
    const controller = new AbortController();
    try {
      const response = await requestViews(controller, [{ id: "feed", handle: await handle("/supplies/Feeds.beetle", "ListsByOwner"), input: { owner: me } }]);
      const stream = events(response);
      const owners = (result: any) => result.value.lists.map((l: any) => l.owner);
      expect(owners(await nextResult(stream))).toContainEqual({ name: "owner", handle: "owner" });

      // The owner names themselves; the stream's result follows.
      const owner = await deviceClient(host.url, token);
      const current = await owner.descriptor(me);
      const snapshot = await owner.snapshot(me, current.tree.root);
      const root = decodeProtocolDirectory(snapshot.objects.get(snapshot.root)!);
      const index = root.entries.find((entry) => entry.name === "_index.md")!;
      const text = entryText(index, snapshot.objects)!;
      const named = encodeProtocolPage(parsePage(new TextEncoder().encode(text.replace(/^displayName: .*$/m, "displayName: Olive Owner")))!);
      const file = hashObject(named);
      const directory = encodeProtocolDirectory({ ...root, entries: root.entries.map((entry) => entry.name === "_index.md" ? { name: entry.name, page: file, created: 0, modified: 0 } : entry) });
      await owner.submitUpdate(me, current.tree.update, { root: hashObject(directory), objects: new Map([...snapshot.objects, [file, named], [hashObject(directory), directory]]) } as never);
      expect(owners(await nextResult(stream))).toContainEqual({ name: "Olive Owner", handle: "owner" });
    } finally { controller.abort(); }
  }, 30_000);

  test("a control whose action is a fact sends it back as a mutation of one line", async () => {
    const controller = new AbortController();
    try {
      const response = await requestViews(controller, [{ id: "names", handle: { tree, path: "/supplies/Names", name: "#1" }, form: "tree" }]);
      const stream = events(response);
      const field = nodes((await nextResult(stream)).value).find((n) => n.type === "TextField")!.props;
      expect(field.action).toMatchObject({ args: { l: { row: "List" } }, fills: "_" });
      expect(field.action.version).toStartWith("sha256:");
      const session = await deviceSession(host.url, token);
      const run = (version: string, mutationID: string) => fetch(`${host.url}/@@${tree}${field.action.from}?mutation=${encodeURIComponent(field.action.action)}`, {
        method: "POST", headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
        body: JSON.stringify({ version, mutationID, input: { l: field.action.args.l.key, _: "Named by a fact" } }),
      });
      const receipt = await run(field.action.version, "beetle-fact");
      expect({ status: receipt.status, body: receipt.status === 200 ? null : await receipt.text() }).toEqual({ status: 200, body: null });
      expect(nodes((await nextResult(stream)).value).find((n) => n.type === "TextField")!.props.value).toBe("Named by a fact");
      expect((await run("sha256:0", "beetle-fact-old")).status).toBe(404);
    } finally { controller.abort(); }
  }, 30_000);
});
