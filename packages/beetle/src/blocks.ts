// View blocks in pages (spec 3.1 §5): fenced code blocks whose info string is `view`.
// All of a page's blocks are one source; positions stay the page's own lines.

import type { Diagnostic, Span, ViewFile } from "./ast.ts";
import { parseView } from "./parse.ts";

export interface ViewBlock {
  /** The block's text, without its fences or the indentation they share with it. */
  text: string;
  /** How far the block's fences are indented, as in a list item. */
  indent: number;
  /** The page line (1-based) of the block's first line of text. */
  line: number;
}

export interface PageSource {
  file: ViewFile;
  diagnostics: Diagnostic[];
  blocks: { span: Span; elements: number }[];
}

/** The page's view blocks, in order. */
export function viewBlocks(markdown: string): ViewBlock[] {
  const lines = markdown.split("\n").map((line) => line.replace(/\r$/, ""));
  const blocks: ViewBlock[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const open = /^( {0,3})(`{3,}|~{3,})\s*(\S*)\s*$/.exec(lines[i]!);
    if (!open) continue;
    const indent = open[1]!.length, fence = open[2]!;
    let end = i + 1;
    while (end < lines.length && !new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`).test(lines[end]!)) end += 1;
    if (open[3] === "view") {
      const text = lines.slice(i + 1, end).map((line) => line.replace(new RegExp(`^ {0,${indent}}`), "")).join("\n");
      blocks.push({ text, indent, line: i + 2 });
    }
    i = end;
  }
  return blocks;
}

/** Moves every position in `value` down by `lines`. */
function shift(value: unknown, lines: number, shifted = new Set<unknown>()): void {
  if (!value || typeof value !== "object" || shifted.has(value)) return;
  shifted.add(value); // parts of a file share spans
  if (Array.isArray(value)) {
    for (const item of value) shift(item, lines, shifted);
  } else {
    const record = value as Record<string, unknown>;
    if (typeof record.line === "number") record.line += lines;
    if (typeof record.endLine === "number") record.endLine += lines;
    for (const [key, child] of Object.entries(record)) if (key !== "line" && key !== "endLine") shift(child, lines, shifted);
  }
}

/** A page's view blocks as one source. */
export function pageSource(markdown: string): PageSource {
  const file: ViewFile = { declarations: [] };
  const diagnostics: Diagnostic[] = [];
  const blocks: PageSource["blocks"] = [];
  for (const block of viewBlocks(markdown)) {
    const parsed = parseView(block.text);
    shift(parsed, block.line - 1);
    file.declarations.push(...parsed.file.declarations);
    diagnostics.push(...parsed.diagnostics);
    const lineCount = block.text.split("\n").length;
    blocks.push({
      span: { line: block.line - 1, column: 1, endLine: block.line + lineCount, endColumn: 4 },
      elements: parsed.file.declarations.filter((d) => d.decl.kind === "element").length,
    });
  }
  return { file, diagnostics, blocks };
}

/** The page with each view block's text in the conventional form; prose is untouched. */
export function formatPage(markdown: string, format: (text: string) => string): string {
  const lines = markdown.split("\n");
  for (const block of [...viewBlocks(markdown)].reverse()) {
    const count = block.text.split("\n").length;
    const formatted = format(block.text).replace(/\n$/, "");
    lines.splice(block.line - 1, count, ...formatted.split("\n").map((line) => (line && block.indent ? " ".repeat(block.indent) + line : line)));
  }
  return lines.join("\n");
}

/**
 * A file's code version (views §11): SHA-256 over the paths and texts of the file and
 * every file it uses, in path order. A `.beetle` file's text is its bytes; a page's is
 * its view blocks' texts in order, each ended by a newline, so prose edits change nothing.
 */
export async function codeVersion(files: ReadonlyMap<string, string>): Promise<string> {
  const encoder = new TextEncoder();
  const parts: string[] = [];
  for (const path of [...files.keys()].sort()) {
    const text = files.get(path)!;
    parts.push(`${path}\0${path.endsWith(".md") ? viewBlocks(text).map((block) => `${block.text}\n`).join("") : text}\0`);
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(parts.join(""))));
  return `sha256:${[...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** What is wrong with a declaration: which of the page's view blocks it is in, and the line of that block, both from 1. */
export interface BlockProblem {
  block: number;
  line: number;
  message: string;
}

/**
 * A page without the declarations `diagnostics` are about, so that the rest of its views can
 * still draw. Every line stays where it is, and an unnamed view leaves an empty one in its
 * place, so the others keep their numbers (`#n`). `broken` says which views went, and `shared`
 * which of the imports, rules and mutations that views use, each with what is wrong.
 */
export function withoutBroken(markdown: string, diagnostics: readonly Diagnostic[]): { text: string; broken: Map<string, BlockProblem>; shared: (BlockProblem & { isImport: boolean })[] } {
  const page = markdown.split("\n");
  const broken = new Map<string, BlockProblem>();
  const shared: (BlockProblem & { isImport: boolean })[] = [];
  let unnamed = 0;
  for (const [index, block] of viewBlocks(markdown).entries()) {
    const lines = block.text.split("\n");
    // As the parser splits them: a declaration runs to the next line that starts one, and
    // elements with nothing but comments between them are one view.
    const starts: number[] = [];
    let isInElements = false;
    for (const [i, line] of lines.entries()) {
      if (!/^(?!\}|\||<\/|\/?>)\S/.test(line)) continue;
      const isElement = /^<[A-Za-z]/.test(line);
      if (line.startsWith("//") || (isElement && isInElements)) continue;
      starts.push(i);
      isInElements = isElement;
    }
    for (const [k, start] of starts.entries()) {
      const first = lines[start]!, end = starts[k + 1] ?? lines.length;
      const isUnnamed = /^(?:<[A-Za-z]|view\s*[(:{])/.test(first);
      const name = isUnnamed ? `#${++unnamed}` : /^view\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(first)?.[1];
      const problem = diagnostics.find((d) => d.line >= block.line + start && d.line < block.line + end);
      if (!problem) continue;
      const found = { block: index + 1, line: problem.line - block.line + 1, message: problem.message };
      if (name) broken.set(name, found);
      else shared.push({ ...found, isImport: /^(?:import|from)\b/.test(first) });
      for (let i = start; i < end; i += 1) page[block.line - 1 + i] = "";
      if (isUnnamed) page[block.line - 1 + start] = `${" ".repeat(block.indent)}<Text/>`;
    }
  }
  return { text: page.join("\n"), broken, shared };
}
