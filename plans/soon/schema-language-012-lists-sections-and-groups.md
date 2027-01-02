# Schema language 012: `List`, `Section` and `Card`, and no `Column`

**Why and when:** the [Beetle chapter](../../docs/overstory-spec/2.1-beetle.md#editable-lists) replaced three older forms. `Rows` broke
the rule that what starts on a note's line is what repeats: `<Rows> | each g in Guide` drew one list whose lines
repeated. Its name also read as the plural of `Row`, which only puts things side by side. `Column` did four jobs, and only
one of them, a wrapper around a whole view, was about going down the page. Joe chose the new forms on 2027-01-02.

## Status

- **Effort:** M.
- **Risk:** MEDIUM. Stored schemas use `Rows`, and an older Story can't draw a `List`.
- **State:** Steps 1 to 4 are done (2027-01-02), and so are the examples and the getting-started guide of step 5. Dragging a line to
  another section has not been tried by hand in Story. Left: `beetle fmt` rewriting the older forms (step 5), and the seed and
  stored schemas (step 6).

## What changes

| Before | Now |
|---|---|
| `<Rows> \| each g in Guide` with cells as its children | `<List>` holding `<Row> \| each g in Guide`, which holds the cells |
| `group={g.owner}`, with a heading the client made from the value, and groups in the order of their values | `<Section> \| each owner in Guide.owner`, with a heading the view draws, and its own `sort by` |
| `group` on any other element | one `each` inside another |
| a `<Column>` around a whole view | nothing: a view has one or more elements, drawn one below the other |
| a `<Column>` around a heading and what is under it, or only to keep things together | `<Section>`, whose heading is optional |
| `<Column top style="card" minWidth="20em" maxWidth="20em">` | `<Card>` |
| an `else` after the `Rows` | an `else` inside the `List`, after the `Row` |

## Steps

1. **Paths from named rows.** `each o in Guide.owner` already checks; `each o in found.owner`, where `found` is a `let`'s rows, is
   refused as `let-rows`. Allow it in `lets.ts` and `BeetleLets.swift`, except on rows cut with `limit`.
2. **Several elements in a view.** Panels and footers already have them (`viewBody` in `parse.ts`). A view drawn as an element in a
   `Row` stays one thing there, as its `Column` made it. A `view` block's elements on their own are one unnamed view.
3. **`List`, `Section` and `Card`** in `elements.ts`, `check.ts`, `eval.ts`, and in `BeetleFacts.swift` and `BeetleEvaluator.swift`, with
   the check errors the chapter names and shared vectors in `tests/fixtures/beetle-eval`. Draw them in
   `public-page.ts`, and in Story's `ViewLayout.swift` and `ViewTreeView.swift`, where a `List` takes over the native list `Rows` has.
   The default view (`default-view.ts`, `BeetleDefaultView.swift`) changes to a `List`.
4. **Moving a line between sections** in Story: find the conditions of the line's `each` that name the section's row, and make
   them so. It can come after the rest.
5. **Keep reading `Rows`, `group` and `Column`.** `beetle fmt` can rewrite a `Rows` without `group`, a `Column` around a whole view that has no
   note or attributes, and a card. Any other `Column` becomes a `Section`, except for its `spacing="large"`, which a person checks. A `Rows` with `group` needs a
   heading and an order, so a person converts it. Rewrite the examples and the getting-started guide.
6. **Stored schemas,** once every Story that reads them draws a `List`: Joe's directory and games, which needs his go-ahead,
   and the directory seed (`tools/directory-seed`), since an older Story reads no rows from a schema it can't parse. The seed's Trees view
   groups by a computed word. That becomes four `Section`s, each with its heading written out and a `Row` for its kinds, drawn only if there are any.
   Then `Rows`, `group` and `Column` go with the other older spellings ([Schema language 011](schema-language-011-retire-the-older-beetle-spellings.md)).

Not covered: groups by a computed value, such as the month of a date. If they are needed, an `each` could name its groups.
