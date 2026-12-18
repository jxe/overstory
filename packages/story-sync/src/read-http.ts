import {
  decodePathReadPath,
  encodeAcceptedWatchChange,
  encodePathReadBundle,
  encodePathReadPath,
  encodeBase64,
  encodeSnapshotBundle,
  encodeSparseSnapshotBundle,
  encodeSSEFrame,
  ProtocolError,
  type ObjectHash,
} from "@ovst/protocol";
import { json } from "./http.ts";
import type { StorySyncDaemon } from "./service.ts";

type ReadHTTPService = Pick<StorySyncDaemon, "usesNodeRoots" | "acceptedTree" | "snapshot" | "pathReadAnswer" | "objectBytes" | "hostClient">;

const TREE = "([^/]+)";
const HASH = "(sha256:[a-f0-9]{64})";
const routes = {
  descriptor: new RegExp(`^/\\.overstory/trees/${TREE}$`),
  snapshot: new RegExp(`^/\\.overstory/trees/${TREE}/snapshots/${HASH}$`),
  path: new RegExp(`^/\\.overstory/trees/${TREE}/snapshots/${HASH}/path(/.*)?$`),
  object: new RegExp(`^/\\.overstory/trees/${TREE}/objects/${HASH}$`),
  watch: new RegExp(`^/\\.overstory/trees/${TREE}/watch$`),
};

/** Immutable bodies: content-addressed, private to this data home's caller. */
function immutable(contentType: string, etag: string): HeadersInit {
  return { vary: "Accept, Authorization", "content-type": contentType, "cache-control": "private, immutable, max-age=31536000", etag: `"${etag}"` };
}

/**
 * Story Sync serves the standard Overstory read routes for the trees placed
 * on this device (Clients 003 step 2): the current tree is the daemon's
 * recorded accepted base, and objects come from the folder's index, the
 * pending changes, or the host, each verified by hash. Code written for
 * overstoryd reads through Story Sync with the same client. Writes and
 * presence still go to the host; the watch here is the host's, passed through.
 *
 * Only a caller holding the data home's token gets here (data-home.md).
 */
export function readHandler(service: ReadHTTPService) {
  return async (request: Request, url: URL, server: { timeout(request: Request, seconds: number): void }): Promise<Response | undefined> => {
    const addressed = /^\/@@([^/~]+)(?:~([a-f0-9]{64}))?(\/.*)?$/.exec(url.pathname);
    if (!addressed && !url.pathname.startsWith("/.overstory/trees/")) return undefined;
    if (request.method !== "GET") throw new ProtocolError("invalid-request", "Story Sync serves only reads of placed trees", 405);
    const accept = request.headers.get("accept")?.split(";")[0]?.trim().toLowerCase();
    let match: RegExpExecArray | null;
    if (addressed) {
      url = new URL(url);
      const [, id, revision, suffix] = addressed;
      if (!revision && !suffix && accept === "application/vnd.overstory.resolution+json") {
        const { tree } = await service.acceptedTree(decodeURIComponent(id!));
        let enclosingTree;
        if (service.usesNodeRoots(tree.id)) {
          const { kind, update, canonical, ...rest } = tree;
          const location = canonical && { origin: canonical.endpoint, path: canonical.path,
            parentTree: canonical.parentTree, url: canonical.url };
          enclosingTree = { ...rest, flags: kind === "ordinary" ? [] : ["configuration"], commitId: update, canonical: location };
        } else enclosingTree = tree;
        return Response.json({ ref: { tree: tree.id, path: "/", stableKey: null }, revision: null, enclosingTree },
          { headers: { "content-type": accept, "cache-control": "no-store", vary: "Accept, Authorization" } });
      }
      const base = `/.overstory/trees/${id}`;
      if (!revision && !suffix && accept === "text/event-stream") url.pathname = base + "/watch";
      else if (revision && !suffix && accept === "application/vnd.overstory.snapshot+cbor") url.pathname = base + "/snapshots/sha256:" + revision;
      else if (revision && accept === "application/vnd.overstory.path+cbor") url.pathname = base + "/snapshots/sha256:" + revision + "/path" + (suffix ?? "");
      else return new Response(null, { status: 406 });
    }
    if ((match = routes.descriptor.exec(url.pathname))) {
      return json(await service.acceptedTree(decodeURIComponent(match[1]!)));
    }
    if ((match = routes.snapshot.exec(url.pathname))) {
      const root = match[2] as ObjectHash;
      const tree = decodeURIComponent(match[1]!);
      const converted = service.usesNodeRoots(tree);
      const snapshot = await service.snapshot(tree, root);
      const bundle = converted ? encodeSparseSnapshotBundle(snapshot.objects) : encodeSnapshotBundle(snapshot);
      return new Response(bundle as Uint8Array<ArrayBuffer>, { headers: immutable(addressed ? accept! : "application/cbor", addressed ? "snapshot-" + root : root) });
    }
    if ((match = routes.path.exec(url.pathname))) {
      const root = match[2] as ObjectHash;
      let path: string;
      try { path = decodePathReadPath(match[3] ?? "/"); }
      catch { throw new ProtocolError("invalid-request", "The path is not a valid logical path", 400); }
      const tree = decodeURIComponent(match[1]!);
      const converted = service.usesNodeRoots(tree);
      const answer = await service.pathReadAnswer(tree, root, path);
      return new Response(encodePathReadBundle(answer.objects, answer.rows ?? undefined, converted) as Uint8Array<ArrayBuffer>, { headers: immutable(addressed ? accept! : "application/cbor", `${addressed ? "path-" : ""}${root}${encodePathReadPath(path)}`) });
    }
    if ((match = routes.object.exec(url.pathname))) {
      const tree = decodeURIComponent(match[1]!);
      const hash = match[2] as ObjectHash;
      const bytes = await service.objectBytes(tree, hash);
      if (!bytes) throw new ProtocolError("not-found", `Object is not available: ${hash}`, 404, { tree });
      return new Response(Buffer.from(bytes), {
        headers: { ...immutable("application/octet-stream", hash), "content-length": String(bytes.byteLength) },
      });
    }
    if ((match = routes.watch.exec(url.pathname))) {
      const tree = decodeURIComponent(match[1]!);
      const objects = url.searchParams.get("objects");
      if (objects !== null && objects !== "none") throw new ProtocolError("invalid-request", "objects must be none when present", 400);
      const client = await service.hostClient(tree);
      const after = url.searchParams.get("after");
      server.timeout(request, 0);
      const encoder = new TextEncoder();
      const abort = new AbortController();
      request.signal.addEventListener("abort", () => abort.abort(), { once: true });
      let opened!: () => void;
      let failed!: (error: unknown) => void;
      const open = new Promise<void>((resolve, reject) => { opened = resolve; failed = reject; });
      const options = { signal: abort.signal, onOpen: () => opened(), ...(objects === "none" ? { objects: "none" as const } : {}) };
      const events = service.usesNodeRoots(tree) ? client.watchNodes(tree, after, options) : client.watch(tree, after, options);
      // The first frame is asked for now: the host's refusal (401, 404) is this
      // route's answer, not a stream that ends at once.
      let pending: ReturnType<typeof events.next> | undefined = events.next();
      pending.catch(failed);
      await open;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(encoder.encode(": ready\n\n")); },
        async pull(controller) {
          try {
            const step = await (pending ?? events.next());
            pending = undefined;
            if (step.done) return controller.close();
            const event = step.value;
            if (event.kind === "resync-required") {
              controller.enqueue(encoder.encode(encodeSSEFrame({ event: "resync-required", data: { reason: event.reason } })));
              return controller.close();
            }
            if ("commit" in event) {
              const { kind, supply, ...frame } = event;
              const encoded = supply.map(item => "bytes" in item ? { bytes: encodeBase64(item.bytes) } : {
                base: item.base, instructions: item.instructions.map(step => "copy" in step ? step : { insert: encodeBase64(step.insert) }),
              });
              controller.enqueue(encoder.encode(encodeSSEFrame({ id: frame.commit.commitId, event: kind,
                data: { ...frame, ...(encoded.length ? { supply: encoded } : {}) } })));
              return;
            }
            controller.enqueue(encoder.encode(encodeSSEFrame({
              id: event.cursor,
              event: "tree.update",
              data: encodeAcceptedWatchChange({ transition: event.transition, access: event.access, canonical: event.canonical }),
            })));
          } catch (error) {
            if (abort.signal.aborted) return controller.close();
            controller.error(error);
          }
        },
        cancel() { abort.abort(); },
      }), { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": addressed ? "no-store" : "no-cache", vary: "Accept, Authorization" } });
    }
    throw new ProtocolError("not-found", "Not a read route Story Sync serves", 404);
  };
}
