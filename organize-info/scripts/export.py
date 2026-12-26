"""Render one trusted draft to a new local Word or PDF file on Windows."""

import argparse
from html import escape
import os
from pathlib import Path
import subprocess
import tempfile
import zipfile

from markdown_it import MarkdownIt


def render_html(markdown):
    parser = MarkdownIt("commonmark", {"html": False}).enable("table")
    def render_image_as_text(renderer, tokens, index, options, env):
        return escape(renderer.renderInlineAsText(tokens[index].children or [], options, env))

    parser.add_render_rule("image", render_image_as_text)
    return (
        '<!doctype html><html lang="zh"><head><meta charset="utf-8">'
        '<style>body{font-family:"Microsoft YaHei",sans-serif;font-size:11pt}'
        'table{border-collapse:collapse}td,th{border:1px solid #888;padding:4px}'
        'th{background:#eee}pre{white-space:pre-wrap}</style></head><body>'
        + parser.render(markdown)
        + '</body></html>'
    )


def main():
    arguments = argparse.ArgumentParser(description=__doc__)
    arguments.add_argument("draft", type=Path)
    arguments.add_argument("output", type=Path)
    args = arguments.parse_args()
    output = args.output.absolute()
    format_name = output.suffix.lower()
    if format_name not in {".docx", ".pdf"}:
        arguments.error("output extension must be .docx or .pdf")
    if output.exists():
        arguments.error("output already exists")
    if not output.parent.is_dir():
        arguments.error("output directory does not exist")

    with tempfile.TemporaryDirectory(prefix="organize-info-", dir=output.parent) as temp_dir:
        source = Path(temp_dir, "draft.html")
        source.write_text(render_html(args.draft.read_text(encoding="utf-8-sig")), encoding="utf-8")
        staged_output = Path(temp_dir, "draft" + format_name)
        subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-File",
             str(Path(__file__).with_name("export-word.ps1")), str(source), str(staged_output)],
            check=True, timeout=90,
        )
        if format_name == ".docx":
            with zipfile.ZipFile(staged_output) as document:
                document.getinfo("word/document.xml")
                document.getinfo("[Content_Types].xml")
        else:
            with staged_output.open("rb") as document:
                if document.read(5) != b"%PDF-":
                    raise ValueError("Word returned a file without a PDF header")
        os.link(staged_output, output)


if __name__ == "__main__":
    main()
