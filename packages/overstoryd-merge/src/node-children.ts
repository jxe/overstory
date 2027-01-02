import { applyRowChanges, checkLogicalTables, compileLogicalSchema, loadChildState, mergeFieldMembers, plainTables, rowChangesTo } from "@ovst/collection-schema";
import { mergeTextLines } from "@ovst/tree-merge";
import { canonicalCBORHash, encodeCanonicalCBOR, type Hash, type LogicalRow } from "@ovst/protocol";
import type { NodeChildScope } from "@ovst/merge-protocol";

function same(a: unknown, b: unknown) {
  return a === b || (a !== undefined && b !== undefined && canonicalCBORHash(a) === canonicalCBORHash(b));
}

/** Merge the logical rows, never the two log byte streams. Append only the
 * difference from the accepted state and validate the combined constraints. */
export async function mergeChildren(schemaHash: string, path: string[], roots: (string | undefined)[],
  read: (hash: string) => Promise<Uint8Array>, put: (bytes: Uint8Array) => string, decisions: NodeChildScope[]) {
  const schema = compileLogicalSchema(await read(schemaHash));
  const load = (hash?: string) => loadChildState(schema, hash as Hash | undefined, read);
  const [base, left, right] = await Promise.all([load(roots[0]), load(roots[1]), load(roots[2])]);
  const tables: Record<string, LogicalRow[]> = {};
  const conflicts: NodeChildScope[] = [];
  for (const { name: table, fields: declared } of schema.models) {
    const before = base.tables.get(table), current = left.tables.get(table), proposed = right.tables.get(table);
    const rows: LogicalRow[] = [];
    tables[table] = rows;
    for (const key of new Set([...(current?.keys() ?? []), ...(proposed?.keys() ?? [])])) {
      const b = before?.get(key), l = current?.get(key), r = proposed?.get(key);
      if (same(l, r) || same(b, r)) { if (l) rows.push(l); continue; }
      if (same(b, l)) { if (r) rows.push(r); continue; }
      if (!l || !r) {
        conflicts.push({ path, child: { table, key, field: null } });
        if (l) rows.push(l);
        continue;
      }
      const fields: LogicalRow["fields"] = Object.create(null);
      for (const field of new Set([...Object.keys(l.fields), ...Object.keys(r.fields)])) {
        const prior = b?.fields[field], a = l.fields[field], c = r.fields[field];
        let value = same(a, prior) ? c : a;
        if (!same(a, c) && !same(a, prior) && !same(c, prior)) {
          // Two changes to a many-valued field merge member by member, and to Markdown line by line.
          const spec = declared.find(f => f.name === field);
          const merged = spec?.arity === "many" ? mergeFieldMembers(spec, (prior ?? []) as never, (c ?? []) as never, (a ?? []) as never)
            : spec?.type === "Markdown" ? mergeTextLines((prior ?? "") as string, (c ?? "") as string, (a ?? "") as string) : null;
          if (merged === null) conflicts.push({ path, child: { table, key, field } });
          else value = merged as typeof value;
        }
        if (value !== undefined) fields[field] = value;
      }
      rows.push({ key: l.key, fields, created: Math.min(l.created, r.created), modified: Math.max(l.modified, r.modified) });
    }
  }
  const changes = rowChangesTo(schema, left, tables);
  const applied = applyRowChanges(schema, left, changes, null);
  if (checkLogicalTables(schema, plainTables(schema, applied.state)).length) {
    decisions.push({ path, child: null });
    return roots[1];
  }
  decisions.push(...conflicts);
  if (!changes.length) return roots[1];
  return put(encodeCanonicalCBOR({
    previous: left.head, children: applied.rows, childrenHash: applied.rowsHash,
    changes: changes.map(({ model, key, row }) => ({ table: model, key, child: row })),
  }));
}
