import { expect, test } from "bun:test";
import { parity } from "../../tools/client-parity.ts";

test("publication parity requires the compiler declarations in both ports", async () => {
  const module = { key: "sync", title: "sync", ts: ["packages/working-tree/src/publication.ts"],
    swift: ["swift/Packages/OverstoryWorkingTree/Sources/OverstoryWorkingTree/ChangePublication.swift"] };
  const sync = ["publication", "composePlainRuns", "composeMoves"];
  const file = { twins: {}, required: { sync } };
  expect((await parity(module, file)).missingRequired).toEqual([]);
  expect((await parity({ ...module, swift: [] }, file)).missingRequired).toEqual(sync);
  expect((await parity({ ...module, ts: [] }, file)).missingRequired).toEqual(sync);
});
