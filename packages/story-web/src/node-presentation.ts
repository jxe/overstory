import type { MarkdownDocument, NodeSummary, NodeSnapshot } from "@ovst/protocol";
import { parseMarkdown } from "@ovst/protocol";

export function nodeDocument(node: NodeSnapshot): MarkdownDocument | undefined {
  return node.capabilities.content?.format === "markdown" && node.content
    ? parseMarkdown(node.content.source)
    : undefined;
}

export function hasChildren(node: NodeSummary): boolean {
  return node.capabilities.children !== undefined;
}

export function hasMarkdownContent(node: NodeSummary): boolean {
  return node.capabilities.content?.format === "markdown";
}

export function presentationKind(node: NodeSummary): "directory" | "markdown" | "file" {
  if (hasChildren(node)) return "directory";
  return hasMarkdownContent(node) ? "markdown" : "file";
}

/** Use the stored body location when available, including null for a page without a file. */
export function presentationBody(node: NodeSummary): "sibling" | "index" | null {
  if (node.bodyOrigin !== undefined) return node.bodyOrigin;
  const kind = presentationKind(node);
  return kind === "markdown" ? "sibling" : kind === "directory" ? "index" : null;
}
