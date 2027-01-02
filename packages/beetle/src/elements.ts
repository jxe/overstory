// The element types every client draws, and the attributes each takes (spec 2.1, "Element
// types and layout" and "Actions, forms and events"). Any other type is a view in scope.

/** What an attribute holds, as the checker tells them apart. */
export type AttributeKind =
  /** One value: text, a number, a date, an enum value. */
  | "value"
  /** One value, or a row or several: what a control shows or starts from. */
  | "any"
  | "bool" | "number" | "do"
  /** A person's row. */
  | "person"
  /** People, one or many. */
  | "people"
  /** Rows or values to count. */
  | "rows"
  /** Values to choose among. */
  | "options"
  /** An address, or the row or person whose page it leads to. */
  | "link"
  /** What follows an action's success: another action, or a link. */
  | "then";

export interface ElementType {
  attributes: Readonly<Record<string, AttributeKind>>;
  /** Groups of attributes of which one must be given. */
  requires?: readonly (readonly string[])[];
  /** What it holds: nothing, text alone, or any elements and text. */
  holds: "nothing" | "text" | "elements";
}

const CONTROL = { value: "any", name: "value", initial: "any", do: "do", then: "then" } as const;

export const ELEMENT_TYPES: Readonly<Record<string, ElementType>> = {
  Text: { attributes: CONTROL, holds: "text" },
  Markdown: { attributes: { source: "value", lines: "number" }, requires: [["source"]], holds: "nothing" },
  Link: { attributes: { to: "link", icon: "value" }, requires: [["to"]], holds: "elements" },
  Image: { attributes: { src: "value", alt: "value", person: "person" }, requires: [["src", "person"]], holds: "nothing" },
  Button: { attributes: { do: "do", then: "then", icon: "value" }, holds: "elements" },
  TextField: { attributes: { ...CONTROL, placeholder: "value" }, holds: "nothing" },
  Toggle: { attributes: { ...CONTROL, icon: "value" }, holds: "elements" },
  Picker: { attributes: { ...CONTROL, options: "options" }, holds: "elements" },
  Form: { attributes: { do: "do", then: "then" }, requires: [["do"]], holds: "elements" },
  Menu: { attributes: { label: "value", icon: "value", on: "bool" }, requires: [["label"]], holds: "elements" },
  Column: { attributes: {}, holds: "elements" },
  Row: { attributes: {}, holds: "elements" },
  Rows: { attributes: {}, holds: "elements" },
  Bullet: { attributes: { value: "any", color: "value", do: "do", then: "then" }, requires: [["value", "do"]], holds: "nothing" },
  People: { attributes: { value: "people" }, requires: [["value"]], holds: "nothing" },
  Count: { attributes: { of: "rows" }, requires: [["of"]], holds: "nothing" },
  Date: { attributes: { value: "value" }, requires: [["value"]], holds: "nothing" },
  // What a `panel for` and a `footer for` draw, which no file can write.
  "#panel": { attributes: { title: "value", body: "value" }, holds: "elements" },
  "#footer": { attributes: { title: "value", body: "value" }, holds: "elements" },
};

export const CONTROLS: ReadonlySet<string> = new Set(["TextField", "Toggle", "Picker"]);

export const STEPS = ["none", "small", "medium", "large"] as const;
/** The containers whose children `spacing` sets apart. */
export const SPACED: ReadonlySet<string> = new Set(["Column", "Row", "Rows"]);
/** Where a child sits across its container: each word, and the containers it goes in. */
export const PLACEMENTS: Readonly<Record<string, readonly string[]>> = {
  top: ["Row"], bottom: ["Row"], left: ["Column"], right: ["Column"], center: ["Row", "Column"], stretch: ["Row", "Column"],
};
export const WIDTH = /^\d+(\.\d+)?em$/;
