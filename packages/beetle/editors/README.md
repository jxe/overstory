# Editor support for .beetle

Syntax highlighting for Beetle files: tables, views, lets and mutations. Zed
reads a tree-sitter grammar and VS Code a TextMate grammar, so there is one of
each.

- `tree-sitter-beetle/`: the grammar (`grammar.js`) and its queries. After
  changing `grammar.js`, run `npx tree-sitter-cli@0.25.10 generate --abi 14`
  here and commit `src/`; Zed builds the parser from it. The grammar is looser
  than the checker in `../src` (it doesn't track indentation, so a body is the
  lines up to the next declaration): it is for highlighting and the outline,
  not checking.
- `zed/`: a Zed extension, for `.beetle` files and ` ```view ` and ` ```beetle ` blocks in
  Markdown. `languages/beetle/*.scm` are copies of
  `tree-sitter-beetle/queries/` (a test checks they match), and
  `extension.toml` names the arbor commit to build the grammar from. To
  install it, run "zed: install dev extension" and pick this folder.
  Notes (`| each g in games`) are injected as a second language, `beetle-notes`, so
  that they can have one hue. Zed extensions can't set colors, so add them to Zed's
  `settings.json`, for each theme you use. These are Story's, for a dark theme:

  ```json
  "theme_overrides": {
    "Ayu Dark": {
      "syntax": {
        "keyword.margin": { "color": "#a76ef7", "font_weight": 700 },
        "type.margin": { "color": "#d4bcf5" },
        "function.margin": { "color": "#d4bcf5" },
        "variable.margin": { "color": "#bcacd2" },
        "property.margin": { "color": "#b798e1" },
        "string.margin": { "color": "#b9adeb" },
        "number.margin": { "color": "#b9adeb" },
        "boolean.margin": { "color": "#b9adeb" },
        "constant.margin": { "color": "#b9adeb" },
        "operator.margin": { "color": "#755c99" },
        "punctuation.margin": { "color": "#755c99" }
      }
    }
  }
  ```
- `vscode/`: a VS Code extension. Besides `.beetle` files it highlights
  ` ```view ` and ` ```beetle ` blocks in Markdown. Copy or link the folder to
  `~/.vscode/extensions/ovst.beetle-0.1.0`, or package it with
  `npx @vscode/vsce package`.
