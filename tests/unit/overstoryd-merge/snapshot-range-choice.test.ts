import { expect, test } from "bun:test";
import { checkpointIntent } from "../../../packages/overstoryd-merge/src/intent-engine.ts";
import { Fixture } from "./fixture.ts";

// A snapshot (Story Sync's folder save, which carries no trace) of a file
// whose passage is an open choice. Live update 28591 (2026-12-18): a line
// typed into the shown side of the Console page's choice, saved from the
// synced folder, was set aside behind a new choice about the whole tree.
// A traced edit there continues the shown side; a snapshot now does too.

type State = { object: string; state: string };

const base = "# Top\n\nintro\n\n- one\n\n- two\n\n- three\n\n# End\n\ntail\n";
const word = base.indexOf("two");

async function openChoice(f: Fixture) {
  const tree = f.tree({ "n.md": base, "b.txt": "bee" });
  const edit = (text: string) => [{ key: "edit", kind: "editSource" as const, source: f.ref("/n.md", base, [word, word + 3]), text }];
  const peer = await f.run(f.request(tree, f.tree({ "n.md": base.replace("two", "TWO"), "b.txt": "bee" }), edit("TWO"), "peer"));
  const open = await f.run(f.request(tree, f.tree({ "n.md": base.replace("two", "deux"), "b.txt": "bee" }), edit("deux"), "phone", peer.result));
  expect(open.decisions.length).toBe(1);
  expect(open.decisions[0]!.kind).toBe("content");
  expect(open.decisions[0]!.placement).toBeDefined();
  return open;
}

async function snapshot(f: Fixture, current: State, files: Record<string, string>, change: string) {
  const response = await checkpointIntent(
    { tree: "tree", current, projection: f.tree(files), candidate: f.tree(files),
      continueSelected: true, conflictProjection: "current", change, decisions: [] },
    {
      read: async (hash) => f.objects.get(hash)!,
      states: f.states,
      store: async (values) => { for (const value of values) f.objects.set(value.hash, value.bytes); },
    },
  );
  return { ...response, decisions: f.state(response).decisions };
}

const shownText = async (f: Fixture, decision: { alternatives: Array<{ object: string }>; selected: number }) =>
  new TextDecoder().decode(f.objects.get(decision.alternatives[decision.selected]!.object)!);

test("a snapshot that edits inside a passage choice continues the shown side", async () => {
  const f = new Fixture(), open = await openChoice(f);
  const key = open.decisions[0]!.key;
  const shown = f.content(open.result.object, "n.md");
  const edited = shown.replace("deux", "dEux");
  const next = await snapshot(f, open.result, { "n.md": edited, "b.txt": "bee" }, "folder");
  expect(next.decisions.map((d) => [d.kind, d.key, d.context])).toEqual([["content", key, undefined]]);
  expect(next.object).toBe(f.tree({ "n.md": edited, "b.txt": "bee" }));
  const choice = next.decisions[0]!;
  expect(await shownText(f, choice)).toBe("dEux");
  expect(choice.alternatives[choice.selected]!.contributions.at(-1)).toEqual({ change: "folder", operation: null });
});

test("a snapshot that edits the file outside a passage choice keeps the choice where it is", async () => {
  const f = new Fixture(), open = await openChoice(f);
  const key = open.decisions[0]!.key, before = await shownText(f, open.decisions[0]!);
  const shown = f.content(open.result.object, "n.md");
  for (const edited of [shown.replace("intro", "a longer intro"), shown.replace("tail", "tail end")]) {
    const next = await snapshot(f, open.result, { "n.md": edited, "b.txt": "bee" }, "folder");
    expect(next.decisions.map((d) => [d.kind, d.key, d.context])).toEqual([["content", key, undefined]]);
    expect(next.object).toBe(f.tree({ "n.md": edited, "b.txt": "bee" }));
    expect(await shownText(f, next.decisions[0]!)).toBe(before);
  }
});

test("a snapshot that edits across a passage choice's edge is still withheld behind a choice", async () => {
  const f = new Fixture(), open = await openChoice(f);
  const shown = f.content(open.result.object, "n.md");
  const edited = shown.replace(/intro[\s\S]*three/, "rewritten");
  const next = await snapshot(f, open.result, { "n.md": edited, "b.txt": "bee" }, "folder");
  expect(next.decisions.map((d) => [d.kind, d.key])).toEqual([["content", open.decisions[0]!.key], ["directory", "snapshot:folder"]]);
  expect(next.object).toBe(open.result.object);
});
