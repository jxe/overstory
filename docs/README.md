# Overstory documentation

## Reading paths

| Section | What belongs here |
|---|---|
| [Getting started](getting-started/README.md) | Introduction, quickstarts, CLI usage, and development setup |
| [Overstory specification](overstory-spec/) | Normative portable behavior and shared conformance fixtures |
| [Implementing editors](implementing-editors/README.md) | Editor integration, editor sources, interaction design, and held folder changes |
| [Implementing sync services](implementing-sync-services/README.md) | Host and synchronizer contracts, local service APIs, and implementation verification |
| [Architecture](architecture/README.md) | Reference implementation choices, organized by subcomponent |

The specification defines portable requirements, including behavior not yet
implemented. The other four sections describe usage and replaceable implementation
choices. [Status](../status.md) owns what is implemented, installed, deployed,
or manually verified; [plans](../plans/README.md) contain remaining work only.

Deployment and migration procedures live beside the host in
[`packages/overstoryd/deploy/`](../packages/overstoryd/deploy/README.md) and
[`packages/overstoryd/migrations/`](../packages/overstoryd/migrations/README.md).
Repository working rules remain in [DEVELOPMENT.md](../DEVELOPMENT.md).

## Rebuilding the specification

The [Markdown chapters](overstory-spec/) are the specification. A PDF reading copy,
`docs/overstory-spec/book.pdf`, is built from them and not committed.
From the repository root, with Pandoc, Tectonic, Menlo and Noto Emoji installed, run:

```sh
python3 -m venv .local/spec-book
.local/spec-book/bin/pip install pypdf
.local/spec-book/bin/python docs/overstory-spec/build-book.py
```

Add `--watch` to the last command to rebuild on chapter saves, additions,
renames, and deletions. A failed build keeps the previous PDF and the watcher
tries again after the next edit. Numeric filename prefixes set book order.
Use one chapter heading per file and ordinary Markdown links to the file or its
unnumbered heading fragment. Keep older HTML anchors for incoming Markdown links.
The build generates the numbers, verifies the PDF, then replaces the reading copy.
