// Beetle on the host (Apps 015 step 2): overstoryd runs `.beetle` views and mutations in
// process, since no general-purpose code runs. A handle names a file in a tree; the host
// reads that file and everything it uses at the tree's head, checks it, and answers with
// the evaluator over the bound collections' accepted rows. A mutation's facts become one
// row-only update guarded on the head it read, submitted as its caller.

import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  BeetleError,
  codeVersion,
  compileProgram,
  Evaluator,
  isSchemaPath,
  withDefaultView,
  pageSource, withoutBroken,
  type BlockProblem,
  parseView,
  resolvePath,
  editedLogical,
  OverlayStore,
  viewBlocks,
  runMutation,
  SIGN_IN,
  Store,
  StoreSchema,
  type Program,
  type WriteStore,
  type ViewNode,
} from "@ovst/beetle";
import {
  prepareNodeUpdates, encodeCanonicalCBOR, decodeCanonicalCBOR, type NodeOperation, type NodeUpdateRequest,
  CBORTag, decodeNodeRoot, decodeNodeProperties, decodeNodeDirectory, type ProtocolNode, type Hash,
  canonicalNodePath,
  decodeProtocolDirectory,
  decodeProtocolPage,
  nodeBodyName,
  parsePage,
  resolveProtocolLogicalNode,
  liveViewStream,
  logicalRowKey,
  semanticRequestDigest,
  stableJSONString,
  type AcceptedUpdate,
  type DerivableUpdateRequest,
  type HandleRef,
  type LogicalRow,
  type MutationCallRequest,
  type MutationCallRuntime,
  type MutationResultReceipt,
  type ObjectHash,
  type ProtocolDirectory,
  type RowOperation,
  type ViewEvent,
  type ViewsRequest,
  type ViewsRuntime,
} from "@ovst/protocol";
import { sharedCollectionSchemaCache, loadChildState, plainTables, rowOperationsBetween, type LogicalSchema } from "@ovst/collection-schema";
import { SQLiteStore, SQLiteWriteStore } from "@ovst/beetle/sqlite";
import { CollectionDatabases, type CollectionDatabase } from "./collection-databases.ts";
import { rowsFromLogical, type LogicalTables } from "@ovst/beetle/tables";
import type { HostDaemon, UpdateCaller } from "./overstoryd.ts";

type Read = (hash: ObjectHash) => Promise<Uint8Array>;
type RowWrite = { table: string; key: string; deleted?: true };

/** How many times a mutation runs again when its tree moves under it. */
const ATTEMPTS = 5;
/** How many checked files and loaded collections are kept. */
const CACHED = 64;

/** A refusal a caller may see: a public Beetle error, or a request the host can't answer. */
export class BeetleRefusal extends Error {
  constructor(readonly code: string, message: string, readonly status: number, readonly retryable = false,
    /** What is wrong with each parameter at fault, when the input is. */
    readonly fields?: Readonly<Record<string, string>>) {
    super(message);
    this.name = "BeetleRefusal";
  }
}

const STATUS: Record<string, number> = { unauthorized: 401, forbidden: 403, missing: 404, invalid: 422, conflict: 409 };
const refusalOf = (error: BeetleError) => new BeetleRefusal(error.code, error.message, STATUS[error.code] ?? 400, false, error.fields);

/** Whether a handle's path names a Beetle file as written: a `.beetle` file or a page's view blocks. */
export function isBeetlePath(path: string): boolean {
  return path.endsWith(".beetle") || path.endsWith(".md");
}

/** A page property's value as a view reads it: dates as their text. */
function propertyValue(value: unknown): unknown {
  if (value instanceof CBORTag) return value.value;
  if (Array.isArray(value)) return value.map(propertyValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, propertyValue(v)]));
  return value;
}

/** A bound collection's database as a view or mutation found it. */
interface Copy {
  copy: CollectionDatabase;
  schemas: import("./collection-databases.ts").CollectionSchemas;
  path: string;
  directory: ObjectHash;
}

/** A file as checked at one root: its program, its code version, and what it read. */
interface Checked {
  program: Program;
  /** The file it checked: a `.beetle` file, a page, or a schema. */
  file: string;
  /** Whether any file it uses mentions `page`, so the host reads the page only for views that may. */
  readsPage: boolean;
  /** SHA-256 over the paths and texts of the file and every file it uses (views §11). */
  version: string;
  /** Views left out of a page because they don't check, each with what is wrong. */
  broken: ReadonlyMap<string, string>;
  /** Every text it looked for, and where there was none. */
  files: ReadonlyMap<string, string | undefined>;
}

class Lru<V> {
  private readonly map = new Map<string, V>();
  get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) { this.map.delete(key); this.map.set(key, v); }
    return v;
  }
  set(key: string, value: V): void {
    this.map.set(key, value);
    while (this.map.size > CACHED) this.map.delete(this.map.keys().next().value!);
  }
}

/** Times for rows a mutation produced: unchanged rows keep theirs, changed ones are modified at `now`, new ones created then. */
function stamp(after: LogicalTables, before: LogicalTables, now: number): LogicalTables {
  const out: LogicalTables = {};
  for (const [model, rows] of Object.entries(after)) {
    const prior = new Map((before[model] ?? []).map((row) => [logicalRowKey(row as LogicalRow), row]));
    out[model] = rows.map((row) => {
      const was = prior.get(logicalRowKey(row as LogicalRow));
      if (!was) return { ...row, created: now, modified: now };
      if (stableJSONString(was.fields) === stableJSONString(row.fields)) return { ...row, created: was.created, modified: was.modified };
      // A row's `modified` must move when it changes (a row operation's time is its `at`):
      // edited in the millisecond it was created or last edited, it moves one past.
      return { ...row, created: was.created, modified: Math.max(now, was.modified + 1) };
    });
  }
  return out;
}

/** The host runs every tree's Beetle views and mutations (Apps 015, Joe 2026-11-16). */
export interface BeetleHostOptions {
  /** A mutation's logical time; tests fix it. */
  now?: () => Date;
}

export class BeetleHost implements AsyncDisposable {
  private readonly checked = new Lru<Checked>();
  /** The last one checked for each path. Most updates change rows or words, not the code they reach. */
  private readonly latest = new Lru<Checked>();
  private readonly receipts: Database;

  constructor(readonly daemon: HostDaemon, dataRoot: string, private readonly options: BeetleHostOptions = {}) {
    mkdirSync(join(dataRoot, "beetle"), { recursive: true });
    this.receipts = new Database(join(dataRoot, "beetle", "receipts.sqlite3"), { create: true, strict: true });
    this.receipts.exec("pragma journal_mode = wal");
    this.receipts.exec(`create table if not exists receipts (
      tree text not null, subject text not null, mutation_id text not null,
      request_digest text not null, request_json text, receipt_json text, sources_json text,
      primary key (tree, subject, mutation_id))`);
    // Older stores lack the typed nodes each call was bound to.
    if (!(this.receipts.query("pragma table_info(receipts)").all() as { name: string }[]).some((c) => c.name === "sources_json")) {
      this.receipts.exec("alter table receipts add column sources_json text");
    }
  }

  private readonly read: Read = (hash) => this.daemon.object(hash);

  // ---------------------------------------------------------------- reading files

  private async nodeAt(root: string, path: string): Promise<ProtocolNode | undefined> {
    let node = decodeNodeRoot(await this.read(root));
    for (const name of path.split("/").filter(Boolean)) {
      if (!node.children || node.schema) return;
      const children = decodeNodeDirectory(await this.read(node.children));
      const entry = Object.hasOwn(children, name) ? children[name] : undefined;
      if (!entry || "file" in entry || "tree" in entry) return;
      node = entry;
    }
    return node;
  }

  async nodeSource(root: string, path: string) {
    if (path.endsWith(".md")) {
      const node = await this.nodeAt(root, canonicalNodePath(path));
      if (!node?.properties) return;
      const page = decodeNodeProperties(await this.read(node.properties), node.id);
      return new TextDecoder().decode(page.body);
    }
    const at = path.lastIndexOf("/");
    const parent = await this.nodeAt(root, path.slice(0, at));
    if (!parent) return;
    const name = path.slice(at + 1);
    if (parent.schema) return name === "schema.beetle" ? new TextDecoder().decode(await this.read(parent.schema)) : undefined;
    if (!parent.children) return;
    const entries = decodeNodeDirectory(await this.read(parent.children));
    const entry = Object.hasOwn(entries, name) ? entries[name] : undefined;
    if (entry && "file" in entry) return new TextDecoder().decode(await this.read(entry.file));
  }

  private async directoryAt(root: ObjectHash, path: string): Promise<{ directory: ProtocolDirectory; hash: ObjectHash } | null> {
    let hash = root;
    let directory = decodeProtocolDirectory(await this.read(root));
    for (const name of path.split("/").filter(Boolean)) {
      const entry = directory.entries.find((candidate) => candidate.name === name);
      if (!entry?.directory) return null;
      hash = entry.directory as ObjectHash;
      directory = decodeProtocolDirectory(await this.read(hash));
    }
    return { directory, hash };
  }

  /** A file's text at a root: a file entry's bytes, or a page's body. */
  private async textAt(root: ObjectHash, path: string): Promise<string | undefined> {
    if (this.daemon.nodeRoots) return this.nodeSource(root, path);
    const slash = path.lastIndexOf("/");
    const parent = await this.directoryAt(root, path.slice(0, slash));
    if (!parent) return undefined;
    const name = path.slice(slash + 1);
    const entry = parent.directory.entries.find((e) => e.name === name) ?? (name.endsWith(".md") ? parent.directory.entries.find((e) => e.name === name.slice(0, -3) && e.page) : undefined);
    if (entry?.file) return new TextDecoder().decode(await this.read(entry.file as ObjectHash));
    if (entry?.page) return new TextDecoder().decode(decodeProtocolPage(await this.read(entry.page as ObjectHash)).body);
    return undefined;
  }

  /**
   * The file a handle's path names: a `.beetle` file, page or schema as written, or a node's
   * body when the path is a node's (data model §8: `List` is `List.beetle`, and a page wins
   * over a view at the same place).
   */
  async fileAt(root: ObjectHash, path: string): Promise<string | undefined> {
    if (isBeetlePath(path)) return path;
    if (this.daemon.nodeRoots) {
      const node = await this.nodeAt(root, path);
      if (node?.schema) return (path === "/" ? "" : path) + "/schema.beetle";
      if (!node?.properties) return;
      return path === "/" ? "/_index.md" : node.meta.style?.file ? path + "/_index.md" : path + ".md";
    }
    const node = await resolveProtocolLogicalNode(root, path, this.read).catch(() => null);
    if (!node) return undefined;
    const at = canonicalNodePath(path), parent = at.slice(0, at.lastIndexOf("/"));
    if (node.kind === "file") return nodeBodyName(node.objectName) !== null ? `${parent}/${node.objectName}` : undefined;
    if (!node.bodyName) {
      // A typed node's code is its schema's.
      const schema = `${at === "/" ? "" : at}/schema.beetle`;
      return await this.textAt(root, schema) === undefined ? undefined : schema;
    }
    return node.bodyOrigin === "index" ? `${at === "/" ? "" : at}/${node.bodyName}` : `${parent}/${node.bodyName}`;
  }

  /** The file at `path` (or the body of the node at `path`) checked at `root`, with every file it uses read first. */
  async check(root: ObjectHash, handlePath: string): Promise<Checked> {
    return this.checkFile(root, handlePath, false);
  }

  /** `check`, or with `partly` what can be drawn of a page some of whose views don't check. */
  private async checkFile(root: ObjectHash, handlePath: string, partly: boolean): Promise<Checked> {
    const key = `${root}\0${handlePath}`;
    const cached = this.checked.get(key) ?? (partly ? this.checked.get(`${key}\0partly`) : undefined);
    if (cached) return cached;
    const path = await this.fileAt(root, handlePath);
    if (path === undefined) throw new BeetleRefusal("not-found", `There is no view at ${handlePath}`, 404);
    const last = this.latest.get(`${handlePath}\0${partly}`);
    if (last?.file === path && await this.holds(root, last.files)) {
      this.checked.set(last.broken.size ? `${key}\0partly` : key, last);
      return last;
    }
    const files = new Map<string, string | undefined>();
    const load = async (p: string) => {
      if (!files.has(p)) files.set(p, await this.textAt(root, p));
      return files.get(p);
    };
    const source = await load(path);
    if (source === undefined) throw new BeetleRefusal("not-found", `There is no file at ${path}`, 404);
    const own = isSchemaPath(path) ? withDefaultView(source) : source;
    // The nearest collection schema at or above the file binds its tables.
    for (let dir = path.slice(0, path.lastIndexOf("/")); ; dir = dir.slice(0, dir.lastIndexOf("/"))) {
      if (await load(`${dir}/schema.beetle`) !== undefined || !dir) break;
    }
    const queue = [path];
    const seen = new Set<string>();
    while (queue.length) {
      const p = queue.shift()!;
      if (seen.has(p)) continue;
      seen.add(p);
      const text = await load(p);
      if (text === undefined) continue;
      const file = p.endsWith(".md") ? pageSource(text).file : parseView(text).file;
      for (const { decl } of file.declarations) {
        if (decl.kind !== "use") continue;
        const target = resolvePath(p, decl.path);
        queue.push(target);
      }
    }
    const read = (p: string) => (p === path ? own : files.get(p));
    let program = compileProgram(own, { path, read });
    const broken = new Map<string, string>();
    if (partly && path.endsWith(".md")) {
      // Leaving one out can break what used it, which goes in the next round and says so. A
      // failed import already leaves its names unknown in the round that finds it.
      let cause: BlockProblem | undefined;
      for (let text = own; program.check.diagnostics.length;) {
        const rest = withoutBroken(text, program.check.diagnostics.filter((d) => !d.path || d.path === path));
        if (rest.text === text) break;
        cause ??= rest.shared.find((problem) => problem.isImport);
        for (const [name, own] of rest.broken) {
          const problem = cause ?? own;
          broken.set(name, `${problem.block === own.block ? "Line" : `View block ${problem.block}, line`} ${problem.line}: ${problem.message}`);
        }
        cause ??= rest.shared[0];
        text = rest.text;
        program = compileProgram(text, { path, read });
      }
    }
    if (program.check.diagnostics.length) {
      const first = program.check.diagnostics[0]!;
      throw new BeetleRefusal("invalid-request", `${first.path ?? path}:${first.line}:${first.column}: ${first.code}: ${first.message}`, 400);
    }
    const used = new Map([...files].filter((entry): entry is [string, string] => entry[1] !== undefined));
    const checked = { program, file: path, version: await codeVersion(used), readsPage: [...used.values()].some((text) => /\bpage\b/.test(text)), broken, files };
    this.checked.set(broken.size ? `${key}\0partly` : key, checked);
    this.latest.set(`${handlePath}\0${partly}`, checked);
    return checked;
  }

  /** Whether the files at `root` read as `files` does. */
  private async holds(root: ObjectHash, files: ReadonlyMap<string, string | undefined>): Promise<boolean> {
    for (const [path, text] of files) if (await this.textAt(root, path) !== text) return false;
    return true;
  }

  /** Whether a handle names something Beetle declares: any handle in a `.beetle` file or page, or a schema's view or mutation. */
  async names(tree: string, handle: Omit<HandleRef, "version">): Promise<boolean> {
    if (isBeetlePath(handle.path) && !isSchemaPath(handle.path)) return true;
    const head = this.daemon.currentUpdate(tree);
    if (!head) return false;
    // A node's path names its body's views when the body is a view or a page.
    if (!isSchemaPath(handle.path)) return await this.fileAt(head.root as ObjectHash, handle.path) !== undefined;
    try {
      const { program } = await this.check(head.root as ObjectHash, handle.path);
      const declared = program.check.views.some((v) => v.name === handle.name) || program.check.mutations.some((m) => m.name === handle.name)
        || (/^(do|move):/.test(handle.name) && program.checker.mutations.has(handle.name));
      return declared;
    } catch {
      return false;
    }
  }

  /** The databases of a tree's collections (Performance 007). */
  private get databases(): CollectionDatabases {
    return this.daemon.collections;
  }

  /**
   * An evaluator for a view at `root` over the SQLite copies, or null when a copy moved past
   * `root` while another was caught up (the caller asks again at the new head).
   */
  private async sqliteEvaluator(tree: string, root: ObjectHash, checked: Checked, caller: UpdateCaller | undefined, me: string | null, now: Date, people?: Set<string>, held = false): Promise<{ ev: Evaluator; sources: Map<string, { path: string; directory: ObjectHash }>; copies: Map<string, Copy> } | null> {
    if (this.daemon.nodeRoots) {
      // Every table and imported schema belongs to the selected root, even
      // if the current head changes during evaluation.
      const person = this.personFields(caller, people);
      const stores = new Map<string, Store>();
      const sources = new Map<string, { path: string; directory: ObjectHash }>();
      for (const [schemaPath, entry] of checked.program.checker.schemas) {
        const node = await this.nodeAt(root, schemaPath.slice(0, schemaPath.lastIndexOf("/")));
        if (!node?.schema) throw new BeetleRefusal("not-found", "Missing typed node", 404);
        sources.set(schemaPath, { path: schemaPath.slice(0, schemaPath.lastIndexOf("/")) || "/", directory: root });
        const logical = sharedCollectionSchemaCache.compileLogical(await this.read(node.schema));
        const state = await loadChildState(logical, node.children as Hash | undefined, this.read);
        const schema = new StoreSchema(entry.result);
        stores.set(schemaPath, new Store(schema, rowsFromLogical(logical.result, schema.layout, plainTables(logical, state)), person));
      }
      const page = await this.pageAt(root, checked);
      return { ev: new Evaluator(checked.program, stores, { me, now, person, page }), sources, copies: new Map() };
    }
    const copies = new Map<string, Copy & { head: ObjectHash | null }>();
    for (const schemaPath of checked.program.checker.schemas.keys()) {
      const path = schemaPath.slice(0, schemaPath.lastIndexOf("/")) || "/";
      const found = await this.databases.at(tree, path, root, held);
      if (found?.past) return null;
      if (found) copies.set(schemaPath, { copy: found.database, schemas: found.schemas, path, directory: found.directory, head: found.database.head });
    }
    const page = await this.pageAt(root, checked);
    // Everything below runs without yielding, so no database changes while the view reads it.
    if ([...copies.values()].some(({ copy, head }) => copy.head !== head)) return null;
    const person = this.personFields(caller, people);
    const stores = new Map<string, Store>();
    for (const [schemaPath, entry] of checked.program.checker.schemas) {
      const found = copies.get(schemaPath);
      const schema = new StoreSchema(entry.result);
      stores.set(schemaPath, found ? new SQLiteStore(schema, found.copy.database, person) : new Store(schema, {}, person));
    }
    const sources = new Map([...copies].map(([schemaPath, c]) => [schemaPath, { path: c.path, directory: c.directory }]));
    return { ev: new Evaluator(checked.program, stores, { me, now, person, page }), sources, copies: new Map(copies) };
  }

  /** A person's card fields, as the caller may read them. */
  private personFields(caller: UpdateCaller | undefined, read?: Set<string>) {
    return (id: string): Record<string, unknown> | null => {
      read?.add(id);
      if (!this.daemon.get(id) || !this.daemon.canRead(caller?.account ?? null, id, caller?.linkDigest)) return null;
      const card = this.daemon.profileCard(id);
      return {
        name: card.displayName ?? card.headingTitle ?? null,
        handle: this.daemon.handleForProfile(id) ?? null,
        bio: card.description ?? null,
        portrait: null,
      };
    };
  }

  // ---------------------------------------------------------------- views

  /**
   * What `page` is for a view in `file` (views §5): the page holding its blocks, or a
   * `.beetle` file's own node. Its fields are the page's properties with no schema, plus
   * `name`, and `children` its child nodes read the same way. Null for a schema's views.
   */
  private async pageAt(root: ObjectHash, checked: Checked): Promise<Record<string, unknown> | null> {
    if (!checked.readsPage || isSchemaPath(checked.file)) return null;
    const path = canonicalNodePath(checked.file);
    if (this.daemon.nodeRoots) {
      const own = await this.nodeAt(root, path);
      if (!own) return null;
      const fields = async (node: ProtocolNode, name: string) => {
        const props = node.properties ? decodeNodeProperties(await this.read(node.properties), node.id).properties : [];
        return { ...Object.fromEntries(props.map(([key, value]) => [key, propertyValue(value)])), name };
      };
      const children = [];
      if (own.children && !own.schema) {
        const entries = decodeNodeDirectory(await this.read(own.children));
        for (const name of Object.keys(entries).sort()) {
          const child = entries[name]!;
          if ("tree" in child) continue;
          children.push("file" in child ? { name } : await fields(child, name));
        }
      }
      return { ...await fields(own, path.split("/").at(-1)!), children };
    }
    const fields = async (at: string): Promise<Record<string, unknown> | null> => {
      const node = await resolveProtocolLogicalNode(root, at, this.read).catch(() => null);
      if (!node) return null;
      const name = at === "/" ? "" : at.slice(at.lastIndexOf("/") + 1);
      const bodyName = node.kind === "file" ? node.objectName : node.bodyName;
      const body = node.kind === "file" ? node.bytes : node.body;
      const page = body && bodyName?.endsWith(".md") ? parsePage(body) : null;
      return { ...Object.fromEntries((page?.properties ?? []).map(([key, value]) => [key, propertyValue(value)])), name, node };
    };
    const own = await fields(path);
    if (!own) return null;
    const { node, ...record } = own as { node: Awaited<ReturnType<typeof resolveProtocolLogicalNode>> } & Record<string, unknown>;
    const names = new Set<string>();
    if (node?.kind === "directory") {
      for (const entry of node.directory.entries) {
        if (entry.tree || /^_index\.(md|beetle)$/.test(entry.name) || (node.directory.collection && entry.name === "schema.beetle")) continue;
        names.add(entry.directory ? entry.name : nodeBodyName(entry.name) ?? entry.name);
      }
    }
    const children = [];
    for (const name of [...names].sort()) {
      const child = await fields(`${path === "/" ? "" : path}/${name}`);
      if (child) { const { node: _, ...rest } = child; children.push(rest); }
    }
    return { ...record, children };
  }

  /** A stream of Beetle views, kept current as their tree's accepted head moves. */
  stream(request: ViewsRequest, context: { signal: AbortSignal; user: { profile: string } | null; caller?: UpdateCaller }): ReadableStream<ViewEvent> {
    const tree = request.views[0]!.handle.tree;
    type Mount = ViewsRequest["views"][number];
    type Execution = { value: unknown; people: Set<string> };
    type Change = { tree: string };
    return liveViewStream<Execution, Set<string>, Change, Mount>(request.views, context, {
      subscribe: (listener) => this.daemon.subscribeAccepted((update: AcceptedUpdate) => listener({ tree: update.tree })),
      execute: async (mount) => {
        const head = this.daemon.currentUpdate(tree);
        if (!head) throw new BeetleRefusal("not-found", "The tree has no accepted state", 404);
        // Without a version, the client takes the page as it is, and a mistake in one view costs only that one.
        const partly = mount.handle.version === undefined;
        const checked = await this.checkFile(head.root as ObjectHash, mount.handle.path, partly);
        const problem = checked.broken.get(mount.handle.name);
        if (problem) throw new BeetleRefusal("invalid-request", problem, 400);
        if (mount.handle.version !== undefined && checked.version !== mount.handle.version) throw new BeetleRefusal("not-found", "The view handle or version is not active", 404);
        const people = new Set<string>();
        const refuseMissing = (decl: unknown) => {
          if (decl) return;
          if (mount.handle.name.startsWith("for:")) throw new BeetleRefusal("no-view", `No view for ${mount.handle.name.slice(4)} draws this row`, 404);
          throw new BeetleRefusal("not-found", `${mount.handle.path} has no view ${mount.handle.name || "(unnamed)"}`, 404);
        };
        if (mount.form === "none") {
          // The client draws it from the rows it holds, and asks only whether its code is good.
          refuseMissing(new Evaluator(checked.program, new Map(), { me: null, now: new Date() }).declaredView(mount.handle.name));
          return { value: null, people };
        }
        let ev: Evaluator | null = null;
        for (let attempt = 0; !ev; attempt++) {
          if (attempt === 5) throw new BeetleRefusal("unavailable", "The tree kept changing while the view ran", 503, true);
          const at = this.daemon.currentUpdate(tree)!;
          if (at.root !== head.root && (await this.checkFile(at.root as ObjectHash, mount.handle.path, partly)).version !== checked.version) {
            throw new BeetleRefusal("not-found", "The view handle or version is not active", 404);
          }
          ev = (await this.sqliteEvaluator(tree, at.root as ObjectHash, checked, context.caller, context.user?.profile ?? null, new Date(), people))?.ev ?? null;
        }
        const decl = ev.declaredView(mount.handle.name);
        refuseMissing(decl);
        if (decl!.data) return { value: ev.data(mount.handle.name, mount.input), people };
        if (mount.form === "rows") throw new BeetleRefusal("unsupported-operation", "A rows answer for a Beetle view comes with Story's evaluator; ask for its tree", 422);
        return { value: await this.withVersions(head.root as ObjectHash, ev.view(mount.handle.name, mount.input)), people };
      },
      sensitivity: (_mount, execution) => execution.people,
      relevant: (change, _mount, people) => change.tree === tree || (people?.has(change.tree) ?? false),
      result: (execution) => execution.value,
      safeError: (error) => {
        if (error instanceof BeetleRefusal) return { code: error.code, message: error.message, retryable: error.retryable };
        if (error instanceof BeetleError) return { code: error.code, message: error.message, retryable: false };
        console.error("overstoryd: a Beetle view failed", error);
        return { code: "unavailable", message: "The view could not be evaluated now", retryable: true };
      },
    });
  }

  /**
   * A node's views drawn once for a browser `GET` (views §12.1, views §13):
   * with `view`, that named view of the node's file; else a `.beetle` body's unnamed view, or
   * what each of a page's view blocks draws (views §5). The query string is the input of
   * the view addressed and of a page's unnamed views. Null when the node has no Beetle to draw.
   */
  async draw(tree: string, root: ObjectHash, path: string, query: URLSearchParams, context: { caller?: UpdateCaller; me: string | null; row?: { table: string; stableKey: string } }):
    Promise<{ kind: "data"; value: unknown } | { kind: "view"; tree: unknown[] } | { kind: "blocks"; views: Array<unknown[] | undefined> } | null> {
    const file = await this.fileAt(root, path);
    if (!file) return null;
    const named = context.row ? `for:${context.row.table}` : query.get("view");
    // A collection's own page lists its rows; its schema has no unnamed view.
    if (named === null && isSchemaPath(file)) return null;
    const input: Record<string, string | string[]> = {};
    for (const key of new Set(query.keys())) {
      if (key === "view") continue;
      const values = query.getAll(key);
      input[key] = values.length === 1 ? values[0]! : values;
    }
    if (context.row) {
      if (!await this.drawsRows(root, file, context.row.table)) return null;
      input.for = context.row.stableKey;
    }
    let blocks: string[] = [];
    if (named === null && file.endsWith(".md")) {
      blocks = viewBlocks(await this.textAt(root, file) ?? "").map((block) => block.text);
      if (!blocks.length) return null;
    }
    const checked = await this.check(root, file);
    let ev: Evaluator | null = null;
    for (let attempt = 0; !ev; attempt++) {
      if (attempt === ATTEMPTS) throw new BeetleRefusal("unavailable", "The tree kept changing while the view ran", 503, true);
      ev = (await this.sqliteEvaluator(tree, root, checked, context.caller, context.me, new Date()))?.ev ?? null;
    }
    if (named !== null || file.endsWith(".beetle")) {
      const name = named ?? "";
      const decl = ev.declaredView(name);
      if (!decl) {
        if (named === null) return { kind: "view", tree: [] };
        throw new BeetleRefusal("not-found", `${path} has no view ${name}`, 404);
      }
      if (decl.data) return { kind: "data", value: ev.data(name, input) };
      try {
        return { kind: "view", tree: ev.view(name, input) };
      } catch (error) {
        if (context.row && error instanceof BeetleError && error.code === "no-view") return null;
        throw error;
      }
    }
    // Each block draws its own element or unnamed view (`#n`, counted across the page), or
    // its named views without parameters; a block of only declarations draws nothing.
    let n = 0;
    const views: Array<unknown[] | undefined> = [];
    for (const text of blocks) {
      const drawn: unknown[] = [];
      for (const { decl } of parseView(text).file.declarations) {
        if (decl.kind === "element" || (decl.kind === "view" && decl.name === null)) drawn.push(...ev.view(`#${++n}`, input));
        else if (decl.kind === "view" && decl.name && !decl.params.length && !ev.declaredView(decl.name)?.data) drawn.push(...ev.view(decl.name, input));
      }
      views.push(drawn.length ? drawn : undefined);
    }
    return { kind: "blocks", views };
  }

  /** Whether a schema says how `table`'s rows are drawn; one that doesn't check is left to its plain pages. */
  private async drawsRows(root: ObjectHash, file: string, table: string): Promise<boolean> {
    try {
      return (await this.check(root, file)).program.check.views.some((view) => view.name === `for:${table}`);
    } catch (error) {
      if (error instanceof BeetleRefusal) return false;
      throw error;
    }
  }

  /** A tree whose mutation calls say which version of their code they are for, so a client can send them back as they are. */
  private async withVersions(root: ObjectHash, tree: Array<ViewNode | string>): Promise<Array<ViewNode | string>> {
    const called = (value: unknown): value is { action: string; from: string } =>
      typeof value === "object" && value !== null && "action" in value && typeof (value as { from?: unknown }).from === "string";
    const versioned = async (node: ViewNode | string): Promise<ViewNode | string> => {
      if (typeof node === "string") return node;
      const props = { ...node.props };
      for (const name of ["action", "then", "move"]) {
        const call = props[name];
        if (!called(call)) continue;
        // A mutation in a page that doesn't check can't run, and its call has no version.
        const code = await this.check(root, call.from).catch((error) => { if (error instanceof BeetleRefusal) return null; throw error; });
        if (code) props[name] = { ...call, version: code.version };
      }
      return { ...node, props, children: await Promise.all(node.children.map(versioned)) };
    };
    return Promise.all(tree.map(versioned));
  }

  /** Refuse a stream's handles that aren't active before it opens. One with no version has nothing to be out of date. */
  async verify(request: ViewsRequest): Promise<void> {
    for (const mount of request.views) {
      if (mount.handle.version === undefined) continue;
      const head = this.daemon.currentUpdate(mount.handle.tree);
      if (!head) throw new BeetleRefusal("not-found", "The tree has no accepted state", 404);
      const checked = await this.check(head.root as ObjectHash, mount.handle.path);
      if (checked.version !== mount.handle.version) throw new BeetleRefusal("not-found", "A mounted view handle or version is not active", 404);
    }
  }

  // ---------------------------------------------------------------- mutations

  /**
   * Run a mutation (mutations §3) as its caller: check its file at the head,
   * gather its facts over the accepted rows, and submit the rows they change as one
   * update guarded on that head. A head that moved runs it again. An exact retry is
   * answered from its receipt.
   */
  async mutate(request: MutationCallRequest, context: { user: { profile: string } | null; caller?: UpdateCaller }): Promise<MutationResultReceipt> {
    const caller = context.caller;
    if (!caller?.account) throw new BeetleRefusal("unauthorized", SIGN_IN, 401);
    const tree = request.handle.tree;
    if (typeof request.mutationID !== "string" || !request.mutationID) throw new BeetleRefusal("invalid-request", "A mutation identity is required", 400);
    const subject = context.user?.profile ?? caller.account.id;
    if (!this.daemon.canWrite(caller.account, tree, caller.linkDigest)) throw new BeetleRefusal("permission-denied", "Write access required", 403);
    // Two declarations can bind disjoint stores yet reuse the same caller identity.
    const identity = JSON.stringify([tree, subject, request.mutationID]);
    // A call already made answers its retry whatever its code says now (views §Retrying a call).
    const earlier = await this.databases.holding([identity], () => this.answered(tree, subject, request, caller));
    if (earlier) return earlier;
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const head = this.daemon.currentUpdate(tree);
      if (!head) throw new BeetleRefusal("not-found", "The tree has no accepted state", 404);
      const checked = await this.check(head.root as ObjectHash, request.handle.path);
      if (checked.version !== request.handle.version) throw new BeetleRefusal("not-found", "The mutation handle or version is not active", 404);
      if (!checked.program.checker.mutations.has(request.handle.name)) throw new BeetleRefusal("not-found", `There is no mutation ${request.handle.name}`, 404);
      // Each bound collection's copy is held from its reads to its commit: no view or other
      // mutation catches it up while this one's transaction is open.
      const paths = [...checked.program.checker.schemas.keys()].map((schemaPath) => schemaPath.slice(0, schemaPath.lastIndexOf("/")) || "/");
      const locks = [identity, ...paths.map(path => CollectionDatabases.key(tree, path))];
      const receipt = await this.databases.holding(locks, () => this.mutateAt(tree, head, checked, request, context, subject));
      if (receipt) return receipt;
    }
    throw new BeetleRefusal("unavailable", "The tree kept changing while the mutation ran", 503, true);
  }

  private digest(tree: string, request: MutationCallRequest, sources: readonly string[]): MutationResultReceipt["requestDigest"] {
    return semanticRequestDigest({ version: "mutate-v1", handle: request.handle, input: request.input ?? null, sources: sources.map((path) => ({ tree, path })) });
  }

  /**
   * The receipt of a call already made under this identity, or null when there is none to
   * give and the mutation runs. It reads no code, so a retry is answered after its file
   * changes; the same identity for another call is a conflict. `sources` are the typed
   * nodes the call is bound to, when its code was checked; else those it was stored with.
   */
  private async answered(tree: string, subject: string, request: MutationCallRequest, caller: UpdateCaller, sources?: readonly string[]): Promise<MutationResultReceipt | null> {
    const stored = this.receipts.query("select request_digest, request_json, receipt_json, sources_json from receipts where tree = ? and subject = ? and mutation_id = ?")
      .get(tree, subject, request.mutationID) as { request_digest: string; request_json: string | null; receipt_json: string | null; sources_json: string | null } | null;
    if (!stored) return null;
    const conflict = () => new BeetleRefusal("conflict", "The mutation identity was already used for different intent", 409);
    if (!sources) {
      if (!stored.sources_json) return null; // stored before its nodes were kept: answered once its code is checked
      sources = JSON.parse(stored.sources_json) as string[];
      const root = this.daemon.currentUpdate(tree)?.root as ObjectHash | undefined;
      for (const path of sources) {
        const typed = root && (this.daemon.nodeRoots ? (await this.nodeAt(root, path))?.schema : (await this.directoryAt(root, path))?.directory.collection);
        if (!typed) throw conflict();
      }
    }
    const requestDigest = this.digest(tree, request, sources);
    if (stored.request_digest !== requestDigest) throw conflict();
    if (stored.receipt_json) return JSON.parse(stored.receipt_json) as MutationResultReceipt;
    // Stopped after submitting: the same request again is answered by the host's own receipt.
    const pending = JSON.parse(stored.request_json!) as { update: DerivableUpdateRequest; nodes?: string; rows: RowWrite[] };
    if (pending.nodes) {
      const update = decodeCanonicalCBOR(Buffer.from(pending.nodes, "base64"), { tags: [0, 1004] }) as NodeUpdateRequest;
      return this.submitNodes(tree, subject, caller, request.mutationID, requestDigest, pending.rows, update, sources);
    }
    const resubmitted = await this.submit(tree, pending.update, caller);
    if (resubmitted) return this.settle(tree, subject, request.mutationID, pending.rows, requestDigest, resubmitted, sources);
    this.receipts.query("delete from receipts where tree = ? and subject = ? and mutation_id = ?").run(tree, subject, request.mutationID);
    return null; // run it again over the copies at the new head
  }

  /**
   * One attempt at a mutation at `head`, with its copies held: its writes go into a SQL
   * transaction on each changed copy (Performance 007), which commits, holding the rows as
   * accepted, only when its update is accepted. Null when the head moved: run it again.
   */
  private async mutateAt(tree: string, head: { id: string; root: string }, checked: Checked, request: MutationCallRequest, context: { user: { profile: string } | null; caller?: UpdateCaller }, subject: string): Promise<MutationResultReceipt | null> {
    const caller = context.caller!;
    const now = this.options.now?.() ?? new Date();
    const run = await this.sqliteEvaluator(tree, head.root as ObjectHash, checked, caller, context.user?.profile ?? null, now, undefined, true);
    if (!run) return null;
    const sources = [...run.sources.values()].map((source) => source.path).sort((a, b) => a.localeCompare(b));
    const requestDigest = this.digest(tree, request, sources);
    const pending = this.receipts.query("select 1 from receipts where tree = ? and subject = ? and mutation_id = ?").get(tree, subject, request.mutationID);
    // A receipt stored without its nodes, or by a call that ran since: answer from it, or run again.
    if (pending) return this.answered(tree, subject, request, caller, sources);
    // Each changed collection's writes go into a transaction on its copy's own file.
    const copyOf = new Map<Store, CollectionDatabase>();
    for (const [schemaPath, store] of run.ev.stores) {
      const copy = run.copies.get(schemaPath)?.copy;
      if (copy) copyOf.set(store, copy);
    }
    const writing = new Set<CollectionDatabase>();
    const writeTo = (store: Store): WriteStore => {
      const copy = copyOf.get(store);
      if (!copy) return new OverlayStore(store);
      writing.add(copy);
      return new SQLiteWriteStore(store, copy.beginWrite());
    };
    try {
      let outcome;
      try {
        outcome = runMutation(run.ev, request.handle.name, request.input ?? null, { mutationID: `${tree}\0${subject}\0${request.mutationID}`, writeTo });
      } catch (error) {
        if (error instanceof BeetleError) throw refusalOf(error);
        throw error;
      }
      const nodes: NodeOperation[] = [];
      const operations: RowOperation[] = [];
      const settled: Copy[] = [];
      for (const [schemaPath, { before: was, after: written }] of Object.entries(outcome.changed)) {
        const source = run.sources.get(schemaPath);
        if (this.daemon.nodeRoots && source) {
          const { before, after } = editedLogical(was, written, written.edits(), now.getTime());
          const path = source.path.split("/").filter(Boolean);
          for (const table of new Set([...Object.keys(before), ...Object.keys(after)])) {
            const prior = new Map((before[table] ?? []).map(row => [logicalRowKey(row as LogicalRow), row]));
            for (const row of after[table] ?? []) {
              const key = logicalRowKey(row as LogicalRow);
              const old = prior.get(key);
              prior.delete(key);
              if (old && stableJSONString(old.fields) === stableJSONString(row.fields)) continue;
              nodes.push({ kind: old ? "replace" : "create", at: { path, row: { table, key } },
                value: { ...Object.fromEntries(row.key), ...row.fields } });
            }
            for (const key of prior.keys()) nodes.push({ kind: "remove", at: { path, row: { table, key } } });
          }
          continue;
        }
        const logical: LogicalSchema | undefined = run.copies.get(schemaPath)?.schemas.logical;
        if (!source || !logical) throw new BeetleRefusal("invalid", "A mutation writes only collections in its tree", 422);
        // Only the rows the mutation touched, and the rows that hold them, become logical rows.
        const touched = editedLogical(was, written, written.edits(), now.getTime());
        const next = stamp(touched.after, touched.before, now.getTime());
        const ops = rowOperationsBetween(logical.models, touched.before, next, { material: { kind: "basis", path: source.path, object: source.directory } });
        if (!ops) throw new BeetleRefusal("internal-error", "The mutation's changes can't be stated as row operations", 500);
        operations.push(...ops);
        const copy = run.copies.get(schemaPath);
        if (copy && writing.has(copy.copy)) settled.push(copy);
      }
      const isDeleted = (table: string, key: unknown) => (outcome.deleted[table] ?? []).some((k) => stableJSONString(k) === stableJSONString(key));
      const rows: RowWrite[] = Object.entries(outcome.writes).flatMap(([table, keys]) => keys.map((key) => ({ table, key: stableJSONString(key), ...(isDeleted(table, key) ? { deleted: true as const } : {}) })))
        .sort((a, b) => (a.table === b.table ? a.key.localeCompare(b.key) : a.table.localeCompare(b.table)));
      if (nodes.length) {
        const update = prepareNodeUpdates(tree, head.id, [{ authoredAt: now.toISOString(), onlyIfHeadIs: head.id, operations: nodes }]);
        const frozen = Buffer.from(encodeCanonicalCBOR(update)).toString("base64");
        this.receipts.query("insert into receipts (tree, subject, mutation_id, request_digest, request_json, receipt_json, sources_json) values (?, ?, ?, ?, ?, null, ?)")
          .run(tree, subject, request.mutationID, requestDigest, JSON.stringify({ nodes: frozen, rows }), JSON.stringify(sources));
        return this.submitNodes(tree, subject, caller, request.mutationID, requestDigest, rows, update, sources);
      }
      if (!operations.length) return this.settle(tree, subject, request.mutationID, rows, requestDigest, null, sources);
      operations.forEach((operation, index) => { operation.key = `row-${index + 1}`; });
      const change = `mutation-${createHash("sha256").update(`${tree}\0${subject}\0${request.mutationID}\0${requestDigest}`).digest("hex").slice(0, 32)}`;
      const update: DerivableUpdateRequest = {
        base: head.id,
        // No operation's `at` may be later than its update's, and a row edited in its own
        // millisecond moved one past it (`stamp`).
        updates: [{ change, at: new Date(Math.max(now.getTime(), ...operations.map((o) => "at" in o && typeof o.at === "string" ? Date.parse(o.at) : 0))).toISOString(), candidate: null, ifCurrent: head.id, trace: [{ operations }], resolves: [], deltas: [], objects: [] }],
      } as DerivableUpdateRequest;
      this.receipts.query("insert or replace into receipts (tree, subject, mutation_id, request_digest, request_json, receipt_json, sources_json) values (?, ?, ?, ?, ?, null, ?)")
        .run(tree, subject, request.mutationID, requestDigest, JSON.stringify({ update, rows }), JSON.stringify(sources));
      const affected = await this.submit(tree, update, caller);
      if (!affected) {
        this.receipts.query("delete from receipts where tree = ? and subject = ? and mutation_id = ?").run(tree, subject, request.mutationID);
        return null;
      }
      // Accepted: each database's transaction commits as the accepted log entry holds the rows.
      const root = this.daemon.update(affected)?.root as ObjectHash | undefined;
      for (const { copy, schemas, path } of settled) {
        const at = root ? await this.directoryAt(root, path) : null;
        const log = at?.directory.collection?.log as ObjectHash | undefined;
        if (!at || !log || !await this.databases.commitAccepted(copy, schemas, log, at.hash)) {
          copy.rollbackWrite();
          this.databases.forget(tree, path);
        }
      }
      return this.settle(tree, subject, request.mutationID, rows, requestDigest, affected, sources);
    } finally {
      // Whatever didn't commit is rolled back; the database then follows the log.
      for (const copy of writing) copy.rollbackWrite();
    }
  }

  private async submitNodes(tree: string, subject: string, caller: UpdateCaller, id: string,
      digest: MutationResultReceipt["requestDigest"], rows: RowWrite[], update: NodeUpdateRequest, sources: readonly string[]) {
    const auth = caller.authentication;
    const allowed = () => !!auth && this.daemon.authenticationIsActive(auth) && this.daemon.canWrite(caller.account, tree);
    if (!auth || !allowed()) throw new BeetleRefusal("permission-denied", "Write access required", 403);
    const reply = await this.daemon.submitNodeUpdate(tree, update, auth.subject, allowed, true);
    if (!reply) throw new BeetleRefusal("permission-denied", "Write access lost", 403);
    if (reply.rejected) {
      this.receipts.query("delete from receipts where tree = ? and subject = ? and mutation_id = ?").run(tree, subject, id);
      if (reply.details.conflicts[0]?.reason === "Head guard failed") return null;
      throw new BeetleRefusal("conflict", "The mutation could not be applied", 409);
    }
    return this.settle(tree, subject, id, rows, digest, reply.results[0]!.commit.commitId, sources);
  }

  /** Submit a mutation's update; the accepted update it made, or null when its guard went stale. */
  private async submit(tree: string, request: DerivableUpdateRequest, caller: UpdateCaller): Promise<string | null> {
    let response;
    try {
      response = await this.daemon.submitUpdate(tree, request, caller);
    } catch (error) {
      if (error instanceof Error && /stale|base-not-retained|conflict/i.test(`${(error as { code?: string }).code ?? ""} ${error.message}`)) return null;
      throw error;
    }
    if (response.status === 409 || !("results" in response.result)) return null;
    const results = (response.result as { results: Array<{ update: { id: string } }> }).results;
    return results.at(-1)?.update.id ?? null;
  }

  private settle(tree: string, subject: string, mutationID: string, rows: RowWrite[], requestDigest: MutationResultReceipt["requestDigest"], affected: string | null, sources: readonly string[]): MutationResultReceipt {
    const receipt: MutationResultReceipt = { mutationID, requestDigest, ...(affected ? { affected: { tree, update: affected } } : {}), result: null, rows };
    this.receipts.query("update receipts set receipt_json = ? where tree = ? and subject = ? and mutation_id = ?")
      .run(JSON.stringify(receipt), tree, subject, mutationID);
    this.receipts.query("insert or ignore into receipts (tree, subject, mutation_id, request_digest, request_json, receipt_json, sources_json) values (?, ?, ?, ?, null, ?, ?)")
      .run(tree, subject, mutationID, requestDigest, JSON.stringify(receipt), JSON.stringify(sources));
    return receipt;
  }

  /** The runtime the host's `/views` route serves. */
  viewsRuntime(): ViewsRuntime {
    return {
      stream: async (request, context) => {
        if (!Array.isArray(request.views) || request.views.length === 0) throw new Error("views must be a nonempty array");
        const ids = new Set(request.views.map((mount) => mount?.id));
        if (ids.size !== request.views.length || [...ids].some((id) => typeof id !== "string" || !id)) throw new Error("Mounted view ids must be non-empty and unique");
        // The route checked that every handle names its source tree.
        const tree = request.views[0]!.handle.tree;
        for (const mount of request.views) {
          if (!mount.handle || typeof mount.handle.path !== "string") throw new Error("A mounted view names a handle");
          if (!await this.names(tree, mount.handle)) throw new BeetleRefusal("not-found", `${mount.handle.path} is not a Beetle file this host runs`, 404);
        }
        await this.verify(request);
        return this.stream(request, context as { signal: AbortSignal; user: { profile: string } | null; caller?: UpdateCaller });
      },
    };
  }

  /** The runtime the host's `/mutate` route serves. */
  mutationRuntime(): MutationCallRuntime {
    return {
      call: async (request, context) => {
        if (!request.handle || typeof request.handle.path !== "string") {
          throw new BeetleRefusal("not-found", "The mutation handle or version is not active", 404);
        }
        return this.mutate(request, context as { user: { profile: string } | null; caller?: UpdateCaller });
      },
    };
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.receipts.close();
  }
}
