#!/usr/bin/env bun
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { serveStorySync, serveStorySyncControl } from "./index.ts";
import { allowCloudPlaceholderDownloads } from "./cloud-placeholders.ts";
import { loadTreeRegistry } from "./state/index.ts";
import { readResets } from "./state/reset-inventory.ts";
import { overstoryPrivateRoot, ProtocolClient, setProtocolClientName } from "@ovst/protocol";
import { STORY_VERSION } from "./version.ts";

function usage(): never {
  console.error(`Usage:
  story-sync [workspace] [--port <number>] [--runtime-kind <persistent|foreground|cloud>] [--instance-id <id>]
  story-sync --control [--staged] [--port <number>] [--runtime-kind <persistent|foreground|cloud>] [--instance-id <id>] [--parent-pid <pid>]`);
  process.exit(2);
}

// The supervisor pipes the private session and the independently recorded
// inventory digest on stdin. Neither belongs in argv or the placement files.
async function stagedControl(): Promise<NonNullable<Parameters<typeof serveStorySyncControl>[1]>> {
  if (!process.env.STORY_REQUIRE_HOME || !process.env.STORY_HOME || process.env.STORY_CREDENTIAL_STORE !== "file") {
    throw new Error("Staging requires an isolated STORY_HOME and file credentials");
  }
  const { bundle, digest, trees, configurationTree, endpoint, origin, token } = await Bun.stdin.json();
  const local = (url: unknown) => typeof url === "string" && /^http:\/\/127\.0\.0\.1:\d+$/.test(url) && new URL(url).origin === url;
  if (!local(origin) || !local(endpoint) || typeof token !== "string" || !token ||
      !Array.isArray(trees) || !trees.includes(configurationTree)) throw new Error("Invalid staged account");
  const convertedTrees = new Set<string>(trees);
  const resets = await readResets(bundle, digest, convertedTrees);
  const client = new ProtocolClient(origin, token, { redirect: "error" });
  return {
    convertedTrees,
    resetFor: placement => placement.configurationTree === configurationTree && placement.endpoint === endpoint
      ? resets.get(placement.tree) : undefined,
    connections: {
      async accountClientFor(selector) {
        if (selector.origin !== endpoint || selector.configurationTree !== configurationTree) throw new Error("Unexpected staged account");
        return { client, origin, authenticated: true, configurationTree };
      },
      tokenFor: async () => undefined,
      forgetSession: async () => false,
    },
  };
}

// App-managed launch agents do not inherit the user's shell environment.
export async function resetControl() {
  const bundle = join(overstoryPrivateRoot(), "reset-035");
  let config: string;
  try {
    config = await readFile(join(bundle, "control.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const { origin, digest } = JSON.parse(config);
  if (typeof origin !== "string" || typeof digest !== "string") throw new Error("Invalid reset configuration");
  const url = new URL(origin);
  if (url.origin !== origin || !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))) {
    throw new Error("Expected an HTTPS host origin or local rehearsal");
  }
  const registry = await loadTreeRegistry();
  if (registry.diagnostics.length || registry.invalidAccounts.length || !registry.placementsValid) throw new Error("Resolve placement diagnostics before reset");
  const placements = registry.placements.filter(p => p.endpoint === origin);
  const placed = new Map(placements.map(p => [p.tree as string, p.update]));
  if (!placements.length || placed.size !== placements.length) throw new Error("Missing or duplicate reset placements");
  const resets = await readResets(bundle, digest, new Set(placed.keys()), placed);
  const convertedTrees = new Set(resets.keys());
  if ([...resets.values()].some(reset => reset.behind)) throw new Error("Recovery inventory requires separate review");
  return { convertedTrees, resetOrigin: origin, resetFor: (placement: { tree: string }) => resets.get(placement.tree) };
}

export async function runStorySyncDaemon(args = process.argv.slice(2)): Promise<void> {
  setProtocolClientName(`story-sync/${STORY_VERSION}`);
  const control = args.includes("--control");
  // The launch agent's log has no times of its own; a stall is only legible with them.
  if (control) for (const method of ["log", "warn", "error"] as const) {
    const write = console[method].bind(console);
    console[method] = (...values: unknown[]) => write(new Date().toISOString(), ...values);
  }
  const portIndex = args.indexOf("--port");
  const portValue = portIndex >= 0 ? args[portIndex + 1] : undefined;
  if (portIndex >= 0 && (!portValue || portValue.startsWith("--"))) throw new Error("--port requires a number");
  const port = Number(portValue ?? 4317);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Story Sync port must be an integer from 0 through 65535");
  const kindIndex = args.indexOf("--runtime-kind");
  const runtimeKind = kindIndex >= 0 ? args[kindIndex + 1] : undefined;
  if (kindIndex >= 0 && !["persistent", "foreground", "cloud"].includes(runtimeKind ?? "")) {
    throw new Error("--runtime-kind requires persistent, foreground, or cloud");
  }
  const instanceIndex = args.indexOf("--instance-id");
  const instanceID = instanceIndex >= 0 ? args[instanceIndex + 1] : undefined;
  if (instanceIndex >= 0 && (!instanceID || instanceID.startsWith("--"))) throw new Error("--instance-id requires a value");
  const parentIndex = args.indexOf("--parent-pid");
  const parentPID = parentIndex >= 0 ? Number(args[parentIndex + 1]) : undefined;
  if (parentIndex >= 0 && (!Number.isInteger(parentPID) || parentPID! <= 1)) throw new Error("--parent-pid requires a process ID");
  const valueIndexes = new Set([portIndex + 1, kindIndex + 1, instanceIndex + 1, parentIndex + 1].filter((index) => index > 0));
  const positionals = args.filter((arg, index) => !arg.startsWith("--") && !valueIndexes.has(index));
  const known = new Set(["--control", "--staged", "--port", "--runtime-kind", "--instance-id", "--parent-pid"]);
  const unknown = args.filter((arg) => arg.startsWith("--") && !known.has(arg));
  if (unknown.length || positionals.length > 1 || (control && positionals.length)) usage();

  const staged = args.includes("--staged");
  if (staged && (!control || runtimeKind || port !== 0)) throw new Error("Use --control --staged --port 0");
  const options = staged ? await stagedControl() : control ? await resetControl() : undefined;

  // Placed folders may live in iCloud Drive; a launchd agent cannot otherwise
  // download evicted files and would fail their reads with EDEADLK.
  const placeholders = staged ? undefined : await allowCloudPlaceholderDownloads();
  if (placeholders?.kind === "failed") {
    console.warn(`[story-sync:cloud-placeholders] cannot enable on-demand downloads: ${placeholders.reason}`);
  }
  const serverOptions = {
    port,
    ...(runtimeKind ? { runtimeKind: runtimeKind as "persistent" | "foreground" | "cloud" } : {}),
    ...(instanceID ? { instanceID } : {}),
  };
  const running = control
    ? await serveStorySyncControl(serverOptions, options)
    : await serveStorySync(resolve(positionals[0] ?? "."), serverOptions);
  // The device's own Story Sync runs the person's tasks from their other devices; a cloud session's does not.
  if (!staged && control && runtimeKind !== "cloud" && process.env.STORY_SYNC_RUNNER !== "0") running.service.startRunner();
  if (running.mode === "workspace") console.log(`Story Sync is serving ${running.start} at ${running.url}`);
  else console.log(`Story Sync control service is listening at ${running.url}`);
  let shuttingDown = false;
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (runtimeKind === "cloud") {
      try { await running.service.synchronizeNow(); }
      catch (error) {
        console.error(`Final cloud synchronization failed: ${error instanceof Error ? error.message : String(error)}`);
        exitCode = 1;
      }
    }
    running.server.stop(true);
    await running.service[Symbol.asyncDispose]();
    process.exit(exitCode);
  };
  process.on("SIGINT", () => { void shutdown(); });
  process.on("SIGTERM", () => { void shutdown(); });
  if (parentPID !== undefined) {
    // A helper launched for one app process stops once that process is gone.
    setInterval(() => {
      try { process.kill(parentPID, 0); }
      catch { void shutdown(); }
    }, 1000).unref();
  }
  void running.service.trees.fatalConfiguration.then((error) => {
    console.error(error.message);
    void shutdown(1);
  });
}

if (import.meta.main) {
  runStorySyncDaemon().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
