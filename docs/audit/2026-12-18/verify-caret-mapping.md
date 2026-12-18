# 光标-源码映射专项修复验证（UX-01 / B-08，2026-12-18 续）

## 问题回顾

旧 `web/src/caret.ts::align()` 是纯贪心双指针：源码与 DOM 文本对不上就跳过源码字符，跳过 >64 个就返回 `null`；于是：

| 场景 | 修复前实测（审查原报告） |
|---|---|
| `段落 [很长链接文字](https://…/超过64字符) 尾巴。` | 110 个源码偏移中 7 个 `sourceToDom/caretRect` 为 null；链接前后可见字符 `pointToSource` 全 null → `activateAt` 回退 offset 0，点「尾巴」插到段首 |
| `前文 ![图片](https://…长URL) 后文。` | 119 个偏移**全部** null，整段点不准/光标消失 |
| `x &copy; y &mdash; z` | DOM 是 `x © y — z`，贪心把 `&copy;`/`&mdash;` 解码字符错配到源码末尾：`map=[0,1,10,10,10,10]` |
| `\*word\*` / `<b>bold</b>` | 光标落到 `\` 之后 / 标签名中间，一打字转义失效、标签被毁 |

根因：(1) 对齐放弃阈值按连续跳过字符数算，长 URL/长属性必触发；(2) 没有识别实体、反斜杠转义、HTML 标签、链接目标/图片 alt 这些「源码与可见文本不同」的 token；(3) `deepestSrcEl` 选中无可见文本的 `<img>`/空 `<a>`，随后取不到 DOM 节点；(4) `sourceToDom`/`domToSource` 失败时不回退祖先。

## 修复内容

- 新增 `web/src/caret-project.ts`（纯函数，可 Node 测）：
  - `projectVisible(src)`：把源码投影成「可见文本 + 每个 UTF-16 code unit 的源码区间 [start,end]」。识别：
    - HTML4 全部 253 个命名实体 + 十进制/十六进制数字实体（含 emoji 多 code unit）；
    - 反斜杠转义（`\*`、`\\`、`\_`、`\[`…）与硬换行；
    - 原始 HTML 标签、注释、CDATA、声明（属性引号内 `>` 不误判）、自动链接（`<https://…>` 不误判成标签）；
    - 行内代码跨度（内部实体/转义保持字面；按反引号长度配对；首尾空格剥离规则）；
    - 图片（alt/URL 不可见整段跳过）、链接（只保留文字，按嵌套括号/引用/快捷语法解析）、强调/删除线/高亮标记；
    - 代理对与多 unit 实体用同一 span 原子化，避免光标落入半个字符。
  - `alignWithProjection`：投影与 DOM 文本完全相等时生成精确 `map`；否则 null。
  - `sourceOffsetToDomExact`：源码偏移 → 元素内 DOM 偏移；落在「最后一个可见字符之后、剩余语法里」（如链接 `](url)` 中）时吸附到字符之后，不会二分回字符之前。
  - `alignSource`：优先精确投影；不匹配（脚注合成编号、KaTeX、列表标记、Setext 等）回退旧贪心，并把 64 字符放弃阈值改为 `max(64, src.length+1)`（长 URL 仍可回退）；单块 >16384 字符跳过投影（病态未配对括号/星号的 O(n²) 防护，正常段落远小于此）。
- `web/src/caret.ts`：
  - `align()` 委托 `alignSource()`；
  - `sourceToDom`：优先投影 + `sourceOffsetToDomExact`；失败回退 `align` 二分；任何元素取不到 DOM 位置时**逐级向上**尝试祖先，不再直接 null；
  - `domToSource`：当前元素对齐失败/无结果时继续向祖先走；
  - `deepestSrcEl`：跳过无可见文本的 `[data-src]` 元素（`<img>`、空 `<a>` 等），让偏移落到段落/父级；但保留 root 作为最后候选；
  - `sourceToDom` 对 >16384 字符块同样跳过投影。

## 回归测试

### 1) Node 纯函数：`web/test/caret-align.test.ts`（已加入 `npm test`）

- 实体解码：`&copy;`/`&#169;`/`&#x1F600;`、非法实体不误解码；`&nbsp;`/`&lt;`/`&amp;` 等 253 个 HTML4 名。
- 反斜杠转义边界：`\*` 前后映射 `=反斜杠前 / * 后`（不会落在 `\` 与 `*` 之间）；`\\` 同理。
- 行内 HTML：`bold` 前映射到 `<b>` 之后，不落进标签名；`<span style="…>…` 长属性（含引号内 `>`）正确跳过；`&lt;b&gt;` 作为字面 `<b>` 保留；`<https://…>` 不被当 HTML 标签。
- 长 URL 链接/带 title 链接/长图：链接文字与前后文全程映射；URL 中包含与后文相同的字符（`[x](http://x/aaaa)aa`）不会提前匹配；图片 alt/URL 全部不可见。
- 行内代码、自动链接、强调/删除线/高亮、真实渲染混合段落（长链接+长图+实体+粗体）。
- 用真实 Rust 渲染输出生成 `web/test/caret-fixtures.json`；对 `longLink/longLinkTitle/longImage/entities/escapes/inlineHtml/mixed/inlineCode/autolink` 9 个目标 fixture 断言 `projectVisible(src).text === 渲染 DOM 文本` 且 `alignWithProjection` 非 null。
- 合成文本回退：`align('甲[^b] 后','甲1 后')` 不抛错；任务列表 fallback 可用。

### 2) 真 Chrome + 真实渲染 HTML：`web/test/browser/caret.html`（新增 84 条断言）

用 **真实 Rust `render_block` 的输出**（9 个目标 + 5 个 fallback fixture）挂真实 DOM + 真实 `caret.ts`，在 Chrome 中逐项测：

- 目标 fixture（longLink / longLinkTitle / longImage / entities / escapes / inlineHtml / mixed / inlineCode / autolink），每个 8 条：
  1. `projectVisible(src).text === visibleText(root)`；
  2. `align` map 长度正确；
  3. **0..src.length 每个源码偏移 `sourceToDom` 非 null**（旧：长链 7 null、长图 119 全 null）；
  4. **0..src.length 每个源码偏移 `caretRect` 非 null**（光标画得出来）；
  5. 每个可见字符边界的 `sourceToDom→domToSource` 往返不跳过当前字；
  6. **每个可见 DOM 边界 `domToSource` 都等于精确 map**（不同元素文字边界允许前 token 末尾或后字符起点两个合法位置）；
  7. **每个可见字符左缘 `pointToSource` 都落在该字符源码区间**（旧：长链/长图/实体大量 null 或段首/段尾）；
  8. 整段 `sourceRangeRects` 非空（跨块选区/查找高亮有 rects）。
- fallback fixture（taskLine / codeBlock / footnote / blockquote / setext），每个 2 条：
  - root 范围内每个偏移 `sourceToDom` / `caretRect` 非 null；
  - 每个可见边界的 `domToSource` 非 null 且留在 root 源码范围内（确保旧路径无回归）。
- 关键回归：长链「尾」`sourceToDom` 非 null，且 `align` 中「尾」对应源码 index。

### 3) 实跑结果

- `npm test`：**22 个脚本**全过（新增 `caret-align.test.ts`）。
- `npm run test:browser`：**151 条断言**全过（上一批 67 + 本次 84；0 失败）。
- `npx tsc --noEmit`、`npm run build` 通过。
- 测试命令：`npm test`、`npm run test:browser`；fixture 生成来源为真实 `src-tauri` lib 的 `render_block`（`/tmp/mo-probe`），非手写假 HTML。

## 未覆盖 / 限制（需知道）

- **生僻 HTML5-only 命名实体**（HTML4 之外的 `&NotEqualTilde;` 等）未进投影表；会回退旧贪心，极端时仍可能错位。常见实体、全部数字实体已覆盖。
- **单块 >16384 字符**不走投影（避免病态 O(n²)），回退旧贪心；正常段落/列表项远小于此。
- **原始 HTML 行内标签（`<b>`/`<span>`）没有展开标记**：点击/打字现在映射到标签内容内（不会插进标签名破坏标签）；但光标在标签内容开头按 Backspace 仍可能删到 `>`（与 Markdown 标记隐藏时的边界问题同源，`syncInlineReveal` 只展开带 `data-src` 的行内元素）。未在本批处理。
- **脚注编号/KaTeX 合成文本**仍走旧贪心/平表回退（未改其语义）；fallback 测试只保证不回归、不 null，不提升其精确度。
- 真实 Tauri WebKit 中文 IME + 长链接段落逐键输入未重新真机跑；本批证据是真实渲染 HTML + 真实 `caret.ts` + 真 Chrome DOM/布局测试。`domToSource` 在元素边界有两个合法位置（前 token 末尾 / 后字符起点），测试按区间允许，非 bug。
