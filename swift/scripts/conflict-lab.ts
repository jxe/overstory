#!/usr/bin/env bun
/**
 * Conflict lab: a disposable local host and tree for exercising the Mac
 * app's accepted-choice review against real overstoryd merges.
 *
 *   bun swift/scripts/conflict-lab.ts up            start overstoryd, claim, place and seed
 *   bun swift/scripts/conflict-lab.ts app [--build] launch the Debug app against the lab
 *   bun swift/scripts/conflict-lab.ts make <scenario>
 *   bun swift/scripts/conflict-lab.ts edit <page> <find> <replace>
 *   bun swift/scripts/conflict-lab.ts put <entry> [text]   untraced snapshot, as folder sync sends; no text deletes
 *   bun swift/scripts/conflict-lab.ts inspect       accepted decisions, as the server holds them
 *   bun swift/scripts/conflict-lab.ts resolve <decision>   keep what the tree shows now
 *   bun swift/scripts/conflict-lab.ts down | reset
 *
 * Every command prints one JSON object on stdout. Everything lives under
 * `.story-lab/conflicts` (gitignored). The app runs with a redirected
 * `STORY_HOME` (which also holds its Application Support state) and its
 * bundled helper on the test port, so it never reaches the user's daemon,
 * data or the live host.
 */
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { storySyncHeaders } from "@ovst/protocol";

const repository = join(import.meta.dir, "../..");
// STORY_LAB_NODES=1: a second lab, whose host `convert` moves to node roots, the format the live host serves.
const nodes = process.env.STORY_LAB_NODES === "1";
const lab = join(repository, nodes ? ".story-lab/nodes" : ".story-lab/conflicts");
const digestPath = join(lab, "reset-digest");
const dataHome = join(lab, "data-home");
const folder = join(lab, "tree");
const statePath = join(lab, "state.json");
const port = nodes ? 4391 : 4390;
const origin = `http://127.0.0.1:${port}`;
process.env.STORY_HOME = dataHome;
// The lab's keys are worthless, so they stay in its data home: each new one in the
// Keychain would have macOS ask whether the app and its helper may read it.
process.env.STORY_CREDENTIAL_STORE = "file";

interface LabState { tree: string; hostPid: number; appPid?: number }

const pages: Record<string, string> = {
  "_index.md": "---\nid: pg_lab_index\n---\n\n# Conflict lab\n\nScenario pages live beside this one.\n",
  "Errands.md": "---\nid: pg_lab_errands\n---\n\n# Errands\n\nPick up the bike from the shop on Thursday.\n\n- Once Rebecca is here\n  - Run\n  - Tips for each of the cleaners €40\n  - Groceries\n\nCall the landlord about the heater.\n",
  "Sentence.md": "---\nid: pg_lab_sentence\n---\n\n# Sentence\n\nWe meet at the farmers market every Saturday morning.\n\nBring a bag.\n",
  "List.md": "---\nid: pg_lab_list\n---\n\n# List\n\n- Milk\n- Eggs from the farm stand\n- Bread\n",
  "Table.md": "---\nid: pg_lab_table\n---\n\n# Table\n\n| Day | Plan |\n| --- | --- |\n| Mon | Swim |\n| Tue | Run |\n",
  "Two.md": "---\nid: pg_lab_two\n---\n\n# Two\n\nThe first paragraph talks about apples.\n\nA quiet middle paragraph.\n\nThe last paragraph talks about pears.\n",
  "Title.md": "---\nid: pg_lab_title\ntitle: Title\n---\n\n# Title\n\nFrontmatter clash.\n",
  "Trip.md": "---\nid: pg_lab_trip\n---\n\n# Trip\n\nPack the tent.\n",
  "Notes.txt": "Plain notes, not a page.\nSecond line.\n",
  // View blocks over a collection, drawn by the lab host: open Views, add a chore, tick it.
  "Views.md": "---\nid: pg_lab_views\n---\n\n# Views\n\nThree view blocks, drawn from the chores beside this page.\n\n```view\nfrom Chores/schema.beetle import addChore, setDone, renameChore, removeChore\n\n<Text style=\"heading\">{count(c in Chore where not c.done)} of {count(Chore)} left</Text>\n```\n\nA paragraph between them.\n\n```view\nview Chores():\n  <Column spacing=\"small\">\n    <Row for={c in Chore} orderBy={c.name} spacing=\"medium\">\n      <Toggle value={c.done} action={setDone(c: c)} />\n      <Text editable value={c.name} action={renameChore(c: c)} grow={1} />\n      <Button action={removeChore(c: c)}>Remove</Button>\n    </Row>\n  </Column>\n```\n\n```view\n<Form action={addChore()} style=\"card\">\n  <TextField name=\"name\" placeholder=\"What is there to do?\" />\n  <Picker name=\"room\">Room</Picker>\n  <Button>Add</Button>\n</Form>\n```\n\n```beetle\n// Colored, never drawn.\nview Plain():\n  <Text>{count(Chore)}</Text>\n```\n\nThe end.\n",
  "Chores/schema.beetle": "main table Chore:\n  name:  Text\n  room:  Room (inverse Room.chores[])\n  done:  Bool\n  by:    Person? (inverse Person.chores[])\n\nenum Room:\n  Kitchen\n  Garden\n\nmutation addChore(name: Text, room: Room):\n  if name == \"\":\n    invalid \"Say what there is to do\"\n  Chore(name: name, room: room, done: false)\n\nmutation setDone(c: Chore, done: Bool):\n  c.done = done\n\nmutation renameChore(c: Chore, name: Text):\n  c.name = name\n\nmutation removeChore(c: Chore):\n  not Chore(id: c.id)\n",
  "Photo.bin": "original\0",
  "Assets": "Assets is a file for now.\n",
};

/** A whole-entry writer: each named entry becomes this text, bytes, folder, or is deleted. */
type EntryValue = { text: string } | { folder: Record<string, string> } | null;

/** A traced edit: replace `find` in `page`, or remove the page when `replace` is null. */
type Edit = [page: string, find: string, replace: string | null];
/** Each scenario is a set of concurrent writers; each writer's edits apply from the same base. */
const scenarios: Record<string, { page: string; writers: (Edit[] | Record<string, EntryValue>)[]; after?: Edit[] }> = {
  "delete-page": { page: "Trip.md", writers: [
    [["Trip.md", "Pack the tent.", "Pack the tent and the stove."], ["Sentence.md", "Bring a bag.", "Bring a big bag."]],
    [["Trip.md", "", null], ["Two.md", "A quiet middle paragraph.", "A calm middle paragraph."]],
  ] },
  binary: { page: "Photo.bin", writers: [{ "Photo.bin": { text: "left\0" } }, { "Photo.bin": { text: "right\0" } }] },
  "delete-file": { page: "Notes.txt", writers: [
    { "Notes.txt": { text: "Plain notes, rewritten on the laptop.\nSecond line.\n" } },
    { "Notes.txt": null },
  ] },
  kind: { page: "Assets", writers: [
    { Assets: { text: "Assets is still a file, edited.\n" } },
    { Assets: { folder: { "logo.txt": "logo\n", "notes.txt": "notes\n" } } },
  ] },
  sentence: { page: "Sentence.md", writers: [
    [["Sentence.md", "the farmers market", "the co-op"]],
    [["Sentence.md", "the farmers market", "the corner bakery"]],
  ] },
  "delete-edit": { page: "Errands.md", writers: [
    [["Errands.md", "  - Tips for each of the cleaners €40\n", "  - Tips for each of the cleaners €50\n"]],
    [["Errands.md", "- Once Rebecca is here\n  - Run\n  - Tips for each of the cleaners €40\n  - Groceries\n\n", ""]],
  ] },
  "list-item": { page: "List.md", writers: [
    [["List.md", "Eggs from the farm stand", "Eggs (a dozen)"]],
    [["List.md", "Eggs from the farm stand", "Eggs from the market"]],
  ] },
  "table-cell": { page: "Table.md", writers: [
    [["Table.md", "| Tue | Run |", "| Tue | Long run |"]],
    [["Table.md", "| Tue | Run |", "| Tue | Rest |"]],
  ] },
  "two-ranges": { page: "Two.md", writers: [
    [["Two.md", "talks about apples", "praises apples"], ["Two.md", "talks about pears", "praises pears"]],
    [["Two.md", "talks about apples", "doubts apples"], ["Two.md", "talks about pears", "doubts pears"]],
  ] },
  frontmatter: { page: "Title.md", writers: [
    [["Title.md", "title: Title", "title: Morning"]],
    [["Title.md", "title: Title", "title: Evening"]],
  ] },
  "keep-editing": { page: "Errands.md", writers: [
    [["Errands.md", "  - Tips for each of the cleaners €40\n", "  - Tips for each of the cleaners €50\n"]],
    [["Errands.md", "- Once Rebecca is here\n  - Run\n  - Tips for each of the cleaners €40\n  - Groceries\n\n", ""]],
  ], after: [
    ["Errands.md", "on Thursday", "on Friday"],
    ["Errands.md", "about the heater", "about the heater and the sink"],
    ["Errands.md", "# Errands\n", "# Errands\n\nUpdated plan.\n"],
  ] },
};

function out(value: unknown): void { console.log(JSON.stringify(value, null, 2)); }
function log(message: string): void { console.error(message); }
async function loadState(): Promise<LabState> {
  if (!existsSync(statePath)) throw new Error("The lab is not up; run `conflict-lab.ts up`");
  return JSON.parse(await readFile(statePath, "utf8"));
}
function alive(pid?: number): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function run(command: string[], environment: Record<string, string> = {}, cwd = repository): Promise<void> {
  const child = Bun.spawn(command, { cwd, env: { ...Bun.env, ...environment }, stdout: 2, stderr: "inherit" });
  if (await child.exited !== 0) throw new Error(`${command.join(" ")} failed`);
}
async function waitForStory(): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await fetch(`${origin}/.overstory/`); return; } catch { await Bun.sleep(100); }
  }
  throw new Error("Lab overstoryd did not start");
}

async function client() {
  const { ProtocolClient } = await import("@ovst/protocol");
  const { listLocalAccounts } = await import("@ovst/story-sync/state");
  const { HostAccountStore } = await import("@ovst/protocol");
  const account = (await listLocalAccounts()).find((candidate) => candidate.host?.startsWith(origin));
  if (!account) throw new Error("No lab account is claimed");
  const credential = await new HostAccountStore(account.configurationTree).get();
  if (!credential) throw new Error("The lab account credential is unavailable");
  return new ProtocolClient(origin, credential.accountToken);
}

/** The tree's current accepted state with every object of its root. */
async function current(wire: Awaited<ReturnType<typeof client>>, tree: string) {
  const { tree: descriptor } = await wire.descriptor(tree);
  const snapshot = await wire.snapshot(tree, descriptor.root);
  return { state: descriptor.update, root: descriptor.root, conflicted: descriptor.conflicted, objects: new Map(snapshot.objects) };
}

async function fileHash(objects: Map<string, Uint8Array>, root: string, name: string) {
  const { decodeProtocolDirectory } = await import("@ovst/protocol");
  const entry = decodeProtocolDirectory(objects.get(root)!).entries.find((candidate) => candidate.name === name);
  if (!entry?.file) throw new Error(`No page ${name}`);
  return entry.file;
}

/** One candidate made of exact source edits located by UTF-8 byte offset. */
async function candidate(base: { root: string; objects: Map<string, Uint8Array> }, edits: Edit[]) {
  const { executeExactSourceEdits } = await import("../../tests/support/source-edits.ts");
  const operations = [];
  for (const [index, [page, find, replace]] of edits.entries()) {
    const object = await fileHash(base.objects, base.root, page);
    if (replace === null) {
      operations.push({ key: `remove${index}`, kind: "removeEntry" as const,
        source: { material: { kind: "basis" as const, path: `/${page}`, object } } });
      continue;
    }
    const source = Buffer.from(base.objects.get(object)!);
    const at = source.indexOf(Buffer.from(find));
    if (at < 0) throw new Error(`${page} does not contain ${JSON.stringify(find)}`);
    operations.push({
      key: `edit${index}`, kind: "editSource" as const,
      source: { material: { kind: "basis" as const, path: `/${page}`, object }, range: [at, at + Buffer.byteLength(find)] as [number, number] },
      text: replace,
    });
  }
  const sourceEdits = operations.filter((operation) => operation.kind === "editSource");
  const executed = await executeExactSourceEdits(base.root as never, sourceEdits as never, async (hash) => base.objects.get(hash)!);
  let root: string = executed.root;
  const generated = new Map<string, Uint8Array>(executed.generated);
  const removed = new Set(operations.filter((operation) => operation.kind === "removeEntry")
    .map((operation) => operation.source.material.path.slice(1)));
  if (removed.size) {
    // Root-level removals only; the lab's pages all live at the root.
    const { decodeProtocolDirectory, encodeProtocolDirectory, hashObject } = await import("@ovst/protocol");
    const directory = decodeProtocolDirectory(generated.get(root) ?? base.objects.get(root)!);
    directory.entries = directory.entries.filter((entry) => !removed.has(entry.name));
    const bytes = encodeProtocolDirectory(directory);
    root = hashObject(bytes);
    generated.set(root, bytes);
  }
  return {
    change: crypto.randomUUID(), candidate: root,
    trace: [{ before: base.root, after: root, operations }], resolves: [],
    objects: [...generated].map(([hash, bytes]) => ({ hash, bytes })), deltas: [],
  };
}

/** One snapshot candidate replacing whole root entries (no source trace). */
async function entriesCandidate(base: { root: string; objects: Map<string, Uint8Array> }, entries: Record<string, EntryValue>) {
  const { decodeProtocolDirectory, encodeProtocolDirectory, hashObject } = await import("@ovst/protocol");
  const objects = new Map<string, Uint8Array>();
  const put = (bytes: Uint8Array) => { const hash = hashObject(bytes); objects.set(hash, bytes); return hash; };
  const folder = (value: { type: "directory"; entries: any[] }) => {
    value.entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    return put(encodeProtocolDirectory(value as never));
  };
  const root = decodeProtocolDirectory(base.objects.get(base.root)!);
  for (const [name, value] of Object.entries(entries)) {
    root.entries = root.entries.filter((entry) => entry.name !== name);
    if (value && "text" in value) root.entries.push({ name, file: put(new TextEncoder().encode(value.text)) } as never);
    else if (value) root.entries.push({ name, directory: folder({ type: "directory", entries:
      Object.entries(value.folder).map(([child, text]) => ({ name: child, file: put(new TextEncoder().encode(text)) })) }) } as never);
  }
  const candidate = folder(root as never);
  return { change: crypto.randomUUID(), candidate, trace: null, resolves: [], deltas: [],
    objects: [...objects].map(([hash, bytes]) => ({ hash, bytes })) };
}

async function inspect(wire: Awaited<ReturnType<typeof client>>, tree: string) {
  const now = await current(wire, tree);
  const decisions = [];
  let after: string | undefined;
  do {
    const page = await wire.conflicts(tree, now.state, now.root, after ? { after } : {});
    decisions.push(...page.decisions);
    after = page.next ?? undefined;
  } while (after);
  return {
    state: now.state, conflicted: now.conflicted,
    decisions: decisions.map((decision) => ({
      id: decision.id, kind: decision.kind, dependencies: decision.dependencies.length,
      affected: decision.affected.map((ref) => ({ path: ref.material.kind === "basis" ? ref.material.path : ref.material.kind, range: ref.range })),
      selected: decision.selected,
      alternatives: decision.alternatives.map((alternative) => ({ id: alternative.id, value: Object.keys(alternative.value)[0] })),
    })),
  };
}

async function up() {
  await mkdir(lab, { recursive: true });
  const fresh = !existsSync(join(lab, "host"));
  if (!existsSync(statePath) || !alive((await loadState()).hostPid)) {
    const child = Bun.spawn(["bun", import.meta.path, "serve", fresh ? "--fresh" : ""], {
      cwd: repository, env: { ...process.env, STORY_HOME: dataHome }, stdout: Bun.file(join(lab, "overstoryd.log")), stderr: Bun.file(join(lab, "overstoryd.log")),
    });
    child.unref();
    await waitForStory();
    if (!fresh) {
      const state = await loadState();
      await writeFile(statePath, JSON.stringify({ ...state, hostPid: child.pid }));
      return out({ host: origin, tree: state.tree, dataHome, restarted: true });
    }
    await writeFile(statePath, JSON.stringify({ tree: "", hostPid: child.pid }));
  } else {
    const state = await loadState();
    return out({ host: origin, tree: state.tree, dataHome, running: true });
  }
  // First run: claim `~joe` into the lab data home and place the seeded tree.
  await mkdir(folder, { recursive: true });
  for (const [name, text] of Object.entries(pages)) {
    await mkdir(dirname(join(folder, name)), { recursive: true });
    await writeFile(join(folder, name), text);
  }
  // Views that open as screens: Supplies/Home.beetle links to List.beetle, and that to Practice.beetle.
  await cp(join(repository, "packages/beetle/examples/supplies"), join(folder, "Supplies"), { recursive: true, filter: (path) => !path.endsWith("/scripts") });
  const profile = join(lab, "profile");
  // A throwaway control daemon claims `~joe` and places the tree; the app's
  // bundled helper later finds both in the lab data home.
  const { serveStorySyncControl } = await import("@ovst/story-sync");
  const control = await serveStorySyncControl({ port: 0 });
  try {
    const claimed = await fetch(`${control.url}/v1/bootstrap/accounts`, {
      method: "POST", headers: { "content-type": "application/json", ...await storySyncHeaders() },
      body: JSON.stringify({ account: `${origin}/~joe`, path: profile, displayName: "Conflict lab Mac" }),
    });
    if (!claimed.ok) throw new Error(`Claim failed: ${await claimed.text()}`);
    await run(["bun", "packages/cli/src/index.ts", "place", await realpath(folder), `${origin}/~joe/lab`],
      { STORY_HOME: dataHome, STORY_SYNC_URL: control.url });
  } finally {
    control.server.stop(true);
    await control.service[Symbol.asyncDispose]();
  }
  const { loadLocalPlacements } = await import("@ovst/client");
  const placed = (await loadLocalPlacements()).placements.find((candidate) => candidate.path === folder || candidate.path.endsWith(`/${nodes ? "nodes" : "conflicts"}/tree`));
  if (!placed) throw new Error("The lab tree was not placed");
  const state = { ...(await loadState()), tree: placed.tree };
  await writeFile(statePath, JSON.stringify(state));
  out({ host: origin, tree: placed.tree, dataHome, created: true });
}

async function serve(fresh: boolean) {
  const { serveHost } = await import("@ovst/overstoryd");
  let community;
  if (fresh) {
    const { ProfileIdentityStore } = await import("@ovst/client");
    const profile = join(lab, "profile");
    await mkdir(profile, { recursive: true });
    const identity = await new ProfileIdentityStore().create(profile);
    community = { handle: "lab", name: "Conflict lab", firstWriter: { handle: "joe", profileTree: identity.profileTree } };
  }
  await serveHost({ dataRoot: join(lab, "host"), publicOrigin: origin, hostname: "127.0.0.1", port, ...(community ? { community } : {}),
    ...(existsSync(digestPath) ? { nodeRoots: true, resetDigest: await readFile(digestPath, "utf8") } : {}) });
  log(`conflict lab overstoryd on ${origin}`);
  await new Promise(() => {});
}

async function app(build: boolean) {
  const state = await loadState();
  const derived = join(lab, "DerivedData");
  const workspace = existsSync(join(repository, "swift/Story.local.xcworkspace")) ? ["-workspace", "Story.local.xcworkspace"] : ["-project", "Story.xcodeproj"];
  const binary = join(derived, "Build/Products/Debug/Story.app/Contents/MacOS/Story");
  if (build || !existsSync(binary)) {
    await run(["xcodebuild", ...workspace, "-scheme", "Story", "-configuration", "Debug", "-destination", "platform=macOS",
      "-derivedDataPath", derived, "build", "-quiet",
      // Its own identity, so nothing that addresses the app by bundle
      // (automation, Launch Services) can reach the user's installed Story.
      "PRODUCT_BUNDLE_IDENTIFIER=org.nxhx.Arbor.lab"], {}, join(repository, "swift"));
  }
  if (alive(state.appPid)) process.kill(state.appPid!);
  // The bundled helper outlives its app; a new build must not reuse an old one.
  Bun.spawnSync(["pkill", "-f", `${join(derived, "Build/Products/Debug/Story.app")}/Contents/MacOS/story-sync`]);
  const child = Bun.spawn([binary], {
    env: { ...Bun.env, STORY_HOME: dataHome, STORY_TEST_BUNDLED_HELPER: "1", STORY_DISABLE_PERSISTENT_DAEMON: "1", STORY_TEST_TREE: state.tree },
    stdout: Bun.file(join(lab, "app.log")), stderr: Bun.file(join(lab, "app.log")),
  });
  child.unref();
  // A bare exec opens no window until the app is asked to reopen.
  await Bun.sleep(1500);
  Bun.spawnSync(["open", "-b", "org.nxhx.Arbor.lab"]);
  await writeFile(statePath, JSON.stringify({ ...state, appPid: child.pid }));
  out({ app: binary, pid: child.pid, tree: state.tree });
}

async function make(name: string) {
  const scenario = scenarios[name];
  if (!scenario) throw new Error(`Unknown scenario; choose one of ${Object.keys(scenarios).join(", ")}`);
  const state = await loadState(), wire = await client();
  const base = await current(wire, state.tree);
  const results = [];
  for (const edits of scenario.writers) {
    const update = Array.isArray(edits) ? await candidate(base, edits) : await entriesCandidate(base, edits);
    const response = await wire.submitUpdates(state.tree, { base: base.state, updates: [update] });
    results.push(response.results.map((result) => ({ outcome: result.outcome, conflicted: result.update.conflicted })));
  }
  for (const edit of scenario.after ?? []) {
    const now = await current(wire, state.tree);
    const response = await wire.submitUpdates(state.tree, { base: now.state, updates: [await candidate(now, [edit])] });
    results.push(response.results.map((result) => ({ outcome: result.outcome, conflicted: result.update.conflicted })));
  }
  out({ scenario: name, page: scenario.page, submissions: results, ...(await inspect(wire, state.tree)) });
}

async function edit(page: string, find: string, replace: string) {
  const state = await loadState(), wire = await client();
  const now = await current(wire, state.tree);
  const response = await wire.submitUpdates(state.tree, { base: now.state, updates: [await candidate(now, [[page, find, replace]])] });
  out({ outcome: response.results[0]!.outcome, conflicted: response.results[0]!.update.conflicted });
}

async function put(name: string, text: string | undefined) {
  const state = await loadState(), wire = await client();
  const now = await current(wire, state.tree);
  const update = await entriesCandidate(now, { [name]: text === undefined ? null : { text } });
  const response = await wire.submitUpdates(state.tree, { base: now.state, updates: [update as never] });
  out({ outcome: response.results[0]!.outcome, conflicted: response.results[0]!.update.conflicted });
}

async function resolve(decision: string) {
  const state = await loadState(), wire = await client();
  const now = await current(wire, state.tree);
  const page = await wire.conflicts(state.tree, now.state, now.root, { conflict: decision });
  const found = page.decisions.find((d) => d.id === decision);
  if (!found) throw new Error(`No open decision ${decision}`);
  // A resolution names every alternative it considered; the unchanged root keeps what shows.
  const response = await wire.submitUpdates(state.tree, { base: now.state, updates: [{
    change: crypto.randomUUID(), candidate: now.root, trace: null,
    resolves: [{ state: now.state, conflict: decision, alternatives: found.alternatives.map((a) => a.id) }], objects: [], deltas: [],
  } as never] });
  out({ outcome: response.results[0]!.outcome, conflicted: response.results[0]!.update.conflicted });
}

/** Stop the lab host and run migration 035 on its data, as the live host was converted; `up` then serves node roots. */
async function convert() {
  if (!nodes) throw new Error("Only the STORY_LAB_NODES=1 lab converts");
  const { hostPid } = await loadState();
  await down();
  while (alive(hostPid)) await Bun.sleep(100);
  const { canonicalCBORHash } = await import("@ovst/protocol");
  const { rehearseHost } = await import("../../packages/overstoryd/migrations/035-node-roots/run.ts");
  const { applyReset } = await import("../../packages/overstoryd/migrations/035-node-roots/apply.ts");
  let digest = "", inventory: unknown;
  await rehearseHost(join(lab, "host"), async (_, __, resets) => {
    digest = canonicalCBORHash(inventory = { from: 34, to: 35, heads: Array.from(resets, ([tree, head]) => ({ tree, ...head })) });
  });
  const report = await applyReset(join(lab, "host"), digest);
  await writeFile(digestPath, digest);
  // Story Sync's control process adopts the new heads from here, as the README's release startup does.
  const { overstoryPrivateRoot } = await import("@ovst/protocol");
  const bundle = join(overstoryPrivateRoot(), "reset-035");
  await mkdir(bundle, { recursive: true, mode: 0o700 });
  await writeFile(join(bundle, "reset.json"), JSON.stringify(inventory) + "\n", { mode: 0o600 });
  await writeFile(join(bundle, "control.json"), JSON.stringify({ origin, digest }), { mode: 0o600 });
  out({ converted: true, from: report.from, to: report.to });
}

async function down() {
  if (!existsSync(statePath)) return out({ stopped: [] });
  const state = await loadState(), stopped = [];
  for (const pid of [state.appPid, state.hostPid]) if (alive(pid)) { process.kill(pid!); stopped.push(pid); }
  out({ stopped });
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case "up": await up(); break;
  case "serve": await serve(rest.includes("--fresh")); break;
  case "app": await app(rest.includes("--build")); break;
  case "make": await make(rest[0] ?? ""); break;
  case "edit": await edit(rest[0]!, rest[1]!, rest[2] ?? ""); break;
  case "put": await put(rest[0]!, rest[1]); break;
  case "inspect": { const state = await loadState(); out(await inspect(await client(), state.tree)); break; }
  case "resolve": await resolve(rest[0]!); break;
  case "convert": await convert(); break;
  case "down": await down(); break;
  case "reset": {
    // Everything but the app build, which is slow to redo and holds no lab state.
    await down();
    const { readdir } = await import("node:fs/promises");
    for (const name of existsSync(lab) ? await readdir(lab) : []) if (name !== "DerivedData") await rm(join(lab, name), { recursive: true, force: true });
    out({ reset: lab });
    break;
  }
  default:
    console.error("usage: conflict-lab.ts up | app [--build] | make <scenario> | edit <page> <find> <replace> | inspect | resolve <decision> <alternative> | convert | down | reset");
    process.exit(2);
}
process.exit(0);
