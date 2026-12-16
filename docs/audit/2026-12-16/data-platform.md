# MarkEditor 数据安全 / 边界 / 导出 / 平台 / 测试缺口 审查报告

- 审查对象：`/Users/laoer/Documents/MarkEditor`，`main` 基线 `737c508`（位于 `fbada3b` 改版之后），工作树干净。
- 审查方式：只读审查（未修改仓库任何文件、未启动 app/Vite/Tauri 窗口、未使用网络）。运行 Rust lib 测试、前端测试、`tsc --noEmit`、`cargo check --lib`，并在 `/tmp/audit-data/` 写独立小脚本验证 `rustc` 切片 panic、`docx.rs` 导出行为、`tagsToFrontMatter` 输出、APFS 大小写行为。
- 审查日期：2026-12-16。报告：`/tmp/polish-audit/data-platform.md`；临时脚本与结果：`/tmp/audit-data/`。

## 运行过的测试 / 脚本与结果

| 项 | 命令 | 结果 |
|---|---|---|
| Rust 单元测试 | `cargo test --manifest-path src-tauri/Cargo.toml --lib` | **197 passed; 0 failed**（5.41s） |
| 前端单元测试 | `npm test` | 通过：virtual-fold 66764 次操作一致、inline-format ok、phase ok（3 个脚本） |
| 类型检查 | `npx tsc --noEmit` | 通过（exit 0） |
| Rust 编译告警 | `cargo check --manifest-path src-tauri/Cargo.toml --lib` | 3 warnings：`src/lib.rs:5` 未用 `PathBuf`；`src/app/history.rs:16` `MAX_VERSIONS` 未用；`src/app/history.rs:143` `snapshot_in` 未用（均只在测试里用） |
| 切片 panic 验证 | `/tmp/audit-data/slice_check.rs`（`rustc -O`） | 270000 字节中文串按 `&raw[..256*1024]` 切片：**panic**「end byte index 262144 is not a char boundary; it is inside '中'」 |
| DOCX 行为验证 | `/tmp/audit-data/docx_check.rs`（复制 `docx.rs` 为独立模块） | 无首尾 `|` 的表格输出 `<w:tr></w:tr><w:tr></w:tr>`（空行）；`![x](/tmp/.../secret.txt)` 的绝对路径文件内容被嵌入 docx（`abs path embedded: true`） |
| Front matter 验证 | `/tmp/audit-data/yaml_check.mjs`（import 仓库 `markup-edit.ts`） | 输出 `- a: b` / `- [x]` / `- true` / `- 2024` 未加引号；CRLF 文档混入 LF；以 `---` 开头的正文被误认 front matter |
| 大小写文件系统 | `/tmp/audit-data` 下创建 `a.md` | `/tmp/.../A.MD` `exists=True`（APFS 大小写不敏感） |

---

## P0

无已确认的 P0（无静默全库丢失/默认远程代码执行）。以下 P1 中 DP-02、DP-03 是数据丢失类，建议优先处理。

## P1

### [DP-01] 反向链接扫描在固定 256 KiB 处按字节切分 UTF-8，中文长文触发 Rust panic
- 严重度：P1（崩溃/功能不可用） · 置信度：**确认**
- 证据：`src-tauri/src/app/notes.rs:281-283`
  ```rust
  let text = if raw.len() > 256 * 1024 {
      &raw[..256 * 1024]
  } else { &raw };
  ```
  `rustc` 复现（`/tmp/audit-data/slice_check.rs`）：270000 字节的 `中` 串在字节 262144 处 panic（262144 = 3×87381+1，落在 3 字节汉字中间）。中文笔记在 256 KiB 附近几乎必然切开某个多字节字符。
- 现象与影响：笔记库中只要有一篇 >256 KiB 且该位置是中文/emoji 的 .md（不一定是当前文档），点击双链/反向链接刷新即触发 `find_backlinks` panic。同步命令 panic 会打断主线程命令处理；Tauri 下轻则命令失败、重则整个 WebView 进程退出。用户此时若正在编辑，未落盘修改只能靠草稿（而草稿又有 DP-03 的空窗）。
- 最小修复：改成 `raw.char_indices().take_while(|(i,_)| *i < 256*1024).map(|(i,c)| i+c.len_utf8()).last()` 或直接用 `raw.chars().take(...)` 找安全边界；或改为按行/`floor_char_boundary` 截断。加一条 >256 KiB 纯中文的单元测试。

### [DP-02] 应用回收站条目 ID 由「毫秒时间戳 + ASCII 化文件名」生成，同毫秒同名（中文名全部 ASCII 化为 `file`）互相覆盖
- 严重度：P1（数据丢失） · 置信度：**确认（代码推导 + 批量删除路径）**
- 证据：`src-tauri/src/app/trash.rs:68` `let id = format!("{now}-{}", sanitize(&name));`；`trash.rs:90-105` 把所有非 ASCII 字符过滤掉，中文文件名 stem 全变成 `"file"`；`trash.rs:69-75` `create_dir_all(&dir)` 后直接 `fs::rename(&src, &dest)`（Unix 上目标存在会静默替换；Windows 失败后回退 `fs::copy` 覆盖），`meta.json` 随后重写（`trash.rs:86`）。批量调用点：`src-tauri/src/app/s3_sync.rs:636` 在一个紧密循环中对多个本地文件调 `trash_path`，远端删除传播时一批中文名笔记可在同一毫秒内被移入回收站。
- 现象与影响：两篇「周记.md」「日记.md」同毫秒被移入回收站 → 同一目录 `{ms}-file/content`：先移入者的内容被后者覆盖且其 meta 被覆盖，回收站列表只剩一条，先移入的文件**永久丢失**。手工删除单文件几乎不撞，但目录同步批量回收、脚本/快速连续操作会撞；正是中文用户的主要场景。`restore()` 的恢复重名只到秒（`trash.rs:143`），同一秒恢复两条同路径条目也可能再覆盖。
- 最小修复：ID 加随机/递增后缀并用 `create_dir`（已存在则换 ID 重试，类似 `media.rs::write_new` 的 `create_new` 思路）；`meta.json` 写失败时回滚 `rename`（或先写 meta 再移内容），`trash_path` 返回失败前保证文件未离开原路径。补同毫秒批量回收测试（需把 `trash_root` 变成可注入参数）。

### [DP-03] 自动保存与崩溃草稿只在「最后一次编辑后空闲 N 秒」触发；连续打字期间永不写盘/写草稿
- 严重度：P1（数据丢失风险） · 置信度：**确认**
- 证据：`web/src/main.ts:1803-1809` `scheduleIdle()` 每次 `clearTimeout` 后按 `autosaveSecs > 0 ? autosaveSecs : 10` 重设；`main.ts:2991`、`3025`、`3065` 在每次 `applyEdit` 里调用 `scheduleIdle()`。`runIdle()`（`main.ts:2030-2037`）才执行 `writeDrafts()` 与 `runAutosave()`。README:64 写「崩溃草稿（自动保存关闭时也每 10 秒写草稿）」，实际是「距最后一次按键 10 秒」；且当自动保存设为 30/60s 时，草稿间隔也一起被拉到 30/60s（`scheduleIdle` 用同一个 `autosaveSecs`）。
- 现象与影响：用户连续写作超过 10 秒（长文写作的常态，输入法组字/连续键击不断刷新定时器）→ 自动保存一次都不触发、草稿一次都不写；此时崩溃/断电/被系统杀掉，磁盘是旧内容且草稿也是旧内容或不存在。改版后 README 把崩溃草稿当数据安全兜底，这条使兜底在最需要时失效。
- 最小修复：把「草稿/自动保存周期」与「空闲防抖」解耦：进入脏状态时启动固定周期定时器（如每 10s 写草稿，autosave 到点即存），不要在每次 `applyEdit` 重置；或保留防抖但加 `maxWait`（例如 10s）强制落一次。补前端测试：模拟连续 30s 每秒一次 edit，断言写草稿至少 2 次。

### [DP-04] S3 目录同步：远端 key 以 `/`（或盘符）开头可写到同步根目录之外
- 严重度：P1（安全边界/任意文件覆盖） · 置信度：**确认（代码路径明确；依赖远端对象 key）**
- 证据：`src-tauri/src/app/s3_sync.rs:563-577` 仅过滤 `rel.is_empty() || rel.contains("..")`；`rel` 来自 `key.strip_prefix(prefix)`（prefix 为空时就是整个 key）。下载循环 `s3_sync.rs:703-729`：`let local = root.join(rel); ... atomic_write(&local, &bytes)`。Rust `Path::join` 遇到绝对路径会替换左侧 → key `/home/user/.config/autostart/x.md` 会被写到 `/home/user/...`；Windows 上 `C:\...`/`\...` 同理。`collect_local_files` 不扫描 root 外，但远端循环没有 `canonicalize`/根目录包含校验（对比 `media.rs::contained`、`notes.rs::under_root` 都有校验）。
- 现象与影响：共享桶、被污染的桶、或他人/其他工具用前导 `/` 上传的对象，在下一次「同步笔记目录」时会在同步根目录之外创建/覆盖 `.md/.png/.jpg/.svg/.pdf` 等任何可写位置（例如启动项、其他笔记库）；攻击者可借此写任意内容到用户目录。另外反斜杠在 Windows 上也是分隔符（`rel.contains("..")` 拦不住 `..\\` 吗？`..` 子串仍能拦住 `..\\`，但拦不住前导 `\\` 或 `C:`）。
- 最小修复：下载前把 `local` 规范化（父目录不存在时先基于 `root.join` 逐段校验），要求每个 `Component` 都是 `Normal`（拒绝 `RootDir`/`Prefix`/`ParentDir`/空段），并对已存在父目录做 `canonicalize` + 前缀校验；把 `rel` 先 `replace('\\', "/")` 再按 `/` 分段验证。补 key 为 `/abs.md`、`a/../../b.md`、`C:/x.md` 的测试。

### [DP-05] Word 导出会读取并嵌入任意绝对路径的本地文件（≥ 不可信 .md 导出时的数据外带）
- 严重度：P1（安全/隐私） · 置信度：**确认（已用 `docx_check` 复现）**
- 证据：`src-tauri/src/app/docx.rs:481-524`：
  - `image_or_text_url` 对任何 `![alt](url)` / `<img src>` 调 `resolve_image`；
  - `resolve_image`（`docx.rs:517-525`）只拒绝空、含 `..`、`http://`、`https://`；`let p = doc_dir.join(url.trim()); if p.is_file() { Some(p) }`。Unix 上 `doc_dir.join("/Users/me/.ssh/id_rsa")` 直接得到绝对路径并 `std::fs::read`（`docx.rs:488-489`），仅限制 8 MB、最多 20 张。扩展名不是 png/jpg 时被改名成 `imageN.png` 塞进 zip 的 `word/media/`。
  - 实测 `/tmp/audit-data/docx_check.rs`：`export_docx("![x](/tmp/.../docx_check_secret.txt)", "/tmp/none")` 输出字节中包含 `TOP-SECRET-CONTENT`。
- 现象与影响：打开一份第三方 Markdown（例如下载的模板、收到的稿子），执行「导出 Word…」时文档里写的 `![](/Users/laoer/.ssh/id_rsa)`、`![](/Users/laoer/.zshrc)` 等会被静默塞进 .docx；用户把导出件发出去即泄露本机文件。与 `media.rs` 只允许文档目录内图片的策略不一致。
- 最小修复：照 `media.rs::read_image_in_doc` 做 canonicalize + 必须在 `doc_dir` 之下（以及扩展名白名单 png/jpg/jpeg/webp/gif）；拒绝绝对路径和符号链接逃逸。补「绝对路径/../符号链接不嵌入」测试。

## P2

### [DP-06] 重命名 / 另存为后，历史版本、笔记标签星标、草稿、同步状态仍挂在旧路径上
- 严重度：P2（功能数据看似丢失/错位） · 置信度：**确认**
- 证据：
  - `src-tauri/src/lib.rs:564-613` `rename_document` 只 `fs::rename` 并改 `s.path`；前端 `main.ts:4049-4082` 只迁移 recent/reading/sessionStorage。历史目录键 = `sha256(path)`（`history.rs:61-74`）；笔记元数据键 = canonical path（`notes.rs:39-58`、`223-244`）；S3 状态键 = canonical path（`s3_sync.rs:382-387`、`582`）；草稿键 = FNV(path)（`main.ts:1812-1822`）。
  - `save_document_as`（`lib.rs:512-560`）同样只改 `s.path`；`doSaveAs`（`main.ts:3940-3968`）不删旧草稿。
- 现象与影响：用户把 `笔记A.md` 改名为 `笔记B.md` 后：版本历史面板（`history_list` 按新路径）显示空，旧快照留在应用数据里无人可见；之前加的标签/星标在书架里消失（notes-meta 仍是旧路径键）；若恰好有未保存草稿，旧草稿键残留；重新新建一个同名旧文件会「继承」旧标签/星标/旧版本列表。另存为到库内新路径同样丢标签星标。
- 最小修复：在 Rust `rename_document` 中同步迁移 history 索引目录、notes-meta 键、draft 键（或统一把三者改为文件内容/稳定 ID）；`save_document_as` 明确文档语义（复制标签？）并清理旧草稿；前端保存后统一刷新 library。

### [DP-07] 仅大小写重命名静默无效 / 误报同名；带点文件名不补 `.md`
- 严重度：P2 · 置信度：**确认（APFS 实测 + 代码推导）**
- 证据：`src-tauri/src/lib.rs:584-594`：`dest = parent.join(name)`；`if dest.extension().is_none() { dest.set_extension("md") }`；`new_key_preview = canonical_key(&dest)`；`if new_key_preview == old_key { return Ok(old_key); }`；`if dest.exists() { return Err("同名文件已存在") }`。而在大小写不敏感卷（macOS APFS 默认、Windows NTFS，`/tmp/audit-data` 实测 `A.MD` 与 `a.md` 同文件）：
  - 若 `canonicalize(A.md)` 返回磁盘实际小写 `a.md` → `new_key_preview == old_key` → 静默 `Ok(old_key)`，前端显示「已重命名 · a.md」但文件没变；
  - 若保留输入大小写 → `dest.exists()` 为 true → 报「同名文件已存在」。
  两种实现行为下大小写重命名都失败。
  - `dest.extension().is_none()` 对 `v1.2` / `2026.01.01` 认为扩展名是 `2` / `01`，不会补 `.md`，重命名后成为非 Markdown 文件，笔记库/同步/拖放不再识别（`notes.rs:113` 只认 md/markdown/mdown）。
- 现象与影响：用户想改 `readme.md` → `README.md` 无法完成；给文件改名成 `周记.2026` 后文件从笔记库消失（仍可手动打开，但所有列表/同步扩展名过滤失效）。
- 最小修复：先判断 `src` 与 `dest` 是否 `same_file`（或规范化父目录后比较）；允许仅大小写变更（macOS 用两步 rename，Windows 直接 rename）；补扩展名时检查整个文件名（或要求用户显式带 `.md`），并提示最终文件名。

### [DP-08] 保存前外部修改检测：mtime 与长度都相同就直接放行，不比对内容指纹
- 严重度：P2（可能静默覆盖外部修改） · 置信度：**确认（逻辑），触发依赖文件系统/工具**
- 证据：`src-tauri/src/app/files.rs:133-152` `ensure_disk_current`：`if stamp.mtime == mtime && stamp.len == meta.len { return Ok(()); }`；只有 mtime 或 len 变了才 `fs::read` 计算 FNV 比对。注释说「只改了修改时间也算一致」。
- 现象与影响：外部工具改写了内容但保持长度和 mtime（`rsync -t`/云盘/同步软件保留 mtime、备份还原、`touch -r`、粗粒度时间戳文件系统如 FAT/exFAT 2 秒精度内同长度改写）→ 保存时走快路径直接覆盖外部改动，`ensure_disk_current` 的哈希兜底不会执行。粗时间戳卷上「读取 → 外部同长度改写 → 本应用保存」在 2 秒窗口内必然发生。用户以为冲突保护生效，实际静默丢外部更改。
- 最小修复：当 `stamp.len == meta.len` 时始终读盘比对 `fingerprint`（读盘本来在保存路径上可接受，或至少 mtime 相等/粗糙时也校验）；只有 `len` 不同才可用 mtime 快速失败。补「同长度、mtime 不变、内容改变」测试。

### [DP-09] `atomic_write` 的临时文件名只用进程 pid，同进程并发写同一目标会互踩
- 严重度：P2（罕见但会写坏/失败） · 置信度：**确认（代码推导；并发来自 async/spawn_blocking）**
- 证据：`src-tauri/src/app/atomic.rs:15-17`：`tmp_name = "{file_name}.{pid}.tmp"`，同一进程的所有写入者共用。`sync_root` 通过 `spawn_blocking` 在后台运行（`lib.rs:377-387`），期间用户仍可保存正在编辑的同一文件（`save_document` → `atomic_write`，`lib.rs:496-507`），两者都写 `notes/x.md.<pid>.tmp`；`save_state`/`snapshot`/草稿也可能交错。双方 `File::create` 同一临时文件（截断），一方 `rename` 后另一方的 `write_all` 写到新 inode/可能报错；也可能把内容交错成半成品（虽然最终 rename 只保留一份）。另外没有清理残留 `.tmp`、没有 fsync 父目录（掉电后 rename 可能未持久化）。
- 现象与影响：目录同步大库时继续写作并保存/自动保存，可能出现保存报「写入失败」、历史索引或同步状态 JSON 损坏（`save_state` 失败被吞或覆盖）。`history` 索引损坏后 `load_index` 回退空索引（`history.rs:84`）→ 历史列表清空。概率低但场景真实。
- 最小修复：临时名加入原子递增计数 + 时间戳/随机串（或 `tempfile`-style `create_new` 循环）；`atomic_write` 成功后 `sync_all` 父目录（unix）；失败清理自己的唯一临时文件。补线程并发写同一路径的单测。

### [DP-10] 「PDF 纸张与边距」设置只对 Linux / 系统打印对话框生效；macOS、Windows 直出 PDF 硬编码 A4 与固定边距
- 严重度：P2（设置承诺不生效） · 置信度：**确认**
- 证据：
  - 设置 UI：`web/src/ui.ts:994-1010` 存储 `md-pdf-paper` / `md-pdf-margin`，提示「打印和导出 PDF 会沿用这里，不用每次重选」；README:88「PDF 带当前配色、页眉和目录，纸张与边距在设置里记住」。
  - 前端 `exportPdfDirect`（`main.ts:4673-4698`）把 `paper/margin` 只拼进 `html` 传给 Rust；`rememberedPage` 默认 16mm（`main.ts:4646-4654`）。
  - Windows 分支 `lib.rs:679-773` 忽略 `html`，`SetPageWidth(8.27)`/`SetPageHeight(11.69)`、四边 `0.55in≈13.97mm` 写死（`lib.rs:726-731`）。
  - macOS 分支 `lib.rs:776-840` 同样 `let _ = html;`，`createPDFWithConfiguration(nil, ...)` 不带任何纸张/边距；`style.css:3012-3015` 的 `@page` 写死 `A4`、`14mm 13mm`（与设置默认 16mm 也不一致）。
  - 只有 Linux `pdfHtml`（`main.ts:4700-4708`）和 `printDocument`（`main.ts:4656-4664`）用到了设置值。
- 现象与影响：用户在设置里选 Letter / 12mm / 24mm 后点「导出 PDF」，macOS/Windows（两大主平台）产物仍是 A4、约 14mm/13mm 固定边距；改成 Letter 打印预览在系统「打印…」里生效，直出 PDF 却不变，且界面明确宣称会沿用。页眉/目录：直出 PDF 依赖 `preparePrintStage` 注入的 `pdf-head` 与 `[[toc]]` 替换（只对使用当前页面的 mac/win 生效），Linux 的 `pdfHtml` 也带 stage innerHTML；但纸型只对 Linux 生效。
- 最小修复：Windows `PrintToPdf` 的 PrintSettings 按 `paper/margin` 换算传入；macOS 用带 `WKPDFConfiguration.rect`/或生成临时打印页并设置页面尺寸的方式，或至少在 UI 按平台标注「仅打印生效」；把 `style.css` 的 `@page` 与默认设置统一。加平台条件单测/文档。

### [DP-11] 「打印…」用导出 HTML（相对图片路径 + 未渲染公式/高亮）写入 about:blank iframe，打印必然丢本地图片与公式
- 严重度：P2（导出/打印质量） · 置信度：**确认（代码推导）**
- 证据：`main.ts:4656-4664` 取 `doc_html`（= `app::export::export_html`）；`exporter.ts:19-47` `doc.open(); doc.write(html); doc.close(); print()`，未注入 `<base>`，也没有把图片转 data/blob；`export.rs:1-4` 注释明说图片「仍用文档里的相对路径（导出到文档旁边时才看得到图）」。iframe 的文档 URL 继承应用 origin，`cat.png` 相对应用根解析而不是文档目录；此外 `export_html` 由 Rust `render_block` 生成，`data-math-style` 公式只剩裸 TeX 文本、Mermaid 只是代码块、`.hl-*` 高亮没有样式（`export.rs:12-70` 无 `.hl-*`/KaTeX CSS）。
- 现象与影响：任何含本地相对图片的文档走「打印…」→ 系统打印对话框/另存 PDF，图片全部裂开/缺失；公式变成 `e=mc^2` 之类的 TeX 源码，代码块无高亮。Linux 无 Chrome 回退到打印时同样；macOS/Windows 直出 PDF 则走前端舞台能正常渲染（两条路径产物不一致）。README:88 说「另有打印…」，用户会把它当 PDF 替代。
- 最小修复：`printDocument` 改用与直出 PDF 相同的 `preparePrintStage` 或把 `doc_html` 中本地图片替换为 data URL（复用 `read_doc_image`）并渲染 KaTeX/高亮；最省事是在 print 前用前端舞台序列化 HTML（含 KaTeX 样式）到 iframe，而不是用 Rust `export_html`。加自检：含本地图和公式的文档打印 iframe 中 `img.src` 为 data:、`.katex` 存在。

### [DP-12] HTML 导出被称为「自包含」，实际图片是相对路径、公式退化成裸 TeX、代码失去高亮
- 严重度：P2（README/导出承诺不一致） · 置信度：**确认**
- 证据：`README.md:88`「自包含 HTML」；`main.ts:4539-4548` `export_html_file`；`export.rs:1-4` 明确「自包含指的是样式，不含二进制」，图片相对路径；`export.rs:73-98` 只把 `render_block` 结果做 `sanitize_html`；`render_block` 对 `$$..$$` 输出 `<span data-math-style="…">`/`<div data-math-style="display">`（由 `options()` 的 `math_dollars` 生成），前端 `render-math.ts:77-84` 靠 `[data-math-style]` 接管，而 `export.rs:296-320` 的 `attr_ok` 不保留 `data-math-style` → 导出件只剩纯文本 TeX；`highlight.rs:3-8` 明说高亮只输出 `hl-*` 类、颜色由前端 CSS 提供，`export.rs` 的 CSS 没有 `.hl-*` 规则。
- 现象与影响：把导出的 HTML 发给同事或移到别的目录：相对路径图片全丢；数学公式显示为 `x^2`、`\frac{a}{b}` 等源码；代码块没有语法高亮（仅等宽字体）；Mermaid 图显示为代码块。与「自包含」的直观承诺不符。
- 最小修复：要么把标题改为「样式内联 HTML（图片需同目录）」，要么导出时把本地图片按 `> ` 到 data URL、把 KaTeX 渲染结果与样式（或至少 pre-render）和高亮颜色 CSS 一起内联；最低成本是 README 改写并明确限制。另 `export.rs` 可保留 `data-math-style` 并提供 fallback 说明。

### [DP-13] Linux 直出 PDF：把 WebView 的 `blob:` 图片和无样式 KaTeX/高亮 HTML 交给独立 headless Chrome，产物缺图缺样式
- 严重度：P2（Linux 平台导出） · 置信度：**确认（代码推导；未在本机跑 Linux）**
- 证据：`main.ts:7299-7344` 本地图片被设为 `img.src = URL.createObjectURL(new Blob(bytes))`（`blob:http://tauri.localhost/...`）；`exportPdfDirect` 在 `main.ts:4700-4708` 用 `stage.innerHTML` 拼 `pdfHtml`，`<style>` 只有 `@page`、body 字体/颜色和 `img,svg,table{max-width:100%}`，没有 `katex.min.css`，也没有 `style.css` 的代码高亮/标题/表格/引用规则；`lib.rs:843-885` 把该 HTML 写到 `/tmp/mo-pdf-{pid}.html` 后执行 `google-chrome --headless --disable-gpu --print-to-pdf=... /tmp/file.html`（另一个进程、`file://` 源，无法访问 WebView 进程内的 blob URL）。
- 现象与影响：Linux 用户按 README 使用 Chrome/Chromium 直出 PDF 时：本地图片裂图/空白；公式是未带 KaTeX CSS 的 `.katex` HTML（排版错乱）；代码块失去配色（`.hl-*` 无 CSS）；页面只有默认标题/段落样式，与编辑器所见不符。`preparePrintStage` 里做的 `renderMath`/`renderDiagrams`/`resolveLocalImages` 对 Linux 路径基本白做。
- 最小修复：Linux 也改为在 WebView 内用 `window.print()`/前端渲染后 `createObjectURL` 转 data URL，或 `html` 内联 `katex.min.css`+高亮 CSS 并把图片转 base64；否则至少在 README/设置中降级说明 Linux 仅支持「打印…」。加 Linux 构建产物的 smoke 检查（存在 Chrome 时实际跑一次并断言图片/公式）。

### [DP-14] 分页 PNG 后续页自动写到 `<stem>-2.png…`，静默覆盖同目录已有文件；中途失败留下半套页面
- 严重度：P2（数据覆盖） · 置信度：**确认**
- 证据：`src-tauri/src/lib.rs:950-978`：用户只选一次保存路径 `path`；`pages[0]` 写到 `path`，`pages[1..]` 直接 `parent.join(format!("{stem}-{}.png", i + 1))` 并 `atomic_write`，不检查是否已存在、不二次确认、不返回完整文件列表（只返回首张路径）。`main.ts:4568-4576` 仅提示「已导出 N 张 PNG · 首张路径」。
- 现象与影响：用户已有 `report-2.png`/`report-3.png`，导出 3 页分页 PNG 到 `report.png` 时，旧的同目录 `report-2.png`、`report-3.png` 被直接覆盖，无提示；`report-2.png` 可能是另一份重要图片。写到第 2 页失败时第 1 页已存在、`doExport` 只报错且用户不知道哪些页已落盘。
- 最小修复：保存前检查所有目标名是否已存在，存在则提示/改用带时间戳后缀；全部写完后返回文件列表；或每页单独走保存对话框/在首张保存目录写子文件夹。补已有 `-2.png` 的测试。

### [DP-15] 未命名文档恢复/另存为后草稿永不删除，欢迎页永久堆着「未命名 · 未保存」；只列最近 5 条且无删除入口
- 严重度：P2（数据残留/重复与困惑） · 置信度：**确认**
- 证据：
  - 草稿键：`main.ts:1812-1822` `untitled-${t.id...}`（未命名）或 `p${fnv32(path)}`。
  - `doSaveAs`（`main.ts:3940-3968`）保存成功、路径换成新路径后，**没有** `delete_draft` 调用；仅 `saveTab` 对「已有路径」的分支会 `delete_draft({key: draftKey(t)})`（`main.ts:1214`），此时新路径的 FNV 键与 `untitled-tN` 不同，旧未命名草稿永远不会被清理。
  - `openUntitledDraft`（`main.ts:6357-6366`）恢复后也不删草稿（t.restoredPending=true），靠后续保存清理，而上述路径又清不到。
  - `drafts.rs:104-131` `list_untitled` 只返回 `mtime_ms` 最新的 5 条（`truncate(5)`），`main.ts:6311-6343` 全列在欢迎页；没有删除/忽略入口。`onCloseRequested` 里对未命名脏文档选「不保存」后草稿仍留在磁盘（由 `writeDrafts` 提前写入）。
- 现象与影响：用户新建未命名文档写几段 → 另存为 `笔记.md`；下次启动欢迎页仍显示一条「未命名 · 未保存」旧草稿，点开恢复并按同样的内容再存一份；每发生一次就多一条，超过 5 条后较早的真实未命名草稿被 `truncate(5)` 隐藏（列表按最新排序，旧草稿无法在 UI 里找回/删除）。
- 最小修复：未命名草稿在用户选「另存为」成功后按 `untitled-…` 键删除（前端记录来源 key）；`openUntitledDraft` 在保存成功时同步删；`list_untitled` 返回全部或提供「更多/删除」入口；`onCloseRequested`/`closeTab` 的「不保存」对未命名文档明确是否保留草稿并提示。

### [DP-16] 标签/星标只写应用数据 `notes-meta.json`，`notes::list` 不读 front matter；README「标签写进文首 front matter（可随文件带走）」未兑现
- 严重度：P2（数据可携带性/承诺不一致） · 置信度：**确认**
- 证据：`notes.rs:46-58` `meta_path()` 固定为 `settings_path` 同目录 `notes-meta.json`；`list()`（`notes.rs:67-78`）与 `card()`（`126-151`）的 tags/starred **只**来自 `meta.get(&key)`；`title_preview`（`162-191`）只跳过 `---` 行，完全不解析 YAML front matter。写 front matter 的实际路径：设置页加/删标签 → `onSetDocTags`（`main.ts:4792-4812`）先 `applyDocumentText(t, tagsToFrontMatter(text, tags))` **只改编辑器内存文本**（不落盘，需用户再保存），随后 `updateNote` 写 `set_note_meta` 立刻持久化到 `notes-meta.json`；另一个「写入文件开头」按钮（`web/src/ui.ts:670-679` → `main.ts:4785-4791`）同样只改内存。星标只有 `updateNote`/`set_note_meta`（`main.ts:4462-4472, 4494`），从不写 front matter。`library.ts:24` 的 `onTags` 回调在 `library.ts` 内没有任何调用点（`main.ts:658` 传了但实际不使用，死回调）。README:64 写「标签写进文首 front matter（可随文件带走，可撤销）」。
- 现象与影响：把笔记文件拷到另一台机器/另一个用户/移动端、或仅用 git 同步文件时，标签和星标全部丢失；即使文件里已有 front matter `tags:`（用户手动改、或设置了但在崩溃/放弃保存前未落盘），本应用重新扫描也不认（只认 notes-meta.json）。反过来，用户加完标签看到设置页已显示、以为写进了文件，实际点「不保存」关闭后笔记文件没有标签，而 notes-meta 里却留着，换机就消失。星标在任何情况下都不随文件走。用户对「标签随文件走」的预期与实现不符；只有应用数据目录里的一份 JSON 才是真相。
- 最小修复：`notes::list` 解析 YAML front matter 的 `tags` 并与 notes-meta 合并（以文件为准或明确优先级）；`onSetDocTags` 加上「立即保存」或明确提示「需保存才写入文件」并让标签持久化与文件一致；星标要么也写 front matter，要么 README 明说仅本机；删除死的 `onTags` 回调；README 改成真实行为。补 front matter 读写往返测试。

### [DP-17] `notes-meta.json` 只增不减：删除/移出库/重命名/换笔记目录后旧条目残留，同名新文件继承旧星标标签
- 严重度：P2（陈旧数据/错误状态） · 置信度：**确认**
- 证据：`notes.rs:223-244` `set_meta` 只在 `tags.is_empty() && !starred` 时删除当前 key；`notes::list` 不清理不存在或不在 root 下的 key；没有任何地方在 `trash_file`/`rename_document`/换 `notes_root` 时清理或迁移。`load_meta` 全量读、`save_meta` 全量写（`notes.rs:46-58`），无锁/无版本。
- 现象与影响：给 `草稿.md` 加星标 → 删除/移出笔记库 → 之后新建同名 `草稿.md`（同步或手建）→ 自动变成星标/带旧标签，用户以为标签跟着内容走。切换 `notes_root` 到另一个目录时旧目录条目永久留在 JSON 中；长期使用 JSON 无限增长。若将来改为 front matter 合并，这还会成为错误标签来源。
- 最小修复：在 `trash_path`、`rename_document`、`set_notes_root` 中同步维护 keys；`list_notes` 时按 root 过滤并可选清理不在库内的条目；条目加文件内容指纹/首次 seen 时间，避免同路径新文件继承。补删除→同名重建的测试。

### [DP-18] 笔记库扫描 2000 条 / 8 层深度静默截断；任一子目录权限不足或消失则整库列表失败
- 严重度：P2 · 置信度：**确认**
- 证据：`notes.rs:18` `MAX_NOTES = 2000`；`notes.rs:87` `if depth > 8 || out.len() >= MAX_NOTES { return Ok(()); }`；`notes.rs:90` `let entries = std::fs::read_dir(dir).map_err(...)?;`（`?` 直接冒泡）。`walk` 按 `read_dir` 原始顺序收满 2000 个即停，之后再按 mtime 排序，因此被丢的不一定是最旧；无任何返回字段告诉前端已截断。`list_notes`/`list_folder_notes` 都调用它（`lib.rs:314-324`、`1031-1040`）。
- 现象与影响：笔记库 >2000 篇时只显示任意 2000 篇，其余在书架/搜索/最近中不可见且用户毫不知情（新建的笔记也可能不出现）；深度超过 8 的子目录被默默忽略。库中存在一个无权限/正在同步中消失的子目录（macOS 受保护目录、临时断挂载）时 `read_dir?` 让整个 `list_notes` 报错，书架整棵树空白（前端 `main.ts:4438-4440` 只把错误写到状态栏），用户会以为笔记全丢了。
- 最小修复：`walk` 对 `read_dir` 错误改为跳过该目录并记录 warning；返回 `{cards, truncated, total?}` 或把限制写进 README/UI 提示；按 mtime 排序应在截断前或显式说明按扫描顺序；上限调大/分页可按需。

### [DP-19] 版本回收站会被「保留天数」清理；README 称删除进版本回收站「不占名额，可以再放回」
- 严重度：P2 · 置信度：**确认**
- 证据：`history.rs:107-128` `prune` 先执行按天清理（`if days > 0 { while idx.versions.len() > 1 && last.ts < cutoff { pop; remove_file } }`），该循环不检查 `trashed`；尽管 `prune` 的份数清理（118-126）特意跳过 `trashed`。README:92「删除版本会进版本回收站，不占「每个文件保留 N 版」的名额，可以再放回」。
- 现象与影响：用户设置「保留天数」（如 30 天）后，回收站里 30 天前手动删除的版本在下一次保存快照时被静默物理删除，再也无法 `history_untrash` 放回。`history_days=0`（默认）时回收站里的版本永不被清理，与份数无关地无限占用应用数据磁盘（每个文件最多保留 100 个活跃 + 任意多回收站版本）。
- 最小修复：按天清理同样跳过 `trashed`（或给回收站单独保留策略并告知用户）；在 UI 文案说明回收站是否受天数限制。补 `prune` 在天数模式保留 trashed 的测试。

### [DP-20] `tagsToFrontMatter` 不转义 YAML、不统一换行；以 `---` 开头的正文被误当 front matter 改写
- 严重度：P2（写坏文档语义） · 置信度：**确认（脚本输出）**
- 证据：`web/src/markup-edit.ts:278-297`：
  - `const body = tags.map(t => \`  - ${t.replace(/\n/g, '')}\`).join('\n')`——只有换行被剥离，没有 YAML 引号/转义。实测标签 `a: b`、`[x]`、`true`、`2024`、`a #b` 分别成为映射/序列/布尔/数字/注释截断，而不是字符串。
  - 已有 CRLF front matter 时输出 `"---\r\ntags:\n  - 日记\n\ntitle: t\r\n---\r\n..."`：块内是 LF、文档其余是 CRLF，还多一个空行（`fm` 从 `text.slice(4, end)` 取出时带了首 `\n`）。
  - 文档若以 `---\n`（水平分割线）开头、后面还有另一个 `---`，会被 `indexOf(\`${nl}---\`, 3)` 认作 front matter 边界：实测 `---\n\n正文\n\n---\n\n结尾\n` 加标签后变成 `---\ntags:\n  - x\n\n正文\n\n---\n\n结尾\n`，原本的正文被塞进 front matter、不再是正文。
- 现象与影响：在设置里点「写入文件开头」加带冒号/中括号/纯数字/` #` 的标签，会让 front matter 变成错误类型的 YAML（外部工具/将来解析时标签对不上或直接解析失败）；CRLF 文档被引入混合换行；只有分割线的文档会被改坏渲染结构。
- 最小修复：统一 LF/CRLF（沿用文档主换行），对每个 tag 做 YAML double-quote 转义（`\` 和 `"` 转义、控制字符拒绝）；仅在文件首行是 `---` 且下一段闭合 `---` 在合理 YAML 范围（且不含明显正文结构）时才替换；无法确定时提示用户而非强行改写。补边界测试（上面的 YAML 特殊标签、CRLF、水平线开头）。

### [DP-21] 自动更新：`download_update` 用同步命令做阻塞下载，冻结 UI；>200MB 检查在整包进内存之后；下载后直接打开安装包
- 严重度：P2（稳定性/安全体验） · 置信度：**确认**
- 证据：`src-tauri/src/lib.rs:1049-1086` `#[tauri::command] fn download_update(...)` 是**同步**命令（Tauri 同步命令在主线程执行），内部 `reqwest::blocking::get(&url)?.bytes()` 无超时、无进度、整包读入 `Vec<u8>` 后才 `if bytes.len() > 200_000_000 { return Err("安装包太大") }`（`1073-1075`）。下载完按平台 `open` / `cmd /C start` / `xdg-open` 直接启动安装包（`1077-1084`），前端仅显示「已下载到 …」（`main.ts:6766-6775`）。另 `checkUpdates` 仅比较 `latest !== cur`（`main.ts:6760-6763`），当前版本比最新 Release 新时也会提示「有新版本」并下载旧版安装包。
- 现象与影响：点击「下载」后整个窗口无响应、无法取消（大安装包几十 MB，慢网几十秒）；恶意/错误的大文件可先吃满内存（OOM）再被大小检查拒绝；下载的未签名安装包被自动打开/执行，用户没有「只下载不打开」选择（README 说未签名）。版本号领先（如 main 已是 0.3.0 而最新 Release 仍 v0.2.5）时被劝降级。
- 最小修复：改成 `async` + `spawn_blocking`、流式下载并限制字节数/超时/取消、先检查 `Content-Length`；下载后只提示路径由用户决定是否打开；版本比较用 semver（`app_version` 与 `tag_name`）且只在新版更大时提示。补下载大小限制/版本比较纯函数单测。

### [DP-22] 多文件打开（argv / Finder 多选 / 拖入多个 / 热启动）只打开第一个；拖放只认 `.md/.mdown`，拒绝 `.markdown/.mkd`
- 严重度：P2 · 置信度：**确认**
- 证据：
  - `lib.rs:1497-1515` 单实例回调把 `files` 全部加入 pending，但只 `emit("open-request", files[0])`；`lib.rs:1634-1653` macOS `RunEvent::Opened` 也只发 `files[0]`；`main.ts:7511-7514` 收到事件后立刻 `take_pending_paths` **丢弃队列**并只 `openPath(event.payload)`；`main.ts:730-735` 冷启动也只取 `pending[0]`，其余从未打开（`listenOpenRequests` 再次 `take_pending_paths` 时队列已空）。
  - `main.ts:7489-7500` 拖放用 `/\.md(own)?$/i` 选一个 `paths.find`，仅打开第一个；`.markdown`/`.mkd` 不匹配 → 落入「只支持打开 Markdown 文件」提示（而文件对话框过滤器 `lib.rs:189` 与 `tauri.conf.json` fileAssociations 都包含 `markdown`/`mkd`）。`main.ts:4132-4146` `openPath` 在打开新标签前还会对当前脏标签问保存，即使新文件会开新标签。
- 现象与影响：用户在 Finder 多选若干 .md 右键「打开方式 → 墨」、或一次拖入多篇笔记、或命令行传多个文件，只有第一篇打开，其余无提示丢失；拖入 `.markdown` 文件明确提示「只支持 Markdown 文件」与实际支持不符。
- 最小修复：所有入口遍历 `files`/`paths` 逐个 `openDoc(p, true)`（去重，按序）；`openPath` 不询问现有脏标签（新开标签不覆盖）；拖放正则改为与扩展名白名单一致的 `/\.(md|markdown|mdown|mkd)$/i` 并循环处理所有 Markdown 路径。补多文件 argv/多路径拖放逻辑测试（可抽纯函数）。

### [DP-23] 文件回收站不是「系统回收站」：实际移到应用数据目录；卸载/清配置后文件不可恢复，确认框与 README 均称系统回收站
- 严重度：P2（用户预期/可恢复性） · 置信度：**确认**
- 证据：`trash.rs:30-35` `trash_root() = settings_path().parent()/trash`（Windows `%APPDATA%\MarkEditor\trash`、macOS/Linux `~/.config/markeditor/trash`），`trash_path` 是 `fs::rename` 到该目录；没有调用系统废纸篓（`trash`/`osascript`/`SHFileOperation`）。前端确认框 `main.ts:5161`「移入系统回收站？」；README:92「删除文件会进系统回收站」；存储位置/清理方式未在 README 的回收站描述中说明（仅代码注释与应用数据约定）。
- 现象与影响：用户去 macOS 废纸篓/Windows 回收站找被删的笔记找不到；清理应用数据、卸载应用、换用户账号后这些文件永久丢失（应用内回收站也无）；在系统磁盘清理/备份策略里它被当成应用缓存。把应用回收站称为「系统回收站」是错误承诺。另外 `trash_path` 在 rename 后 `meta.json` 写失败（磁盘满）时条目读不出、出现在 `list()` 之外，文件实际已离开原目录却无处恢复（`trash.rs:70-87`）。
- 最小修复：文案改为「应用回收站」并说明位置；或真正接入系统回收站（macOS `~/.Trash`/NSFileManager、Windows SHFileOperation、Linux trash spec）；`trash_path` 先写 meta 临时文件或失败回滚 rename；README 同步修正。

### [DP-24] 发布流程：README 承诺的 Windows 自定义 `.exe` 安装器在 Release 中 `continue-on-error`，且按仓库脚本注释该 `tauri build --bundles nsis` 会被 Defender 插件隔离打断
- 严重度：P2（发布产物缺失） · 置信度：**确认（CI 配置与脚本注释；未能实际跑 Windows CI）**
- 证据：`.github/workflows/release.yml:98-106`「NSIS 依赖的 nsis_tauri_utils.dll 有概率被 Defender 误报…」`continue-on-error: true` + `npx tauri build --bundles nsis`；而 `scripts/build-nsis.ps1` 开头说明 `--bundles nsis` 会因插件被隔离在 `makensis` 阶段失败，需要脚本在生成后替换 `nsis_tauri_utils::SemverCompare/RunAsUser/StrReplace`（脚本 `Replace-Checked` 步骤），但 **workflow 不调用该脚本**。`src-tauri/nsis/installer.nsi` 仍含 `!addplugindir` 与 `nsis_tauri_utils::RunAsUser`/`SemverCompare`（行 20/23/90/310/415/622），即 CI 路径会命中脚本所说问题；CI `build` job 的 Windows 上传步骤还期待 `nsis/*.exe`（`ci.yml` 上传路径），但 `test` 只看 `--bundles msi`（`ci.yml` 打包 Windows 只跑 msi）。README:28-38 把 `.exe（自定义安装器，可选桌面快捷方式、.md 关联、右键菜单）` 当下载产物列出；`release.yml:153` 也只有在 exe 存在时才归一化，失败时 Release 少资产且不报错。
- 现象与影响：按当前 workflow，Release 很可能只有 `.msi`，README 承诺的四选项 `.exe` 缺失或只存在于手工本地构建；没有 step 验证 README 所列产物齐全。
- 最小修复：CI 中调用 `scripts/build-nsis.ps1`（或把已去插件的构建方式产品化）并断言 exe 存在；不要 `continue-on-error` 后静默通过；若暂不发布 exe，README 标注「需本地构建」。

## P3

### [DP-25] 遗留死设置/死代码与 3 条构建告警；主题字段仍在、测试还在断言旧 `dark` 主题
- 严重度：P3（代码卫生/误导） · 置信度：**确认**
- 证据：
  - `cargo check --lib` 3 warnings：`src/lib.rs:5` `PathBuf` 未用（`pick_user_css` 等移除后的残留，`grep user_css` 仓库 Rust 已为 0）；`history.rs:16` `MAX_VERSIONS` 仅测试引用；`history.rs:143` `snapshot_in` 仅测试引用（生产走 `snapshot_in_with`）。
  - `settings.rs:16-23, 53-70, 231-288` 仍保留 `theme`（light/dark/auto + 22 个旧命名主题）与 `code_theme`（14 个旧代码主题）字段及 sanitize/测试；`settings.rs:334-380` 测试仍写 `s.theme = "dark"` 并断言读回 `dark`，与 README:73/197「不再提供深色、多套命名主题、代码主题与自定义 CSS」及 `lib.rs` 菜单无切换入口矛盾。前端 `Settings` 类型（`main.ts:409-432`）不含 `theme`/`code_theme`，`save_settings` 写回时这两个字段变空串（`sanitize` 只在读时执行），`settings.json` 被写入 `"theme":""`。
  - 死命令/函数：`lib.rs:1159-1162` `export_html` 命令无前端调用（frontend 用 `doc_html`）；`drafts.rs:42-47` `draft_key_for_path` 用 SHA-256 生成草稿键，但前端 `draftKey`（`main.ts:1812-1822`）用 **32 位 FNV-1a**，Rust 函数只被测试引用，两套键算法不一致且 32 位哈希存在碰撞（不同路径共用草稿键 → 互相覆盖/串草稿）。
  - `lib.rs:114-115` 等 `Mutex::lock().unwrap()` 在任意持锁 panic 后会 poison 后续所有命令；当前持锁路径内未发现直接 panic，但 `find_backlinks` DP-01 这类命令 panic 若发生在锁内会放大影响（建议 `.lock().unwrap_or_else(|e| e.into_inner())`）。
- 现象与影响：维护者按测试/字段误以为深色主题和代码主题仍受支持；旧设置里的 `theme:"dark"` 被永久保留；草稿键双实现增加故障面；构建持续带警告掩盖新告警。
- 最小修复：删掉 `theme`/`code_theme` 字段、相关 sanitize/测试及注释（或加 serde `skip` 迁移后删除）；统一草稿键到 Rust 的 SHA-256 并让前端调命令/改用稳定键；删 `PathBuf` 导入、把 `MAX_VERSIONS`/`snapshot_in` 移入测试或删除；删 `export_html` 或让 `doc_html` 复用。

### [DP-26] 平台/本地化：窗口标题硬编码「墨」，英文环境仍是「墨」；productName/bundleName 为 Mo，与 README「窗口里的名字随语言变化」不符
- 严重度：P3 · 置信度：**确认（配置）**
- 证据：`src-tauri/tauri.conf.json:3` `"productName": "Mo"`、`:16` `"title": "墨"`（无本地化）；`lib.rs:21-47` 只对菜单/应用名用 `app_display_name()`，macOS 菜单用 `prefers_chinese_locale`，其余平台 `LANG/LC_*`；`tauri.conf.json` `macOS.bundleName:"Mo"`；InfoPlist.strings 只在 zh 变体写「墨」（`src-tauri/infoplist/*/InfoPlist.strings`）。README:20「窗口里的名字随语言变化：中文环境是 墨，其他语言是 Mo。安装包、Dock 和应用菜单用这个显示名」。
- 现象与影响：英文/非中文环境下 macOS 菜单是 Mo、Dock/安装名 Mo，但窗口标题、任务栏名称仍是「墨」；反向中文环境产品名仍 Mo（安装包文件名 Mo_…）。仅菜单随语言，不是「窗口里的名字」都随语言。
- 最小修复：创建窗口时按 locale 设置 title（或在 `setup` 中用 `app_display_name()` 调 `set_title`）；README 把范围限定为菜单/Dock/应用显示名，或同步本地化 productName。

### [DP-27] 历史/草稿/回收站/S3 逻辑几乎无自动化测试；硬编码真实应用数据目录导致这些路径不可测
- 严重度：P3（测试缺口） · 置信度：**确认**
- 证据：`grep -c '#\[test\]'`：`trash.rs` 1（只测 `sanitize`，没有 `trash_path/restore/purge/list` 往返/重名/失败回滚）；`drafts.rs` 1（只测键格式，没有 `write_draft/read_draft/delete_draft/list_untitled` 或恢复语义）；`s3_sync.rs` 2（只测 `object_url` 与 `parse_list_xml`，`sync_file`/`sync_root`/删除传播/冲突/前缀边界全未测，SigV4 签名也未被断言）；`secrets.rs` 0；`lib.rs` 2（只读拦截断言 + 菜单 id 一致性）。前端 3 个脚本（`web/test/virtual-fold.test.mjs`、`inline-format.test.ts`、`phase.test.ts`）没有覆盖草稿、另存为路径迁移、重命名、回收站、同步、导出/打印路径；`phase.test.ts` 对 `tagsToFrontMatter` 只断言含「日记」。根因：`trash_root()`/`drafts_root()`/`history_root()`（生产）/`state_path()` 直接取真实 `settings_path()`（`trash.rs:30-35`、`drafts.rs:26-30`、`history.rs:66-70`、`s3_sync.rs:44-49`），测试不敢调用，只能测纯函数。
- 现象与影响：本轮 DP-02（回收站碰撞）、DP-03（草稿/自动保存）、DP-04（S3 根越界）、DP-15（草稿泄漏）、DP-19（回收站清理）全落在零测试区；CI 三平台跑 197 项全绿也不能说明这些路径正确。
- 最小修复：把四个 root 改成接受可注入 `data_dir`（`OnceLock`/测试用 `#[cfg(test)]` 覆盖），补：回收站同毫秒同名往返、rename/restore 冲突、草稿未命名另存为清理、S3 恶意 key 拒绝、删除传播/冲突的本地假 HTTP server 或纯函数抽取；前端抽 `scheduleIdle` 时钟并补草稿定时测试。CI 已跑三平台 `cargo test`，补上这些才会覆盖本轮改动。

### [DP-28] README 与历史 docs 仍有误导性旧承诺：v0.3.0 段列「自定义 CSS/主题」，旧问题清单/调整方案写主题/系统回收站/打印对话框
- 严重度：P3（文档可信度） · 置信度：**确认**
- 证据：README:64/72/73/74/197 已声明单套浅色、无深色/命名主题/代码主题/自定义 CSS；但 README:171-176「v0.3.0」项目状态仍写「自定义 CSS」为已完成项，:185「主题与代码主题」，:168-169 说「去掉多主题、代码主题与自定义 CSS」紧邻历史段落，读者难辨哪些仍生效。README:88 「自包含 HTML」「PDF 带当前配色、页眉和目录，纸张与边距在设置里记住」、:92「系统回收站」、:139 `npm test` 注释（分页/表格/拼写，实际还含 virtual-fold/inline-format）与当前实现有出入（见 DP-10/11/12/23）。`docs/问题清单.md:94-109, 169`、`docs/调整方案.md:376, 408-420, 896-900` 是 v0.2.5 历史材料（要求用户 CSS、主题、系统回收站、PDF 走打印），文件内无醒目的「已过期/以当前代码为准」头注；任务书自己也指出这些文件已与 `737c508` 事实不符。
- 现象与影响：新维护者/审查者按 README 的 v0.3.0 段或旧 docs 会认为主题/CSS/系统回收站/打印 PDF 仍存在，或按旧方案继续实现已删除入口；用户按 README 找系统废纸篓/自包含 HTML。
- 最小修复：在 README 顶部加「历史版本说明：v0.3.0 段为发布记录，主题/CSS 已于改版移除」，修正 v0.3.0 清单标注「后被 ivyNote 改版取代」；修正系统回收站/PDF 边距/HTML 自包含措辞；在 `docs/问题清单.md`、`docs/调整方案.md` 首行加「历史材料，勿按此验收」；README 测试段同步实际脚本范围。

### [DP-29] Word 导出表格不要求首尾竖线的 GFM 写法会得到空行（最小实现边界）
- 严重度：P3 · 置信度：**确认（`docx_check` 复现）**
- 证据：`docx.rs:208-216` `split_cells` 假设首尾都有 `|`：`parts[1..parts.len()-1]`。对合法 GFM `a | b\n---|---\n1 | 2`，`split_cells("a | b")` 返回空 Vec；实测导出 XML 为 `<w:tr></w:tr><w:tr></w:tr>`。`is_md_table`（`docx.rs:204-206`）同样只检查含 `|` 与分隔行，所以能识别并吞掉表头分隔行，但内容全丢。
- 现象与影响：用户手写的不带首尾管道的表格（CommonMark GFM 允许）导出 Word 后变成空表格，正文数据全部丢失在导出件里（原 .md 未受影响）。
- 最小修复：按首尾是否存在 `|` 切分并 trim；补「无首尾竖线」测试。README 的已知限制可暂时注明 Word 表格要求首尾 `|`，但修复只需几行。

---

## 核对过没问题（本次实测/代码确认）

- **原子写基本路径**：`atomic_write` 先写临时文件 `write_all + sync_all`，失败删临时文件，Unix rename 替换、Windows 走 `MoveFileExW(REPLACE_EXISTING|WRITE_THROUGH)`；权限位保留有单测（`atomic.rs:104-117`）。
- **原样写回与换行**：`files.rs` 测试覆盖 CRLF 文件不改变字节、修改中文后仍保留 `\r\n`、刮掉 Enter 占位 ZWSP 后落盘；`save_document_as` 测试路径正常；测试 `保存是原样写回` 通过。
- **重复打开同一文件**：`open_document` 拒绝同 canonical path 在另一标签打开；前端 `openDoc` 先复用已有标签；`save_document_as`/`rename_document` 也检查目标已被其他标签打开（`lib.rs:152-161, 543-548, 596-604`）。
- **外部修改默认拒绝覆盖**：`ensure_disk_current` 在 mtime/len 变化后会哈希比对，外部改写时返回「磁盘上的文件已被其他程序修改，没有覆盖」；单测 `保存是原样写回` 覆盖。仅 DP-08 的同长度同 mtime 快路径有缺口。
- **非 UTF-8 文件**：`DocSession::open` 明确返回「不是合法的 UTF-8」，不会写坏/崩；BOM 作为 U+FEFF 保留在文本中（原样写回）。
- **图片路径边界**：`media::read_image_in_doc`/`save_image_near` 对 `..`、绝对路径、文档目录外文件、`http(s)/data/blob/asset` 均有拒绝，canonicalize 后比对 `contained`；测试覆盖目录穿越与越界读取；`save_image_near` 用 `create_new` 绝不覆盖已有图片；`write_new` 随机后缀 + 同毫秒重试。**修复 DP-05 应复用该逻辑**。
- **导出 HTML 清洗**：`export::sanitize_html` 单测覆盖 `<script>`/`onerror`/`javascript:` 链接剥离、内部 `data-src`/`data-sourcepos` 去掉、标题转义；`safe_url` 拒 `javascript:/vbscript:/data:/ //`；对 `style` 属性限制不含 `url(`/`expression(`。
- **导出取消与失败提示**：`export_html_file/docx/png/png_pages/pdf` 均先弹保存框，取消返回 `None`，前端显示「已取消导出」并对错误报告重试；`preparePrintStage` 失败时 `cleanup()`。
- **版本历史基本语义**：`snapshot_in_with` 内容相同去重、`prune` 份数只计非 trashed、`list_trashed`/`untrash` 单测通过；`restore` 只改内存、需保存才写盘（`main.ts:5172-5185`）；历史写盘走原子写；`history_read/delete` 有 `safe_id` 校验。仅 DP-19 的按天清理与 DP-06 的路径迁移有问题。
- **S3 冲突与删除保守策略**：`sync_file` 远端内容不同时只写 `.s3-remote-*.md` 冲突副本，不覆盖本地；`collect_local_files` 排除 `.s3-remote-`/隐藏目录/`node_modules`/`target`（但见 DP-04 的远端路径校验缺失）；`list_keys` 分页上限 100,000 并解析 `NextContinuationToken`/`IsTruncated`；本地删除传播失败时先把 rel 从 `remote` 集合移除避免回下载（`s3_sync.rs:594-612`）；`test_connection` 错误消息只含 HTTP 状态/端点 host，不输出 secret/Authorization；`settings.rs` 不在错误中嵌入密钥。
- **设置损坏/越界回退**：`load_settings_from` 对缺失/损坏 JSON 回退默认值不崩；`sanitize` 把未知主题回退、字号超界回退 0、autosave 上限 3600、history_limit 0/>1000 回退 100、recent 截断 20、s3/sync 字段 trim；测试通过。
- **密钥不落日志**：搜索 Rust 代码没有把 `secret_key` 写入日志/错误字符串；`S3Client::new` 只在缺失时返回「请填写 Access Key / Secret Key」；钥匙串文件名/服务 `MarkEditor` 与 `s3-sync-secret` 一致；Linux 失败才写 settings 的注释与实现一致。macOS/Windows 钥匙串不可用时也会回退写入 settings（见「未能实测」里的说明），与 README「Windows/macOS 存入系统钥匙串」可能不符，待 OS 复核。
- **菜单 id 一致性**：`lib.rs:1689-1716` 单测检查原生 MENU id 与 `web/index.html` data-cmd、`main.ts` case 对应，当前通过；`cut/copy/paste` 预置项与 macOS 跳过 `app-settings/about` 分支存在（与 README 菜单描述一致）。但 `undo/redo/select-all` 自定义加速键的焦点行为未实测（见下）。
- **单实例/热启动主体**：single-instance 插件 + `RunEvent::Opened` + pending 队列 + `open-request` 事件存在；`take_pending_paths` 清空避免重复打开。多文件丢失见 DP-22。
- **文件关联/签名声明**：`tauri.conf.json` fileAssociations 含 md/markdown/mdown/mkd，CI 三平台测试 + release 签名按 secrets 条件启用；README 明确说明当前未签名；版本号 `package.json`/`Cargo.toml`/`tauri.conf.json` 均为 0.3.0，`app_version` 取 Cargo 版本，release 校验 tag 与 package.json 一致。
- **改版残留样式**：`style.css:5098-5100` 在 `data-printing` 下隐藏 `#docbar/#shelf-dock/#sidebar`，打印舞台只保留 `#print-root`（`.blk`/caret/proxy 隐藏）；菜单/帮助/关于/设置入口与 README 改版描述基本对应（其他审查员范围）。

## 未能实测 / 待交叉确认

1. **macOS WKWebView `createPDF` 与 Windows WebView2 `PrintToPdf` 的真实分页/页面尺寸**：本机只读、不启动 app；代码能确认纸张/边距参数没被传入（DP-10），但 `createPDFWithConfiguration(nil)` 是否识别 CSS `@page`、`PrintToPdf` 输出的物理边距/页眉，需要在真机导出样张确认。Linux 无 Chrome 的路径未跑（DP-13 的 blob 失效为代码推导，置信度高但未跑 Linux）。
2. **「打印…」iframe 的实际 CSP/base 行为**：`printHtml` 写入 about:blank iframe 后，Tauri CSP `img-src 'self' data: blob: https: http:` 下相对路径 `img` 解析为应用 origin 的路径（大概率 404）。未在真窗口验证是否被 WebView 的 about:blank 继承策略改变；DP-11 的结论「相对路径图片无法定位到文档目录」是确定的。
3. **`saveTab` 的 `t.dirty = false` 竞态**：`main.ts:1204-1206` 在 `await editTail.get`（等待保存前的编辑）之后 `invoke('save_document')`，若用户在 IPC 期间继续输入且该笔编辑先于保存响应完成（`applyEdit` 把 `t.dirty=true`，随后保存返回把 `t.dirty=false`），会丢掉脏标记。需要真窗口/可控延迟的 IPC 压测确认；建议以 `t.rev` 版本号判「保存期间是否有新编辑」再清 dirty。
4. **Word 多行代码块换行**：`docx.rs` 的 `para(..., "code")` 把含 `\n` 的文本直接放 `<w:t xml:space="preserve">`，OOXML 下通常不产生 `<w:br/>`（Word 里可能挤成一行）。未装 Word 实测，未写入正式问题；若确认可并入 DP-29。
5. **NSIS/Defender 与 Windows 构建**：仅静态对比 `release.yml`、`ci.yml`、`scripts/build-nsis.ps1` 与 `installer.nsi`；未在 Windows CI 实跑（无 Windows 环境、不使用网络）。
6. **macOS/Windows 钥匙串不可用/被拒时的回退**：`settings.rs:144-170, 183-208` 在 `set_secret` 失败时把 secret 留在 settings.json（`secret_in_file`），README 只对 Linux 说明会回退到设置文件；macOS 拒绝钥匙串（如未签名/无 keychain 权限）时行为需真机确认是否会在用户不知情下写入明文设置文件。Linux Secret Service 不可用属预期回退。
7. **只读模式的完整边界**：Rust 只在 `edit/undo/redo` 检查 `read_only`（`lib.rs:74-80, 433-456`）；`save_document/save_document_as/rename_document/trash_file/sync_document/sync_root/save_settings` 不检查。正常前端在只读下会阻止大部分入口（`readOnly` 判断），但菜单/autosave/草稿的写入不能保证全部挡住；需产品确认「只读」是否应禁止保存/改名/移入回收站（本次未将其列为缺陷，仅记录）。
8. **`list_folder_notes(folder)` / `canonical_path(path)` / `pick_sync_root` 的信任边界**：这些命令接受前端任意路径且 `list_folder_notes` 会给列出的每个 md `grant`，`canonical_path` 可探测任意路径是否存在；理论上可绕过「仅 dialog/argv/拖入授权」的模型。但当前未发现可执行的前端注入链（CSP `script-src 'self' 'unsafe-eval'` 禁 inline script，`on*` 属性不可执行，`unsafe-eval` 仅放宽 eval；`render.unsafe` 允许 raw HTML，`style-src 'unsafe-inline'` 允许 `<style>` 注入）。属于加固项，未作为已证实漏洞列为问题；建议将 `list_folder_notes` 限定在当前已打开文档目录或 notes_root 内、`canonical_path` 不暴露存在性。
9. **跨平台快捷键焦点行为**：菜单加速键 `CmdOrCtrl+Z/A/B/...` 注册为原生 accelerator，在 Windows/Linux 上按注释会被 `TranslateAcceleratorW` 先吃掉；当焦点在重命名/设置/搜索输入框时，`undo/redo/select-all` 是否会误作用到编辑器（或使输入框无法撤销/全选）未实测。这是潜在平台差异（`lib.rs:1226-1228` 注释本身提到该机制），建议真机 Windows/Linux 验证后决定是否改成只读快捷键或按焦点分流。
10. **短时间多文件打开与 `trash` 批量碰撞的可复现性**：DP-02 的同毫秒碰撞依赖 `state` 中多个中文名文件同时被远端删除（或在同一毫秒内连续调用 `trash_path`）；未在真窗口/tokio 时序下构造完整端到端复现，但代码路径与 Windows/Unix `rename` 覆盖语义明确，补测试即可锁定。
