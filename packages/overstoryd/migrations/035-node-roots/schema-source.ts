import { compileLogicalSchema } from "@ovst/collection-schema";

// November's converter emitted one simple field per line and separate edges.
// Only rewrite that subset, and only with a retained fingerprint to check it.
export function schemaSource(bytes: Uint8Array, fingerprint?: string): Uint8Array {
  if (!fingerprint) return bytes;
  try {
    compileLogicalSchema(bytes);
    return bytes;
  } catch {
    // The candidate below must compile and reproduce the original model.
  }
  const lines = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).split("\n");
  const fields = new Map<string, { index: number; type: string }>();
  const edges: { index: number; left: string; right: string; ordered: boolean; fold: boolean }[] = [];
  let table = "";
  for (const [index, line] of lines.entries()) {
    const code = line.split("//", 1)[0]!.trimEnd();
    if (!code) continue;
    if (!/^\s/.test(code)) {
      table = /^(?:main table|table|enum) (\w+):$/.exec(code)?.[1] ?? "";
      const edge = /^(ordered )?(\w+\.\w+(?:\[\]|\?)?)( @fold)? <-> (\w+\.\w+(?:\[\]|\?)?)$/.exec(code);
      if (edge) edges.push({ index, left: edge[2]!, right: edge[4]!, ordered: !!edge[1], fold: !!edge[3] });
      continue;
    }
    const field = /^(\s+)(\w+)\s+(\w+(?:\[\]|\?)?)$/.exec(code);
    if (!table || !field) continue;
    const key = table + "." + field[2];
    if (fields.has(key)) throw new Error("Duplicate legacy field " + key);
    fields.set(key, { index, type: field[3]! });
    lines[index] = line.replace(code, field[1]! + field[2]! + ": " + field[3]);
  }
  const used = new Set<string>();
  function drop(index: number) {
    const line = lines[index]!;
    lines[index] = line.replace(/^[^/]*(?=\/\/|$)/, line.match(/^\s*/)?.[0] ?? "").trimEnd();
  }
  for (const { index, left, right, ordered, fold } of edges) {
    const a = left.replace(/\[\]|\?/, ""), b = right.replace(/\[\]|\?/, "");
    const field = fields.get(a), inverse = fields.get(b);
    const many = left.endsWith("[]") && right.endsWith("[]");
    if (!field || field.type !== b.split(".")[0] + left.slice(a.length) ||
        (inverse && inverse.type !== a.split(".")[0] + right.slice(b.length)) ||
        used.has(a) || used.has(b) || a === b || many !== fold || (ordered && !many)) {
      throw new Error("Unsupported legacy connection at line " + (index + 1));
    }
    used.add(a);
    used.add(b);
    const modifier = many ? ordered ? "ordered " : "unordered " : "";
    lines[field.index] = lines[field.index]!.replace(": " + field.type, ": " + modifier + field.type + " (inverse " + right + ")");
    if (inverse) drop(inverse.index);
    drop(index);
  }
  const result = new TextEncoder().encode(lines.join("\n"));
  if (compileLogicalSchema(result).fingerprint !== fingerprint) throw new Error("Legacy schema conversion changed the model");
  return result;
}
