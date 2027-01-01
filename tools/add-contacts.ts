// One-off: add contacts, by name only, to a person's directory tree.
//   bun tools/add-contacts.ts <configurationTree> <origin> <tree> <contacts.json> <backupDir> [--apply]
// contacts.json is [{ "id": "…", "name": "…" }]. Without --apply nothing is sent. Names are never printed.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compileLogicalSchema, loadChildState } from "@ovst/collection-schema";
import { accountProtocolClient } from "@ovst/client";
import { childEditor, validateChildren } from "../packages/overstoryd/src/updates/node-rows.ts";
import { decodeNodeDirectory, decodeNodeRoot, encodeTreeSnapshotJSON, executeNodeUpdate, prepareNodeUpdates, type Hash, type NodeState, type ProtocolNode, type ProtocolClient } from "@ovst/protocol";

type Contact = { id: string; name: string };

async function people(state: NodeState) {
  const root = decodeNodeRoot(state.objects.get(state.root)!);
  const { people: node, ...others } = decodeNodeDirectory(state.objects.get(root.children!)!);
  if (!node || !("schema" in node) || !(node as ProtocolNode).schema) throw new Error("No people table");
  const typed = node as ProtocolNode;
  const logical = compileLogicalSchema(state.objects.get(typed.schema!)!);
  const loaded = await loadChildState(logical, typed.children as Hash | undefined, async hash => state.objects.get(hash)!);
  const rows = new Map<string, string>();
  for (const [table, list] of loaded.tables) for (const [key, row] of list) rows.set(table + " " + key, JSON.stringify(row));
  const { children: _, meta: _meta, ...page } = typed;
  return { rows, rest: JSON.stringify([others, page, root.id, root.properties]) };
}

export async function plan(state: NodeState, update: string, tree: string, contacts: Contact[], time = Date.now()) {
  if (new Set(contacts.map(c => c.id)).size !== contacts.length) throw new Error("Duplicate contact");
  for (const c of contacts) if (!c.id || c.id.startsWith("contact:") || !c.name?.trim() || Object.keys(c).some(k => k !== "id" && k !== "name")) throw new Error("Invalid contact");
  const before = await people(state);
  const key = (c: Contact) => JSON.stringify([["id", c.id]]);
  const added = contacts.filter(c => !before.rows.has("Contact " + key(c)));
  const check = async (next: NodeState) => {
    const after = await people(next);
    if (after.rest !== before.rest) throw new Error("More than the people rows changed");
    for (const [name, row] of before.rows) if (after.rows.get(name) !== row) throw new Error("An existing row changed");
    if (after.rows.size !== before.rows.size + added.length) throw new Error("Unexpected number of rows");
    for (const c of added) {
      const { fields } = JSON.parse(after.rows.get("Contact " + key(c)) ?? "{}");
      if (fields?.name !== c.name || Object.keys(fields).some(k => k !== "id" && k !== "name")) throw new Error("A contact differs");
    }
  };
  if (!added.length) return { added, skipped: contacts.length, rows: before.rows.size, check };
  const prepared = prepareNodeUpdates(tree, update, [{
    authoredAt: new Date(time).toISOString(), onlyIfHeadIs: update,
    operations: added.map(c => ({ kind: "create" as const, at: { path: ["people"], row: { table: "Contact", key: key(c) } }, value: { id: c.id, name: c.name } })),
  }]);
  // The same operations the host evaluates, run here first against the real objects.
  const local = await executeNodeUpdate(state, prepared.updates[0]!, childEditor());
  await validateChildren(local);
  await check(local);
  return { prepared, added, skipped: contacts.length - added.length, rows: before.rows.size, check };
}

async function run(client: ProtocolClient, tree: string, contacts: Contact[], backup: string, apply: boolean) {
  const head = (await client.descriptor(tree)).tree;
  if (head.conflicted) throw new Error("The tree has open conflicts");
  const snapshot = await client.snapshot(tree, head.root);
  await mkdir(backup, { recursive: true, mode: 0o700 });
  await writeFile(join(backup, `${tree}-${head.update}.json`), JSON.stringify({ tree, update: head.update, snapshot: encodeTreeSnapshotJSON(snapshot) }), { mode: 0o600 });
  const { prepared, added, skipped, rows, check } = await plan(snapshot as NodeState, head.update, tree, contacts);
  const report = { tree, head: head.update, rowsBefore: rows, toAdd: added.length, skipped };
  if (!apply || !prepared) return { ...report, state: "checked, nothing sent" };
  const sent = await client.submitNodeUpdates(tree, prepared);
  const root = sent.head.root;
  await check(await client.snapshot(tree, root) as NodeState);
  return { ...report, state: "added", update: sent.head.commitId, conflicted: sent.head.conflicted };
}

if (import.meta.main) {
  const [configurationTree, origin, tree, file, backup, flag] = process.argv.slice(2);
  if (!configurationTree || !origin || !tree || !file || !backup) throw new Error("usage: <configurationTree> <origin> <tree> <contacts.json> <backupDir> [--apply]");
  const { client } = await accountProtocolClient({ configurationTree, origin }, { timeoutMs: 60_000, required: true });
  console.log(JSON.stringify(await run(client, tree, JSON.parse(await readFile(file, "utf8")), backup, flag === "--apply"), null, 2));
}
