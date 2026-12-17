//! 导出 HTML 底层模块：`export_html` 是 Rust 简化导出（样式内联、图片相对路径、公式源码文本），
//! 现作为 `export_html_file` 未收到前端渲染 HTML 时的回退；常规导出由前端渲染台生成自包含 HTML。

use crate::doc::blocks::BlockIndex;
use crate::doc::defs::DocDefs;
use crate::doc::edit::Editor;
use crate::doc::render::render_block;

/// 导出用的内联 CSS（打印友好）。
const CSS: &str = "\
body {
  max-width: 46rem;
  margin: 0 auto;
  padding: 2rem 1.25rem;
  font: 16px/1.75 -apple-system, \"Segoe UI\", \"Microsoft YaHei\", sans-serif;
  color: #1f2328;
  background: #fff;
}
h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.6em 0 .6em; font-weight: 600; }
h1 { font-size: 1.9em; }
h2 { font-size: 1.5em; }
h3 { font-size: 1.25em; }
h4, h5, h6 { font-size: 1.05em; }
p { margin: .8em 0; }
a { color: #0969da; }
img { max-width: 100%; height: auto; }
pre {
  background: #f6f8fa;
  border-radius: 6px;
  padding: .8em 1em;
  overflow: auto;
}
code { font-family: ui-monospace, Consolas, \"Courier New\", monospace; font-size: .9em; }
pre code { background: none; padding: 0; font-size: 1em; }
blockquote {
  margin: 1em 0;
  padding: .2em 1em;
  border-left: 4px solid #d0d7de;
  color: #59636e;
}
ul, ol { padding-left: 1.6em; }
li { margin: .25em 0; }
table { border-collapse: collapse; margin: 1em 0; }
th, td { border: 1px solid #d0d7de; padding: .45em .7em; }
th { background: #f6f8fa; }
hr { border: none; border-top: 1px solid #d0d7de; }
.md-refdef { font-family: ui-monospace, Consolas, monospace; font-size: .9em; color: #59636e; }
.markdown-alert {
  margin: 1em 0;
  padding: .6em 1em;
  border-left: 4px solid #d0d7de;
  border-radius: 6px;
  background: #f6f8fa;
}
.markdown-alert-title { margin: 0 0 .4em; font-weight: 600; }
.markdown-alert p:last-child { margin-bottom: 0; }
.markdown-alert-note { border-left-color: #0969da; }
.markdown-alert-tip { border-left-color: #1a7f37; }
.markdown-alert-important { border-left-color: #8250df; }
.markdown-alert-warning { border-left-color: #9a6700; }
.markdown-alert-caution { border-left-color: #cf222e; }
.hl-keyword { color: #2a7a55; }
.hl-string { color: #5f7a45; }
.hl-comment { color: #9aa0a6; font-style: italic; }
.hl-number, .hl-constant { color: #3a7c8c; }
.hl-function { color: #1f6f5c; }
.hl-type, .hl-tag { color: #2a7a55; }
.hl-variable { color: #3d4144; }
.hl-macro, .hl-preproc { color: #8a6a3a; }
.hl-attr { color: #3a7c8c; }
.hl-namespace, .hl-operator { color: #5b6065; }
.hl-punct { color: #8b9094; }
.hl-invalid { color: #b4453a; }
@media print {
  body { max-width: none; padding: 0; color: #000; background: #fff; }
  pre, blockquote, table, tr, h1, h2, h3, h4, h5, h6 { break-inside: avoid; page-break-inside: avoid; }
  pre { background: none; border: 1px solid #ccc; }
  a { color: inherit; text-decoration: underline; }
}
";

/// Rust 简化回退导出（前端渲染 HTML 缺失时）：样式内联、图片相对路径、公式源码文本。
pub fn export_html(editor: &Editor, title: &str) -> String {
    // 用整篇的块索引 + 文档级定义渲染 → 跨块的结构（引用式链接、脚注）才对得上。
    let index = BlockIndex::build(&editor.doc);
    let defs = DocDefs::scan(editor.doc.text());
    let mut body = String::new();
    for b in &index.blocks {
        // Enter 占位的单独 U+200B 不写进导出件，和保存时的刮除同一条规则。
        let src = b.source(&editor.doc);
        if matches!(src, "\u{200b}" | "\u{200b}\n" | "\u{200b}\r\n") {
            body.push_str("<p></p>");
            continue;
        }
        let rendered = strip_internal_attrs(&render_block(&editor.doc, b, &defs));
        body.push_str(&sanitize_html(&rendered));
    }

    let mut html = String::with_capacity(body.len() + CSS.len() + 256);
    html.push_str("<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n");
    html.push_str(&format!("<title>{}</title>\n", escape_html(title)));
    html.push_str("<style>\n");
    html.push_str(CSS);
    html.push_str("</style>\n</head>\n<body>\n");
    html.push_str(&body);
    html.push_str("\n</body>\n</html>");
    html
}

/// HTML 转义（`&` `<` `>` `"`）。
fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
    out
}

const ALLOW_TAGS: &[&str] = &[
    "a", "blockquote", "br", "code", "del", "div", "em", "h1", "h2", "h3", "h4", "h5", "h6", "hr",
    "img", "input", "kbd", "li", "mark", "ol", "p", "pre", "s", "section", "span", "strong", "sub",
    "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul",
];

/// 这些标签连同里面的内容一起丢掉（脚本、嵌入、矢量图）。
const DROP_CONTENT: &[&str] = &[
    "script", "style", "iframe", "object", "embed", "svg", "math", "template", "noscript", "link",
    "meta",
];

/// 按允许列表留下排版标签。去掉 `script`、事件属性和 `javascript:` 链接。
fn sanitize_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let mut dropping: Vec<String> = Vec::new();
    while !rest.is_empty() {
        if !rest.starts_with('<') {
            if dropping.is_empty() {
                if let Some(i) = rest.find('<') {
                    out.push_str(&rest[..i]);
                    rest = &rest[i..];
                } else {
                    out.push_str(rest);
                    break;
                }
            } else if let Some(i) = rest.find('<') {
                rest = &rest[i..];
            } else {
                break;
            }
            continue;
        }
        if rest.starts_with("<!--") {
            match rest.find("-->") {
                Some(end) => rest = &rest[end + 3..],
                None => break,
            }
            continue;
        }
        let Some(end_rel) = tag_end(rest) else {
            break;
        };
        let raw = rest[1..end_rel].to_string();
        rest = &rest[end_rel + 1..];
        let self_close = raw.trim_end().ends_with('/');
        let body = raw.trim().trim_end_matches('/').trim();
        let closing = body.starts_with('/');
        let name_src = if closing { body[1..].trim() } else { body };
        let name = tag_name(name_src);
        if closing {
            if dropping.last().is_some_and(|t| t == &name) {
                dropping.pop();
            } else if dropping.is_empty() && allowed(&name) {
                out.push_str("</");
                out.push_str(&name);
                out.push('>');
            }
            continue;
        }
        if !dropping.is_empty() {
            if drop_content(&name) && !self_close {
                dropping.push(name);
            }
            continue;
        }
        if drop_content(&name) {
            if !self_close {
                dropping.push(name);
            }
            continue;
        }
        if !allowed(&name) {
            continue;
        }
        if name == "input" && attr_value(name_src, "type").as_deref() != Some("checkbox") {
            continue;
        }
        out.push('<');
        out.push_str(&name);
        write_attrs(&mut out, &name, name_src);
        out.push('>');
    }
    out
}

fn allowed(name: &str) -> bool {
    ALLOW_TAGS.contains(&name)
}

fn drop_content(name: &str) -> bool {
    DROP_CONTENT.contains(&name)
}

fn tag_name(raw: &str) -> String {
    raw.split_whitespace()
        .next()
        .unwrap_or("")
        .trim_end_matches(['/', '>'])
        .to_ascii_lowercase()
}

/// `raw` 从 `<` 的下一个字符开始，返回标签在 `raw` 所属字符串里的 `>` 下标（相对含 `<` 的原串，所以是 raw 内下标 + 1 的那个 `>`）。
fn tag_end(src: &str) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut i = 1;
    let mut quote = 0u8;
    while i < bytes.len() {
        let c = bytes[i];
        if quote != 0 {
            if c == quote {
                quote = 0;
            }
        } else if c == b'"' || c == b'\'' {
            quote = c;
        } else if c == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn write_attrs(out: &mut String, tag: &str, raw: &str) {
    let Some(after) = raw.find(char::is_whitespace) else {
        return;
    };
    let mut rest = raw[after..].trim_start();
    while !rest.is_empty() {
        let name_end = rest
            .find(|c: char| c == '=' || c.is_whitespace() || c == '/')
            .unwrap_or(rest.len());
        if name_end == 0 {
            break;
        }
        let name = rest[..name_end].to_ascii_lowercase();
        rest = rest[name_end..].trim_start();
        let value = if rest.starts_with('=') {
            rest = rest[1..].trim_start();
            if rest.starts_with('"') || rest.starts_with('\'') {
                let q = rest.as_bytes()[0];
                rest = &rest[1..];
                match rest.find(q as char) {
                    Some(i) => {
                        let v = rest[..i].to_string();
                        rest = rest[i + 1..].trim_start();
                        v
                    }
                    None => {
                        let v = rest.to_string();
                        rest = "";
                        v
                    }
                }
            } else {
                let i = rest.find(char::is_whitespace).unwrap_or(rest.len());
                let v = rest[..i].to_string();
                rest = rest[i..].trim_start();
                v
            }
        } else {
            String::new()
        };
        if !attr_ok(tag, &name, &value) {
            continue;
        }
        out.push(' ');
        out.push_str(&name);
        if !value.is_empty() || rest_needs_value(&name) {
            out.push_str("=\"");
            out.push_str(&escape_html(&value));
            out.push('"');
        }
    }
}

fn rest_needs_value(name: &str) -> bool {
    !matches!(name, "checked" | "disabled")
}

fn attr_ok(tag: &str, name: &str, value: &str) -> bool {
    if name.starts_with("on") || name == "srcset" || name == "srcdoc" {
        return false;
    }
    if name == "style" {
        let lower = value.to_ascii_lowercase();
        return !lower.contains("javascript:")
            && !lower.contains("expression(")
            && !lower.contains("url(");
    }
    let plain = matches!(name, "class" | "id" | "title" | "alt" | "colspan" | "rowspan" | "align" | "start" | "width" | "height" | "span" | "scope" | "checked" | "disabled");
    if plain {
        return true;
    }
    if tag == "a" && name == "href" {
        return safe_url(value);
    }
    if tag == "img" && name == "src" {
        return safe_url(value);
    }
    if tag == "input" && name == "type" {
        return value.eq_ignore_ascii_case("checkbox");
    }
    false
}

fn safe_url(value: &str) -> bool {
    let t = value.trim();
    let lower = t.to_ascii_lowercase();
    if lower.starts_with("javascript:")
        || lower.starts_with("vbscript:")
        || lower.starts_with("data:")
        || lower.starts_with("//")
    {
        return false;
    }
    if let Some(scheme) = lower.split(':').next() {
        if lower.contains(':') && !matches!(scheme, "https" | "http" | "mailto") {
            return false;
        }
    }
    true
}

fn attr_value(raw: &str, want: &str) -> Option<String> {
    let Some(after) = raw.find(char::is_whitespace) else {
        return None;
    };
    let mut rest = raw[after..].trim_start();
    while !rest.is_empty() {
        let name_end = rest
            .find(|c: char| c == '=' || c.is_whitespace())
            .unwrap_or(rest.len());
        if name_end == 0 {
            break;
        }
        let name = rest[..name_end].to_ascii_lowercase();
        rest = rest[name_end..].trim_start();
        let value = if rest.starts_with('=') {
            rest = rest[1..].trim_start();
            if rest.starts_with('"') || rest.starts_with('\'') {
                let q = rest.as_bytes()[0] as char;
                rest = &rest[1..];
                match rest.find(q) {
                    Some(i) => {
                        let v = rest[..i].to_string();
                        rest = rest[i + 1..].trim_start();
                        v
                    }
                    None => {
                        let v = rest.to_string();
                        rest = "";
                        v
                    }
                }
            } else {
                let i = rest.find(char::is_whitespace).unwrap_or(rest.len());
                let v = rest[..i].to_string();
                rest = rest[i..].trim_start();
                v
            }
        } else {
            String::new()
        };
        if name == want {
            return Some(value);
        }
    }
    None
}

/// 去掉渲染结果里的内部属性（`data-src` / `data-sourcepos`）——导出件用不着它们。
fn strip_internal_attrs(html: &str) -> String {
    const ATTRS: [&str; 2] = [" data-src=\"", " data-sourcepos=\""];
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    loop {
        let mut hit: Option<(usize, &str)> = None;
        for a in ATTRS {
            if let Some(p) = rest.find(a) {
                if hit.map_or(true, |(bp, _)| p < bp) {
                    hit = Some((p, a));
                }
            }
        }
        let Some((p, attr)) = hit else {
            out.push_str(rest);
            return out;
        };
        out.push_str(&rest[..p]);
        let after = &rest[p + attr.len()..];
        match after.find('"') {
            Some(q) => rest = &after[q + 1..],
            // 属性没闭合（用户自己写的畸形 HTML）→ 原样保留
            None => {
                out.push_str(&rest[p..]);
                return out;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 输出是完整的html文档() {
        let e = Editor::new("# 标题\n\n正文段落\n");
        let html = export_html(&e, "我的文档");
        assert!(html.starts_with("<!DOCTYPE html>"), "{html}");
        assert!(html.ends_with("</html>"), "{html}");
        assert!(html.contains("<style>"));
        assert!(html.contains("body {"));
        assert!(html.contains("<title>我的文档</title>"));
    }

    #[test]
    fn 含全部块的内容() {
        let e = Editor::new("# 标题\n\n正文段落\n\n- 列表项\n");
        let html = export_html(&e, "t");
        assert!(html.contains("<h1"), "标题没渲染出来：{html}");
        assert!(html.contains("标题"));
        assert!(html.contains("正文段落"));
        assert!(html.contains("列表项"));
    }

    #[test]
    fn 标题里的尖括号被转义() {
        let e = Editor::new("正文\n");
        let html = export_html(&e, "a<b&c\"d");
        assert!(
            html.contains("<title>a&lt;b&amp;c&quot;d</title>"),
            "{html}"
        );
    }

    #[test]
    fn 导出保留排版并去掉脚本与事件() {
        let e = Editor::new(
            "<div class=\"x\">hello</div>\n\n<script>alert(1)</script>\n\n[点我](javascript:alert(1))\n\n<img src=\"x\" onerror=\"alert(1)\">\n",
        );
        let html = export_html(&e, "t");
        let lower = html.to_ascii_lowercase();
        assert!(html.contains("hello"), "{html}");
        assert!(html.contains("class=\"x\""), "{html}");
        assert!(!lower.contains("<script"), "{html}");
        assert!(!lower.contains("javascript:"), "{html}");
        assert!(!lower.contains("onerror"), "{html}");
        assert!(html.contains("<p") || html.contains("点我"), "{html}");
    }

    #[test]
    fn 内部属性被去掉() {
        let e = Editor::new("# 标题\n\n正文 **粗体**\n");
        let html = export_html(&e, "t");
        assert!(!html.contains("data-src"), "还残留 data-src：{html}");
        assert!(!html.contains("data-sourcepos"), "还残留 data-sourcepos：{html}");
    }

    #[test]
    fn 样式覆盖正文标题代码表格引用图片与打印() {
        let css = CSS;
        for need in [
            "max-width",
            "line-height",
            "h1",
            "pre",
            "overflow: auto",
            "table",
            "blockquote",
            "ul, ol",
            "img { max-width: 100%",
            "@media print",
            "break-inside: avoid",
            "markdown-alert",
            "markdown-alert-note",
        ] {
            assert!(css.contains(need), "CSS 里少了 {need}");
        }
        assert!(css.lines().count() < 100, "CSS 太长了");
    }
}
