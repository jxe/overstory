import { expect, test } from "bun:test";
import type { SourceOperation } from "@ovst/protocol";
import { Fixture } from "./fixture.ts";

// One side adds a list item; the other has meanwhile deleted the item it was
// added after (live update 28579, 2026-12-18: an iPhone item written after
// "Thanks, Rochelle" arrived six hours late, after the Mac had cleared that
// list). The new item lands before the nearest line that survives, instead of
// a choice that sets aside the whole old list.

const base = "# During transit\n\n- Thanks, Rochelle\n\n- Run normal laundry\n\n- Walk w. mom\n\n- Inform Aylin\n\n- Give up on aylin??\n\n# Tomorrow\n\n- the values thing\n";
const added = "Forward voice note to Eric\n\n- ";
// The phone's editor inserts after the next item's marker, as Story does.
const at = base.indexOf("Run normal");

async function merge(peer: (f: Fixture) => { text: string; operations: SourceOperation[] }) {
  const f = new Fixture(), tree = f.tree({ "n.md": base });
  const other = peer(f);
  const current = await f.run(f.request(tree, f.tree({ "n.md": other.text }), other.operations, "peer"));
  const insert: SourceOperation = { key: "insert", kind: "editSource", source: f.ref("/n.md", base, [at, at]), text: added };
  const inserted = base.slice(0, at) + added + base.slice(at);
  const result = await f.run(f.request(tree, f.tree({ "n.md": inserted }), [insert], "phone", current.result));
  return { decisions: result.decisions, content: f.content(result.result.object, "n.md") };
}

test("an item added after an item the other side deleted lands before the next surviving item", async () => {
  const from = base.indexOf("- Thanks"), to = base.indexOf("- Inform");
  const { decisions, content } = await merge((f) => ({
    text: base.slice(0, from) + base.slice(to),
    operations: [{ key: "clear", kind: "editSource", source: f.ref("/n.md", base, [from, to]), text: "" }],
  }));
  expect(decisions).toEqual([]);
  expect(content).toBe("# During transit\n\n- Forward voice note to Eric\n\n- Inform Aylin\n\n- Give up on aylin??\n\n# Tomorrow\n\n- the values thing\n");
});

test("it also lands when the other side rewrote the list around surviving items", async () => {
  // The Mac cleared the old items, added new ones and moved Aylin's items up:
  // a reordered region, so its edit is one replacement of the whole list.
  const from = base.indexOf("- Thanks"), to = base.indexOf("# Tomorrow");
  const aylin = base.slice(base.indexOf("- Inform"), to);
  const rewritten = base.slice(0, from) + "- Pack\n\n" + aylin + "- Leave at 5:30\n\n" + base.slice(to);
  const { decisions, content } = await merge((f) => ({
    text: rewritten,
    operations: [{ key: "rewrite", kind: "editSource", source: f.ref("/n.md", base, [from, to]), text: "- Pack\n\n" + aylin + "- Leave at 5:30\n\n" }],
  }));
  expect(decisions).toEqual([]);
  expect(content).toBe(base.slice(0, from) + "- Forward voice note to Eric\n\n" + rewritten.slice(from));
});

test("an edit inside text the other side deleted is still a choice", async () => {
  const from = base.indexOf("- Thanks"), to = base.indexOf("- Inform");
  const f = new Fixture(), tree = f.tree({ "n.md": base });
  const current = await f.run(f.request(tree, f.tree({ "n.md": base.slice(0, from) + base.slice(to) }),
    [{ key: "clear", kind: "editSource", source: f.ref("/n.md", base, [from, to]), text: "" }], "peer"));
  const word = base.indexOf("normal");
  const edit: SourceOperation = { key: "edit", kind: "editSource", source: f.ref("/n.md", base, [word, word + 6]), text: "dark" };
  const result = await f.run(f.request(tree, f.tree({ "n.md": base.replace("normal", "dark") }), [edit], "phone", current.result));
  expect(result.decisions.length).toBe(1);
});

test("it lands when the other side rewrote the anchor line in place, keeping its marker and first letter", async () => {
  // Live 28579: the Mac turned "- Thanks, Rochelle" into "- Tell Alanna …",
  // so "- T" kept its identity though the line was gone.
  const f = new Fixture(), tree = f.tree({ "n.md": base });
  const t = base.indexOf("Thanks") + 1, eol = base.indexOf("\n", t);
  const rewritten = base.slice(0, t) + "ell Alanna I'd like to hang out" + base.slice(eol);
  const first = await f.run(f.request(tree, f.tree({ "n.md": rewritten }),
    [{ key: "rewrite", kind: "editSource", source: f.ref("/n.md", base, [t, eol]), text: "ell Alanna I'd like to hang out" }], "mac1"));
  const from = rewritten.indexOf("- Run"), to = rewritten.indexOf("- Inform");
  const cleared = rewritten.slice(0, from) + rewritten.slice(to);
  const second = await f.run(f.request({ object: first.result.object, state: first.result.state }, f.tree({ "n.md": cleared }),
    [{ key: "clear", kind: "editSource", source: f.ref("/n.md", rewritten, [from, to]), text: "" }], "mac2", first.result));
  // Then Aylin's items move to the top, so the Mac's change from the base is
  // one reordered region that starts at the old first item.
  const tell = cleared.indexOf("- Tell"), aylin = [cleared.indexOf("- Inform"), cleared.indexOf("# Tomorrow")] as [number, number];
  const moved = cleared.slice(0, tell) + cleared.slice(...aylin) + cleared.slice(tell, aylin[0]) + cleared.slice(aylin[1]);
  const third = await f.run(f.request({ object: second.result.object, state: second.result.state }, f.tree({ "n.md": moved }),
    [{ key: "move", kind: "moveSource", source: f.ref("/n.md", cleared, aylin), at: f.ref("/n.md", cleared, [tell, tell + 1]), side: "before" }], "mac3", second.result));
  expect(f.content(third.result.object, "n.md")).toBe(moved);
  const insert: SourceOperation = { key: "insert", kind: "editSource", source: f.ref("/n.md", base, [at, at]), text: added };
  const result = await f.run(f.request(tree, f.tree({ "n.md": base.slice(0, at) + added + base.slice(at) }), [insert], "phone", third.result));
  expect(result.decisions).toEqual([]);
  expect(f.content(result.result.object, "n.md")).toBe(moved.slice(0, tell) + "- Forward voice note to Eric\n\n" + moved.slice(tell));
});
