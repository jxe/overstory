import { describe, expect, test } from "bun:test";
import { renderPublicMarkdownPage, renderReservedPage, RESERVED_PAGE_SCRIPT } from "../../../packages/overstoryd/src/public-page.ts";

const page = (sourceDirectory: string, source: string) => renderPublicMarkdownPage({
  source,
  fallbackTitle: "Page",
  origin: "https://garden.example.org",
  treeCanonicalPath: "/~joe/todos",
  sourceDirectory,
});

describe("public Markdown pages", () => {
  test("a view's Menu opens without a script", () => {
    const html = renderPublicMarkdownPage({
      source: "```view\n```\n", fallbackTitle: "Page", origin: "https://garden.example.org", treeCanonicalPath: "/", sourceDirectory: "/",
      views: [[{ type: "Menu", props: { label: "Add <to> list" }, children: [{ type: "Toggle", props: { value: true }, children: ["Best"] }] }]],
    });
    expect(html).toContain('<summary class="v-Button">Add &lt;to&gt; list</summary>');
    expect(html).toContain('checked>Best</label></div></details>');
  });

  test("an icon is drawn before the words, and one without a drawing leaves them alone", () => {
    const draw = (icon: string) => renderPublicMarkdownPage({
      source: "```view\n```\n", fallbackTitle: "Page", origin: "https://garden.example.org", treeCanonicalPath: "/", sourceDirectory: "/",
      views: [[{ type: "Button", props: { icon }, children: ["Delete"] }]],
    });
    expect(draw("trash")).toMatch(/<svg class="v-icon"[^>]*aria-hidden="true"><path d="[^"]+"\/><\/svg>Delete<\/button>/);
    expect(draw("trash.fill")).toContain('class="v-icon" ');
    const like = (value: boolean) => renderPublicMarkdownPage({
      source: "```view\n```\n", fallbackTitle: "Page", origin: "https://garden.example.org", treeCanonicalPath: "/", sourceDirectory: "/",
      views: [[{ type: "Toggle", props: { icon: "hand.thumbsup", value }, children: ["3"] }]],
    });
    expect(like(true)).toMatch(/<button class="v v-Toggle"[^>]* aria-pressed="true"><svg .*<\/svg><span class="v-count">3<\/span><\/button>/);
    expect(like(false)).toContain('aria-pressed="false"');
    const drawing = (html: string) => html.match(/<path d="([^"]+)"\/><\/svg><span class="v-count">3/)![1];
    expect(drawing(like(true))).not.toBe(drawing(like(false)));
    for (const unknown of ["no.such.icon", "constructor", "<b>"]) expect(draw(unknown)).toContain("disabled>Delete</button>");
  });

  test("a view that is the whole page draws its first heading outside a card as the page's title", () => {
    const heading = (text: string) => ({ type: "Text", props: { style: "heading" }, children: [text] });
    const view = { type: "Column", props: {}, children: [
      { type: "Column", props: { style: "card" }, children: [heading("Card")] },
      { type: "Row", props: {}, children: [{ type: "Text", props: {}, children: ["x"] }, heading("Alice")] }, heading("Games"),
    ] };
    const draw = (titled: boolean) => renderPublicMarkdownPage({
      source: "```view\n```\n", fallbackTitle: "Page", titled, origin: "https://garden.example.org", treeCanonicalPath: "/", sourceDirectory: "/", views: [[view as never]],
    });
    expect(draw(false)).toContain('<h1 class="v v-Text v-heading v-title">Alice</h1>');
    for (const other of ["Card", "Games"]) expect(draw(false)).toContain(`<h3 class="v v-Text v-heading">${other}</h3>`);
    expect(draw(true)).toContain('<h3 class="v v-Text v-heading">Alice</h3>');
  });

  test("a view's several elements are in one column, and a Card has its own width and place unless it says otherwise", () => {
    const text = (words: string, style?: string) => ({ type: "Text", props: style ? { style } : {}, children: [words] });
    const draw = (tree: object[]) => renderPublicMarkdownPage({
      source: "```view\n```\n", fallbackTitle: "Page", origin: "https://garden.example.org", treeCanonicalPath: "/", sourceDirectory: "/", titled: false, views: [tree as never],
    });
    const html = draw([
      { type: "Row", props: {}, children: [
        { type: "Card", props: {}, children: [text("Card", "heading")] }, { type: "Card", props: { stretch: true, maxWidth: "30em" }, children: [text("Wide")] },
      ] },
      { type: "Section", props: {}, children: [text("Shared", "heading"), { type: "List", props: {}, children: [{ type: "Row", props: {}, children: [text("Line")] }] }] },
    ]);
    expect(html).toContain('<div class="view-block"><div class="v v-Section"><div class="v v-Row">');
    expect(html).toContain('<div class="v v-Card v-card" style="min-width:min(20 * var(--view-em), 100%);max-width:min(20 * var(--view-em), 100%);align-self:flex-start"><h3');
    expect(html).toContain('<div class="v v-Card v-card" style="max-width:min(30 * var(--view-em), 100%);align-self:stretch"><p');
    expect(html).toContain('<div class="v v-Section v-headed"><h1 class="v v-Text v-heading v-title">Shared</h1><div class="v v-List"><div class="v v-Row"><p');
  });

  test("a row's page is its title and text, with its panel between them and its footer below", () => {
    const part = (type: string, text: string) => ({ type, props: {}, children: [{ type: "Text", props: { style: "heading" }, children: [text] }] });
    const html = renderPublicMarkdownPage({
      source: "```view\n```\n", fallbackTitle: "Go", titled: false, origin: "https://garden.example.org", treeCanonicalPath: "/", sourceDirectory: "/",
      views: [[{ type: "#page", props: { title: "Go <1>", body: "## Rules\n\nTake *turns*.\n" }, children: [part("#panel", "Above"), part("#footer", "Below")] } as never]],
    });
    const at = ['<h1 class="v v-heading v-title">Go &lt;1&gt;</h1>', ">Above</h3>", "Rules</h2>", "<em>turns</em>", ">Below</h3>"].map((text) => html.indexOf(text));
    expect(at.every((i, n) => i > (at[n - 1] ?? 0))).toBe(true);
  });

  test("a menu with an icon has no border, and a picker with no words reads as its value", () => {
    const draw = (node: object) => renderPublicMarkdownPage({
      source: "```view\n```\n", fallbackTitle: "Page", origin: "https://garden.example.org", treeCanonicalPath: "/", sourceDirectory: "/",
      views: [[node as never]],
    });
    expect(draw({ type: "Menu", props: { label: "Add", icon: "trash" }, children: [] })).toContain('<summary class="v-quiet"><svg');
    expect(draw({ type: "Menu", props: { label: "Add" }, children: [] })).toContain('<summary class="v-Button">Add');
    expect(draw({ type: "Menu", props: { label: "2", icon: "bookmark", on: true }, children: [] })).toContain('<summary class="v-quiet v-on"><svg');
    expect(draw({ type: "Toggle", props: { icon: "bookmark", value: false }, children: ["0"] })).toContain('<span class="v-count" style="visibility:hidden">0</span>');
    const green = { enum: "Status", name: "Polished", color: "#27815a" };
    const picker = (value: object, children: string[] = []) => draw({ type: "Picker", props: { value, options: [value] }, children });
    expect(picker(green)).toContain('<span class="v v-Picker"><span class="v-dot" style="background:#27815a"></span>Polished</span>');
    expect(picker({ enum: "Visibility", name: "Public" })).toContain('<span class="v v-Picker">Public</span>');
    expect(picker(green, ["Status"])).toContain("<select disabled>");
    expect(draw({ type: "Bullet", props: { value: { enum: "Visibility", name: "Public" } }, children: [] })).toContain('<span class="v-dot"></span>Public</span>');
  });

  test("resolve relative links from the directory holding the source file", () => {
    // `Picture-of-Life.md` sits beside `Picture-of-Life/`; `Amends/_index.md` sits inside `Amends/`.
    expect(page("/", "[C](Calendar.md#overstory-key=id:h31mlm)\n[F](Picture-of-Life/Foo.md)\n"))
      .toContain('href="/~joe/todos/Calendar;overstory-key=id:h31mlm"');
    expect(page("/", "[F](Picture-of-Life/Foo.md)\n")).toContain('href="/~joe/todos/Picture-of-Life/Foo"');
    expect(page("/Amends", "[C](../Calendar.md)\n[N](note.md)\n")).toContain('href="/~joe/todos/Calendar"');
    expect(page("/Amends", "[N](note.md)\n")).toContain('href="/~joe/todos/Amends/note"');
  });

  test("a bare fragment stays a fragment", () => {
    expect(page("/", "[C](Calendar.md#h31mlm)\n")).toContain('href="/~joe/todos/Calendar#h31mlm"');
  });
});

describe("a public page's link preview and Open in Story bar", () => {
  const render = (source: string, publicPath: string | undefined = "/~joe/todos/Plan", storyDownloads = {}) => renderPublicMarkdownPage({
    source, fallbackTitle: "Plan", origin: "https://garden.example.org", treeCanonicalPath: "/~joe/todos", sourceDirectory: "/", publicPath, storyDownloads,
  });
  const source = "---\nid: pg_1\n---\n\n# Launch *plan*\n\n> [!agent] A private prompt\n\nThe **first** <paragraph> & more.\n\nThe second.\n";

  test("names the page, its opening text and its keyed address", () => {
    const html = render(source);
    expect(html).toContain('<meta property="og:title" content="Launch plan">');
    expect(html).toContain('<meta property="og:description" content="The first &lt;paragraph&gt; &amp; more.">');
    expect(html).toContain('<meta property="og:url" content="https://garden.example.org/~joe/todos/Plan;overstory-key=id:pg_1">');
    expect(html).not.toContain('content="[!agent]');
  });

  test("shows the page's first picture, or the Story card when it has none", () => {
    expect(render(source)).toContain('<meta property="og:image" content="https://garden.example.org/.overstory/assets/story-card.png">');
    expect(render("![Shot](Assets/shot.png)\n")).toContain('<meta property="og:image" content="https://garden.example.org/~joe/todos/Assets/shot.png">');
    expect(render("Before ![Shot](shot.jpg) after\n")).toContain('content="https://garden.example.org/~joe/todos/shot.jpg"');
    expect(render("![Vector](shot.svg)\n")).toContain("story-card.png");
  });

  test("opens in Story at the keyed address, and offers Story when downloads are configured", () => {
    expect(render(source)).toContain('<a class="open-in-story" href="overstory://garden.example.org/~joe/todos/Plan;overstory-key=id:pg_1">Open in Story</a>');
    expect(render(source)).not.toContain("Get Story");
    const offered = render(source, "/~joe/todos/Plan", { mac: "https://example.org/mac", iphone: "https://example.org/iphone" });
    expect(offered).toContain('href="https://example.org/mac">Get Story</a>');
    expect(offered).toContain('href="https://example.org/iphone">Get Story</a>');
  });

  test("a tree's home page uses its plain address", () => {
    expect(render(source, "/~joe/todos")).toContain('href="overstory://garden.example.org/~joe/todos">Open in Story</a>');
  });

  test("a page rendered without its public path has neither", () => {
    const html = page("/", "Text.\n");
    expect(html).not.toContain("og:title");
    expect(html).not.toContain("Open in Story");
  });
});

describe("public blocks drawn as Story draws them", () => {
  const body = (source: string) => page("/", source);

  test("an agent task is a callout without its marker, and a finished one is struck through", () => {
    const open = body("> [!agent] Do the thing\n");
    expect(open).toContain('<div class="callout-panel">');
    expect(open).toContain('<span class="row-text">Do the thing</span>');
    expect(open).not.toContain("[!agent]");
    const done = body("> [!agent-done] Did it\n");
    expect(done).toContain('<div class="callout-panel done">');
    expect(done).toContain('<span class="row-text finished">Did it</span>');
    expect(body("> Plain\n")).toContain('<div class="quote"><blockquote>Plain</blockquote></div>');
  });

  test("lists use Story's marker column, with explicit numbers and struck-through finished to-dos", () => {
    expect(body("- One\n")).toContain('<span class="marker bullet"></span><span class="row-text">One</span>');
    expect(body("1. A\n2. B\n")).toContain('<span class="marker number">2.</span>');
    expect(body("- [x] Done\n")).toContain('<span class="row-text finished">Done</span>');
  });

  test("only the first H1 is the page title, carrying its emoji as the icon", () => {
    const html = body("# 📠 Console\n\n# Later\n");
    expect(html).toContain('<span class="page-icon">📠</span><span class="page-title-text">Console</span>');
    expect(html).toContain("<h1>Later</h1>");
  });

  test("a link row carries its emoji as the icon", () => {
    expect(body("[📁 Reference](Reference.md)\n")).toContain('<span class="child-page-emoji">📁</span>');
  });

  test("a code block's language sits above the code, and an image shows no caption", () => {
    expect(body("```swift\nlet a = 1\n```\n")).toContain('<div class="code-panel"><small>swift</small><pre>');
    const image = body("![Alt](a.png)\n");
    expect(image).toContain('alt="Alt"');
    expect(image).not.toContain("figcaption");
  });
});

describe("presented headings on a public page", () => {
  const children = [{ name: "note", href: "/~joe/todos/dir/note", kind: "document" as const }];
  const render = (source: string, fallbackTitle = "field-notes") => renderPublicMarkdownPage({
    source, fallbackTitle, origin: "https://garden.example.org", treeCanonicalPath: "/~joe/todos", sourceDirectory: "/dir", children,
  });

  test("a body without a leading H1 opens with the name, hyphens shown as spaces", () => {
    expect(render("Text.\n")).toContain('<span class="page-title-text">field notes</span>');
    expect(render("# Authored\n")).not.toContain("field notes</span>");
  });

  test("unlinked children close the page under Subpages", () => {
    const html = render("# Dir\n\n## Last\n\nBody.\n");
    expect(html).toContain('<h1>Subpages</h1><div class="child-list">');
    expect(html.indexOf("Body.")).toBeLessThan(html.indexOf("<h1>Subpages</h1>"));
  });

  test("a child a page links by name isn't listed again under its stable address", () => {
    const html = renderPublicMarkdownPage({
      source: "# Dir\n\n[Note](note.md)\n", fallbackTitle: "dir", origin: "https://garden.example.org", treeCanonicalPath: "/", nodePrefix: "/@@tr_x", sourceDirectory: "/dir",
      children: [{ name: "note", href: "/@@tr_x/@n1", linked: "/@@tr_x/dir/note", kind: "document" }, { name: "other-note", href: "/@@tr_x/@n2", linked: "/@@tr_x/dir/other-note", kind: "document" }],
    });
    expect(html).not.toContain("/@n1");
    expect(html).toContain("<strong>other note</strong>");
  });

  test("linked children present no heading", () => {
    expect(render("# Dir\n\n[Note](note.md)\n")).not.toContain("<h1>Subpages</h1>");
  });
});

describe("the reserved-address page", () => {
  test("says the address is reserved and unclaimed, and that an invitation opens in Story", () => {
    const page = renderReservedPage("alice", "https://garden.example.org");
    expect(page).toContain('<h1 id="title"><span id="address">~alice</span></h1>');
    expect(page).toContain('<img class="app-icon" src="/.overstory/assets/story-icon.png"');
    expect(page).toContain("This address on garden.example.org is reserved and has not been claimed yet.");
    expect(page).toContain("open the invitation in Story");
    // Nothing about what holds the reservation.
    expect(page).not.toMatch(/profile|identity|digest/i);
  });

  test("keeps the invitation block hidden until its one constant script reveals it", () => {
    const page = renderReservedPage("alice", "https://garden.example.org");
    expect(page).toContain('<div id="invitation" hidden>');
    expect(page).toContain('<a class="button" id="open-in-story" href="#">Open in Story</a>');
    expect(page.match(/<script>/g)).toHaveLength(1);
    expect(page).toContain(`<script>${RESERVED_PAGE_SCRIPT}</script>`);
    // The script is the same text for every handle and configuration.
    expect(renderReservedPage("bob", "https://other.example", { mac: "https://example.org/mac" })).toContain(`<script>${RESERVED_PAGE_SCRIPT}</script>`);
    expect(RESERVED_PAGE_SCRIPT).toContain('location.hash.startsWith("#overstory-invite=")');
    expect(RESERVED_PAGE_SCRIPT).toContain('"overstory:" + location.href.slice(location.protocol.length)');
    expect(RESERVED_PAGE_SCRIPT).not.toMatch(/fetch|XMLHttpRequest|sendBeacon|src\s*=/);
  });

  test("offers each download link only when its URL is configured", () => {
    const none = renderReservedPage("alice", "https://garden.example.org");
    expect(none).not.toContain("Get Story for");
    const mac = renderReservedPage("alice", "https://garden.example.org", { mac: "https://example.org/story?a=1&b=2" });
    expect(mac).toContain('<a class="button" href="https://example.org/story?a=1&amp;b=2">Get Story for Mac</a>');
    expect(mac).not.toContain("Get Story for iPhone");
    const both = renderReservedPage("alice", "https://garden.example.org", { mac: "https://example.org/mac", iphone: "https://example.org/iphone" });
    expect(both).toContain('<a class="button" href="https://example.org/mac">Get Story for Mac</a>');
    expect(both).toContain('<a class="button secondary" href="https://example.org/iphone">Get Story for iPhone</a>');
    // Both sit inside the hidden block.
    expect(both.indexOf("Get Story for Mac")).toBeGreaterThan(both.indexOf('<div id="invitation" hidden>'));
    expect(both.indexOf("Get Story for iPhone")).toBeLessThan(both.indexOf("</main>"));
  });

  test("carries a link preview built from the address alone, since crawlers never see the invitation fragment", () => {
    const page = renderReservedPage("alice", "https://garden.example.org");
    expect(page).toContain('<meta property="og:title" content="~alice on garden.example.org">');
    expect(page).toContain('<meta property="og:url" content="https://garden.example.org/~alice">');
    expect(page).toContain('<meta property="og:image" content="https://garden.example.org/.overstory/assets/story-card.png">');
    expect(page).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(page.slice(0, page.indexOf("</head>"))).not.toMatch(/invit|profile|identity|digest/i);
  });
});
