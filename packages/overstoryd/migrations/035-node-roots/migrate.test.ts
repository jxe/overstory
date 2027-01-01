import { runSwiftClient } from "./swift-rehearsal.ts";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { NodePublication, CollectionProjections } from "@ovst/story-sync/state";
import { writeNodePlacement } from "@ovst/fs";
import { serveHost } from "@ovst/overstoryd";
import { ProtocolClient, encodeProtocolPage, decodeNodeProperties, resolveNodeSupply, prepareNodeUpdates, decodeNodeRoot, decodeNodeDirectory, decodeProtocolDirectory, encodeProtocolDirectory, hashObject } from "@ovst/protocol";
import { deviceClient, deviceSession, testAccount } from "../../../../tests/helpers/devices.ts";
import { collectionDirectory, idRow } from "../../../../tests/support/collection-trees.ts";
import { runBatch } from "../tools/batch.ts";
import { heads, nodeRoots } from "./steps/035-node-roots.ts";
import { rehearseOffline } from "./rehearse.ts";
import { canonicalCBORHash, generateOverstoryID } from "@ovst/protocol";
import { rehearseHost } from "./run.ts";

test("reset a stopped host copy including a typed collection, preserving the source and rolling back failed verification", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "arbor-034-"));
  try {
    let community = "";
    const host = await serveHost({ dataRoot: fixture, hostname: "127.0.0.1", port: 0,
      publicOrigin: "http://127.0.0.1:0", accounts: [testAccount("owner", "migration-test", { communityWriter: true })] });
    try {
      const client = await deviceClient(host.url, "migration-test");
      const tree = (await client.account()).account.community.id;
      community = tree;
      const head = (await client.descriptor(tree)).tree;
      const { objects } = await client.snapshot(tree, head.root);
      const top = decodeProtocolDirectory(objects.get(head.root)!);
      const games = collectionDirectory("main table Game:\n  name: unique Text\n", { Game: [idRow("g", { name: "Go" })] }, objects);
      const pages = [["guide.md", "guide", "## Milestones\n\n[Plan](roadmap.md?@x7) and [Plan again](roadmap.md#@x7) and [Here](guide.md?@guide#milestones)"],
        ["roadmap.md", "x7", "Roadmap"], ["@x7.md", "literal", "Literal"]].map(parts => {
        const bytes = encodeProtocolPage({ type: "page", id: parts[1]!, properties: [], body: new TextEncoder().encode(parts[2]!) });
        const page = hashObject(bytes);
        objects.set(page, bytes);
        return { name: parts[0]!, page, created: 1, modified: 1 };
      });
      const attachment = new TextEncoder().encode("<svg/>");
      objects.set(hashObject(attachment), attachment);
      const entries = [...top.entries, ...pages, { name: "art.svg", file: hashObject(attachment), created: 1, modified: 1 }, { name: "games", directory: games }].sort((a,b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
      const bytes = encodeProtocolDirectory({ ...top, entries });
      const root = hashObject(bytes);
      objects.set(root, bytes);
      await client.submitUpdate(tree, head.update, { root, objects });
    } finally {
      host.server.stop(true);
      await host.overstoryd[Symbol.asyncDispose]();
    }
    // A reserved name has no child entry until the child is activated.
    const setup = new Database(join(fixture, "overstoryd.sqlite3"));
    try {
      setup.run("INSERT INTO mounts (parent_tree, path, tree_id) VALUES (?, 'pending', ?)", [community, generateOverstoryID("tr")]);
    } finally { setup.close(); }
    const db = new Database(join(fixture, "overstoryd.sqlite3"), { readonly: true });
    try {
      const original = heads(db);
      const history = () => db.query("SELECT * FROM accepted_updates ORDER BY ordinal").all();
      const before = history();
      const result = await rehearseHost(fixture, async (dataRoot, plans) => {
        let converted = await serveHost({ dataRoot, hostname: "127.0.0.1", port: 0,
          publicOrigin: "http://127.0.0.1:0", nodeRoots: true });
        try {
          const client = await deviceClient(converted.url, "migration-test");
          const plan = plans.find(p => p.id === community)!;
          const descriptor = await client.descriptor(community);
          expect(String(descriptor.tree.root)).toBe(plan.root);
          expect((await client.list()).trees.find(t => t.id === community)).toEqual(descriptor.tree);
          const rawList = await fetch(converted.url + "/.overstory/trees", {
            headers: { authorization: "Bearer " + await deviceSession(converted.url, "migration-test") },
          });
          const listing = await rawList.json() as { trees: Record<string, unknown>[] };
          const listed = listing.trees.find(t => t.id === community);
          expect(listed).toMatchObject({ flags: [], commitId: descriptor.tree.update, canonical: { origin: converted.url } });
          expect(listed).not.toHaveProperty("kind");
          expect(listed).not.toHaveProperty("update");
          expect(listed?.canonical).not.toHaveProperty("endpoint");
          expect(listing.trees.some(t => JSON.stringify(t.flags) === '["configuration"]')).toBe(true);
          const full = await client.snapshot(community, plan.root);
          const root = decodeNodeRoot(full.objects.get(plan.root)!);
          const entries = decodeNodeDirectory(full.objects.get(root.children!)!);
          expect(entries.games).toHaveProperty("schema");
          const shallow = await client.pathRead(community, plan.root, "/");
          expect(shallow.size).toBeLessThan(full.objects.size);
          const games = await client.pathRead(community, plan.root, "/games");
          expect(games.size).toBeGreaterThanOrEqual(4);
          for (const [hash, bytes] of games) expect(full.objects.get(hash)).toEqual(bytes);
          const go = await client.pathReadAnswer(community, plan.root, "/games/g");
          expect(go.rows).toMatchObject([{ model: "Game", row: { fields: { name: "Go" } } }]);
          expect(go.objects).toEqual(games);
          expect((await client.pathReadAnswer(community, plan.root, "/games/missing")).rows).toEqual([]);
          await expect(client.snapshot(community, plan.ref)).rejects.toThrow();
          if (process.env.STORY_REHEARSE_SWIFT === "1") {
            await runSwiftClient("convertedHost", { STORY_CONVERTED_URL: converted.url, STORY_CONVERTED_TREE: community,
                STORY_CONVERTED_TOKEN: await deviceSession(converted.url, "migration-test") });
          }
          let token = await deviceSession(converted.url, "migration-test");
          const markdown = (suffix: string) => fetch(converted.url + "/@@" + community + suffix, {
            headers: { accept: "text/markdown", authorization: "Bearer " + token },
          });
          const mounted = await fetch(converted.url + "/games/@(id:g)", {
            headers: { accept: "text/markdown", authorization: "Bearer " + token },
          });
          expect(await mounted.text()).toContain("Go");
          const pinned = "~" + (await client.descriptor(community)).tree.root.slice(7);
          for (const base of ["", "/@@" + community, "/@@" + community + pinned]) {
            const file = await fetch(converted.url + base + "/art.svg", { headers: { authorization: "Bearer " + token } });
            expect(file.status).toBe(200);
            expect(file.headers.get("content-disposition")).toBe("attachment");
            expect(file.headers.get("content-type")).toBe("application/octet-stream");
            expect(file.headers.get("x-content-type-options")).toBe("nosniff");
            expect(await file.text()).toBe("<svg/>");
          }
          expect((await markdown("/art.svg/extra")).status).toBe(404);
          const page = await markdown("/games/@(id:g)");
          expect(page.status).toBe(200);
          expect(mounted.headers.get("link")).toBe(page.headers.get("link"));
          expect(await (await markdown("/@x7")).text()).toContain("Roadmap");
          expect(await (await markdown("/%40x7")).text()).toContain("Literal");
          expect((await markdown("/@missing")).status).toBe(404);
          expect(page.headers.get("link")).toBe('</@@' + community + pinned + '/games/g>; rel="urn:overstory:pinned"');
          expect(await page.text()).toContain("Go");
          expect(await (await markdown("/games")).text()).toContain("/games/@(id:g)");
          expect((await markdown("/games/@(id:missing)")).status).toBe(404);
          expect((await markdown("/games/%40(id:g)")).status).toBe(404);
          expect((await markdown("~" + "a".repeat(64))).status).toBe(404);
          const originalPage = await (await markdown("")).text();
          const post = (request: unknown, authenticated = true) => fetch(converted.url + "/@@" + community + "?objects=none", {
            method: "POST", headers: { "content-type": "application/json", ...(authenticated ? { authorization: "Bearer " + token } : {}) },
            body: JSON.stringify(request),
          });
          const authoredAt = new Date().toISOString();
          const latest = (await client.descriptor(community)).tree;
          const active = latest.update;
          const basis = await client.snapshot(community, latest.root);
          const stored = () => {
            const copy = new Database(join(dataRoot, "overstoryd.sqlite3"), { readonly: true });
            try {
              return copy.query("SELECT index_hash, facts FROM profile_facts WHERE tree_id = ?").get(community);
            } finally { copy.close(); }
          };
          const initialProfile = stored();
          expect(initialProfile).toMatchObject({ index_hash: latest.root });
          const invalidType = prepareNodeUpdates(community, active, [{ authoredAt, operations: [
            { kind: "replace", at: { field: "type" }, value: "person" },
          ] }]);
          expect((await post(invalidType)).status).toBe(409);
          expect(stored()).toEqual(initialProfile);
          expect((await client.descriptor(community)).tree.update).toBe(active);
          const request = prepareNodeUpdates(community, active, [
            { authoredAt, onlyIfHeadIs: active, operations: [{ kind: "create", at: { field: "test" }, value: null }] },
            { authoredAt, operations: [{ kind: "replace", at: { field: "test" }, value: null }] },
            { authoredAt, operations: [{ kind: "replace", at: { field: "test" }, value: "final" }] },
          ]);
          const submitted = await client.submitNodeUpdates(community, request);
          expect(stored()).toMatchObject({ index_hash: submitted.head.root });
          expect(await (await markdown(pinned)).text()).toBe(originalPage);
          expect(await (await markdown("")).text()).toContain("final");
          let graph = basis.objects;
          for (const result of submitted.results) {
            graph = await resolveNodeSupply({ node: result.commit.root, supply: result.supply }, graph);
          }
          expect(graph).toEqual((await client.snapshot(community, submitted.head.root)).objects);
          const response = await post(request);
          expect(response.status).toBe(201);
          if (!response.ok) throw new Error(response.status + " " + await response.text());
          const answer = await response.json() as { head: { commitId: string; root: string }; results: { outcome: string; commit: { commitId: string; root: string } }[] };
          expect(answer.head).toEqual(submitted.head);
          expect(answer.results).toEqual(submitted.results.map(({ supply, ...result }) => result));
          expect(answer.results.map(r => r.outcome)).toEqual(["accepted", "unchanged", "accepted"]);
          expect(answer.results[0]!.commit).toEqual(answer.results[1]!.commit);
          expect(answer.head).toEqual(answer.results[2]!.commit);
          converted.server.stop(true);
          await converted.overstoryd[Symbol.asyncDispose]();
          converted = await serveHost({ dataRoot, hostname: "127.0.0.1", port: 0,
            publicOrigin: "http://127.0.0.1:0", nodeRoots: true });
          token = await deviceSession(converted.url, "migration-test");
          expect(stored()).toMatchObject({ index_hash: submitted.head.root });
          expect(await (await post(request)).json()).toEqual(answer);
          expect((await post(request, false)).ok).toBe(false);
          const shorter = { ...request, updates: request.updates.slice(0, 1) };
          expect(await (await post(shorter)).json()).toEqual({ head: answer.head, results: answer.results.slice(0, 1) });
          expect((await (await deviceClient(converted.url, "migration-test")).snapshot(community, answer.head.root)).root).toBe(answer.head.root);
          const writer = await deviceClient(converted.url, "migration-test");
          expect(await writer.submitNodeUpdates(community, request)).toEqual(submitted);
          const watch = writer.watchNodes(community, active, { signal: AbortSignal.timeout(10000) });
          const backlog = (await watch.next()).value;
          if (!backlog || backlog.kind !== "tree.update") throw new Error("Expected catch-up frame");
          expect(backlog.from?.commitId).toBe(active);
          expect(String(backlog.from?.root)).toBe(basis.root);
          expect(backlog.commit).toEqual(submitted.head);
          expect(backlog.changeId).toBe(request.updates[2]!.changeId);
          expect(await resolveNodeSupply({ node: backlog.commit.root, supply: backlog.supply }, basis.objects)).toEqual(graph);
          const pending = watch.next();
          const row = { path: ["games"], row: { table: "Game", key: JSON.stringify([["id", "chess"]]) } };
          const create = prepareNodeUpdates(community, answer.head.commitId, [{ authoredAt, operations: [
            { kind: "create", at: row, value: { id: "chess", name: "Chess" } },
            { kind: "replace", at: { ...row, field: "name" }, value: "Chess 960" },
          ] }]);
          const typed = await writer.submitNodeUpdates(community, create);
          const live = (await pending).value;
          if (!live || live.kind !== "tree.update") throw new Error("Expected live frame");
          expect(live.commit).toEqual(typed.head);
          expect(live.from).toBeUndefined();
          expect(live.commit.previous?.commitId).toBe(answer.head.commitId);
          await watch.return(undefined);
          // Keep transport and authorization intact through a second HTTP
          // listener, including downstream cancellation of the resumed SSE.
          let cancelled = false;
          const proxy = Bun.serve({
            hostname: "127.0.0.1", port: 0,
            async fetch(incoming) {
              const url = new URL(incoming.url);
              const headers = new Headers(incoming.headers);
              headers.delete("host");
              incoming.signal.addEventListener("abort", () => { cancelled = true; }, { once: true });
              const upstream = await fetch(converted.url + url.pathname + url.search,
                { headers, redirect: "manual", signal: incoming.signal });
              return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
            },
          });
          try {
            const via = new ProtocolClient(proxy.url.origin, token);
            const sparse = via.watchNodes(community, answer.head.commitId, { objects: "none", signal: AbortSignal.timeout(10000) });
            const latestFrame = (await sparse.next()).value;
            if (!latestFrame || latestFrame.kind !== "tree.update") throw new Error("Expected sparse frame");
            expect(latestFrame.commit).toEqual(typed.head);
            expect(latestFrame.supply).toEqual([]);
            await sparse.return(undefined);
            for (let i = 0; !cancelled && i < 100; i++) await Bun.sleep(10);
            expect(cancelled).toBe(true);
          } finally { proxy.stop(true); }
          expect((await writer.pathReadAnswer(community, typed.head.root, "/games/chess")).rows)
            .toMatchObject([{ model: "Game", row: { fields: { name: "Chess 960" } } }]);
          const broken = prepareNodeUpdates(community, typed.head.commitId, [{ authoredAt, operations: [
            { kind: "remove", at: { ...row, field: "name" } },
          ] }]);
          const failure = await post(broken);
          expect(failure.status).toBe(409);
          expect(await failure.json()).toMatchObject({ details: { completed: [], failedIndex: 0, head: typed.head } });
          expect((await writer.descriptor(community)).tree.root).toBe(typed.head.root);
          const invalid = prepareNodeUpdates(community, typed.head.commitId, [
            { authoredAt, operations: [{ kind: "remove", at: { field: "test" } }] },
            { authoredAt, onlyIfHeadIs: typed.head.commitId, operations: [{ kind: "create", at: { field: "test" }, value: false }] },
          ]);
          const rejected = await post(invalid);
          expect(rejected.status).toBe(409);
          expect(await rejected.json()).toMatchObject({ details: { failedIndex: 1, completed: [{ outcome: "accepted" }] } });
          // A peer creates a field after our basis. The authored suffix must
          // still see it absent, even on a retry after the first merge.
          const stale = (await writer.descriptor(community)).tree;
          const source = await writer.snapshot(community, stale.root);
          const field = (name: string, value: string) => ({ authoredAt, operations: [
            { kind: "create" as const, at: { field: name }, value },
          ] });
          const peer = await writer.submitNodeUpdates(community,
            prepareNodeUpdates(community, stale.update, [field("peer", "shared")]));
          const edits = prepareNodeUpdates(community, stale.update, [field("mine", "mine"), field("peer", "shared")]);
          const prefix = await writer.submitNodeUpdates(community, { ...edits, updates: edits.updates.slice(0, 1) });
          expect(prefix.head.previous?.commitId).toBe(peer.head.commitId);
          const reconstructed = await resolveNodeSupply({ node: prefix.head.root, supply: prefix.results[0]!.supply }, source.objects);
          const merged = decodeNodeRoot(reconstructed.get(prefix.head.root)!);
          const fields = decodeNodeProperties(reconstructed.get(merged.properties!)!).properties;
          expect(fields.slice(-2)).toEqual([["peer", "shared"], ["mine", "mine"]]);
          const extended = await writer.submitNodeUpdates(community, edits);
          expect(extended.results[0]).toEqual(prefix.results[0]!);
          expect(extended.results[1]!.outcome).toBe("unchanged");
          expect(extended.head).toEqual(prefix.head);
          const conflicting = prepareNodeUpdates(community, stale.update, [field("peer", "different")]);
          const conflict = await writer.submitNodeUpdates(community, conflicting);
          expect(conflict.head.conflicted).toBe(true);
          expect(conflict.head.root).toBe(extended.head.root);
          expect(conflict.head.commitId).not.toBe(extended.head.commitId);
          let reviewer = writer;
          const inspect = (head: { commitId: string; root: string }) => reviewer.nodeConflicts(community, head.commitId, head.root);
          await expect(reviewer.nodeConflicts(community, conflict.head.commitId, stale.root)).rejects.toThrow();
          const review = await inspect(conflict.head);
          expect(review.decisions).toMatchObject([{ property: "peer", alternatives: [
            { value: { value: "shared" }, contributions: [{ changeId: peer.results[0]!.changeId, operation: 0 }] },
            { value: { value: "different" }, contributions: [{ changeId: conflict.results[0]!.changeId, operation: 0 }] },
          ] }]);
          const decision = review.decisions[0]!;
          const resolve = (alternatives: string[]) => prepareNodeUpdates(community, conflict.head.commitId, [{
            authoredAt, operations: [], resolves: [{ commitId: conflict.head.commitId, conflict: decision.id, alternatives }],
          }]);
          expect((await post(resolve(["wrong"]))).status).toBe(409);
          const resolution = resolve(decision.alternatives.map(a => a.id));
          const resolved = await writer.submitNodeUpdates(community, resolution);
          expect(resolved.head.conflicted).toBe(false);
          expect(resolved.head.root).toBe(conflict.head.root);
          expect(resolved.head.previous?.commitId).toBe(conflict.head.commitId);
          expect((await inspect(resolved.head)).decisions).toEqual([]);
          expect(await inspect(conflict.head)).toEqual(review);
          expect(await writer.submitNodeUpdates(community, resolution)).toEqual(resolved);
          const rename = (key: string, name: string) => ({ authoredAt, operations: [{
            kind: "replace" as const, at: { path: ["games"], row: { table: "Game", key: JSON.stringify([["id", key]]) }, field: "name" },
            value: name,
          }] });
          const names = resolved.head.commitId;
          const one = await writer.submitNodeUpdates(community, prepareNodeUpdates(community, names, [rename("g", "Goban")]));
          const two = await writer.submitNodeUpdates(community, prepareNodeUpdates(community, names, [rename("chess", "Chess III")]));
          expect(two.head.conflicted).toBe(false);
          expect((await writer.pathReadAnswer(community, two.head.root, "/games/g")).rows)
            .toMatchObject([{ row: { fields: { name: "Goban" } } }]);
          expect((await writer.pathReadAnswer(community, two.head.root, "/games/chess")).rows)
            .toMatchObject([{ row: { fields: { name: "Chess III" } } }]);
          // The identical duplicate name is invalid on the current basis, but
          // independently valid on the older one. Only the latter can merge.
          expect((await post(prepareNodeUpdates(community, two.head.commitId, [rename("g", "Chess III")]))).status).toBe(409);
          const duplicate = await writer.submitNodeUpdates(community,
            prepareNodeUpdates(community, one.head.commitId, [rename("g", "Chess III")]));
          expect(duplicate.head.conflicted).toBe(true);
          expect(duplicate.head.root).toBe(two.head.root);
          const constraint = (await inspect(duplicate.head)).decisions[0]!;
          expect(constraint).toMatchObject({ kind: "typed-node", affected: [{ path: ["games"] }] });
          const repair = prepareNodeUpdates(community, duplicate.head.commitId, [{
            ...rename("g", "Go"), resolves: [{ commitId: duplicate.head.commitId,
              conflict: constraint.id, alternatives: constraint.alternatives.map(a => a.id) }],
          }]);
          const fixed = await writer.submitNodeUpdates(community, repair);
          expect(fixed.head.conflicted).toBe(false);
          const race = (name: string) => writer.submitNodeUpdates(community,
            prepareNodeUpdates(community, fixed.head.commitId, [rename("g", name)]));
          await race("First");
          const competing = await race("Second");
          expect(competing.head.conflicted).toBe(true);
          expect((await inspect(competing.head)).decisions).toMatchObject([{
            kind: "field", child: { table: "Game", field: "name" },
            alternatives: [{ value: { value: "First" } }, { value: { value: "Second" } }],
          }]);
          // The inserted occurrence is identical to its neighbour. Replay
          // must address that occurrence even after renaming and reopening.
          const insert = prepareNodeUpdates(community, competing.head.commitId, [{ authoredAt, operations: [
            { kind: "replace", at: { path: ["roadmap"], range: [0, 0] }, value: "Roadmap" },
          ] }]);
          const from = { changeId: insert.updates[0]!.changeId, operation: 0 };
          const chain = prepareNodeUpdates(community, competing.head.commitId, [
            insert.updates[0]!,
            { authoredAt, operations: [
              { kind: "move", from: { path: ["roadmap"] }, to: { path: ["renamed"] } },
              { kind: "replace", at: { ...from, range: [0, 0] }, value: "é" },
            ] },
          ]);
          await writer.submitNodeUpdates(community, insert);
          converted.server.stop(true);
          await converted.overstoryd[Symbol.asyncDispose]();
          converted = await serveHost({ dataRoot, hostname: "127.0.0.1", port: 0,
            publicOrigin: "http://127.0.0.1:0", nodeRoots: true });
          token = await deviceSession(converted.url, "migration-test");
          const resumed = await deviceClient(converted.url, "migration-test");
          reviewer = resumed;
          const moved = await resumed.submitNodeUpdates(community, chain);
          for (const revision of ["", pinned]) {
            const prefix = "/@@" + community + revision;
            const open = (path: string) => fetch(converted.url + prefix + path, {
              headers: { accept: "text/html", authorization: "Bearer " + token },
            });
            const guide = await open("/guide");
            expect(guide.headers.get("content-type")).toContain("text/html");
            const body = await guide.text();
            expect(body.split('href="' + prefix + '/@x7"')).toHaveLength(3);
            expect(body).toContain('href="' + prefix + '/@guide#milestones"');
            expect(body).toContain('id="milestones"');
            const target = await (await open("/@x7")).text();
            expect(target).toContain("Roadmap");
            expect(target.includes("é")).toBe(!revision);
          }
          const edit = prepareNodeUpdates(community, moved.head.commitId, [{ authoredAt, operations: [
            { kind: "replace", at: { ...from, range: [0, 7] }, value: "first" },
          ] }]);
          const replaced = await resumed.submitNodeUpdates(community, edit);
          expect(await (await markdown("/@x7")).text()).toEndWith("éfirstRoadmap");
          expect((await post(prepareNodeUpdates(community, replaced.head.commitId, edit.updates))).status).toBe(409);
          expect(await (await markdown("/@x7")).text()).toEndWith("éfirstRoadmap");
          const body = (value: string) => prepareNodeUpdates(community, replaced.head.commitId, [{
            authoredAt, operations: [{ kind: "replace", at: { path: ["renamed"], range: [2, 7] }, value }],
          }]);
          const left = body("left"), right = body("right");
          await resumed.submitNodeUpdates(community, left);
          const raced = await resumed.submitNodeUpdates(community, right);
          const reviewText = (await inspect(raced.head)).decisions.find(d =>
            (d as { kind?: string }).kind === "text")!;
          expect(reviewText).toMatchObject({
            affected: [{ path: ["renamed"], range: [2, 6] }],
            alternatives: [
              { value: { text: "left" }, contributions: [{ changeId: left.updates[0]!.changeId, operation: 0 }] },
              { value: { text: "right" }, contributions: [{ changeId: right.updates[0]!.changeId, operation: 0 }] },
            ],
          });
          const hidden = { commitId: raced.head.commitId, conflict: reviewText.id, alternative: reviewText.alternatives[1]!.id };
          const copyHidden = (alternative: string) => prepareNodeUpdates(community, raced.head.commitId, [{
            authoredAt, operations: [{ kind: "copy", from: { ...hidden, alternative },
              to: { path: ["@x7"], edge: "after" } }],
          }]);
          expect((await post(copyHidden("missing"))).status).toBe(409);
          const copied = await resumed.submitNodeUpdates(community, copyHidden(hidden.alternative));
          expect(await (await markdown("/%40x7")).text()).toEndWith("Literalright");
          expect(copied.head.conflicted).toBe(true);
          const acceptRight = prepareNodeUpdates(community, copied.head.commitId, [{ authoredAt,
            operations: [{ kind: "replace", at: { path: ["renamed"], range: [2, 6] }, value: "right",
              lineage: [{ from: { ...hidden, range: [0, 5] }, range: [0, 5] }] }],
            resolves: [{ commitId: raced.head.commitId, conflict: reviewText.id, alternatives: reviewText.alternatives.map(a => a.id) }],
          }]);
          const resolvedText = await resumed.submitNodeUpdates(community, acceptRight);
          expect(await (await markdown("/@x7")).text()).toEndWith("érightRoadmap");
          expect((await inspect(resolvedText.head)).decisions.map(d => d.id)).not.toContain(reviewText.id);
          expect(resolvedText.head.conflicted).toBe(true); // the unrelated row choice remains
          // A stale insertion after a bullet marker races a rewrite and move.
          // The resolution must not restore the old page or replace byte zero.
          const pageEdit = (range: [number, number], value: string) => ({
            kind: "replace" as const, at: { path: ["renamed"], range }, value,
          });
          const seed = await resumed.submitNodeUpdates(community, prepareNodeUpdates(community, resolvedText.head.commitId,
            [{ authoredAt, operations: [pageEdit([0, 14], "é\n- old\nend\n")] }]));
          await resumed.submitNodeUpdates(community, prepareNodeUpdates(community, seed.head.commitId, [{
            authoredAt, operations: [pageEdit([5, 8], "new"), {
              kind: "move", from: { path: ["renamed"], range: [3, 9] },
              to: { path: ["renamed"], range: [9, 13], edge: "after" },
            }, pageEdit([3, 6], "ending")],
          }]));
          const bullet = await resumed.submitNodeUpdates(community, prepareNodeUpdates(community, seed.head.commitId,
            [{ authoredAt, operations: [pageEdit([5, 5], "\n\n- ")] }]));
          const bulletChoice = (await inspect(bullet.head)).decisions.find(d => d.kind === "text")!;
          expect(bulletChoice).toMatchObject({ affected: [{ range: [12, 12] }],
            alternatives: [{ value: { text: "" } }, { value: { text: "\n\n- " } }] });
          const shifted = await resumed.submitNodeUpdates(community, prepareNodeUpdates(community, bullet.head.commitId,
            [{ authoredAt, operations: [pageEdit([0, 0], "top\n")] }]));
          const shiftedChoice = (await inspect(shifted.head)).decisions.find(d => d.id === bulletChoice.id)!;
          expect(shiftedChoice.affected[0].range).toEqual([16, 16]);
          expect(shiftedChoice.alternatives).toEqual(bulletChoice.alternatives);
          const insertBullet = (commitId: string) => prepareNodeUpdates(community, shifted.head.commitId, [{
            authoredAt, operations: [pageEdit([16, 16], "\n\n- ")],
            resolves: [{ commitId, conflict: bulletChoice.id, alternatives: bulletChoice.alternatives.map(a => a.id) }],
          }]);
          expect((await post(insertBullet(bullet.head.commitId))).status).toBe(409);
          const legacy = prepareNodeUpdates(community, shifted.head.commitId, [{
            authoredAt, operations: [pageEdit([0, 0], "\n\n- ")],
            resolves: insertBullet(shifted.head.commitId).updates[0]!.resolves!,
          }]);
          expect((await post(legacy)).status).toBe(409);
          const settled = await resumed.submitNodeUpdates(community, insertBullet(shifted.head.commitId));
          expect(await (await markdown("/@x7")).text()).toEndWith("top\né\nending\n- \n\n- new\n");
          const binary = (value: number) => {
            const bytes = new Uint8Array([255, value]);
            return { file: hashObject(bytes), supply: [{ bytes }] };
          };
          const at = { path: ["binary"] };
          const initialFile = await resumed.submitNodeUpdates(community, prepareNodeUpdates(community, settled.head.commitId,
            [{ authoredAt, operations: [{ kind: "create", at, value: binary(0) }] }]));
          const changeFile = (value: number) => resumed.submitNodeUpdates(community,
            prepareNodeUpdates(community, initialFile.head.commitId, [{ authoredAt, operations: [
              { kind: "replace", at, value: binary(value) },
            ] }]));
          await changeFile(1);
          const fileRace = await changeFile(2);
          const fileDecision = (await inspect(fileRace.head)).decisions.find(d =>
            (d as { kind?: string }).kind === "file")!;
          expect(fileDecision).toMatchObject({ affected: [at], alternatives: [
            { value: { file: binary(1).file }, placement: at }, { value: { file: binary(2).file }, placement: at },
          ] });
          const hiddenFile = await fetch(converted.url + "/.overstory/trees/" + community + "/objects/" + binary(2).file,
            { headers: { authorization: "Bearer " + token } });
          expect(hiddenFile.headers.get("etag")).toBe('"' + binary(2).file + '"');
          expect(new Uint8Array(await hiddenFile.arrayBuffer())).toEqual(binary(2).supply[0]!.bytes);
          const resolvedFile = await resumed.submitNodeUpdates(community, prepareNodeUpdates(community, fileRace.head.commitId, [{
            authoredAt, operations: [{ kind: "replace", at, value: binary(2) }],
            resolves: [{ commitId: fileRace.head.commitId, conflict: fileDecision.id, alternatives: fileDecision.alternatives.map(a => a.id) }],
          }]));
          expect((await inspect(resolvedFile.head)).decisions.map(d => d.id)).not.toContain(fileDecision.id);
          await resumed.submitNodeUpdates(community, prepareNodeUpdates(community, resolvedFile.head.commitId,
            [{ authoredAt, operations: [{ kind: "remove", at }] }]));
          const deletion = await resumed.submitNodeUpdates(community, prepareNodeUpdates(community, resolvedFile.head.commitId,
            [{ authoredAt, operations: [{ kind: "replace", at, value: binary(3) }] }]));
          const absent = (await inspect(deletion.head)).decisions.find(d =>
            (d as { kind?: string }).kind === "file")!;
          expect(absent).toMatchObject({ alternatives: [
            { value: { absent: true } }, { value: { file: binary(3).file }, placement: at },
          ] });
          expect(absent.alternatives[0]).not.toHaveProperty("placement");
          const placement = join(dataRoot, "test-placement");
          const dbPath = join(dataRoot, "test-pending.sqlite3");
          const projections = new CollectionProjections({});
          const base = { ...deletion.head, ...await resumed.snapshot(community, deletion.head.root), root: deletion.head.root };
          const mounts = await writeNodePlacement(placement, base, projections.writeNode.bind(projections));
          expect(mounts.size).toBeGreaterThan(0);
          for (const path of mounts.keys()) {
            const dir = join(placement, path);
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, "private.md"), "must not cross mount");
          }
          await mkdir(join(placement, ".git"));
          await writeFile(join(placement, ".git/config"), "not published");
          await writeFile(join(placement, "local.md"), "first");
          await writeFile(join(placement, ".overstoryignore"), "renamed.md\nignore.md\n");
          await writeFile(join(placement, "ignore.md"), "untracked");
          const sent: string[] = [];
          const clientWithLoss = { origin: resumed.origin,
            submitNodeUpdates: async (...args: Parameters<typeof resumed.submitNodeUpdates>) => {
              sent.push(canonicalCBORHash(args[1]));
              const result = await resumed.submitNodeUpdates(...args);
              if (sent.length === 1) throw new Error("Lost reply");
              return result;
            },
          };
          let journal = new NodePublication(dbPath);
          try {
            await expect(journal.publish(clientWithLoss, base, placement, projections)).rejects.toThrow("Lost reply");
            await writeFile(join(placement, "local.md"), "second");
            journal.close();
            journal = new NodePublication(dbPath);
            const accepted = (await journal.publish(clientWithLoss, base, placement, projections))!;
            expect(sent).toEqual([sent[0]!, sent[0]!]);
            expect(await (await markdown("/local")).text()).toBe("first");
            const top = decodeNodeRoot(accepted.objects.get(accepted.root)!);
            const entries = decodeNodeDirectory(accepted.objects.get(top.children!)!);
            expect(Object.keys(entries)).not.toContain(".git");
            expect(Object.keys(entries)).not.toContain("ignore");
            expect(Object.keys(entries)).toContain("renamed");
            for (const [path, tree] of mounts) expect(entries[path.slice(1)]).toEqual({ tree });
            expect([...accepted.objects.values()].some(bytes => new TextDecoder().decode(bytes).includes("must not cross mount"))).toBe(false);
            journal.close();
            journal = new NodePublication(dbPath);
            expect((await journal.publish(clientWithLoss, base, placement, projections))?.commitId).toBe(accepted.commitId);
            expect(sent.length).toBe(2);
            expect(() => journal.installed(base)).toThrow("differs");
            journal.installed(accepted);
            const successor = (await journal.publish(clientWithLoss, accepted, placement, projections))!;
            expect(successor.previous?.commitId).toBe(accepted.commitId);
            expect(await (await markdown("/local")).text()).toBe("second");
            journal.installed(successor);
            expect(await journal.publish(clientWithLoss, successor, placement, projections)).toBeNull();
          } finally { journal.close(); }
        } finally {
          converted.server.stop(true);
          await converted.overstoryd[Symbol.asyncDispose]();
        }
      });
      expect(result.batch).toMatchObject({ migrated: true, from: 34, to: 35 });
      expect(result.previousCommits).toBeGreaterThan(original.length);
      expect(result.trees.map(t => t.id)).toEqual(original.map(t => t.id));
      expect(await rehearseOffline(fixture)).toEqual({ trees: original.length, previousCommits: before.length, inventory: canonicalCBORHash(result.trees) });
      expect(history()).toEqual(before);
      const plans = original.map(h => ({ ...h, root: h.ref, change: "test", entry: h.ref }));
      expect(() => runBatch(fixture, [nodeRoots(plans.slice(1))])).toThrow("inventory");
      expect(() => runBatch(fixture, [nodeRoots(plans.map(p => ({ ...p, ordinal: 0 })))])).toThrow("Stale");
      expect(() => runBatch(fixture, [{ ...nodeRoots(plans), verify() { throw new Error("injected failure"); } }])).toThrow("injected failure");
      expect(heads(db)).toEqual(original);
      expect(history()).toEqual(before);
      expect(db.query("SELECT value FROM meta WHERE key='schema_version'").get()).toEqual({ value: "34" });
    } finally { db.close(); }
  } finally { await rm(fixture, { recursive: true, force: true }); }
}, 180_000);

test("November schema conversion preserves comments, order, array ownership and the retained model", async () => {
  const { schemaSource } = await import("./schema-source.ts");
  const { compileLogicalSchema } = await import("@ovst/collection-schema");
  const source = new TextEncoder().encode(`main table Game:
  authors Person[] // contributors
  lists List[] // inverse
  status Status
table List:
  games Game[]
enum Status:
  Draft
Game.authors[] @fold <-> Person.games[]
ordered List.games[] @fold <-> Game.lists[]
Game.status <-> Status.games[]
`);
  const { fingerprint } = compileLogicalSchema(`main table Game:
  authors: unordered Person[] (inverse Person.games[])
  status: Status (inverse Status.games[])
table List:
  games: ordered Game[] (inverse Game.lists[])
enum Status:
  Draft
`);
  const result = schemaSource(source, fingerprint);
  const text = new TextDecoder().decode(result);
  expect(text).toContain("games: ordered Game[] (inverse Game.lists[])");
  expect(text).toContain("authors: unordered Person[] (inverse Person.games[]) // contributors");
  expect(text).toContain("// inverse");
  expect(schemaSource(result, fingerprint)).toBe(result);
  expect(schemaSource(source)).toBe(source);
  expect(() => schemaSource(source, hashObject(source))).toThrow("changed the model");
  expect(() => schemaSource(new TextEncoder().encode(new TextDecoder().decode(source).replace("@fold ", "")), fingerprint))
    .toThrow("Unsupported legacy connection");
});

test("placement schema rewrite preflights all files and resumes from the verified spelling", async () => {
  const { prepareSchemas } = await import("./placement-schemas.ts");
  const root = await mkdtemp(join(tmpdir(), "schema-placement-"));
  try {
    const before = new TextEncoder().encode("original"), after = new TextEncoder().encode("converted");
    const changes = ["first", "second"].map(name => ({ tree: "t", path: name + "/schema.beetle", before, after }));
    const folders = new Map([["t", root]]);
    const manifest = Object.fromEntries(changes.map(c => [root + ":" + c.path, hashObject(before).slice(7)]));
    for (const name of ["first", "second"]) await mkdir(join(root, name));
    const first = join(root, "first/schema.beetle"), second = join(root, "second/schema.beetle");
    await writeFile(first, before);
    await writeFile(second, "local edit");
    await expect(prepareSchemas(changes, folders, manifest)).rejects.toThrow("Local schema edit");
    expect(await Bun.file(first).text()).toBe("original");
    await writeFile(second, after);
    const plan = await prepareSchemas(changes, folders, manifest);
    expect(plan.count).toBe(1);
    await plan.apply();
    expect(await Bun.file(first).text()).toBe("converted");
    expect((await prepareSchemas(changes, folders, manifest)).count).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
