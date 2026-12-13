import { canonicalCBORHash } from "../model/cbor.ts";
import { checkPage, type ProtocolPage, type PageValue } from "../pages.ts";
import type { NodeOperation } from "./node-update.ts";

type FieldOperation = Extract<NodeOperation, { at: unknown }>;

/** Presence is independent of the stored value, including null. */
export function editNodeField(page: ProtocolPage, op: FieldOperation): ProtocolPage {
  const { field } = op.at;
  if (field === undefined || field === "id" || op.at.row) throw new Error("Expected writable page field");
  const properties = [...page.properties];
  const index = properties.findIndex(([name]) => name === field);
  const present = field === "" ? !!page.body.length : index >= 0;
  if ("member" in op.at) {
    if (!field) throw new Error("Body has no memberships");
    const value = index < 0 ? [] : properties[index]![1];
    if (!Array.isArray(value)) throw new Error("Expected list");
    const list = [...value];
    function position(item: unknown) {
      const hash = canonicalCBORHash(item);
      const matches = list.flatMap((v, i) => canonicalCBORHash(v) === hash ? [i] : []);
      if (matches.length > 1) throw new Error("Ambiguous member");
      return matches[0] ?? -1;
    }
    const i = position(op.at.member);
    if (op.kind === "create") {
      if (i >= 0) throw new Error("Member already present");
      list.push(op.at.member as PageValue);
    } else {
      if (i < 0) throw new Error("Missing member");
      const [member] = list.splice(i, 1);
      if (op.kind === "reorder") {
        const anchor = op.after === null ? -1 : position(op.after);
        if (op.after !== null && anchor < 0) throw new Error("Invalid anchor");
        if (i === anchor + 1) throw new Error("Reorder changes nothing");
        list.splice(anchor + 1, 0, member!);
      } else if (op.kind === "replace") {
        if (position(op.value) >= 0) throw new Error("Member already present");
        list.splice(i, 0, op.value as PageValue);
      }
    }
    properties[index < 0 ? properties.length : index] = [field, list];
  } else {
    if (op.kind === "reorder") throw new Error("Expected membership");
    if ((op.kind === "create") === present) throw new Error("Wrong field presence");
    if (!field) {
      const value = op.kind === "remove" ? "" : op.value;
      if (typeof value !== "string") throw new Error("Expected body text");
      const body = new TextEncoder().encode(value);
      if (body.length > 1048576) throw new Error("Body exceeds text limit");
      return { ...page, body };
    }
    if (op.kind === "remove") properties.splice(index, 1);
    else properties[index < 0 ? properties.length : index] = [field, op.value as PageValue];
  }
  const result = { ...page, properties };
  checkPage(result);
  return result;
}
