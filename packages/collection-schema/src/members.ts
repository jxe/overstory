// The members of a many-valued field. A member of an n:m connection with fields of its own is
// `{ key, fields }`: its key tells it from the others, and the fields say more about the pair.

import { compareUTF8, type JSONValue } from "@ovst/protocol";
import { memberKey, type LogicalField } from "@ovst/beetle/tables";

type Members = Pick<LogicalField, "ordered" | "pair">;

const isMember = (value: unknown): value is { key: JSONValue; fields?: Record<string, JSONValue> } =>
  typeof value === "object" && value !== null && !Array.isArray(value) && "key" in value;

/** What tells `member` from the field's others: the far row's key, or the value itself. */
export function memberOf(field: Pick<LogicalField, "pair">, member: JSONValue): JSONValue {
  return memberKey(field, member) as JSONValue;
}

/** A set's members sorted by the canonical JSON of what tells them apart, each once. */
export function canonicalSet(values: readonly JSONValue[], field: Pick<LogicalField, "pair"> = {}): JSONValue[] {
  const byText = new Map(values.map((v) => [JSON.stringify(memberOf(field, v)), v]));
  return [...byText.keys()].sort(compareUTF8).map((k) => byText.get(k)!);
}

/**
 * A member as the field holds it. In a connection with fields, a bare key is a member with
 * none of them, and fields that are null or empty are left out.
 */
export function canonicalMember(field: Pick<LogicalField, "pair">, member: JSONValue): JSONValue {
  if (!field.pair) return member;
  if (!isMember(member)) return { key: member, fields: {} };
  const fields: Record<string, JSONValue> = {};
  for (const [name, value] of Object.entries(member.fields ?? {})) {
    const own = field.pair.find((f) => f.name === name);
    const next = own?.arity === "many" && Array.isArray(value) ? canonicalMany(own, value) : value;
    if (next !== undefined && next !== null) fields[name] = next;
  }
  return { ...member, fields };
}

/** A many-valued field's value in canonical form: a set sorted, absent when empty. */
export function canonicalMany(field: Members, values: readonly JSONValue[]): JSONValue[] | undefined {
  if (!values.length) return undefined;
  const members = field.pair ? values.map((v) => canonicalMember(field, v)) : values;
  return field.ordered ? [...members] : canonicalSet(members, field);
}
