import { expect } from "bun:test";
import { join } from "node:path";
import { decodeNodeDirectory, decodeNodeProperties, decodeNodeRoot, encodeCanonicalCBOR, encodeNodeProperties,
  encodeNodeRoot, hashObject, prepareNodeUpdates, ProtocolTransportError, type ProtocolClient, type SourceMove } from "@ovst/protocol";
import { UpdateCoordinator, prepareNodeSourceChange, type AcceptedTree } from "@ovst/working-tree";
import { ChangeLog, FileControlStore } from "@ovst/working-tree/node";

export const fixturePath = join(import.meta.dir, "../../../../docs/overstory-spec/conformance/editor-publication.json");
type Selection = { expected: string } & ((SourceMove & { copy?: boolean }) | { source: [number, number]; replacement: string });
type Scenario = { seed: string; mac: Selection; phone: Selection; merged: string | null };

export async function rehearseEditor(client: ProtocolClient, tree: string, directory: string) {
  const fixtures: Record<string, Scenario> = await Bun.file(fixturePath).json();
  for (const [name, scenario] of Object.entries(fixtures)) for (const first of ["mac", "phone"] as const) {
    const second = first === "mac" ? "phone" : "mac";
    const page = name + first;
    const properties = encodeNodeProperties({ type: "page", properties: [], body: new TextEncoder().encode(scenario.seed) })!;
    const now = Date.now();
    const node = encodeNodeRoot({ properties: hashObject(properties), meta: { created: now, modified: now } });
    const head = (await client.descriptor(tree)).tree;
    await client.submitNodeUpdates(tree, prepareNodeUpdates(tree, head.update, [{ authoredAt: new Date(now).toISOString(),
      operations: [{ kind: "create", at: { path: [page] }, value: { node: hashObject(node), supply: [{ bytes: node }, { bytes: properties }] } }] }]));
    const { root, update } = (await client.descriptor(tree)).tree;
    const graph = await client.snapshot(tree, root);
    const journal = (device: string) => join(directory, page, device);
    for (const device of [first, second] as const) {
      const { expected, ...move } = scenario[device];
      const [start, end] = move.source;
      const patch = "replacement" in move
        ? { edits: [{ offset: start, length: end - start, replacement: move.replacement }] }
        : move.copy ? { edits: [{ offset: move.anchor[0], length: 0,
          replacement: new TextDecoder().decode(new TextEncoder().encode(scenario.seed).slice(start, end)),
          copies: [{ source: move.source, replacement: [0, end - start] as [number, number] }] }] }
        : { moves: [move], edits: [] };
      const record = await prepareNodeSourceChange({ tree, graph, basis: { kind: "accepted", root, update },
        intent: { basis: { tree, path: "/" + page, revision: update, source: scenario.seed }, ...patch, source: expected } });
      await new ChangeLog(tree, journal(device)).retain(record);
    }
    for (const device of [first, second] as const) {
      const base = { root, update, cursor: update };
      const installed: AcceptedTree = {
        accepted: async () => base, object: async hash => graph.objects.get(hash),
        install: async (next, source) => {
          expect(hashObject(await source.object(next.root))).toBe(next.root);
          Object.assign(base, next);
        },
        recordAccepted: async next => { Object.assign(base, next); },
      };
      const bodies: Uint8Array[] = [];
      for (const lost of [true, false]) {
        const dir = journal(device);
        const runner = new UpdateCoordinator(tree, new ChangeLog(tree, dir), new FileControlStore(dir), {
          descriptor: client.descriptor.bind(client), object: client.object.bind(client),
          submitUpdates: async () => { throw Error("Legacy editor request"); },
          submitNodeUpdates: async (id, request, options) => {
            bodies.push(encodeCanonicalCBOR(request));
            const selection = scenario[device];
            expect(request.updates[0]!.operations.map(op => op.kind)).toEqual([
              "replacement" in selection ? "replace" : selection.copy ? "copy" : "move",
            ]);
            const reply = await client.submitNodeUpdates(id, request, options);
            if (lost) throw new ProtocolTransportError("lost reply", undefined);
            return reply;
          },
        }, installed);
        try {
          const result = await runner.syncOnce();
          if (lost) expect(result.state, result.detail).toBe("offline");
          else expect(result.pending, result.detail).toBe(0);
        } finally { runner.close(); }
      }
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toEqual(bodies[0]);
      expect(base.root).toBe((await client.descriptor(tree)).tree.root);
    }
    const final = (await client.descriptor(tree)).tree;
    expect(final.conflicted).toBe(scenario.merged === null);
    const { objects } = await client.snapshot(tree, final.root);
    const top = decodeNodeRoot(objects.get(final.root)!);
    const entry = decodeNodeDirectory(objects.get(top.children!)!)[page]!;
    if (!("properties" in entry)) throw Error("Missing editor page");
    const body = decodeNodeProperties(objects.get(entry.properties!)!).body;
    expect(new TextDecoder().decode(body)).toBe(scenario.merged ?? scenario[first].expected);
    if (final.conflicted) {
      const { decisions } = await client.nodeConflicts(tree, final.update, final.root);
      expect(decisions).toHaveLength(1);
      const decision = decisions[0]!;
      expect(decision.alternatives).toHaveLength(2);
      await client.submitNodeUpdates(tree, prepareNodeUpdates(tree, final.update, [{ authoredAt: new Date().toISOString(),
        operations: [], resolves: [{ commitId: final.update, conflict: decision.id, alternatives: decision.alternatives.map(a => a.id) }] }]));
      expect((await client.descriptor(tree)).tree.conflicted).toBe(false);
    }
  }
}
