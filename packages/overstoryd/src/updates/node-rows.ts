import { applyRowChanges, canonicalMany, canonicalMember, checkLogicalTables, compileLogicalSchema, loadChildState, memberOf, plainTables, rowChangesTo, treeTables, type CollectionState } from "@ovst/collection-schema";
import { canonicalCBORHash, decodeNodeDirectory, decodeNodeRoot, encodeCanonicalCBOR, logicalRowKey, parseCanonicalStableKey, type EditRow, type Hash, type JSONValue, type LogicalRow, type NodeState, type ProtocolNode } from "@ovst/protocol";

/** Each successive edit sees the staged child graph. Collapse intermediate
 * log entries so an accepted update appends at most one per collection. */
export function childEditor(): EditRow {
  const bases = new Map<string, CollectionState>();
  const edit: EditRow = async (entry, op, modified, read, store) => {
    const address = op.at.row!;
    if (!entry.schema) throw new Error("Missing schema");
    const schema = compileLogicalSchema(read(entry.schema));
    const model = schema.models.find(m => m.name === address.table);
    if (!model) throw new Error("Unknown table");
    const state = await loadChildState(schema, entry.children as Hash | undefined, async h => read(h));
    const base = entry.children ? bases.get(entry.children) ?? state : state;
    const tables = plainTables(schema, state);
    const rows = [...tables[model.name]!];
    const i = rows.findIndex(r => logicalRowKey(r) === address.key);
    const old = rows[i];
    const key = parseCanonicalStableKey(address.key)!.map(([name, value]): [string, typeof value] => [name, value]);
    if (JSON.stringify(key.map(([name]) => name)) !== JSON.stringify(model.key)) throw new Error("Wrong key");
    const field = op.at.field;
    const reference = key.length === 1 ? key[0]![1] : key;
    if (field !== undefined && "member" in op.at && !model.fields.some(f => f.name === field)) {
      // An n:m connection stores each pair on one end only.
      if (!old || op.kind === "reorder") throw new Error("Invalid reverse membership");
      const other = schema.result.connections.flatMap(({ a, b }) => [[a, b], [b, a]] as const)
        .find(([a, b]) => a.model === model.name && a.field === field && a.arity === "many" && b.arity === "many")?.[1];
      const holder = schema.models.find(m => m.name === other?.model);
      if (!other || !holder?.fields.some(f => f.name === other.field && f.kind === "members")) {
        throw new Error("No stored connection");
      }
      // The member names the holder's row, with the pair's own fields when the connection has any.
      const spec = holder.fields.find(f => f.name === other.field)!;
      const named = memberOf(spec, op.at.member as JSONValue);
      const otherKey = holder.key.length === 1 ? [[holder.key[0], named]] : named;
      const encoded = JSON.stringify(otherKey);
      if (!encoded || !parseCanonicalStableKey(encoded)) throw new Error("Invalid member key");
      const there = (member: unknown) => spec.pair ? { ...canonicalMember(spec, member as JSONValue) as object, key: reference } : reference;
      const at = { row: { table: holder.name, key: encoded }, field: other.field, member: there(op.at.member) };
      if (op.kind !== "replace") return edit(entry, { kind: op.kind, at }, modified, read, store);
      // From here a replacement gives the same pair other fields; another member is another holder's.
      if (!spec.pair || canonicalCBORHash(memberOf(spec, op.value as JSONValue)) !== canonicalCBORHash(named)) throw new Error("Invalid reverse membership");
      return edit(entry, { kind: "replace", at, value: there(op.value) }, modified, read, store);
    }
    if (field === undefined) {
      if ((op.kind === "create") === !!old || op.kind === "reorder") throw new Error("Wrong row presence");
      if (op.kind === "remove") {
        rows.splice(i, 1);
        for (const holder of schema.models) {
          const members = holder.fields.filter(f => f.kind === "members" && f.type === model.name);
          if (!members.length) continue;
          const records = holder === model ? rows : [...tables[holder.name]!];
          tables[holder.name] = records;
          for (const spec of members) {
            for (const [index, record] of records.entries()) {
              const values = record.fields[spec.name];
              if (!Array.isArray(values)) continue;
              const remaining = values.filter(v => canonicalCBORHash(memberOf(spec, v as JSONValue)) !== canonicalCBORHash(reference));
              if (remaining.length === values.length) continue;
              const fields = { ...record.fields };
              if (remaining.length) fields[spec.name] = remaining;
              else delete fields[spec.name];
              records[index] = { ...record, fields, modified };
            }
          }
        }
      } else {
        if (!op.value || typeof op.value !== "object" || Array.isArray(op.value)) throw new Error("Expected complete row");
        const fields = { ...op.value } as LogicalRow["fields"];
        for (const [name, value] of key) {
          if (fields[name] !== value) throw new Error("Row key mismatch");
          delete fields[name];
        }
        rows[i < 0 ? rows.length : i] = { key, fields, created: old?.created ?? modified, modified };
      }
    } else {
      const spec = model.fields.find(f => f.name === field);
      if (!old || !spec) throw new Error("Unknown row or field");
      const fields = { ...old.fields };
      if ("member" in op.at) {
        if (spec.arity !== "many") throw new Error("Expected list");
        const list = [...((fields[field] ?? []) as LogicalRow["fields"][string][])];
        const position = (v: unknown) => list.findIndex(item => canonicalCBORHash(memberOf(spec, item as JSONValue)) === canonicalCBORHash(memberOf(spec, v as JSONValue)));
        const index = position(op.at.member);
        if ((op.kind === "create") === (index >= 0)) throw new Error("Wrong membership presence");
        if (op.kind === "create") list.push(op.at.member as typeof list[number]);
        else {
          const [member] = list.splice(index, 1);
          if (op.kind === "replace") {
            if (position(op.value) >= 0) throw new Error("Duplicate member");
            list.splice(index, 0, op.value as typeof list[number]);
          } else if (op.kind === "reorder") {
            const after = op.after === null ? -1 : position(op.after);
            if (!spec.ordered || (op.after !== null && after < 0) || after + 1 === index) throw new Error("Invalid reorder");
            list.splice(after + 1, 0, member!);
          }
        }
        const members = canonicalMany(spec, list as JSONValue[]);
        if (members) fields[field] = members as LogicalRow["fields"][string];
        else delete fields[field];
      } else {
        if ((op.kind === "create") === Object.hasOwn(fields, field) || op.kind === "reorder") throw new Error("Wrong field presence");
        if (op.kind === "remove") delete fields[field];
        else fields[field] = op.value as LogicalRow["fields"][string];
      }
      rows[i] = { ...old, fields, modified };
    }
    const changes = rowChangesTo(schema, base, treeTables(schema, { ...tables, [model.name]: rows }));
    const result = { ...entry };
    if (!changes.length) {
      if (base.head) result.children = base.head;
      else delete result.children;
      return result;
    }
    const applied = applyRowChanges(schema, base, changes, null);
    result.children = store(encodeCanonicalCBOR({
      previous: base.head, children: applied.rows, childrenHash: applied.rowsHash,
      changes: changes.map(({ model, key, row }) => ({ table: model, key, child: row })),
    }));
    bases.set(result.children, base);
    return result;
  };
  return edit;
}

/** Check constraints after the whole change, including supplied subtrees. */
export async function validateChildren(state: NodeState) {
  const read = (hash: string) => state.objects.get(hash)!;
  async function visit(node: ProtocolNode): Promise<void> {
    if (node.schema) {
      const schema = compileLogicalSchema(read(node.schema));
      const children = await loadChildState(schema, node.children as Hash | undefined, async h => read(h));
      const errors = checkLogicalTables(schema, plainTables(schema, children));
      if (errors.length) throw new Error("Invalid typed children");
    } else if (node.children) {
      for (const entry of Object.values(decodeNodeDirectory(read(node.children)))) {
        if ("meta" in entry && !("file" in entry)) await visit(entry);
      }
    }
  }
  await visit(decodeNodeRoot(read(state.root)));
}
