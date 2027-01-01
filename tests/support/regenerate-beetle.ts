// Regenerates docs/overstory-spec/conformance/beetle.json from the examples in
// packages/beetle/examples (each file's diagnostics, view plans and mutation writes) and
// beetle-eval.json, what views draw over a few rows.
// Run: bun tests/support/regenerate-beetle.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beetleEvalVectors } from "./beetle-eval-vectors.ts";
import { beetleVectors } from "./beetle-vectors.ts";

for (const [name, vectors] of [["beetle", beetleVectors()], ["beetle-eval", await beetleEvalVectors()]] as const) {
  const path = join(import.meta.dir, `../../docs/overstory-spec/conformance/${name}.json`);
  writeFileSync(path, JSON.stringify(vectors, null, 2) + "\n");
  console.log(`wrote ${path}`);
}
