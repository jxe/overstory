import { expect, test } from "bun:test";
import { checkPlainTrace, deriveTrace, UnsupportedDerivation, encodeProtocolDirectory, hashObject, type SourceOperation, type ProtocolDirectoryEntry } from "@ovst/protocol";
import { decodeLogEntry, encodeLogEntry, LOG_ENTRY_FORMAT, type LogEntry } from "@ovst/merge-protocol";
// Fixture entries are dated 0, so edits at 0 leave their times as they were.
const TEST_AT = 0;

const objects = new Map<string, Uint8Array>();
const put = (bytes: Uint8Array) => { const hash = hashObject(bytes); objects.set(hash, bytes); return hash; };
const text = (value: string) => put(new TextEncoder().encode(value));
const dir = (entries: ProtocolDirectoryEntry[]) => put(encodeProtocolDirectory({ type: "directory", entries: [...entries].sort((a, b) => a.name < b.name ? -1 : 1) }));
const load = async (hash: string) => objects.get(hash) ?? Promise.reject(new Error("missing"));

const note = text("hello world"), inner = dir([{ name: "a.md", file: note, created: 0, modified: 0 }]);
const root = dir([{ name: "docs", directory: inner }, { name: "top.md", file: note, created: 0, modified: 0 }]);
const edit = (path: string, object: string, range: [number, number], value: string, key = "edit"): SourceOperation =>
  ({ key, kind: "editSource", source: { material: { kind: "basis", path, object }, range }, text: value });
const add = (name: string, file: string, key = "add"): SourceOperation =>
  ({ key, kind: "addEntry", destination: { parent: { material: { kind: "basis", path: "/docs", object: inner } }, name }, value: { file } });

test("plain edits and additions that reproduce each frame are plain, naming what they touch", async () => {
  const edited = text("HELLO world"), added = text("new");
  const after = dir([{ name: "docs", directory: dir([{ name: "a.md", file: edited, created: 0, modified: 0 }, { name: "b.md", file: added, created: 0, modified: 0 }]) }, { name: "top.md", file: note, created: 0, modified: 0 }]);
  const checked = await checkPlainTrace([{ before: root, after, operations: [edit("/docs/a.md", note, [0, 5], "HELLO"), add("b.md", added)] }], load, TEST_AT);
  expect(checked).toMatchObject({ plain: true });
  expect(checked.plain && checked.touched.sort()).toEqual(["/docs/a.md", "/docs/b.md"]);
});

test("anything else falls through with its reason and is never a rejection", async () => {
  const added = text("new");
  const wrong = dir([{ name: "docs", directory: inner }, { name: "top.md", file: added, created: 0, modified: 0 }]);
  const cases: Array<[SourceOperation[], string, RegExp]> = [
    [[{ key: "move", kind: "moveEntry", source: { material: { kind: "basis", path: "/top.md", object: note } }, destination: { parent: { material: { kind: "basis", path: "/", object: root } }, name: "moved.md" } } as SourceOperation], wrong, /operation moveEntry/],
    [[add("a.md", added)], wrong, /existing entry/],
    [[edit("/top.md", note, [0, 5], "HELLO")], wrong, /do not reproduce/],
    [[edit("/top.md", note, [0, 5], "A", "same"), edit("/docs/a.md", note, [0, 1], "B", "same")], wrong, /duplicate operation key/],
  ];
  for (const [operations, after, reason] of cases) {
    const checked = await checkPlainTrace([{ before: root, after, operations }], load, TEST_AT);
    expect(checked.plain).toBe(false);
    expect(!checked.plain && checked.reason).toMatch(reason);
  }
  expect(await checkPlainTrace([], load, TEST_AT)).toEqual({ plain: false, reason: "empty trace" });
});

test("a log entry's bytes are canonical and name it", () => {
  const entry: LogEntry = { format: LOG_ENTRY_FORMAT, tree: "tr_test", previous: null, root, at: 0, change: "c", trace: null, resolves: [],
    decisions: [{ key: "k", path: ["top.md"], dependencies: [], selected: 0, alternatives: [{ object: root, contributions: [] }, { object: inner, contributions: [{ change: "c", operation: null }] }] }] };
  const bytes = encodeLogEntry(entry);
  expect(decodeLogEntry(bytes)).toEqual(entry);
  expect(() => decodeLogEntry(new TextEncoder().encode(JSON.stringify(entry, null, 1)))).toThrow("canonical");
  expect(() => encodeLogEntry({ ...entry, decisions: [{ ...entry.decisions[0]!, selected: 2 }] })).toThrow();
  expect(() => encodeLogEntry({ ...entry, decisions: [{ ...entry.decisions[0]!, path: undefined, range: [0, 1] }] })).toThrow();
});

test("deriving a trace fills in the roots a stating client would have stated, and checks the ones stated", async () => {
  const edited = text("HELLO world"), added = text("new");
  const middle = dir([{ name: "docs", directory: dir([{ name: "a.md", file: edited, created: 0, modified: 0 }]) }, { name: "top.md", file: note, created: 0, modified: 0 }]);
  const middleInner = dir([{ name: "a.md", file: edited, created: 0, modified: 0 }]);
  const second: SourceOperation = { key: "add", kind: "addEntry", destination: { parent: { material: { kind: "basis", path: "/docs", object: middleInner } }, name: "b.md" }, value: { file: added } };
  const after = dir([{ name: "docs", directory: dir([{ name: "a.md", file: edited, created: 0, modified: 0 }, { name: "b.md", file: added, created: 0, modified: 0 }]) }, { name: "top.md", file: note, created: 0, modified: 0 }]);
  const derived = await deriveTrace(root, [{ operations: [edit("/docs/a.md", note, [0, 5], "HELLO")] }, { operations: [second] }], load, TEST_AT);
  expect(derived.frames.map((f) => [f.before, f.after])).toEqual([[root, middle], [middle, after]]);
  expect(derived.root).toBe(after);
  // A stated root is checked: right ones pass, a wrong one is invalid.
  expect((await deriveTrace(root, [{ before: root, operations: [edit("/docs/a.md", note, [0, 5], "HELLO")] }, { after, operations: [second] }], load, TEST_AT)).root).toBe(after);
  await expect(deriveTrace(root, [{ before: middle, operations: [edit("/docs/a.md", note, [0, 5], "HELLO")] }], load, TEST_AT)).rejects.toThrow(/basis/);
  await expect(deriveTrace(root, [{ after: root, operations: [edit("/docs/a.md", note, [0, 5], "HELLO")] }], load, TEST_AT)).rejects.toThrow(/reproduce/);
  // An operation the plain executor does not run cannot be derived; that is not a rejection of it.
  const moveEntry = { key: "move", kind: "moveEntry", source: { material: { kind: "basis", path: "/top.md", object: note } }, destination: { parent: { material: { kind: "basis", path: "/", object: root } }, name: "moved.md" } } as SourceOperation;
  await expect(deriveTrace(root, [{ operations: [moveEntry] }], load, TEST_AT)).rejects.toBeInstanceOf(UnsupportedDerivation);
});

test("a frame replayed at a later time names the directories of its replayed basis", async () => {
  // Story 2026-12-05: a batch restamped to its last edit's time kept a later
  // frame's reference to a directory as the first edit's time made it, and the
  // host refused it ("Basis object does not match path").
  const [early, late] = [Date.parse("2026-12-05T19:43:53.533Z"), Date.parse("2026-12-05T19:43:53.762Z")];
  const first = { operations: [edit("/docs/a.md", note, [0, 5], "HELLO")] };
  // The first edit as it was made, at its own time: the tree the second was written against.
  const written = (await deriveTrace(root, [first], load, early)).root;
  for (const [hash, bytes] of (await deriveTrace(root, [first], load, early)).generated) objects.set(hash, bytes);
  const { decodeProtocolDirectory } = await import("@ovst/protocol");
  const writtenDocs = decodeProtocolDirectory(objects.get(written)!).entries.find((e) => e.name === "docs")!.directory!;
  const added = text("new");
  const second = { operations: [{ key: "add", kind: "addEntry", destination: { parent: { material: { kind: "basis", path: "/docs", object: writtenDocs } }, name: "b.md" }, value: { file: added } } as SourceOperation] };
  // Replayed at the batch's time, the reference no longer matches...
  await expect(deriveTrace(root, [first, second], load, late)).rejects.toThrow(/basis object does not match path/);
  // ...unless the frame says what it was written against.
  const derived = await deriveTrace(root, [first, { ...second, written }], load, late);
  const docs = (hash: string) => decodeProtocolDirectory(objects.get(hash) ?? derived.generated.get(hash as never)!).entries.find((e) => e.name === "docs")!.directory!;
  const middleDocs = docs(derived.frames[0]!.after);
  expect(middleDocs).not.toBe(writtenDocs);
  expect((derived.frames[1]!.operations[0] as { destination: { parent: { material: { object: string } } } }).destination.parent.material.object).toBe(middleDocs);
  // The first frame is untouched, and a reference to a file never changes.
  expect(derived.frames[0]!.operations).toEqual(first.operations);
});
