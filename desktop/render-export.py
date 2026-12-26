"""Render a draft using only assets staged by the desktop application."""
from html import escape
import json
from pathlib import Path
import sys
import uuid

from markdown_it import MarkdownIt


def render_image(renderer, tokens, index, options, env):
    token = tokens[index]
    source = token.attrGet("src") or ""
    alt = renderer.renderInlineAsText(token.children or [], options, env)
    candidate = env["directory"] / source
    if Path(source).name != source or not candidate.is_file() or not source.startswith("asset-"):
        return escape(alt)
    marker = "XUNYANIMAGE" + uuid.uuid4().hex
    env["assets"].append({"marker": marker, "name": source, "alt": alt})
    return marker


def main():
    markdown, target = (Path(name).absolute() for name in sys.argv[1:])
    parser = MarkdownIt("commonmark", {"html": False}).enable("table")
    parser.add_render_rule("image", render_image)
    assets = []
    body = parser.render(markdown.read_text(encoding="utf-8"), {"directory": markdown.parent, "assets": assets})
    html = ('<!doctype html><html lang="zh"><head><meta charset="utf-8">'
            '<style>body{font:11pt "Microsoft YaHei",sans-serif}'
            'table{border-collapse:collapse}td,th{border:1px solid #888;padding:4px}'
            'img{max-width:100%;height:auto}pre{white-space:pre-wrap}</style></head><body>'
            + body + '</body></html>')
    target.write_text(html, encoding="utf-8")
    target.with_suffix(".json").write_text(json.dumps(assets, ensure_ascii=True), encoding="utf-8")


if __name__ == "__main__":
    main()
