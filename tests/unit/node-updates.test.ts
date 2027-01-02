import { expect, test } from "bun:test";
import { prepareNodeUpdates, verifyNodeChangeIds } from "@ovst/protocol";
import fixture from "../../docs/overstory-spec/conformance/node-changes.json";

test("change IDs bind the basis and ordered edits, independently of how bytes arrive", () => {
  const requests = fixture.cases.map(raw => decodeNodeUpdateRequest(fixture.tree, raw, "json"));
  for (const request of requests) {
    verifyNodeChangeIds(fixture.tree, request);
    expect(() => verifyNodeChangeIds("other", request)).toThrow("Incorrect changeId");
  }
  const ids = requests.map(r => r.updates[0]!.changeId);
  expect(ids[1]).toBe(ids[2]!);
  expect(ids[1]).toBe(ids[3]!);
  expect(ids[1]).toBe(ids[4]!);
  expect(ids[1]).not.toBe(ids[5]!);
  const chain = requests[2]!;
  const changed = prepareNodeUpdates(fixture.tree, "new-base", chain.updates);
  expect(changed.updates[1]!.changeId).not.toBe(chain.updates[1]!.changeId);
  const reversed = structuredClone(chain);
  reversed.updates[1]!.resolves![0]!.alternatives.reverse();
  expect(() => verifyNodeChangeIds(fixture.tree, reversed)).toThrow("update 1");
  const modified = structuredClone(chain);
  const property = modified.updates[1]!.operations[2]!;
  if (property.kind !== "replace") throw new Error("Missing field edit");
  (property.value as { supply: number[] }).supply.push(2);
  expect(() => verifyNodeChangeIds(fixture.tree, modified)).toThrow("update 1");
});

import { decodeBase64, decodeNodeUpdateRequest, encodeCanonicalCBOR, hashObject, resolveNodeSupply } from "@ovst/protocol";
import { delta } from "../../packages/overstoryd/src/updates/node-submit.ts";

test("node requests validate selectors and guards before replay and decode both transfers", () => {
  for (const raw of fixture.cases) decodeNodeUpdateRequest(fixture.tree, raw, "json");
  const decoded = decodeNodeUpdateRequest(fixture.tree, fixture.cases[3], "json");
  expect(decodeNodeUpdateRequest(fixture.tree, decoded, "cbor")).toEqual(decoded);
  expect(() => decodeNodeUpdateRequest(fixture.tree, decoded, "json")).toThrow();
  const update = decoded.updates[0]!;
  for (const at of [{ operation: 0 }, { path: [".."] }, { field: "tags", range: [0, 1] }, { object: "old" }]) {
    const raw = { ...update, operations: [{ kind: "remove", at }] };
    expect(() => decodeNodeUpdateRequest(fixture.tree, { base: "c1", updates: [raw] }, "json")).toThrow(/Invalid|Incompatible|unexpected/);
  }
  expect(() => decodeNodeUpdateRequest(fixture.tree, { base: "c1", updates: [{ ...update, onlyIfHeadIs: null }] }, "cbor")).toThrow("guard");
});

test("supply uses only reachable bases and accounts for every byte source", async () => {
  const bytes = new TextEncoder().encode("Hi");
  const base = hashObject(bytes) as `sha256:${string}`;
  const delta = { base, instructions: [{ copy: [0, 1] as [number, number] }] };
  const file = hashObject(bytes.slice(0, 1));
  const reachable = new Map([[base, bytes]]);
  expect(await resolveNodeSupply({ file, supply: [delta] }, reachable)).toEqual(new Map([[file, bytes.slice(0, 1)]]));
  await expect(resolveNodeSupply({ file, supply: [{ bytes }, delta] }, new Map())).rejects.toThrow("base");
  await expect(resolveNodeSupply({ file, supply: [delta, { bytes }] }, reachable)).rejects.toThrow("Unreferenced");
  await expect(resolveNodeSupply({ file, supply: [delta, { bytes: bytes.slice(0, 1) }] }, reachable)).rejects.toThrow("Duplicate");
  await expect(resolveNodeSupply({ file }, reachable)).rejects.toThrow("Missing");
});

test("a long page with a few letters changed is sent as those letters", async () => {
  const text = Array.from({ length: 2000 }, (_, i) => `Line ${i * 7919 % 1000} of a page`).join("\n");
  const before = encodeCanonicalCBOR({ body: text }), after = encodeCanonicalCBOR({ body: `${text.slice(0, 20_000)}hello${text.slice(20_000)}` });
  const base = hashObject(before) as `sha256:${string}`, file = hashObject(after);
  const sent = delta(base, before, after)!;
  expect(JSON.stringify(sent).length).toBeLessThan(1000);
  const supply = [{ base, instructions: sent.instructions.map(i => i.insert ? { insert: decodeBase64(i.insert) } : { copy: i.copy! }) }];
  expect(await resolveNodeSupply({ file, supply }, new Map([[base, before]]))).toEqual(new Map([[file, after]]));
  expect(delta(base, before, encodeCanonicalCBOR({ body: "Another" }))).toBeUndefined();
});
