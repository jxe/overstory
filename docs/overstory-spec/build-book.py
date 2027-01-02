#!/usr/bin/env python3
"""Build and verify the specification before replacing the reading copy."""
import argparse
import json
import os
import re
import subprocess
import tempfile
import time
import traceback
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

from pypdf import PdfReader

ROOT = Path(__file__).resolve().parent
# The LaTeX command for each heading level.
COMMANDS = ["section", "subsection", "subsubsection", "paragraph"]


def nodes(value):
    if isinstance(value, dict):
        yield value
        yield from nodes(value.get("c"))
    elif isinstance(value, list):
        for item in value:
            yield from nodes(item)


def assemble(files):
    targets = {}
    anchors = {}
    headings = set()
    documents = []
    counts = []
    for path in files:
        doc = json.loads(subprocess.check_output([
            "pandoc", "-f", "markdown+gfm_auto_identifiers", "-t", "json", path]))
        documents.append((path, doc))
        chapter = re.sub(r"^\d+(?:\.\d+)*-", "", path.stem)
        seen = set()
        aliases = {}
        for block, following in zip(doc["blocks"], doc["blocks"][1:] + [{"t": None}]):
            if block["t"] != "Header":
                # An <a id="…"> names the heading right after it, or else its own place.
                for node in nodes(block):
                    anchor = node.get("t") == "RawInline" and re.fullmatch(
                        r'<a id="([^"]+)">', node["c"][1])
                    if not anchor:
                        continue
                    if following["t"] == "Header":
                        aliases[anchor[1]] = following
                    else:
                        dest = chapter + "--" + anchor[1]
                        if dest in headings or anchor[1] in seen:
                            raise ValueError(f"duplicate target {dest}")
                        seen.add(anchor[1])
                        headings.add(dest)
                        anchors[path.name, anchor[1]] = (dest, ".".join(map(str, counts)))
                        node.update(t="Span", c=[[dest, [], []], []])
                continue
            depth, attr, content = block["c"]
            fragment = attr[0]
            # Reject Pandoc's order-dependent suffix for a repeated heading.
            if re.search(r"-\d+$", fragment) and fragment.rsplit("-", 1)[0] in seen:
                raise ValueError(f"{path.name}: ambiguous heading {fragment}")
            if (depth == 1 and seen) or depth > min(len(COMMANDS), len(counts) + 1):
                raise ValueError(f"{path.name}: unexpected heading level {depth}")
            if not seen and depth != 1:
                raise ValueError(f"{path.name}: missing chapter heading")
            del counts[depth:]
            if len(counts) < depth:
                counts.append(0)
            counts[-1] += 1
            number = ".".join(map(str, counts))
            dest = chapter if depth == 1 else chapter + "--" + fragment
            if dest in headings or fragment in seen:
                raise ValueError(f"duplicate target {dest}")
            seen.add(fragment)
            headings.add(dest)
            attr[0] = dest
            targets[path.name, fragment] = (dest, number)
            if depth == 1:
                targets[path.name, ""] = (dest, number)
        if not seen:
            raise ValueError(f"{path}: missing chapter")
        for name, heading in aliases.items():
            dest = heading["c"][1][0]
            anchors[path.name, name] = next(t for t in targets.values() if t[0] == dest)
    refs = Counter()
    blocks = []
    for path, doc in documents:
        for node in nodes(doc["blocks"]):
            if node.get("t") != "Link":
                continue
            _, label, target = node["c"]
            url = urlsplit(target[0])
            if url.scheme or url.netloc:
                continue
            file = (path.parent / url.path).resolve() if url.path else path
            if file in files:
                key = (file.name, url.fragment)
                if key not in targets and key not in anchors:
                    raise ValueError(f"{path.name}: missing target {target[0]}")
                dest, number = targets.get(key) or anchors[key]
                target[0] = "#" + dest
                label.extend([{"t": "Space"}, {"t": "Str", "c": "§" + number}])
                refs[dest] += 1
            else:
                if not file.exists():
                    raise ValueError(f"{path.name}: missing file {target[0]}")
                relative = file.relative_to(ROOT.parent.parent)
                target[0] = "https://github.com/jxe/arbor/blob/main/" + str(relative)
                if url.fragment:
                    target[0] += "#" + url.fragment
        blocks.append({"t": "RawBlock", "c": ["latex", r"\clearpage"]})
        for block in doc["blocks"]:
            if block["t"] == "Header":
                depth, attr, _ = block["c"]
                command = COMMANDS[depth - 1]
                blocks.append({"t": "RawBlock", "c": ["latex",
                    rf"\renewcommand{{\theH{command}}}{{{attr[0]}}}"]})
            blocks.append(block)
    doc = documents[0][1]
    doc["blocks"] = blocks
    return doc, list(dict.fromkeys(targets.values())), refs


def verify(pdf, sections, refs):
    reader = PdfReader(pdf)
    names = reader.named_destinations
    def flatten(items):
        for item in items:
            if isinstance(item, list):
                yield from flatten(item)
            else:
                yield item
    outline = list(flatten(reader.outline))
    if len(outline) != len(sections):
        raise ValueError(f"expected {len(sections)} bookmarks, found {len(outline)}")
    links = Counter()
    contents = []
    first_chapter = reader.get_destination_page_number(outline[0])
    for page_index, page in enumerate(reader.pages):
        for annot in page.get("/Annots", []):
            annotation = annot.get_object()
            action = annotation.get("/A", {})
            target = annotation.get("/Dest", action.get("/D"))
            if target is not None:
                if target not in names:
                    raise ValueError(f"unresolved PDF link {target}")
                if page_index < first_chapter:
                    contents.append(target)
                else:
                    links[target] += 1
    expected_contents = []
    for (dest, number), bookmark in zip(sections, outline):
        pdf_id = COMMANDS[number.count(".")] + "." + dest
        expected_contents.append(pdf_id)
        location = names[pdf_id]
        if (bookmark.title.split()[0] != number or
                bookmark.dest_array != location.dest_array or links[pdf_id] < refs[dest]):
            raise ValueError(f"PDF heading, bookmark or link mismatch: {dest} {number}, "
                             f"{bookmark.title!r}, links {links[pdf_id]}/{refs[dest]}")
    if list(dict.fromkeys(contents)) != expected_contents:
        raise ValueError("PDF contents links differ from the ordered headings")
    print(f"Verified {len(reader.pages)} pages, {len(sections)} numbered bookmarks "
          f"and destinations, {sum(links.values()) + len(contents)} internal link annotations.")


def build(files, output):
    doc, sections, refs = assemble(files)
    with tempfile.TemporaryDirectory(dir=output.parent) as directory:
        tmp = Path(directory)
        header = tmp / "header.tex"
        header.write_text(r"""\AtBeginDocument{\raggedright}
\usepackage{newunicodechar}
\newfontfamily\bookemoji{Noto Emoji}
\newunicodechar{👍}{{\bookemoji 👍}}
\usepackage{fvextra}
\fvset{breaklines=true,breakanywhere=true,fontsize=\small}
\DefineVerbatimEnvironment{verbatim}{Verbatim}{}
""")
        pdf = tmp / "book.pdf"
        subprocess.run(["pandoc", "-f", "json", "--pdf-engine=tectonic", "--toc",
                        "-V", "hyperrefoptions=bookmarksnumbered=true", "--number-sections", f"--toc-depth={len(COMMANDS)}", "-M", "title=Overstory specification",
                        "-V", "monofont=Menlo", "--syntax-highlighting=none", "-V", "geometry:margin=0.8in", "-V", "colorlinks=true",
                        "--include-in-header", header, "-o", pdf],
                       input=json.dumps(doc).encode(), check=True)
        verify(pdf, sections, refs)
        os.replace(pdf, output)


def chapter_files():
    return sorted(ROOT.glob("[0-9]*.md"), key=lambda p: tuple(
        map(int, p.name.split("-")[0].split("."))))


def watch(output):
    attempted = pending = None
    while True:
        try:
            files = chapter_files()
            # Include the inode for editors that save by replacing a chapter.
            current = []
            for path in files:
                stat = path.stat()
                current.append((path, stat.st_ino, stat.st_size, stat.st_mtime_ns))
            # Wait for two matching observations to coalesce a burst of saves.
            if current == pending and current != attempted:
                attempted = current
                build(files, output)
            pending = current
        except Exception:
            traceback.print_exc()
        time.sleep(1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--watch", action="store_true", help="rebuild after chapter edits")
    output = ROOT / "book.pdf"
    if parser.parse_args().watch:
        watch(output)
    else:
        build(chapter_files(), output)
