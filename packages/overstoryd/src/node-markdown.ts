import { collectionRowProperties, sharedCollectionSchemaCache, loadChildState, nameCollectionRows, plainTables } from "@ovst/collection-schema";
import { canonicalPageFile, decodeNodeRoot, decodeNodeDirectory, decodeNodeProperties, decodeStableKey,
  encodeStableKey, hashObject, type Hash, type NodeDirectory, type ProtocolNode } from "@ovst/protocol";
import { isPersonValue } from "@ovst/beetle/tables";
import { storedFileHeaders } from "./response-policy.ts";
import { protocolCollectionRowMarkdown, protocolCollectionRowTitle } from "./projection.ts";

/** A child: `href` is its pinned address, and `linked` the live address by name that a link to it on the page has. */
type Link = { name: string; href: string; linked?: string; title?: string };
/** A row whose page is asked for: its typed node, table, key and title. */
export type DrawnRow = { node: string; table: string; stableKey: string; title: string };
/** The handles of the host's people, which name their pages in a collection that draws people. */
export type People = { id: (handle: string) => string | undefined; handle: (id: string) => string | undefined };
type List = (title: string, children: Link[]) => string;

/** The graph and Link come from one retained read. Never look up a mutable
 * head again to build a child link, resolve a selector or read a row. */
export async function nodeMarkdown(tree: string, root: string, load: (hash: string) => Promise<Uint8Array>,
  rawPath: string, list: List,
  render?: (source: string, path: string, index: boolean, children: Link[], row?: DrawnRow) => Promise<Response>,
  readable: (tree: string) => boolean = () => false,
  resolve?: (logical: string, key: string | null) => Response,
  people?: People): Promise<Response | null> {
  const prefix = "/@@" + tree + "~" + root.slice(7);
  async function bytes(hash: string) {
    const value = await load(hash);
    if (hashObject(value) !== hash) throw new Error("Invalid page object");
    return value;
  }
  const top = decodeNodeRoot(await bytes(root));
  const entries = async (node: ProtocolNode): Promise<NodeDirectory> =>
    node.children && !node.schema ? decodeNodeDirectory(await bytes(node.children)) : Object.create(null);
  const path: string[] = [];
  const url = () => prefix + path.map(name => "/" + encodeURIComponent(name)).join("");
  const response = (body: string | Uint8Array) => new Response(typeof body === "string" ? body : new Uint8Array(body), {
    headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "private, no-cache",
      vary: "Accept, Authorization, Overstory-Access-Link", link: '<' + url() + '>; rel="urn:overstory:pinned"' },
  });
  const logical = () => "/" + path.join("/");
  const listing = (links: Link[]) => {
    links.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    return render ? render("", logical(), true, links) : response(list(path.at(-1) ?? tree, links));
  };
  const parts = rawPath === "/" ? [] : rawPath.slice(1).split("/");
  let node = top;
  if (parts[0]?.startsWith("@") && !parts[0].startsWith("@(")) {
    const token = parts.shift()!.slice(1);
    if (!token || token.includes(",") || !decodeStableKey("id:" + token)) return null;
    const id = literal(token);
    if (!id) return null;
    const matches: { node: ProtocolNode; path: string[] }[] = [];
    async function find(current: ProtocolNode, names: string[]): Promise<void> {
      if (matches.length > 1) return;
      if (current.id === id) matches.push({ node: current, path: names });
      for (const [name, child] of Object.entries(await entries(current))) {
        if (!("file" in child || "tree" in child)) await find(child, [...names, name]);
      }
    }
    await find(top, []);
    if (matches.length !== 1) return null;
    node = matches[0]!.node;
    path.push(...matches[0]!.path);
  }
  while (!node.schema && parts.length) {
    const raw = parts.shift()!;
    if (raw.startsWith("@(")) return null;
    const name = literal(raw);
    if (!name) return null;
    const directory = await entries(node);
    if (!Object.hasOwn(directory, name)) return null;
    const child = directory[name];
    if (!child || "tree" in child) return null;
    if ("file" in child) {
      if (parts.length) return null;
      if (resolve) return resolve("/" + [...path, name].join("/"), null);
      return new Response(new Uint8Array(await bytes(child.file)), { headers: {
        ...storedFileHeaders(name), "cache-control": "private, no-cache",
        vary: "Accept, Authorization, Overstory-Access-Link",
      } });
    }
    node = child;
    path.push(name);
  }
  if (resolve && !parts.length) return resolve(logical(), node.id ? JSON.stringify([["id", node.id]]) : null);
  if (resolve && node.schema && parts.length === 1 && literal(parts[0]!) === "schema.beetle") {
    return resolve("/" + [...path, "schema.beetle"].join("/"), null);
  }
  const childrenOf = async () => Object.entries(await entries(node))
    .filter(([, child]) => !("tree" in child) || readable(child.tree))
    .map(([name, child]) => ({
      name, ...("tree" in child ? {} : { linked: "/@@" + tree + [...path, name].map(part => "/" + encodeURIComponent(part)).join("") }), href: "tree" in child ? "/@@" + child.tree :
        "id" in child && child.id ? prefix + "/@" + encodeStableKey(JSON.stringify([["id", child.id]])).slice(3)
        : url() + "/" + encodeURIComponent(name),
    }));
  if (!parts.length && (node.properties || node.id)) {
    const page = node.properties ? decodeNodeProperties(await bytes(node.properties), node.id)
      : { type: "page" as const, id: node.id!, properties: [], body: new Uint8Array() };
    const source = canonicalPageFile(page);
    return render ? render(new TextDecoder().decode(source), logical(), node.meta.style?.file === "_index", await childrenOf()) : response(source);
  }
  if (!node.schema) return listing(await childrenOf());
  const schema = sharedCollectionSchemaCache.compileLogical(await bytes(node.schema));
  const state = await loadChildState(schema, node.children as Hash | undefined, bytes);
  const { main, rows } = nameCollectionRows([], schema, plainTables(schema, state));
  const first = parts[0] && literal(parts[0]);
  if (first === "Person" && parts.length === 2 && !rows.has(first)) {
    // A person's page in this collection (spec 2.1, Views of rows), which needs no row: by handle, or by key.
    const raw = parts[1]!;
    const pairs = raw.startsWith("@(") && raw.endsWith(")") ? JSON.parse(decodeStableKey(raw.slice(2, -1)) ?? "null") as [string, unknown][] | null : null;
    const named = raw.startsWith("@(") ? null : literal(raw);
    const id = pairs ? (pairs.length === 1 && pairs[0]![0] === "id" ? pairs[0]![1] : null) : named && (people?.id(named) ?? named);
    if (!isPersonValue(id)) return null;
    const typed = logical(), stableKey = JSON.stringify([["id", id]]), title = people?.handle(id) ?? id;
    path.push("Person", title);
    if (resolve) return resolve(logical(), stableKey);
    return render ? render("", logical(), false, [], { node: typed, table: "Person", stableKey, title }) : response(`# ${title}\n`);
  }
  const table = first && first !== main && !parts[0]!.startsWith("@(") && rows.has(first) ? first : main;
  if (table && table !== main) { path.push(table); parts.shift(); }
  const children = table ? rows.get(table) ?? [] : [];
  if (!parts.length) {
    if (resolve) return resolve(logical(), null);
    const links: Link[] = children.map(row => ({ name: row.name, title: protocolCollectionRowTitle({ model: row.model, path: row.name, stableKey: row.stableKey, properties: collectionRowProperties(row.row) }), href: url() + "/@(" + encodeStableKey(row.stableKey) + ")" }));
    if (table === main) for (const name of rows.keys()) {
      if (name !== main) links.push({ name, href: url() + "/" + encodeURIComponent(name) });
    }
    return listing(links);
  }
  if (parts.length !== 1) return null;
  const raw = parts[0]!;
  const name = literal(raw);
  const key = raw.startsWith("@(") && raw.endsWith(")") ? decodeStableKey(raw.slice(2, -1)) : null;
  const found = raw.startsWith("@(") ? children.find(row => row.stableKey === key) : children.find(row => row.name === name);
  if (!found) return null;
  const typed = "/" + (path.at(-1) === table && table !== main ? path.slice(0, -1) : path).join("/");
  path.push(found.name);
  if (resolve) return resolve(logical(), found.stableKey);
  const row = { model: found.model, path: found.name, stableKey: found.stableKey, properties: collectionRowProperties(found.row) };
  const source = protocolCollectionRowMarkdown(row);
  return render ? render(source, logical(), false, [], { node: typed, table: found.model, stableKey: found.stableKey, title: protocolCollectionRowTitle(row) })
    : response(source);
}

function literal(raw: string) {
  try {
    const name = decodeURIComponent(raw);
    return name === "." || name === ".." || /[\/\\\0]/.test(name) ? null : name;
  } catch { return null; }
}
