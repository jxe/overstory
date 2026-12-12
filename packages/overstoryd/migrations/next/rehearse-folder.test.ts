import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rehearseFolder } from "./rehearse-folder.ts";

test("a scanned placement retains authored paths and bytes after conversion", async () => {
  const folder = await mkdtemp(join(tmpdir(), "arbor-fixture-"));
  try {
    await mkdir(join(folder, "guide/topics"), { recursive: true });
    await writeFile(join(folder, "_index.md"), "Root\n");
    await writeFile(join(folder, "guide.md"), "---\ntitle: Guide\n---\nRead me\n");
    await writeFile(join(folder, "guide/topics/_index.md"), "Topics\n");
    await writeFile(join(folder, "guide/topics/a.bin"), new Uint8Array([0, 255]));
    expect((await rehearseFolder(folder)).files).toBe(4);
    expect(await readFile(join(folder, "guide.md"), "utf8")).toBe("---\ntitle: Guide\n---\nRead me\n");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
