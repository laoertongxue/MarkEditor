//! 按块渲染：把一个块的源码渲染成 HTML 片段。
//!
//! 每个元素都带 `data-src="<起始>:<结束>"`——**块内 UTF-16 偏移**（end 为
//! exclusive），不是全局字节，也不是行列。
//!
//! 为什么是 UTF-16：浏览器里 `Selection.start` / `Range` / `textarea.selectionStart`
//! 全是 UTF-16 code unit 索引。挂 UTF-16 之后前端拿 `data-src` 就能直接
//! `source.slice(s, e)`，**零换算**；字节偏移只在 Rust 侧内部流转
//! （撤销栈存字节偏移，见 `doc/edit.rs`）。
//!
//! comrak 自己输出的属性名是 `data-sourcepos="行:列-行:列"`，本模块把它换掉。

use comrak::{parse_document, Arena};

use super::blocks::{Block, BlockKind};
use super::defs::{used_labels, DocDefs, UsedDefs};
use super::model::Document;
use super::TextIndex;

/// 渲染一个块，返回 HTML 片段。
///
/// **文档级定义（脚注 / 引用式链接定义）拼在块后面一起解析**：
/// 拼在**后面** → 块的行号列号不变 → `data-src`（块内 UTF-16）**一个偏移都不用改**。
pub fn render_block(doc: &Document, block: &Block, defs: &DocDefs) -> String {
    let src = block.source(doc);
    // 引用式链接定义行：**原样渲染**。交给 comrak 的话，它会把定义行消费掉
    // （不产生节点）→ 渲染出来是空的 → 用户在渲染视图里既看不到也改不了。
    if block.kind == BlockKind::RefDef {
        return render_refdef(src);
    }
    if block.kind == BlockKind::FrontMatter {
        return render_front_matter(src);
    }
    let mut opts = super::options();
    opts.render.sourcepos = true;

    // 这块用到的定义（只拼这些：整篇几百个定义全拼上会让每块解析都变慢）。
    let used = used_labels(src);
    let suffix = defs.suffix(doc, block.start_byte, &used);
    let self_ref = defs.self_ref_in(block.start_byte, block.end_byte);
    let combined = build_combined(src, &suffix, self_ref.as_deref());

    let arena = Arena::new();
    let root = parse_document(&arena, &combined, &opts);
    let mut html = String::new();
    comrak::format_html(root, &opts, &mut html).expect("写 HTML 失败");

    // 拼在后面的定义产生的 HTML 要切掉（脚注区 / 自引用）。
    // 只有真的拼了定义才可能产生要切的脚注区：源码自带 `<section class="footnotes">`
    // 的普通 HTML 块不能被截断（R-07 用户内容丢失）。
    if !suffix.is_empty() || self_ref.is_some() {
        cut_appended(&mut html, defs, block.start_byte, block.end_byte, &used);
    }
    // 脚注编号改成**文档级**的（comrak 给的是这次解析里的顺序）。
    patch_footnote_ix(&mut html, defs, &used);
    patch_footnote_value(&mut html, defs, &used);
    // 代码块高亮（M4.3）：只换 `<code>` 里的内容，外层标签（带 data-sourcepos）不动。
    highlight_code_block(&mut html, src, block);

    rewrite_sourcepos(&TextIndex::new(src), src, &mut html);
    if block.kind == BlockKind::CodeBlock {
        // 块起点被拉回了行首（含缩进），comrak 的 sourcepos 起点却在缩进之后
        // → 外层元素补回块起点 0，data-src 区间才跟块一致。
        rebase_codeblock_src(&mut html);
    }
    // `{width=N}` 不是 CommonMark，会落在图片后面。文件里留着，画面上收进图片宽度。
    apply_image_width_token(&mut html);
    // HTML 块（原始 HTML / 合并后的 HTML 表）以前原样输出、没有任何 data-src
    // → caret.ts 找不到源码区间，点击落到 raw 0、打字把 `<table>`/`<div>` 插坏。
    if block.kind == BlockKind::HtmlBlock {
        patch_html_block_src(&mut html, src);
    }
    html
}

/// 代码块外层元素的 `data-src` 起点改回 0（缩进也属于块内源码）。
fn rebase_codeblock_src(html: &mut String) {
    let Some(at) = html.find(" data-src=\"") else {
        return;
    };
    let value = at + " data-src=\"".len();
    let Some(colon) = html[value..].find(':') else {
        return;
    };
    html.replace_range(value..value + colon, "0");
}

fn u16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn find_tag_end(src: &str, lt: usize) -> Option<usize> {
    let b = src.as_bytes();
    if b.get(lt) != Some(&b'<') {
        return None;
    }
    let mut i = lt + 1;
    let mut quote = 0u8;
    while i < b.len() {
        let c = b[i];
        if quote != 0 {
            if c == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if c == b'"' || c == b'\'' {
            quote = c;
            i += 1;
            continue;
        }
        if c == b'>' {
            return Some(i + 1);
        }
        i += 1;
    }
    None
}

fn is_void_tag(name: &str) -> bool {
    matches!(
        name,
        "img" | "hr" | "br" | "input" | "meta" | "link" | "source" | "area" | "base" | "col" | "embed" | "param" | "track" | "wbr"
    )
}

/// 找单个顶层根元素：跳过前导空白/注释，要求它之后只剩空白/注释。
/// 返回 `(根起始字节, 根结束字节, 小写标签名)`；未闭合的根（如被切开的 `<details>` 首块）
/// 用 `src.trim_end()` 作为结束，至少让可见文字可点可映射。
fn single_html_root(src: &str) -> Option<(usize, usize, String)> {
    let b = src.as_bytes();
    let mut i = 0usize;
    loop {
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        if src[i..].starts_with("<!--") {
            let e = src[i + 4..].find("-->")?;
            i += 4 + e + 3;
            continue;
        }
        break;
    }
    if b.get(i) != Some(&b'<') {
        return None;
    }
    let mut j = i + 1;
    let ns = j;
    while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'-' || b[j] == b':') {
        j += 1;
    }
    if j == ns {
        return None;
    }
    let name = src[ns..j].to_ascii_lowercase();
    let open_end = find_tag_end(src, i)?;
    let self_closing = src[i..open_end].trim_end().ends_with("/>") || is_void_tag(&name);
    let mut end = open_end;
    if !self_closing {
        let mut depth = 1usize;
        let mut k = open_end;
        while k < b.len() {
            if b[k] != b'<' {
                k += 1;
                continue;
            }
            if src[k..].starts_with("<!--") {
                let e = src[k + 4..].find("-->")?;
                k += 4 + e + 3;
                continue;
            }
            let closing = src[k..].starts_with("</");
            let ts = k + if closing { 2 } else { 1 };
            let mut te = ts;
            while te < b.len() && (b[te].is_ascii_alphanumeric() || b[te] == b'-' || b[te] == b':') {
                te += 1;
            }
            let tag = src[ts..te].to_ascii_lowercase();
            let Some(tend) = find_tag_end(src, k) else {
                k += 1;
                continue;
            };
            if tag == name {
                if closing {
                    depth -= 1;
                    if depth == 0 {
                        end = tend;
                        break;
                    }
                } else if !src[k..tend].trim_end().ends_with("/>") && !is_void_tag(&tag) {
                    depth += 1;
                }
            }
            k = tend;
        }
        if depth != 0 {
            // 没有闭合根：把根内全部剩余源码交给这个根（浏览器 innerHTML 会自动闭合）。
            end = src.trim_end().len();
        }
    }
    // 根之后只允许空白 / 注释；还有可见内容或第二个元素 → 需要包裹整段。
    let mut t = end;
    loop {
        while t < b.len() && b[t].is_ascii_whitespace() {
            t += 1;
        }
        if src[t..].starts_with("<!--") {
            let e = src[t + 4..].find("-->")?;
            t += 4 + e + 3;
            continue;
        }
        break;
    }
    if t != src.len() {
        return None;
    }
    Some((i, end, name))
}

/// 给 HTML 块补 `data-src`：单根元素直接加到根标签上；多根/散文本包一层带 data-src 的 div。
fn patch_html_block_src(html: &mut String, src: &str) {
    let total = u16_len(src);
    if let Some((start, end, name)) = single_html_root(src) {
        let lower = html.to_ascii_lowercase();
        let pat = format!("<{}", name);
        if let Some(pos) = lower.find(&pat) {
            if let Some(tag_end) = find_tag_end(html, pos) {
                if !html[pos..tag_end].contains("data-src=") {
                    let s = u16_len(&src[..start]);
                    let e = u16_len(&src[..end]);
                    let attr = format!(" data-src=\"{}:{}\"", s, e);
                    html.insert_str(pos + 1 + name.len(), &attr);
                    return;
                }
            }
        }
    }
    // 多根 HTML / 纯注释块：包一层中立 div（不改变内部标签匹配；CSS 不依赖直接子级）。
    let wrapped = format!("<div class=\"md-html-block\" data-src=\"0:{total}\">{html}</div>\n");
    *html = wrapped;
}

/// 脚注 id / href 里的标签：与 comrak 用同一个 `escape_href`（非 ASCII → `%XX` 大写）。
fn href_label(label: &str) -> String {
    let mut out = String::new();
    let _ = comrak::html::escape_href(&mut out, label, false);
    out
}

fn apply_image_width_token(html: &mut String) {
    let mut i = 0;
    let mut out = String::with_capacity(html.len());
    while i < html.len() {
        let rest = &html[i..];
        if let Some(tag_at) = rest.find("<img") {
            out.push_str(&rest[..tag_at]);
            let from = i + tag_at;
            let Some(end_rel) = html[from..].find('>') else {
                out.push_str(&html[from..]);
                break;
            };
            let tag_end = from + end_rel;
            let after = html[tag_end + 1..].trim_start();
            let skipped = html[tag_end + 1..].len() - after.len();
            if let Some(num) = after.strip_prefix("{width=").and_then(|s| {
                let end = s.find('}')?;
                let n = &s[..end];
                if n.is_empty() || !n.bytes().all(|c| c.is_ascii_digit()) {
                    return None;
                }
                Some((n.to_string(), end))
            }) {
                let mut tag = html[from..=tag_end].to_string();
                let style = format!("width:{}px", num.0);
                if let Some(gt) = tag.rfind('>') {
                    tag.insert_str(gt, &format!(" style=\"{style}\""));
                }
                out.push_str(&tag);
                i = tag_end + 1 + skipped + "{width=".len() + num.1 + 1;
                continue;
            }
            out.push_str(&html[from..=tag_end]);
            i = tag_end + 1;
            continue;
        }
        out.push_str(rest);
        break;
    }
    *html = out;
}

/// 这些语言的代码块**不由前端渲染**（前端用 KaTeX / mermaid 接管），
/// 所以不给它们上语法高亮——否则 mermaid 的源码会被拆成一堆 span。
fn rendered_by_frontend(lang: &str) -> bool {
    matches!(
        lang.to_ascii_lowercase().as_str(),
        "mermaid" | "math" | "katex" | "latex" | "typst"
    )
}

/// 代码块高亮：把 `<code>` 的内容换成带 `<span class="hl-*">` 的版本。
///
/// 只换**内部内容**，`<pre>` / `<code>` 标签本身不动 —— comrak 把
/// `data-sourcepos` 放在其中之一上（后面会被改写成 `data-src`），
/// 换标签就会把偏移信息弄丢（丢了 → 光标定位全错）。
fn highlight_code_block(html: &mut String, src: &str, block: &Block) {
    if block.kind != BlockKind::CodeBlock {
        return;
    }
    let Some((lang, code)) = split_fence(src) else {
        return;
    };
    if rendered_by_frontend(&lang) {
        return;
    }
    let highlighted = super::highlight::highlight_code(&lang, &code);
    replace_code_content(html, &highlighted);
}

/// 拆围栏代码块：`(语言, 代码正文)`。
///
/// 缩进式代码块（四个空格）没有围栏 → 返回 None（不高亮）。
/// 围栏长度按实际连续字符数（3+）算：4 反引号围栏里内容行写 ` ``` ` 不是闭合围栏。
fn split_fence(src: &str) -> Option<(String, String)> {
    let nl = src.find('\n')?;
    let first = src[..nl].trim_end_matches('\r');
    // 缩进 ≥ 4 列（制表符算 4）是缩进代码块，哪怕内容以围栏记号开头也不算围栏。
    if super::defs::indent_cols(first) > 3 {
        return None;
    }
    let t = first.trim_start();
    let ch = t.chars().next().filter(|&c| c == '`' || c == '~')?;
    let open_len = t.chars().take_while(|&c| c == ch).count();
    if open_len < 3 {
        return None;
    }
    // 反引号围栏的 info string 不能含反引号（CommonMark）→ 不是围栏。
    if ch == '`' && t[open_len..].contains('`') {
        return None;
    }
    // 语言名 = 信息字符串的第一段（```rust,ignore → rust）
    let info = t[open_len..].trim();
    let lang = info.split(',').next().unwrap_or("").trim().to_string();
    // 正文 = 去掉首行（围栏行）与末尾的闭合围栏行
    let body = &src[nl + 1..];
    let trimmed = body.trim_end_matches(['\r', '\n']);
    let closing = |line: &str| {
        let l = line.trim_start();
        let n = l.chars().take_while(|&c| c == ch).count();
        n >= open_len && l[n..].trim_matches([' ', '\t']).is_empty()
    };
    let code = match trimmed.rfind('\n') {
        Some(pos) => {
            let last = &trimmed[pos + 1..];
            if closing(last) {
                &trimmed[..pos + 1]
            } else {
                trimmed
            }
        }
        None => {
            if closing(trimmed) {
                ""
            } else {
                trimmed
            }
        }
    };
    Some((lang, code.to_string()))
}

/// 把 HTML 里第一个 `<code>…</code>` 的**内部内容**换掉。
fn replace_code_content(html: &mut String, new_content: &str) {
    let Some(start) = html.find("<code") else {
        return;
    };
    let Some(gt) = html[start..].find('>') else {
        return;
    };
    let content_start = start + gt + 1;
    let Some(rel_end) = html[content_start..].find("</code>") else {
        return;
    };
    let content_end = content_start + rel_end;
    html.replace_range(content_start..content_end, new_content);
}

/// 文首信息：整块保留在文件里，阅读时由前端收成一行。
fn render_front_matter(src: &str) -> String {
    let u16: usize = src.chars().map(char::len_utf16).sum();
    let mut body = String::new();
    for ch in src.chars() {
        match ch {
            '&' => body.push_str("&amp;"),
            '<' => body.push_str("&lt;"),
            '>' => body.push_str("&gt;"),
            _ => body.push(ch),
        }
    }
    format!(r#"<div class="md-fm" data-src="0:{u16}"><pre class="fm-body">{body}</pre></div>"#)
}

/// 引用式链接定义行 → 一行原样文本（可编辑）。
///
/// 渲染出来的文字与源码**一字不差** → 块内偏移天然 1:1（不用做对齐）。
fn render_refdef(src: &str) -> String {
    let u16: usize = src.chars().map(char::len_utf16).sum();
    let mut out = String::with_capacity(src.len() + 48);
    out.push_str("<p class=\"md-refdef\" data-src=\"0:");
    out.push_str(&u16.to_string());
    out.push_str("\">");
    for ch in src.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out.push_str("</p>");
    out
}

/// 块源码 + 拼在后面的定义。
fn build_combined(src: &str, suffix: &str, self_ref: Option<&str>) -> String {
    if suffix.is_empty() && self_ref.is_none() {
        return src.to_string();
    }
    let mut s = String::with_capacity(src.len() + suffix.len() + 16);
    s.push_str(src);
    s.push_str("\n\n");
    s.push_str(suffix);
    if let Some(r) = self_ref {
        // **必须空一行**：comrak 的脚注定义内容会延续到下一个空行为止，
        // 自引用紧贴着后缀里最后一个定义 → 会被吸进那个定义的内容里
        // → 没人引用它 → 定义被整个丢掉 → 这一块渲染成空。
        s.push('\n');
        s.push_str(r);
        s.push('\n');
    }
    s
}

/// 切掉"拼在后面的定义"产生的 HTML。
///
/// - 普通块：脚注区整段切掉（`<section class="footnotes">` → 末尾）。
/// - 脚注定义块：**留下**脚注区（跨块跳转的锚点 `<li id="fn-x">` 靠它），
///   只切掉为了留住这个定义而临时拼上去的自引用，
///   以及后缀里那些**占位**定义（内容是 "x"）渲染出来的 `<li>`。
fn cut_appended(
    html: &mut String,
    defs: &DocDefs,
    block_start: usize,
    block_end: usize,
    used: &UsedDefs,
) {
    // 取**最后**一个脚注区：源码/用户 HTML 里可能自带同样 class 的 section，
    // 拼接生成的脚注区永远在末尾（否则 rfind 会切掉用户内容/切错位置）。
    let Some(marker) = html.rfind("class=\"footnotes\" data-footnotes>") else {
        return;
    };
    let Some(section) = html[..marker].rfind("<section") else {
        return;
    };
    let Some(d) = defs.footnote_in(block_start, block_end) else {
        html.truncate(section);
        return;
    };
    // 自引用是**最后**拼上去的 → 取脚注区之前的**最后一个**匹配，
    // 免得块内容里也写了同名引用时删错。
    let needle = format!("<a href=\"#fn-{}\"", href_label(&d.label));
    let Some(rel) = html[..section].rfind(&needle) else {
        return;
    };
    // 自引用独占一个段落 → 整段删掉（只删 <sup> 会留下空 <p> 撑高度）
    if let Some(p_start) = html[..rel].rfind("<p") {
        if let Some(p_end) = html[rel..].find("</p>") {
            html.replace_range(p_start..rel + p_end + "</p>".len(), "");
        }
    }
    // 后缀里的占位定义（`[^x]: x`）也渲染成一条 `<li>` → 删掉，只留自己那条。
    // 占位项的内容就是一个段落 → 第一个 `</li>` 就是配对的那个。
    for label in &used.footnotes {
        let Some(f) = defs.footnote(label) else {
            continue;
        };
        if f.label == d.label {
            continue;
        }
        let needle = format!("id=\"fn-{}\"", href_label(&f.label));
        let Some(at) = html.find(&needle) else {
            continue;
        };
        let Some(li_start) = html[..at].rfind("<li") else {
            continue;
        };
        let Some(rel_close) = html[at..].find("</li>") else {
            continue;
        };
        html.replace_range(li_start..at + rel_close + "</li>".len(), "");
    }
    // 回退箭头指向刚被删掉的自引用 → 死链，删掉
    remove_elem(html, " class=\"footnote-backref\"");
}

/// 删掉包含 `marker` 的那个元素（`<a …>…</a>`）。
fn remove_elem(html: &mut String, marker: &str) {
    let Some(at) = html.find(marker) else {
        return;
    };
    let Some(start) = html[..at].rfind("<a ") else {
        return;
    };
    let Some(rel_end) = html[at..].find("</a>") else {
        return;
    };
    html.replace_range(start..at + rel_end + "</a>".len(), "");
}

/// 把脚注引用里的编号改成**文档级**编号。
///
/// comrak 的编号是"引用在这次解析里的出现顺序"——单块解析拿不到全局顺序，
/// 必须按整篇文档算好后改写（`DocDefs::scan`）。
///
/// 只改**这块用到**的脚注：整篇几百个脚注全找一遍，每块渲染都要白扫几百次。
fn patch_footnote_ix(html: &mut String, defs: &DocDefs, used: &UsedDefs) {
    for label in &used.footnotes {
        let Some(f) = defs.footnote(label) else {
            continue;
        };
        if f.ix == 0 {
            continue;
        }
        let needle = format!("<a href=\"#fn-{}\"", href_label(&f.label));
        let mut from = 0usize;
        while let Some(p) = html[from..].find(&needle) {
            let at = from + p;
            let Some(tag) = html[at..].find("data-footnote-ref>") else {
                break;
            };
            let num_at = at + tag + "data-footnote-ref>".len();
            let Some(end) = html[num_at..].find("</a>") else {
                break;
            };
            let ix = f.ix.to_string();
            html.replace_range(num_at..num_at + end, &ix);
            from = num_at + ix.len();
        }
    }
}

/// 给脚注定义的 `<li>` 加 `value="{文档级编号}"`。
///
/// 每个定义块各自一个 `<ol>` → 列表编号会从 1 重新开始，`value` 才能对上全局编号。
fn patch_footnote_value(html: &mut String, defs: &DocDefs, used: &UsedDefs) {
    for label in &used.footnotes {
        let Some(f) = defs.footnote(label) else {
            continue;
        };
        if f.ix == 0 {
            continue;
        }
        let needle = format!("id=\"fn-{}\"", href_label(&f.label));
        if let Some(at) = html.find(&needle) {
            // 去重兜底：同一个 `<li>` 已经写过 value 就不再叠一层。
            if html[at + needle.len()..].starts_with(" value=\"") {
                continue;
            }
            let rep = format!(
                "id=\"fn-{}\" value=\"{}\"",
                href_label(&f.label),
                f.ix
            );
            html.replace_range(at..at + needle.len(), &rep);
        }
    }
}

/// 把 ` data-sourcepos="行:列-行:列"` 换算成 ` data-src="起始:结束"`（块内 UTF-16）。
///
/// 换不出来时**原样保留**——用户 HTML 里恰好出现同名属性时不能被改坏。
fn rewrite_sourcepos(idx: &TextIndex, src: &str, html: &mut String) {
    const ATTR: &str = " data-sourcepos=\"";
    let mut out = String::with_capacity(html.len());
    let mut rest = html.as_str();
    while let Some(i) = rest.find(ATTR) {
        out.push_str(&rest[..i]);
        let after = &rest[i + ATTR.len()..];
        let Some(end) = after.find('"') else {
            // 没有闭合引号：放弃重写，整段原样输出
            out.push_str(ATTR);
            out.push_str(after);
            return;
        };
        match offsets(&after[..end], idx, src) {
            Some((s, e)) => out.push_str(&format!(" data-src=\"{}:{}\"", s, e)),
            None => {
                out.push_str(ATTR);
                out.push_str(&after[..end]);
                out.push('"');
            }
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    *html = out;
}

/// `"行:列-行:列"` → 块内 UTF-16 区间（start 含，end 不含）。
fn offsets(value: &str, idx: &TextIndex, src: &str) -> Option<(usize, usize)> {
    let (a, b) = value.split_once('-')?;
    let (sl, sc) = a.split_once(':')?;
    let (el, ec) = b.split_once(':')?;
    let (sl, sc, el, ec) = (
        sl.parse::<usize>().ok()?,
        sc.parse::<usize>().ok()?,
        el.parse::<usize>().ok()?,
        ec.parse::<usize>().ok()?,
    );
    if sl == 0 || el == 0 || sc == 0 || ec == 0 {
        return None;
    }
    // start.column 是首字节的 1-based 位置；end.column 指向末字节 → exclusive 终点 = 行首 + column
    let sb = idx.line_byte(sl)? + (sc - 1);
    let eb = idx.line_byte(el)? + ec;
    Some((idx.utf16_at(src, sb), idx.utf16_at(src, eb)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doc::blocks::BlockIndex;
    use crate::doc::defs::DocDefs;

    const GOLD: &str =
        "中文标题 **粗体** 测试\n第二行 `代码` 尾部\n\n- 列表项 **加粗**\n";

    /// 渲染一个块（带文档级定义）。
    fn render_with_defs(doc: &Document, block: &Block) -> String {
        render_block(doc, block, &DocDefs::scan(doc.text()))
    }

    /// 第一个 `data-src` 的值（段落的块内 UTF-16 区间）。
    fn first_src(html: &str) -> String {
        let at = html.find("data-src=\"").expect("没有 data-src");
        let rest = &html[at + "data-src=\"".len()..];
        let end = rest.find('"').unwrap();
        rest[..end].to_string()
    }

    fn render_first() -> (Document, BlockIndex, String) {
        let doc = Document::new(GOLD);
        let idx = BlockIndex::build(&doc);
        let html = render_with_defs(&doc, &idx.blocks[0]);
        (doc, idx, html)
    }

    /// 单块渲染必须与**整篇渲染**一致——这是文档级语义（脚注 / 引用定义）的根要求。
///
/// 逐个用例比较：各块渲染出来的脚注引用数之和 == 整篇解析出来的脚注引用数。
/// 踩过的坑：相邻两行写两个脚注定义时，定义扫描器把第二个当成了第一个的续行
/// → 第二个脚注没定义 → 它的引用退化成字面文本（与整篇解析不一致）。
#[test]
#[allow(non_snake_case)]
fn 单块渲染与整篇解析一致_脚注的各种摆法() {
    let cases = [
        "见[^a] 与[^b]\n\n[^a]: A\n[^b]: B\n",
        "见[^a] 与[^b]\n\n[^a]: A\n\n[^b]: B\n",
        "见[^a]\n\n[^a]: A\n普通文字\n",
        "见[^a]\n\n[^a]: A\n    缩进四格\n",
        "见[^a] 与[^b]\n\n[^a]: A\n    缩进四格\n[^b]: B\n",
        "见[^a]\n\n[^a]: A\n",
        "见[^a] 与[^b] 与[^c]\n\n[^a]: A\n[^b]: B\n[^c]: C\n",
        "见[^b]\n\n[^a]: A\n[^b]: B\n",
    ];
    for text in cases {
        let doc = Document::new(text);
        let idx = BlockIndex::build(&doc);
        let defs = DocDefs::scan(doc.text());
        let mut opts = crate::doc::options();
        opts.render.sourcepos = false;
        let arena = comrak::Arena::new();
        let root = comrak::parse_document(&arena, text, &opts);
        let mut whole = String::new();
        comrak::format_html(root, &opts, &mut whole).unwrap();
        let whole_refs = whole.matches("footnote-ref").count();

        let mut sum = 0;
        for b in &idx.blocks {
            if b.kind == BlockKind::RefDef {
                continue;
            }
            sum += render_block(&doc, b, &defs).matches("footnote-ref").count();
        }
        assert_eq!(
            sum, whole_refs,
            "输入 {:?}\n单块合计 {sum}，整篇 {whole_refs}\n整篇 HTML：{whole}",
            text
        );
    }
}

    #[test]
    #[allow(non_snake_case)]
    fn 渲染结果带块内UTF16偏移() {
        let (doc, _idx, html) = render_first();
        // 第一块 = 段落 "中文标题 **粗体** 测试\n第二行 `代码` 尾部"
        // UTF-16 长度 = 14 + 1 + 11 = 26
        assert!(
            html.contains(" data-src=\"0:26\""),
            "段落区间不对：{}",
            html
        );
        // Strong：块内 UTF-16 5..11（"中文标题 " 占 5 个 unit，"**粗体**" 占 6 个）
        assert!(
            html.contains(" data-src=\"5:11\""),
            "粗体的区间不对：{}",
            html
        );
        // 行内 code：块内 UTF-16 19..23（第一行 14 unit + 换行 + "第二行 " 4 unit）
        assert!(
            html.contains(" data-src=\"19:23\""),
            "行内代码的区间不对：{}",
            html
        );
        // 旧的行列属性必须换掉
        assert!(!html.contains("data-sourcepos"), "还残留 data-sourcepos：{}", html);
        let _ = doc;
    }

    #[test]
    fn 列表块里的偏移是块内的() {
        let doc = Document::new(GOLD);
        let idx = BlockIndex::build(&doc);
        let list = idx
            .blocks
            .iter()
            .find(|b| b.kind == crate::doc::blocks::BlockKind::List)
            .unwrap();
        let html = render_with_defs(&doc, list);
        // "- 列表项 **加粗**" 的 UTF-16 长度 = 1+1+3+1+2+2+2 = 12
        assert!(html.contains(" data-src=\"0:12\""), "列表区间不对：{}", html);
    }

    // ---------- M3.1 脚注 / M3.2 引用式链接定义 ----------

    /// M3.2：引用式链接的定义在**别的块**里，块内也要解析成链接。
    #[test]
    fn 引用式链接能解析成a标签() {
        let src = "看这个 [文档][doc]。\n\n[doc]: https://example.com\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let html = render_with_defs(&doc, &idx.blocks[0]);
        assert!(
            html.contains("href=\"https://example.com\""),
            "引用没解析成链接：{}",
            html
        );
        assert!(html.contains(">文档</a>"), "链接文字不对：{}", html);
    }

    /// M3.1：脚注引用解析成 `<sup>`，编号是**文档级**的（不是块内的）。
    #[test]
    fn 脚注编号是文档级的而不是块内的() {
        let src = "甲[^a]\n\n乙[^b]\n\n[^a]: A 的内容\n\n[^b]: B 的内容\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        assert!(idx.len() >= 4, "块数不对：{}", idx.len());
        // 第二个块只引用 [^b]：块内它是 1 号，文档级它应该是 2 号
        let b_block = idx
            .blocks
            .iter()
            .find(|b| b.source(&doc) == "乙[^b]")
            .expect("找不到引用 [^b] 的块");
        let html = render_with_defs(&doc, b_block);
        assert!(html.contains("footnote-ref"), "没有脚注引用：{}", html);
        assert!(
            html.contains("data-footnote-ref>2</a>"),
            "脚注编号应该是文档级的 2 号：{}",
            html
        );
    }

    /// M3.1：脚注区（`<section class="footnotes">`）不能留在块里。
    #[test]
    fn 脚注区不留在渲染结果里() {
        let src = "正文见[^n]\n\n[^n]: 脚注内容\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let html = render_with_defs(&doc, &idx.blocks[0]);
        assert!(!html.contains("footnotes"), "脚注区留在块里了：{}", html);
    }

    /// M3.1：脚注定义块自己渲染出锚点（跨块跳转靠它）。
    #[test]
    fn 脚注定义块自己渲染出锚点() {
        let src = "正文见[^n]\n\n[^n]: 脚注内容\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let defs = DocDefs::scan(doc.text());
        let def_block = idx
            .blocks
            .iter()
            .find(|b| b.source(&doc).starts_with("[^n]"))
            .expect("找不到脚注定义块");
        let html = render_block(&doc, def_block, &defs);
        assert!(html.contains("id=\"fn-n\""), "没有锚点：{}", html);
        // 每个定义块各自一个 <ol> → 编号会从 1 重开，value 才对得上全局编号
        assert!(html.contains("value=\"1\""), "编号不对：{}", html);
        assert!(html.contains("脚注内容"), "定义内容没渲染出来：{}", html);
        // 自引用（用来留住这个定义）不该露出来，也不能留下空 <p>
        assert!(!html.contains("fnref-n"), "自引用没删掉：{}", html);
        assert!(!html.contains("footnote-backref"), "回退箭头是死链：{}", html);
        assert!(!html.contains("></p>"), "留下了空段落：{}", html);
    }

    /// M3.1：文档里有**多个**脚注时，每个定义块都要渲染出锚点。
    ///
    /// 踩过的坑：comrak 的脚注定义内容会延续到下一个空行为止——自引用紧贴着
    /// 后缀里最后一个定义时会被吸进那个定义的内容 → 没人引用它 → 定义被丢掉
    /// → 这一块渲染成**空**。所以自引用前面必须空一行。
    #[test]
    fn 多个脚注时每个定义块都有锚点() {
        let src = "甲[^a] 乙[^b]\n\n[^a]: A 的内容\n\n[^b]: B 的内容\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let defs = DocDefs::scan(doc.text());
        for (label, body, ix) in [("a", "A 的内容", 1), ("b", "B 的内容", 2)] {
            let def_block = idx
                .blocks
                .iter()
                .find(|b| b.source(&doc).starts_with(&format!("[^{}]", label)))
                .expect("找不到脚注定义块");
            let html = render_block(&doc, def_block, &defs);
            assert!(html.contains(&format!("id=\"fn-{}\"", label)), "没有锚点：{}", html);
            assert!(html.contains(body), "内容没渲染出来：{}", html);
            // 编号是文档级的（每个定义块各自一个 <ol>，靠 value 对齐）
            assert!(
                html.contains(&format!("value=\"{}\"", ix)),
                "编号不对：{}",
                html
            );
        }
    }

    /// 脚注定义的内容里引用了**另一个**脚注 → 后缀里的占位定义
    /// 也会渲染成一条 `<li>`（内容是占位的 "x"）→ 必须删掉，只留自己那条。
    #[test]
    fn 脚注定义里引用另一个脚注时不留占位项() {
        let src = "正文[^a]\n\n[^a]: A 里引用了[^b]\n\n[^b]: B 的内容\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let defs = DocDefs::scan(doc.text());
        let def_block = idx
            .blocks
            .iter()
            .find(|b| b.source(&doc).starts_with("[^a]"))
            .expect("找不到脚注定义块");
        let html = render_block(&doc, def_block, &defs);
        assert!(html.contains("id=\"fn-a\""), "自己的锚点没了：{}", html);
        assert!(
            !html.contains("id=\"fn-b\""),
            "占位的脚注项没删掉：{}",
            html
        );
        // 引用 [^b] 的那个 <sup> 要留着（它是真的引用）
        assert!(
            html.contains("href=\"#fn-b\""),
            "块里的引用被误删：{}",
            html
        );
    }

    /// 引用式链接定义行在渲染视图里**原样显示**（用户点一下就能改）。
    ///
    /// comrak 会把定义行消费掉 → 交给它渲染就是空的 → 这里自己渲染成一行文本。
    #[test]
    fn 引用定义行原样渲染() {
        let src = "看这个 [文档][doc]。\n\n[doc]: https://example.com\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let def_block = idx
            .blocks
            .iter()
            .find(|b| b.kind == BlockKind::RefDef)
            .expect("定义行没有单独成块");
        let html = render_block(&doc, def_block, &DocDefs::default());
        assert!(
            html.contains("[doc]: https://example.com"),
            "定义行没渲染出来：{}",
            html
        );
        assert!(html.contains("md-refdef"), "没有标记成定义行：{}", html);
        // 渲染出来的文字与源码一字不差 → 块内偏移天然 1:1
        let line = "[doc]: https://example.com";
        assert!(
            html.contains(&format!("data-src=\"0:{}\"", line.chars().count())),
            "块内偏移不对：{}",
            html
        );
    }

    /// **关键**：拼上文档级定义之后，块的偏移**一个都不能变**。
    #[test]
    fn 拼定义不改变块的偏移() {
        let src = "正文 **粗体** 见[^n]\n\n[^n]: 脚注内容\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let with = render_with_defs(&doc, &idx.blocks[0]);
        let without = render_block(&doc, &idx.blocks[0], &DocDefs::default());
        // 段落自身的块内 UTF-16 区间必须一模一样
        assert_eq!(first_src(&with), first_src(&without));
        // "正文 **粗体** 见[^n]" = 2+1+6+1+1+4 = 15 个 UTF-16 unit
        assert_eq!(first_src(&with), "0:15");
    }

    #[test]
    #[allow(non_snake_case)]
    fn 原始HTML按Typora对齐渲染() {
        // comrak 默认会把 raw HTML 换成注释；我们打开 unsafe_ 让它原样渲染。
        let src = "<div class=\"x\">hello</div>\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        assert_eq!(idx.len(), 1);
        let html = render_with_defs(&doc, &idx.blocks[0]);
        assert!(
            html.contains("<div data-src=\"0:26\" class=\"x\">hello</div>"),
            "原始 HTML 没渲染出来或缺 data-src：{}",
            html
        );
        // 源码始终原样保留（Model B：保存时写回原始字节）
        assert_eq!(doc.text(), src);
    }

    #[test]
    fn 非法sourcepos值原样保留() {
        let idx = TextIndex::new("abc\n");
        let mut html = String::from("<p data-sourcepos=\"garbage\">x</p>");
        rewrite_sourcepos(&idx, "abc\n", &mut html);
        assert_eq!(html, "<p data-sourcepos=\"garbage\">x</p>");
    }

    #[test]
    #[allow(non_snake_case)]
    fn 多字节字符的偏移按UTF16算() {
        // "中文" = 2 个 UTF-16 unit / 6 字节。偏移必须落在 unit 上，不是字节上。
        let src = "中文 abc\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let html = render_with_defs(&doc, &idx.blocks[0]);
        // 整段 = "中文 abc" = 2 + 1 + 3 = 6 个 unit
        assert!(html.contains(" data-src=\"0:6\""), "区间不对：{}", html);
    }

    // ===== M4.3 代码块语法高亮 =====

    /// 剥掉 HTML 标签并反转义（测试用）。
    fn strip_tags(html: &str) -> String {
        let mut out = String::new();
        let mut in_tag = false;
        for ch in html.chars() {
            match ch {
                '<' => in_tag = true,
                '>' => in_tag = false,
                _ if !in_tag => out.push(ch),
                _ => {}
            }
        }
        out.replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .replace("&amp;", "&")
    }

    /// `<code>` 标签里的可见文本。
    fn code_inner(html: &str) -> String {
        let start = html.find("<code").expect("没有 code 标签");
        let gt = html[start..].find('>').expect("code 标签没闭合") + start + 1;
        let end = html[gt..].find("</code>").expect("code 标签没闭合") + gt;
        strip_tags(&html[gt..end])
    }

    /// 代码块高亮后，**可见文本必须与源码里的代码一字不差**。
    ///
    /// 前端靠"元素内所有文本节点拼起来 == 源码"来对齐光标偏移：
    /// 高亮多插几个 span 没事，**多/少一个字符就会让光标定位全错**。
    #[test]
    fn 代码块高亮后文本不变() {
        let code = "fn main() { let x = 1 < 2 && 3 > 2; }\n";
        let src = format!("```rust\n{code}```\n");
        let doc = Document::new(&src);
        let idx = BlockIndex::build(&doc);
        let html = render_with_defs(&doc, &idx.blocks[0]);
        assert_eq!(code_inner(&html), code, "高亮后文本变了：{html}");
        // 高亮确实发生了（不是原样透传）
        assert!(html.contains("class=\"hl-"), "没有高亮 span：{html}");
        // 外层标签（带偏移信息）不能被换掉
        assert!(html.contains("data-src="), "偏移信息丢了：{html}");
    }

    /// 围栏解析：语言名取信息字符串的第一段，代码正文不含围栏行。
    #[test]
    fn 拆围栏取语言和正文() {
        let (lang, code) = split_fence("```rust,ignore\nfn a() {}\n```\n").unwrap();
        assert_eq!(lang, "rust");
        assert_eq!(code, "fn a() {}\n");
        // 没有围栏（缩进式代码块）→ None
        assert!(split_fence("    indented\n").is_none());
    }

    /// 围栏长度按实际字符数算：4 反引号未闭合时内容行 ` ``` ` 不能被吞掉。
    #[test]
    fn 围栏拆分按实际长度且缩进代码块不算围栏() {
        assert_eq!(
            split_fence("````\n```\n").unwrap(),
            (String::new(), "```".to_string())
        );
        assert_eq!(
            split_fence("````\n```\n````").unwrap(),
            (String::new(), "```\n".to_string())
        );
        assert_eq!(
            split_fence("  ```rust\nfn main() {}\n  ```").unwrap(),
            ("rust".to_string(), "fn main() {}\n".to_string())
        );
        // 4 空格 / 制表符缩进的是缩进代码块，不是围栏
        assert!(split_fence("    ```rust\ncode\n    ```").is_none());
        assert!(split_fence("\t```rust\ncode").is_none());
    }

    /// 未闭合的 4 反引号围栏：内容行 ` ``` ` 必须渲染出来（不能变空代码块）。
    #[test]
    fn 四反引号未闭合围栏的末行内容不丢() {
        let doc = Document::new("````\n```\n");
        let idx = BlockIndex::build(&doc);
        let html = render_with_defs(&doc, &idx.blocks[0]);
        assert_eq!(code_inner(&html), "```", "内容行被吞：{html}");
        // 闭合的 4 反引号围栏：内容行是代码，不是闭合围栏
        let doc = Document::new("````\n```\n````\n");
        let idx = BlockIndex::build(&doc);
        let html = render_with_defs(&doc, &idx.blocks[0]);
        assert_eq!(code_inner(&html), "```\n", "{html}");
    }

    /// mermaid / math 的代码块**不能**上语法高亮（前端要接管它们）。
    #[test]
    fn 前端渲染的语言不高亮() {
        let src = "```mermaid\ngraph TD; A-->B;\n```\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let html = render_with_defs(&doc, &idx.blocks[0]);
        assert!(!html.contains("class=\"hl-"), "mermaid 被高亮了：{html}");
        assert!(code_inner(&html).contains("graph TD"), "mermaid 源码丢了：{html}");
    }

    /// callout（`> [!NOTE]`）渲染成 comrak 的 alert 结构。
    ///
    /// 判据是**类名**：前端 CSS 与导出 CSS 都按 `.markdown-alert*` 写样式，
    /// 类名变了样式就全丢（而且不报错，只是变丑）。
    #[test]
    fn callout渲染成alert结构() {
        let src = "> [!NOTE]\n> 这是提示内容\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let html = render_with_defs(&doc, &idx.blocks[0]);
        assert!(
            html.contains("class=\"markdown-alert markdown-alert-note\""),
            "没有渲染成 alert：{html}"
        );
        assert!(
            html.contains("markdown-alert-title"),
            "缺标题：{html}"
        );
        assert!(html.contains("这是提示内容"), "正文丢了：{html}");
        // 标记行不是正文 → 块内偏移区间仍覆盖整块
        assert!(html.contains("data-src="), "偏移信息丢了：{html}");
    }

    #[test]
    fn 文首单独成块并可折叠() {
        let src = "---\ntitle: 墨\n---\n\n正文\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        assert!(idx.len() >= 2, "文首应该单独成块：{}", idx.len());
        let html = render_with_defs(&doc, &idx.blocks[0]);
        assert!(html.contains("md-fm"), "文首没有标记：{html}");
        assert!(html.contains("title: 墨"), "文首正文丢了：{html}");
    }

    #[test]
    fn 图片宽度记号收进样式() {
        let src = "![猫](cat.png){width=240}\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let html = render_with_defs(&doc, &idx.blocks[0]);
        assert!(html.contains("width:240px"), "宽度没写上：{html}");
        assert!(!html.contains("{width=240}"), "记号还露在画面上：{html}");
        assert!(html.contains("cat.png"), "图片地址丢了：{html}");
    }

    #[test]
    fn 单块渲染远快于1毫秒() {
        // 计划 M0.4 的验收口径：单块渲染 < 1 ms（实测约 1.3 µs）。
        let mut src = String::new();
        for i in 0..2000 {
            src.push_str(&format!(
                "## 标题 {}\n\n这是第 {} 段正文，包含 **粗体** 与 `代码`。\n\n",
                i, i
            ));
        }
        let doc = Document::new(&src);
        let idx = BlockIndex::build(&doc);
        assert!(idx.len() >= 4000, "块数不对：{}", idx.len());
        // 定义表扫一次就够（生产路径也是 Editor 持有它，不是每块扫一遍）
        let defs = DocDefs::scan(doc.text());

        let t = std::time::Instant::now();
        for b in &idx.blocks {
            let _ = render_block(&doc, b, &defs);
        }
        let per = t.elapsed().as_secs_f64() / idx.len() as f64;
        assert!(
            per < 0.001,
            "单块渲染 {:.1} µs，超过 1 ms 的验收口径",
            per * 1e6
        );
    }

    /// 非 ASCII 脚注标签：comrak 的 id/href 会 percent-encode（大写的 `%XX`），
    /// needle 也必须用同一编码，否则编号、定义锚点、value 与自引用清理全失效。
    #[test]
    fn 非ASCII脚注标签编号与定义块正确() {
        for (label, enc) in [("笔记", "%E7%AC%94%E8%AE%B0"), ("😀", "%F0%9F%98%80")] {
            let src = format!("甲[^b]\n\n乙[^{label}]\n\n[^b]: B\n\n[^{label}]: 中文\n");
            let doc = Document::new(&src);
            let idx = BlockIndex::build(&doc);
            let defs = DocDefs::scan(&src);
            assert_eq!(defs.footnote("b").unwrap().ix, 1);
            assert_eq!(defs.footnote(label).unwrap().ix, 2, "标签 {label}");

            // 引用块：第二个脚注引用应改写为文档级编号 2
            let ref_src = format!("乙[^{label}]");
            let ref_block = idx
                .blocks
                .iter()
                .find(|b| b.source(&doc) == ref_src)
                .expect("找不到引用块");
            let html = render_block(&doc, ref_block, &defs);
            assert!(
                html.contains(&format!("href=\"#fn-{enc}\"")),
                "{label}: 引用 href 不对：{html}"
            );
            assert!(html.contains("data-footnote-ref>2</a>"), "{label}: 编号应为 2：{html}");
            assert!(!html.contains("data-footnote-ref>1</a>"), "{label}: 编号没改：{html}");
            assert!(!html.contains("data-sourcepos"), "{label}: {html}");

            // 定义块：锚点带 value=2，自引用段落与回退箭头清掉，不留 data-sourcepos
            let def_src = format!("[^{label}]: 中文");
            let def_block = idx
                .blocks
                .iter()
                .find(|b| b.source(&doc) == def_src)
                .expect("找不到定义块");
            let dhtml = render_block(&doc, def_block, &defs);
            assert!(
                dhtml.contains(&format!("id=\"fn-{enc}\" value=\"2\"")),
                "{label}: 定义锚点/value 不对：{dhtml}"
            );
            assert!(!dhtml.contains("data-sourcepos"), "{label}: 自引用段没切掉：{dhtml}");
            assert!(!dhtml.contains("fnref"), "{label}: 自引用 sup 残留：{dhtml}");
            assert!(!dhtml.contains("footnote-backref"), "{label}: 回退箭头残留：{dhtml}");
            assert!(dhtml.contains("中文"), "{label}: 定义内容丢了：{dhtml}");
            assert!(!dhtml.contains("></p>"), "{label}: 留下空段：{dhtml}");

            // ASCII 脚注定义块回归
            let bdef = idx
                .blocks
                .iter()
                .find(|b| b.source(&doc) == "[^b]: B")
                .expect("找不到 ASCII 定义块");
            let bhtml = render_block(&doc, bdef, &defs);
            assert!(bhtml.contains("id=\"fn-b\" value=\"1\""), "{bhtml}");
            assert!(!bhtml.contains("data-sourcepos"), "{bhtml}");
            assert!(!bhtml.contains("fnref"), "{bhtml}");
            assert!(!bhtml.contains("footnote-backref"), "{bhtml}");
        }
    }

    /// 非 ASCII 脚注定义里引用另一个脚注：后缀占位 `<li>` 也要按编码后的 id 清掉。
    #[test]
    fn 非ASCII脚注定义引用其他脚注时占位项被清掉() {
        let src = "正文[^甲]\n\n[^甲]: A 里引用了[^乙]\n\n[^乙]: B 的内容\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let defs = DocDefs::scan(src);
        let def_block = idx
            .blocks
            .iter()
            .find(|b| b.source(&doc).starts_with("[^甲]:"))
            .expect("找不到定义块");
        let html = render_block(&doc, def_block, &defs);
        assert!(
            html.contains("id=\"fn-%E7%94%B2\" value=\"1\""),
            "自己的锚点/value 不对：{html}"
        );
        assert!(
            !html.contains("id=\"fn-%E4%B9%99\""),
            "占位脚注项没删掉：{html}"
        );
        assert!(
            html.contains("href=\"#fn-%E4%B9%99\""),
            "块里的真引用被误删：{html}"
        );
        assert!(
            html.contains("data-footnote-ref>2</a>"),
            "乙 应是文档级 2 号：{html}"
        );
        assert!(
            !html.contains("id=\"fnref-%E7%94%B2\""),
            "自引用 sup 残留：{html}"
        );
        assert!(!html.contains("data-sourcepos"), "{html}");
        assert!(!html.contains("footnote-backref"), "{html}");
    }

    /// 缩进 1–3 格的围栏：块起点在行首（含缩进），`data-src` 也须从 0 开始，
    /// 否则块内偏移 0/1 没有元素可挂、光标映射不到 DOM。
    #[test]
    #[allow(non_snake_case)]
    fn 缩进围栏的data_src从块起点开始() {
        let src = "  ```rust\nfn main() {}\n  ```\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let code = idx
            .blocks
            .iter()
            .find(|b| b.kind == BlockKind::CodeBlock)
            .expect("应该有代码块");
        assert_eq!(code.start_byte, 0);
        let html = render_with_defs(&doc, code);
        let end = code.source(&doc).encode_utf16().count();
        assert_eq!(end, 28);
        assert!(
            html.contains(&format!("data-src=\"0:{end}\"")),
            "data-src 没对齐块起点：{html}"
        );
        assert!(!html.contains("data-src=\"2:"), "还是从缩进后开始：{html}");
        assert!(html.contains("hl-keyword"), "高亮丢了：{html}");

        // 无缩进围栏回归
        let doc = Document::new("```rust\nfn main() {}\n```\n");
        let idx = BlockIndex::build(&doc);
        let code = idx
            .blocks
            .iter()
            .find(|b| b.kind == BlockKind::CodeBlock)
            .unwrap();
        let html = render_with_defs(&doc, code);
        assert!(html.contains("data-src=\"0:24\""), "{html}");

        // 4 空格缩进代码块同样从块起点 0 开始（不是缩进后的 4）
        let doc = Document::new("    indented code\n");
        let idx = BlockIndex::build(&doc);
        let code = idx
            .blocks
            .iter()
            .find(|b| b.kind == BlockKind::CodeBlock)
            .unwrap();
        let html = render_with_defs(&doc, code);
        assert!(html.contains("data-src=\"0:17\""), "{html}");
    }

    /// `[^a b]:` 含空格标签不是脚注定义：该行仍作为普通段落可见，
    /// 引用退化成字面文本（不能拼出 `href="x"` 的坏链接），合法脚注编号不受影响。
    #[test]
    #[allow(non_snake_case)]
    fn 空格标签脚注不产生坏链接且编号正确() {
        let src = "甲[^a b] 乙[^b]\n\n[^a b]: 空格标签\n\n[^b]: B\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let defs = DocDefs::scan(src);
        assert_eq!(defs.footnotes.len(), 1);
        assert_eq!(defs.footnotes[0].label, "b");
        assert_eq!(defs.footnotes[0].ix, 1);
        for w in idx.blocks.windows(2) {
            assert!(
                w[0].end_byte <= w[1].start_byte,
                "块重叠：{:?}",
                idx.blocks
            );
        }

        let first = idx
            .blocks
            .iter()
            .find(|b| b.source(&doc) == "甲[^a b] 乙[^b]")
            .unwrap();
        let html = render_block(&doc, first, &defs);
        assert!(!html.contains("href=\"x\""), "拼出了坏链接：{html}");
        assert!(html.contains(">^a b</a>"), "应解析成链接定义：{html}");
        assert!(html.contains("href=\"#fn-b\""), "b 引用没解析：{html}");
        assert!(
            html.contains("data-footnote-ref>1</a>"),
            "b 应是 1 号：{html}"
        );
        assert!(!html.contains("data-sourcepos"), "{html}");

        let sp = idx
            .blocks
            .iter()
            .find(|b| b.source(&doc) == "[^a b]: 空格标签")
            .expect("空格标签行应成为可见的引用定义块");
        assert_eq!(sp.kind, BlockKind::RefDef);
        let sp_html = render_block(&doc, sp, &defs);
        assert!(sp_html.contains("空格标签"), "标签行不可见：{sp_html}");
    }

    #[test]
    fn crlf多行引用定义不因字节偏移落字符中间而panic() {
        for src in [
            "[a]:\r\n中",
            "[a]:\r\nhttp://example.com/a\r\n\r\n正文 [a]\r\n",
            "[a]:\r\nhttp://x\r\n  \"标题—中\"\r\n\r\n正文 [a]\r\n",
            "[a]:\r\nhttp://example.com/a\r\n中",
        ] {
            let doc = Document::new(src);
            let idx = BlockIndex::build(&doc);
            let defs = DocDefs::scan(doc.text());
            let _ = render_block(&doc, &idx.blocks[0], &defs);
            let last = idx.blocks.last().unwrap();
            let _ = render_block(&doc, last, &defs);
        }
        let src = "[a]:\r\nhttp://example.com/a\r\n\r\n正文 [a]\r\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let defs = DocDefs::scan(doc.text());
        let body = render_block(&doc, idx.blocks.last().unwrap(), &defs);
        assert!(body.contains("href=\"http://example.com/a\""), "CRLF 多行引用定义未生效：{}", body);
    }

    #[test]
    fn 用户自带footnotes_section不被cut_appended吞掉() {
        let src = "<section class=\"footnotes\" data-footnotes>hello</section>\n\nafter\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        assert_eq!(idx.blocks.len(), 2);
        let defs = DocDefs::scan(doc.text());
        let html = render_block(&doc, &idx.blocks[0], &defs);
        assert!(html.contains("hello"), "用户 HTML 被切掉：{}", html);
    }

    #[test]
    fn 引用容器里的代码围栏不是定义() {
        let src = ">~~~\n>[a]: http://example.com/a\n>~~~\n\n正文 [a]\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let defs = DocDefs::scan(doc.text());
        let last = render_block(&doc, idx.blocks.last().unwrap(), &defs);
        assert!(!last.contains("href=\"http://example.com/a\""), "容器代码围栏里的定义被误收：{}", last);
        assert!(last.contains("[a]"), "{}", last);
    }

    #[test]
    fn html块补data_src且单根不强加包裹() {
        let src = "<div class=\"x\">hello</div>\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let defs = DocDefs::default();
        let html = render_block(&doc, &idx.blocks[0], &defs);
        assert!(html.starts_with("<div data-src=\"0:26\""), "{}", html);
        let multi = "<div>a</div><div>b</div>\n";
        let d2 = Document::new(multi);
        let i2 = BlockIndex::build(&d2);
        let defs2 = DocDefs::default();
        let h2 = render_block(&d2, &i2.blocks[0], &defs2);
        assert!(h2.contains("md-html-block") && h2.contains("data-src=\"0:"), "{}", h2);
        let table = "<table>\n<tr><td>x</td></tr>\n</table>\n";
        let d3 = Document::new(table);
        let i3 = BlockIndex::build(&d3);
        let defs3 = DocDefs::default();
        let h3 = render_block(&d3, &i3.blocks[0], &defs3);
        assert!(h3.starts_with("<table data-src=\"0:"), "{}", h3);
    }

    /// R-13：脚注定义块自引用（一次 / 多次 / 非 ASCII）时 `<li>` 只能有一个 `value`。
    #[test]
    fn 自引用脚注定义value不重复() {
        for (label, enc, content) in [
            ("a", "a", "内容里引用自己[^a]".to_string()),
            ("a", "a", "自己[^a] 再[^a]".to_string()),
            ("笔记", "%E7%AC%94%E8%AE%B0", "自引用[^笔记]".to_string()),
            (
                "笔记",
                "%E7%AC%94%E8%AE%B0",
                "两次[^笔记][^笔记]".to_string(),
            ),
        ] {
            let src = format!("正文[^{label}]\n\n[^{label}]: {content}\n");
            let doc = Document::new(&src);
            let idx = BlockIndex::build(&doc);
            let defs = DocDefs::scan(&src);
            let def_block = idx
                .blocks
                .iter()
                .find(|b| b.source(&doc).starts_with(&format!("[^{label}]:")))
                .expect("找不到定义块");
            let html = render_block(&doc, def_block, &defs);
            assert!(
                html.contains(&format!("id=\"fn-{enc}\" value=\"1\"")),
                "{label}: 缺 value：{html}"
            );
            assert_eq!(
                html.matches("value=\"").count(),
                1,
                "{label}/{content}: value 重复：{html}"
            );
            assert!(
                !html.contains("value=\"1\" value=\"1\""),
                "{label}/{content}: {html}"
            );
            // 正文里的自引用仍保留（不能被当成占位项清掉）
            assert!(
                html.matches(&format!("href=\"#fn-{enc}\"")).count() >= 1,
                "{label}: 自引用链接丢了：{html}"
            );
        }
    }
}
