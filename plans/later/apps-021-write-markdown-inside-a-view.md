# Apps 021: Write Markdown inside a view

**Why and when:** Joe expects to need text that is written in place anywhere a view draws it, such as
a note in a card or two texts on one page, "perhaps with some limits or caveats" (2027-01-02). It
comes after `header for`, which covers the common case: a row that is a page, whose title and text
are the page's own ([Views of rows](../../docs/overstory-spec/2.1-beetle.md#views-of-rows)).

```
<Markdown do={g.notes = _} />
```

## What exists

**Language and host, built and taken out again** before reaching a release: commit `662c5a86`,
reverted by the one after it. It holds:

- `do` on `Markdown`: the element shows what its fact gives it, so it has no `source`, and is drawn
  whole, so it takes no `lines`.
- `was` on a mutation call: the text a control showed when its reader began. The host merges the
  two changes by lines, and answers `conflict` when both changed the same ones. It is tested on a
  host, with spec text under "Calls that change a text".

**In Story, tried on the Mac on 2027-01-02**, with a text field and two editors in one scrolling
view. The code is on local `spike/embedded-editor` branches in Arbor and Quagmire, about 100 lines
in Quagmire so far.

| | Result |
|---|---|
| Typing, and moving between blocks | works |
| Scrolling to follow the selected block | works, after a small fix |
| Tab | indents list items, as on a page, and doesn't move to the next field |
| Undo | works in the first editor; in the second it did nothing there |
| Find | opened in the first editor from the second |
| Dragging blocks | didn't start, for want of a margin to grab; not retried with one |
| Clicking into the second editor | the page jumped once, and the first letters typed were lost |
| Leaving for a text field | not settled; typing stayed in the editor |

Not tried: iPhone, where scrolling and dragging need work of their own.

## Steps

1. **An editor that is part of a page, in Quagmire.** No scroll view of its own, and a height from its
   text. Scrolling and dragging use the view's scroll area, which several editors share.
2. **One active editor.** Undo, find and the menu commands go to the editor being written in, and
   an editor doesn't take the focus when it appears. Clicking into one keeps the first letters.
   Decide what Tab and Escape do.
3. **Bring back `662c5a86`,** with the same in Story's own evaluator, and Story sending `was`. Text
   the host refuses stays on screen with the error.
4. **iPhone.**

## To decide

- **Limits.** One way to ship sooner is one editable `Markdown` per view. A rule that it must be the
  last thing in a `view for` was considered and turned down: it would work in one spot only, and
  authors would have to learn why.
- **Which editor.** A card may want less than the whole editor, with no dragging and no block menu.
