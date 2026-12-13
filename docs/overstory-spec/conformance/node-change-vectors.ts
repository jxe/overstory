import { pageValueFromJSON, hashObject, prepareNodeUpdates, type NodeUpdate } from "@ovst/protocol";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const tree = "tr_example";
const authoredAt = "2026-12-12T12:00:00.000Z";
const file = hashObject(new TextEncoder().encode("Hi"));
const create: NodeUpdate = { authoredAt, operations: [{ kind: "create", at: { path: ["hi"] }, value: { file } }] };
const chain = prepareNodeUpdates(tree, "c1", [create]);
const first = chain.updates[0]!.changeId;
const next: NodeUpdate = { authoredAt, onlyIfHeadIs: "c2", operations: [
  { kind: "move", from: { changeId: first, operation: 0 }, to: { path: ["new"] } },
  { kind: "replace", at: { operation: 0, range: [0, 1] }, value: "h" },
  { kind: "replace", at: { path: ["draft"], field: "details" }, value: { file, supply: [1] }, authoredAt: "2026-12-12T11:59:00.000Z" },
], resolves: [{ commitId: "c1", conflict: "choice", alternatives: ["b", "a"] }] };
const cases = [
  prepareNodeUpdates(tree, null, [{ authoredAt, operations: [{ kind: "create", at: {}, value: { node: "sha256:" + "a".repeat(64) } }] }]),
  chain, prepareNodeUpdates(tree, "c1", [create, next]),
  ...[[{ bytes: "SGk=" }], [{ base: file, instructions: [{ copy: [0, 2] }] }]].map(supply =>
    prepareNodeUpdates(tree, "c1", [{ ...create, resolves: [], operations: [{ kind: "create", at: { path: ["hi"] }, value: { file, supply } }] }])),
  prepareNodeUpdates(tree, "c2", [create]),
];
const date = { $date: "2026-12-12" };
const sample = prepareNodeUpdates(tree, "c2", [{ authoredAt, operations: [
  { kind: "create", at: { field: "days", member: pageValueFromJSON(date) } },
  { kind: "replace", at: { field: "published" }, value: pageValueFromJSON(date) },
] }]);
cases.push(JSON.parse(JSON.stringify(sample, (_, v) => v?.tag === 1004 ? date : v)));
await writeFile(join(import.meta.dir, "node-changes.json"), JSON.stringify({ tree, cases }, null, 2) + "\n");
