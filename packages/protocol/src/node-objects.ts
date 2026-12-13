import { decodeCanonicalCBOR, encodeCanonicalCBOR } from "./model/cbor.ts";
import { checkPage, type PageProperty, type ProtocolPage } from "./pages.ts";

export type NodeMeta = {
  created: number;
  modified: number;
  style?: { file?: "_index"; [key: string]: unknown };
};
export type ProtocolNode = {
  id?: string;
  properties?: string;
  children?: string;
  schema?: string;
  meta: NodeMeta;
};
export type ProtocolEntry = ProtocolNode | { file: string; meta: NodeMeta } | { tree: string };
export type NodeDirectory = Record<string, ProtocolEntry>;

function record(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Uint8Array) {
    throw new Error("Expected a CBOR map");
  }
}
function members(value: object, allowed: string[]) {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error("Unexpected entry member");
}
function hash(value: unknown) {
  if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value)) throw new Error("Invalid object hash");
}
function entry(value: unknown, root: boolean): asserts value is ProtocolEntry {
  record(value);
  if (!root && "tree" in value) {
    members(value, ["tree"]);
    if (typeof value.tree !== "string" || !value.tree) throw new Error("Invalid tree mount");
    return;
  }
  const meta = value.meta;
  record(meta);
  members(meta, ["created", "modified", "style"]);
  const { created, modified, style } = meta;
  if (typeof created !== "number" || typeof modified !== "number" ||
      !Number.isSafeInteger(created) || !Number.isSafeInteger(modified) || created > modified) {
    throw new Error("Invalid entry times");
  }
  if ("style" in meta) {
    record(style);
    if (!Object.keys(style).length || ("file" in style && (root || "file" in value || style.file !== "_index"))) {
      throw new Error("Invalid file style");
    }
  }
  if (!root && "file" in value) {
    members(value, ["file", "meta"]);
    hash(value.file);
    return;
  }
  members(value, ["id", "properties", "children", "schema", "meta"]);
  if ("id" in value && (typeof value.id !== "string" || !value.id)) throw new Error("Invalid node id");
  for (const field of ["properties", "children", "schema"]) if (field in value) hash(value[field]);
}

function directory(value: unknown): asserts value is NodeDirectory {
  record(value);
  if (!Object.keys(value).length) throw new Error("Empty directory must be omitted");
  for (const [name, child] of Object.entries(value)) {
    if (!name || name !== name.normalize("NFC") || name === "." || name === ".." || /[\\/\0]/.test(name)) {
      throw new Error("Invalid child name");
    }
    entry(child, false);
  }
}

export function encodeNodeRoot(node: ProtocolNode): Uint8Array {
  entry(node, true);
  return encodeCanonicalCBOR(node);
}

export function decodeNodeRoot(bytes: Uint8Array): ProtocolNode {
  const value = decodeCanonicalCBOR(bytes);
  entry(value, true);
  return value as ProtocolNode;
}

export function encodeNodeDirectory(children: NodeDirectory): Uint8Array {
  directory(children);
  return encodeCanonicalCBOR(children);
}

export function decodeNodeDirectory(bytes: Uint8Array): NodeDirectory {
  const value = decodeCanonicalCBOR(bytes);
  directory(value);
  return value;
}

/** The ID belongs to the node. Body bytes follow the ordered front matter. */
export function encodeNodeProperties(page: ProtocolPage): Uint8Array | undefined {
  checkPage(page);
  const pairs: unknown[] = [...page.properties];
  if (page.body.length) pairs.push(["", page.body]);
  return pairs.length ? encodeCanonicalCBOR(pairs) : undefined;
}

export function decodeNodeProperties(bytes: Uint8Array, id?: string): ProtocolPage {
  const pairs = decodeCanonicalCBOR(bytes, { tags: [0, 1004] });
  if (!Array.isArray(pairs) || !pairs.length) throw new Error("Expected nonempty properties");
  let body: Uint8Array = new Uint8Array();
  const last = pairs.at(-1);
  if (Array.isArray(last) && last[0] === "") {
    if (last.length !== 2 || !(last[1] instanceof Uint8Array) || !last[1].length) throw new Error("Invalid page body");
    body = last[1];
    pairs.pop();
  }
  const page: ProtocolPage = { type: "page", ...(id !== undefined ? { id } : {}), properties: pairs as PageProperty[], body };
  checkPage(page);
  return page;
}
