import { expect } from "bun:test";

/** Run the Swift client against the same disposable HTTP listener as Bun. */
export async function runSwiftClient(test: string, env: Record<string, string>) {
  const swift = Bun.spawn(["swift", "test", "--package-path", "swift/Packages/Overstory",
    "--filter", "LiveProtocolTests/" + test], {
    env: { ...process.env, ...env }, stdout: "pipe", stderr: "inherit",
  });
  const output = await new Response(swift.stdout).text();
  expect(await swift.exited, output).toBe(0);
  expect(output).toContain("1 test");
}
