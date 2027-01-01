// The `/views` and `/mutate` routes' HTTP side: a view stream as SSE, a
// mutation's receipt as JSON, and refusals as the errors a client can act on.

import { encodeSSEFrame, type MutationCallRequest, type MutationCallRuntime, type ViewEvent, type ViewsRequest, type ViewsRuntime } from "@ovst/protocol";
import { BeetleRefusal } from "./beetle-host.ts";

/** How often a quiet view stream says it is still there. */
const KEEPALIVE_MS = 20_000;

function failed(error: unknown, fallback: string, tree: string): Response {
  const headers = { "cache-control": "no-store" };
  if (error instanceof BeetleRefusal) return Response.json({ error: error.code, message: error.message, retryable: error.retryable, tree, ...(error.fields ? { details: { fields: error.fields } } : {}) }, { status: error.status, headers });
  return Response.json({ error: "invalid-request", message: error instanceof Error ? error.message : fallback, retryable: false, tree }, { status: 400, headers });
}

export async function treeViewsResponse(
  runtime: ViewsRuntime,
  request: Request,
  tree: string,
  user: { profile: string } | null,
  /** More of the stream's context, for a runtime that uses it (the host passes its caller). */
  context: Record<string, unknown> = {},
): Promise<Response> {
  try {
    const input = await request.json() as ViewsRequest;
    // No document: each handle carries its tree, path and version (07 §12.1).
    if (!input || typeof input !== "object" || Object.hasOwn(input, "document") || !Array.isArray(input.views) || input.views.length === 0
      || input.views.some((view) => view?.handle?.tree !== tree)) {
      throw new Error("The route tree must own every view handle");
    }
    const encoder = new TextEncoder();
    const events: ReadableStream<ViewEvent> = await runtime.stream(input, { ...context, signal: request.signal, user });
    let keepalive: ReturnType<typeof setInterval> | undefined;
    return new Response(events.pipeThrough(new TransformStream<ViewEvent, Uint8Array>({
      // As on a watch, so a client can tell a quiet stream from a dead connection.
      start(controller) {
        controller.enqueue(encoder.encode(": open\n\n"));
        keepalive = setInterval(() => {
          try { controller.enqueue(encoder.encode(": keepalive\n\n")); } catch { clearInterval(keepalive); }
        }, KEEPALIVE_MS);
        keepalive.unref?.();
        request.signal.addEventListener("abort", () => clearInterval(keepalive), { once: true });
      },
      flush() { clearInterval(keepalive); },
      transform(event, controller) {
        const { type, ...data } = event;
        controller.enqueue(encoder.encode(encodeSSEFrame({ event: type, data })));
      },
    })), {
      // User- and access-dependent and long-lived (07 §12.1).
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" },
    });
  } catch (error) {
    return failed(error, "Invalid views request", tree);
  }
}

export async function treeMutationResponse(
  runtime: MutationCallRuntime,
  request: Request,
  tree: string,
  user: { profile: string } | null,
  /** More of the call's context, for a runtime that uses it (the host passes its caller). */
  context: Record<string, unknown> = {},
): Promise<Response> {
  try {
    const input = await request.json() as MutationCallRequest;
    if (!input || typeof input !== "object" || Object.hasOwn(input, "document") || input.handle?.tree !== tree) {
      throw new Error("The route tree must own the mutation handle");
    }
    return Response.json(await runtime.call(input, { ...context, user }), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return failed(error, "Invalid mutation request", tree);
  }
}
