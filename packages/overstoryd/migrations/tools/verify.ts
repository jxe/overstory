// Verify a cutover: server health, each public tree's ref against the migration
// report, every local placement idle, and the authored manifest unchanged.
//   bun run packages/overstoryd/migrations/tools/verify.ts <overstoryd-origin> <report.json> [--bases placements.json] [--manifest before.json after.json] [--sync http://127.0.0.1:4317 | --no-sync]
// The report is what a migration's run.ts prints: { trees: [{ id, root }] }.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { storySyncHeaders, type LocalTreeDescriptor } from "@ovst/protocol";

const args = process.argv.slice(2);
const [origin, reportPath] = args;
if (!origin || !reportPath) {
  console.error("usage: verify.ts <overstoryd-origin> <report.json> [--manifest before after] [--sync origin]");
  process.exit(2);
}
const flag = (name: string, count: number) => { const i = args.indexOf(name); return i >= 0 ? args.slice(i + 1, i + 1 + count) : null; };
const manifest = flag("--manifest", 2);
const sync = flag("--sync", 1)?.[0] ?? "http://127.0.0.1:4317";
const verifySync = !args.includes("--no-sync");
// A report captured over `railway ssh` carries the CLI's own notices before the JSON.
const reportText = await readFile(resolve(reportPath), "utf8");
const report = JSON.parse(reportText.slice(reportText.indexOf("{"))) as { to?: number; trees: Array<{ id: string; root: string }> };
const converted = report.to === 35;
const roots = new Map(report.trees.map(tree => [tree.id, tree.root]));
if (!roots.size || roots.size !== report.trees.length) throw new Error("Invalid migration report inventory");
const required = new Set<string>();
if (args.includes("--bases")) {
  const path = flag("--bases", 1)?.[0];
  if (!path || !verifySync || !converted) throw new Error("--bases requires converted Story Sync verification");
  const bases = JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(bases) || !bases.length) throw new Error("Missing placement inventory");
  for (const { tree } of bases) {
    if (!roots.has(tree) || required.has(tree)) throw new Error("Unknown or duplicate expected placement");
    required.add(tree);
  }
}
const unavailable: string[] = [];
let publicReads = 0, localReads = 0;
const failures: string[] = [];

const health = await fetch(`${origin}/.overstory/health`).catch(() => null);
if (!health?.ok) failures.push(`health: ${health?.status ?? "unreachable"}`);
else if (converted && (await health.json() as { status?: string }).status !== "ok") {
  throw new Error("Host is not serving converted trees. Check maintenance status.");
}

for (const tree of report.trees) {
  const response = await (converted
    ? fetch(origin + "/@@" + encodeURIComponent(tree.id), { headers: { accept: "application/vnd.overstory.resolution+json" }, redirect: "error" })
    : fetch(origin + "/.overstory/trees/" + encodeURIComponent(tree.id))).catch(() => null);
  if (!response) { failures.push(`${tree.id}: unreachable`); continue; }
  if (response.status === 401 || response.status === 403 || response.status === 404) { unavailable.push(tree.id); continue; }
  if (!response.ok) { failures.push(`${tree.id}: HTTP ${response.status}`); continue; }
  const body = await response.json();
  const descriptor = converted ? body.enclosingTree : body.tree;
  if (descriptor?.root !== tree.root || (converted && (descriptor.id !== tree.id || !descriptor.commitId || descriptor.conflicted !== false)))
    failures.push(tree.id + " differs from the server migration report");
  else publicReads++;
}

const local = verifySync ? await fetch(`${sync}/v1/trees`, { headers: await storySyncHeaders() }).catch(() => null) : null;
if (verifySync && !local?.ok) failures.push(`story-sync: ${local?.status ?? "not running"} at ${sync}`);
else if (local) {
  const body = await local.json() as { snapshot: LocalTreeDescriptor[] };
  for (const tree of body.snapshot) {
    if (tree.placement === "remote") continue;
    if (converted && roots.has(tree.id)) {
      if (tree.root !== roots.get(tree.id) || tree.missing || tree.conflicted || tree.declined?.paths.length)
        failures.push(tree.id + " has missing, divergent or unresolved local content");
      else {
        required.delete(tree.id);
        localReads++;
      }
    }
    if (tree.sync !== "idle") failures.push(`${tree.id}: local placement is ${tree.sync ?? "unknown"}, not idle`);
  }
}

for (const id of required) failures.push(id + " was not verified locally");
if (converted && !publicReads) failures.push("No public tree was verified");
if (converted && verifySync && !localReads) failures.push("No local placement was verified");

if (manifest) {
  const diff = Bun.spawn(["bun", "run", resolve(import.meta.dir, "authored-manifest.ts"), "diff", manifest[0]!, manifest[1]!], { stdout: "pipe", stderr: "inherit" });
  const out = await new Response(diff.stdout).text();
  if ((await diff.exited) !== 0) failures.push(`authored files changed: ${out.trim()}`);
}

console.log(JSON.stringify({ ok: failures.length === 0, publicReads, localReads, unavailable: unavailable.length, failures }, null, 2));
process.exit(failures.length ? 1 : 0);
