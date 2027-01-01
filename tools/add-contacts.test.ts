import { expect, test } from "bun:test";
import { directorySeed } from "./directory-seed.ts";
import { convertRoot } from "../packages/overstoryd/migrations/035-node-roots/convert-root.ts";
import { executeNodeUpdate } from "@ovst/protocol";
import { childEditor } from "../packages/overstoryd/src/updates/node-rows.ts";
import { plan } from "./add-contacts.ts";
test("adds only the missing contacts", async () => {
  const seed = directorySeed();
  const state = convertRoot(seed.root, seed.objects, 1), tree = "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const first = await plan(state, "5", tree, [{ id: "p1", name: "Ann" }]);
  const next = await executeNodeUpdate(state, first.prepared!.updates[0]!, childEditor());
  const second = await plan(next, "6", tree, [{ id: "p1", name: "Other" }, { id: "P2", name: "Bo B" }]);
  expect([second.added.length, second.skipped, second.rows]).toEqual([1, 1, 1]);
  await second.check(await executeNodeUpdate(next, second.prepared!.updates[0]!, childEditor()));
  expect((await plan(next, "6", tree, [{ id: "p1", name: "Ann" }])).prepared).toBeUndefined();
});
