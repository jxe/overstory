// One-off: rewrite one typed node's schema text in place. Nothing else changes.
//   bun tools/convert-live.ts <configurationTree> <origin> <tree> <path|.> <backupDir> [--apply]
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compileLogicalSchema } from "@ovst/collection-schema";
import { accountProtocolClient } from "@ovst/client";
import { decodeNodeDirectory, decodeNodeRoot, encodeNodeRoot, executeNodeUpdate, hashObject, prepareNodeUpdates, type ProtocolClient, type ProtocolNode } from "@ovst/protocol";

export function convertText(text: string): string {
  return text.replace(/^(  \w+: +)((?:ordered |unordered )?)(\w+)(\[\]|\?)? <-> (ordered )?(\w+)(\[\]|\?)?( as array)?/gm,
    (all, name, mods, type, ar = "", order = "", inverse, inverseAr = "", array) => {
      const many = ar === "[]" && inverseAr === "[]";
      if (many && ((!array && !mods.startsWith("ordered")) || order)) throw new Error("Needs a hand conversion: " + all);
      return `${name}${many && !mods ? "unordered " : mods}${type}${ar} (inverse ${order}${type}.${inverse}${inverseAr})`;
    });
}

function at(root: string, objects: ReadonlyMap<string, Uint8Array>, path: string[]): ProtocolNode {
  let node = decodeNodeRoot(objects.get(root)!);
  for (const name of path) {
    const next = decodeNodeDirectory(objects.get(node.children!)!)[name];
    if (!next || "tree" in next || "file" in next) throw new Error("No node at " + path.join("/"));
    node = next;
  }
  if (!node.schema) throw new Error("Not a typed node: /" + path.join("/"));
  return node;
}

export async function convert(client: ProtocolClient, tree: string, path: string[], apply: boolean, backup?: string) {
  const head = (await client.descriptor(tree)).tree;
  if (head.conflicted) throw new Error("The tree has open conflicts");
  const snapshot = await client.snapshot(tree, head.root);
  const before = at(head.root, snapshot.objects, path);
  const old = snapshot.objects.get(before.schema!)!;
  const oldText = new TextDecoder("utf-8", { fatal: true }).decode(old);
  const text = convertText(oldText);
  if (backup) {
    await mkdir(backup, { recursive: true });
    await writeFile(join(backup, `${tree}-${path.join("-") || "root"}-${head.update}.beetle`), old);
  }
  if (text === oldText) return { tree, path, head: head.update, state: "already converted" };
  const bytes = new TextEncoder().encode(text);
  const was = compileLogicalSchema(old), now = compileLogicalSchema(bytes);
  if (was.fingerprint !== now.fingerprint) throw new Error("The fingerprint changes");
  const time = Date.now();
  const node = encodeNodeRoot({ ...before, schema: hashObject(bytes), meta: { ...before.meta, modified: Math.max(time, before.meta.modified) } });
  const [update] = prepareNodeUpdates(tree, head.update, [{
    authoredAt: new Date(time).toISOString(), onlyIfHeadIs: head.update,
    operations: [{ kind: "replace", at: path.length ? { path } : {}, value: { node: hashObject(node), supply: [{ bytes }, { bytes: node }] } }],
  }]).updates;
  // The same operation the host evaluates, run here first against the real objects.
  const local = await executeNodeUpdate({ root: head.root, objects: snapshot.objects as Map<string, Uint8Array> }, update!);
  const check = (root: string, objects: ReadonlyMap<string, Uint8Array>) => {
    const after = at(root, objects, path);
    const { schema: _a, meta: _b, ...rest } = before;
    const { schema, meta: _c, ...others } = after;
    if (schema !== hashObject(bytes) || JSON.stringify(rest) !== JSON.stringify(others)) throw new Error("More than the schema changed");
    const gone = [...snapshot.objects.keys()].filter(h => !objects.has(h));
    // Gone: the old schema and one directory (or root) object per level.
    if (gone.length > 2 + path.length || !gone.includes(before.schema!)) throw new Error("Unexpected objects dropped: " + gone.length);
  };
  check(local.root, local.objects);
  const changes = oldText.split("\n").flatMap((line, i) => line === text.split("\n")[i] ? [] : [[line, text.split("\n")[i]]]);
  const report = { tree, path, head: head.update, fingerprint: now.fingerprint, children: before.children, changes };
  if (!apply) return { ...report, state: "checked, nothing sent" };
  await client.submitNodeUpdates(tree, { base: head.update, updates: [update!] });
  const next = (await client.descriptor(tree)).tree;
  check(next.root, (await client.snapshot(tree, next.root)).objects);
  return { ...report, state: "converted", update: next.update, conflicted: next.conflicted };
}

if (import.meta.main) {
  const [configurationTree, origin, tree, path, backup, flag] = process.argv.slice(2);
  if (!backup) throw new Error("usage: <configurationTree> <origin> <tree> <path|.> <backupDir> [--apply]");
  const { client } = await accountProtocolClient({ configurationTree, origin }, { timeoutMs: 60_000, required: true });
  console.log(JSON.stringify(await convert(client, tree!, path === "." ? [] : path!.split("/"), flag === "--apply", backup), null, 2));
}
