// The view a schema without an unnamed one of its own is drawn with (spec 2.1, "Views of a
// typed node"): its main table as a list to search, written as Beetle so that it can be edited and kept.
// Story writes the same one (BeetleDefaultView.swift), so a change here is a change there.
import { parseView } from "./parse.ts";
import { compileSchema } from "./schema.ts";
import type { ResolvedModel } from "./tables/check.ts";

/** The view for a schema's tables; null when none of them has a name to list its rows by. */
export function defaultView(models: readonly ResolvedModel[]): string | null {
  const tables = models.filter((m) => m.rows !== "fixed" && !m.ends.length && !m.people && m.name !== "Person");
  const table = tables.find((m) => m.main) ?? tables[0];
  if (!table) return null;
  const texts = table.fields.filter((f) => f.arity !== "many" && f.type === "Text");
  const title = texts.find((f) => f.name === table.title) ?? texts.find((f) => f.name === "name" || f.name === "title") ?? texts[0];
  if (!title) return null;
  const status = table.fields.find((f) => f.arity !== "many" && models.some((m) => m.name === f.type && m.rows === "fixed"));
  const people = table.fields.find((f) => f.type === "Person");
  const single = table.fields.filter((f) => f.arity !== "many" && f.type === "Markdown");
  const body = single.find((f) => f.name === table.body) ?? single[0];
  const row = table.name[0]!.toLowerCase();
  const found = [title, ...(body ? [body] : [])].map((f) => `lower(search) in lower(${row}.${f.name})`).join(" or ");
  const none = '    <Text style="secondary">Nothing found</Text>';
  const rows = "    <Rows>".padEnd(none.length);
  return [
    "view:",
    '  state search = ""',
    "  let found =",
    `    all ${row} in ${table.name}`,
    `      where ${found}`,
    `      sort by ${row}.${title.name}`,
    "",
    "  <Column>",
    '    <TextField do={search = _} placeholder="Search" maxWidth="20em" />',
    `${rows}  | each ${row} in found`,
    ...(status ? [`      <Bullet do={${row}.${status.name} = _} />`] : []),
    `      <Link to={${row}}>{${row}.${title.name}}</Link>`,
    ...(people ? [`      <People value={${row}.${people.name}} />`] : []),
    ...(body ? [`      <Markdown source={${row}.${body.name}} lines={2} />`] : []),
    "    </Rows>",
    `${none}  | else`,
    "  </Column>",
    "",
  ].join("\n");
}

/**
 * A schema's source with the view it is drawn with, added at its end when it has none of its
 * own, so that nothing else in it moves. Code versions are still made from the source itself.
 */
export function withDefaultView(source: string): string {
  if (parseView(source).file.declarations.some(({ decl }) => decl.kind === "view" && decl.name === null && !decl.rows)) return source;
  const schema = compileSchema(source);
  const view = schema.diagnostics.length ? null : defaultView(schema.models);
  return view ? `${source.replace(/\n*$/, "")}\n\n${view}` : source;
}
