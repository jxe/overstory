import { expect } from "bun:test";

/** Run the Swift client against the same disposable HTTP listener as Bun. */
export async function runSwiftClient(test: string, env: Record<string, string>, suite: "Overstory" | "OverstoryWorkingTree" | "OverstoryClient" = "Overstory") {
  const swift = Bun.spawn(["swift", "test", "--package-path", "swift/Packages/" + suite,
    "--filter", suite === "Overstory" ? "LiveProtocolTests/" + test : test], {
    env: { ...process.env, ...env }, stdout: "pipe", stderr: "inherit",
  });
  const output = await new Response(swift.stdout).text();
  expect(await swift.exited, output).toBe(0);
  expect(output).toContain("1 test");
}
