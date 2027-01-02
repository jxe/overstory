/** What one like and one page edit cost on a converted (node-root) host, end to end, and what
 * a watcher is then sent: a tree of PAGES pages in FOLDERS folders, and GAMES games beside them.
 *   PAGES=700 GAMES=133 EDITS=20 bun tests/performance/node-write-cost.ts
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { serveHost } from "@ovst/overstoryd";
import { decodeProtocolDirectory, encodeProtocolDirectory, encodeProtocolPage, hashObject, prepareNodeUpdates } from "@ovst/protocol";
import { deviceClient, deviceSession, testAccount } from "../helpers/devices.ts";
import { collectionDirectory, idRow } from "../support/collection-trees.ts";
import { rehearseHost } from "../../packages/overstoryd/migrations/035-node-roots/run.ts";

const PAGES = Number(process.env.PAGES ?? 700), GAMES = Number(process.env.GAMES ?? 133), EDITS = Number(process.env.EDITS ?? 20);
const FOLDERS = Number(process.env.FOLDERS ?? 28), token = "node-write-bench";
const say = console.log; console.log = () => {};
const pick = (values: number[], at: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * at))]!;
const summary = (values: number[]) => ({ median: +pick(values, 0.5).toFixed(1), p90: +pick(values, 0.9).toFixed(1) });
const text = (n: number) => `# Page ${n}\n\n` + `Paragraph ${n} with some ordinary words in it, and a [link](../other.md).\n\n`.repeat(20);
let schema = "", tree = "";
const sandbox = await mkdtemp(join(tmpdir(), "story-node-write-bench-"));
try {
  const first = await serveHost({ dataRoot: sandbox, hostname: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0",
    accounts: [testAccount("owner", token, { communityWriter: true })] });

  try {
    const client = await deviceClient(first.url, token);
    tree = (await client.account()).account.community.id;
    const head = (await client.descriptor(tree)).tree;
    const { objects } = await client.snapshot(tree, head.root);
    const add = (bytes: Uint8Array) => { const hash = hashObject(bytes); objects.set(hash, bytes); return hash; };
    schema = await readFile(join(import.meta.dir, "../../packages/beetle/examples/games/games/schema.beetle"), "utf8");
    const games = collectionDirectory(schema, { Game: Array.from({ length: GAMES }, (_, i) =>
      idRow(`g${i}`, { name: `Game ${i}`, status: "Draft", description: text(i) })) }, objects);
    const folders = Array.from({ length: FOLDERS }, (_, f) => ({ name: `folder-${String(f).padStart(2, "0")}`,
      directory: add(encodeProtocolDirectory({ type: "directory", entries: Array.from({ length: Math.ceil(PAGES / FOLDERS) }, (_, p) => ({
        name: `page-${String(p).padStart(3, "0")}.md`, created: 1, modified: 1,
        page: add(encodeProtocolPage({ type: "page", id: `p${f}-${p}`, properties: [], body: new TextEncoder().encode(text(f * 100 + p)) })) })) })) }));
    const top = decodeProtocolDirectory(objects.get(head.root)!);
    const bytes = encodeProtocolDirectory({ ...top, entries: [...top.entries, ...folders, { name: "games", directory: games }]
      .sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name))) } as typeof top);
    await client.submitUpdate(tree, head.update, { root: add(bytes), objects });
  } finally { first.server.stop(true); await first.overstoryd[Symbol.asyncDispose](); }

  await rehearseHost(sandbox, async dataRoot => {
    const host = await serveHost({ dataRoot, hostname: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0", nodeRoots: true });
    const abort = new AbortController();
    try {
      const client = await deviceClient(host.url, token), session = await deviceSession(host.url, token);
      const headers = { authorization: `Bearer ${session}`, "content-type": "application/json" };
      const watch = await fetch(`${host.url}/@@${tree}`, { headers: { ...headers, accept: "text/event-stream" }, signal: abort.signal });
      if (!watch.ok) throw new Error(`watch: ${watch.status} ${await watch.text()}`);
      let waiting: ((frame: string) => void) | undefined;
      void (async () => {
        let buffer = "";
        const decoder = new TextDecoder();
        try {
          for await (const chunk of watch.body!) {
            buffer += decoder.decode(chunk, { stream: true });
            for (let end; (end = buffer.indexOf("\n\n")) >= 0; buffer = buffer.slice(end + 2)) {
              const frame = buffer.slice(0, end);
              if (frame.includes("event: tree.update")) waiting?.(frame);
            }
          }
        } catch { /* stopped */ }
      })();
      const timed = async (work: () => Promise<void>) => {
        const frame = new Promise<string>(resolve => { waiting = resolve; });
        const started = performance.now();
        await work();
        const answered = performance.now() - started;
        const sent = await frame;
        return { answered, arrived: performance.now() - started, bytes: sent.length, frame: sent };
      };
      const measure = async (name: string, work: (i: number) => Promise<void>) => {
        const runs = [];
        for (let i = 0; i < EDITS; i++) runs.push(await timed(() => work(i)));
        say(JSON.stringify({ name, pages: PAGES, games: GAMES, first: +runs[0]!.answered.toFixed(1), answered: summary(runs.slice(1).map(r => r.answered)),
          watched: summary(runs.slice(1).map(r => r.arrived)), frameBytes: summary(runs.map(r => r.bytes)) }));
        if (process.env.SHOW) say(JSON.parse(/^data: (.*)$/m.exec(runs.at(-1)!.frame)![1]!).supply.map((s: object) => JSON.stringify(s).length));
      };
      const handlePath = "/games/schema.beetle";
      if (!process.env.ONLY_EDIT) await measure("like", async i => {
        const { version, program } = await host.beetle!.check(host.overstoryd.currentUpdate(tree)!.root as `sha256:${string}`, handlePath);
        const line = schema.split("\n").findIndex(l => l.includes("do={me in g.likes = _}")) + 1;
        const name = [...program.checker.mutations.keys()].find(key => key.startsWith(`do:${line}:`))!;
        await client.invokeMutation({ handle: { tree, path: handlePath, name, version }, mutationID: crypto.randomUUID(), input: { g: `g${i}`, _: true } });
      });
      await measure("edit", async i => {
        const head = host.overstoryd.currentUpdate(tree)!;
        const answer = await client.submitNodeUpdates(tree, prepareNodeUpdates(tree, head.id, [{ authoredAt: new Date().toISOString(),
          operations: [{ kind: "replace", at: { path: ["folder-00", "page-000"], range: [0, 0] }, value: `Edit ${i}. ` }] }]));
        if (!answer) throw new Error("edit refused");
      });
    } finally {
      abort.abort(); host.server.stop(true); await host.overstoryd[Symbol.asyncDispose]();
    }
  });
} finally { await rm(sandbox, { recursive: true, force: true }); }
