#![cfg_attr(test, allow(non_snake_case))]

pub mod app;
pub mod doc;

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

use app::files::{canonical_key, DocMeta, DocSession, SaveOut};
use app::history;
use app::media::SavedImage;
use app::outline::OutlineItem;
use app::search::SearchHit;
use app::settings::{Settings, SyncConfig};
use doc::edit::EditOut;

/// 系统显示名：中文环境「墨」，其他环境「Mo」。
fn app_display_name() -> &'static str {
    if prefers_chinese_locale() {
        "墨"
    } else {
        "Mo"
    }
}

fn prefers_chinese_locale() -> bool {
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("defaults")
            .args(["read", "-g", "AppleLanguages"])
            .output()
        {
            let s = String::from_utf8_lossy(&out.stdout).to_lowercase();
            if s.contains("zh") {
                return true;
            }
        }
    }
    ["LANG", "LC_ALL", "LC_MESSAGES"].iter().any(|key| {
        std::env::var(key)
            .map(|v| v.to_lowercase().starts_with("zh"))
            .unwrap_or(false)
    })
}

/// 应用状态：待打开的文件路径 + **所有打开着的文档**。
///
/// M6/FA.3 起支持多标签：`docs` 按**标签页 id**（前端生成的字符串）存，
/// 每个标签一份独立的文档（源码 + 块索引 + 撤销栈）。
/// 前端每次调用都带上 `tab`，所以 Rust 侧不需要"当前标签"这种隐藏状态。
pub struct AppState {
    pending: Mutex<Vec<String>>,
    docs: Mutex<HashMap<String, DocSession>>,
    /// 本会话里用户真正选过的路径：对话框、命令行、拖入、最近打开。
    granted: Mutex<HashSet<String>>,
    /// 前端是否已经注册好"关闭前确认"监听。
    ///
    /// 关窗口要拦下来问"要不要保存"，但这件事只有前端能做。前端还没起来
    /// （白屏 / JS 报错 / 启动没完成）时如果照样拦，用户点 X 就**毫无反应**，
    /// 只能去任务管理器杀进程 —— 所以只在前端就绪后才拦。
    close_ready: AtomicBool,
    /// 只读模式：拦掉所有会改文档的调用。
    ///
    /// 拦在 Rust 侧而不是前端，是因为前端有十几处 `invoke('edit')` 调用点
    /// （打字、粘贴、段落命令、任务勾选、查找替换、源码模式…）——只读要真管用，
    /// 就得在**一处**拦住，而不是每处都记得判一下。
    read_only: AtomicBool,
}

/// 只读模式下拒绝改动（编辑 / 撤销 / 重做）。
fn ensure_writable(state: &AppState) -> Result<(), String> {
    if state.read_only.load(Ordering::Relaxed) {
        Err("只读模式：先关掉只读再编辑".to_string())
    } else {
        Ok(())
    }
}

/// 锁中毒（持锁线程 panic）后继续用内部数据：一条命令 panic 不该让后续命令全瘫痪。
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 只读模式开关（视图层的事，状态存在 Rust 侧）。
#[tauri::command]
fn set_read_only(on: bool, state: tauri::State<AppState>) {
    state.read_only.store(on, Ordering::Relaxed);
}

/// 整篇 HTML（"复制为 HTML"用）。跟导出走同一个 `export_html`。
#[tauri::command]
fn doc_html(tab: String, state: tauri::State<AppState>) -> Result<String, String> {
    with_doc(&state, &tab, |s| app::export::export_html(&s.editor, &s.title()))
}

/// 视图缩放：缩的是 WebView（`getBoundingClientRect` 仍是 CSS px，
/// 虚拟滚动的估算与锚点补偿不受影响），不动布局数学。
#[tauri::command]
fn set_view_zoom(window: tauri::WebviewWindow, factor: f64) -> Result<(), String> {
    window.set_zoom(factor.clamp(0.5, 3.0)).map_err(|e| e.to_string())
}

/// 全屏开关。
#[tauri::command]
fn set_fullscreen(window: tauri::WebviewWindow, on: bool) -> Result<(), String> {
    window.set_fullscreen(on).map_err(|e| e.to_string())
}

fn grant(state: &AppState, path: &str) -> Result<String, String> {
    let key = canonical_key(path)?;
    lock(&state.granted).insert(key.clone());
    Ok(key)
}

fn require_grant(state: &AppState, path: &str) -> Result<String, String> {
    let key = canonical_key(path)?;
    if lock(&state.granted).contains(&key) {
        Ok(key)
    } else {
        Err("这个路径不是本次对话框、系统打开或拖入的文件".to_string())
    }
}


/// 取出某个标签页的文档并对它做点什么。
///
/// 没有这个标签 → 报错（前端标签被关掉了还发请求的情况）。
fn with_doc<R>(
    state: &AppState,
    tab: &str,
    f: impl FnOnce(&mut DocSession) -> R,
) -> Result<R, String> {
    let mut docs = lock(&state.docs);
    let session = docs
        .get_mut(tab)
        .ok_or_else(|| format!("没有这个标签页：{tab}"))?;
    Ok(f(session))
}

/// 取走待打开的文件路径（取走后清空）。
#[tauri::command]
fn take_pending_paths(state: tauri::State<AppState>) -> Vec<String> {
    std::mem::take(&mut *lock(&state.pending))
}

/// 打开一个 markdown 文件到**指定标签页**（新建或替换该标签的文档）。
#[tauri::command]
fn open_document(
    tab: String,
    path: String,
    state: tauri::State<AppState>,
) -> Result<DocMeta, String> {
    let path = require_grant(&state, &path)?;
    {
        let docs = lock(&state.docs);
        if let Some((id, _)) = docs.iter().find(|(id, s)| s.path == path && *id != &tab) {
            return Err(format!("already-open:{id}"));
        }
    }
    let session = DocSession::open(&path)?;
    let meta = session.meta();
    lock(&state.docs).insert(tab, session);
    Ok(meta)
}

/// 规范化路径。不授权，只给前端用来认出已经打开的同一份文件。
#[tauri::command]
fn canonical_path(path: String) -> Result<String, String> {
    canonical_key(&path)
}

/// 调试探针用来打开指定样本。发行构建里直接拒绝。
#[tauri::command]
fn debug_grant_path(path: String, state: tauri::State<AppState>) -> Result<(), String> {
    if !cfg!(debug_assertions) {
        return Err("仅调试构建可以按路径授权".to_string());
    }
    grant(&state, &path)?;
    Ok(())
}

/// 弹出打开对话框，只把用户选中的路径记进本会话。
#[tauri::command]
async fn pick_open_path(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .add_filter("Markdown", &["md", "markdown", "mdown", "mkd"])
        .blocking_pick_file();
    let Some(file) = picked else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    Ok(Some(grant(&state, &path.to_string_lossy())?))
}

/// 最近打开列表里的第 `index` 条。路径从磁盘上的设置读，不信前端传来的字符串。
#[tauri::command]
fn claim_recent(index: usize, state: tauri::State<AppState>) -> Result<Option<String>, String> {
    let settings = app::settings::load_settings();
    let Some(path) = settings.recent.get(index) else {
        return Ok(None);
    };
    Ok(Some(grant(&state, path)?))
}

/// 新建一个**空文档**到指定标签页（还没存过盘）。
#[tauri::command]
fn new_document(tab: String, state: tauri::State<AppState>) -> Result<DocMeta, String> {
    let session = DocSession::empty();
    let meta = session.meta();
    lock(&state.docs).insert(tab, session);
    Ok(meta)
}

/// 关掉一个标签页（把文档从内存里放掉）。返回是否真的关掉了。
#[tauri::command]
fn close_document(tab: String, state: tauri::State<AppState>) -> bool {
    lock(&state.docs).remove(&tab).is_some()
}

/// 列出某个文件的本地历史版本（磁盘上的快照）。
#[tauri::command]
fn history_list(
    path: String,
    state: tauri::State<AppState>,
) -> Result<Vec<app::history::HistoryVersion>, String> {
    let key = require_grant(&state, &path)?;
    history::list(&key)
}

/// 读取一个历史版本的全文（只读预览）。
#[tauri::command]
fn history_read(path: String, id: String, state: tauri::State<AppState>) -> Result<String, String> {
    let key = require_grant(&state, &path)?;
    history::read(&key, &id)
}

/// 删除一个历史版本。
#[tauri::command]
fn history_delete(path: String, id: String, state: tauri::State<AppState>) -> Result<(), String> {
    let key = require_grant(&state, &path)?;
    history::delete(&key, &id)
}

/// 版本回收站里的条目。
#[tauri::command]
fn history_trashed(
    path: String,
    state: tauri::State<AppState>,
) -> Result<Vec<app::history::HistoryVersion>, String> {
    let key = require_grant(&state, &path)?;
    history::list_trashed(&key)
}

/// 把回收站里的版本放回列表。
#[tauri::command]
fn history_untrash(path: String, id: String, state: tauri::State<AppState>) -> Result<(), String> {
    let key = require_grant(&state, &path)?;
    history::untrash(&key, &id)
}

/// 立即给当前文件留一版（手动“保存版本”）。
#[tauri::command]
fn history_capture(
    path: String,
    state: tauri::State<AppState>,
) -> Result<app::history::HistoryVersion, String> {
    let key = require_grant(&state, &path)?;
    history::capture_manual(&key)
}

/// 测试 S3 同步配置（HEAD bucket，不传文件）。
#[tauri::command]
async fn s3_sync_test(config: SyncConfig) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || app::s3_sync::test_connection(&config))
        .await
        .map_err(|e| format!("测试任务失败：{e}"))?
}

/// 手动同步当前文件；冲突只生成 conflict 副本，不覆盖本地。
#[tauri::command]
async fn sync_document(
    tab: String,
    state: tauri::State<'_, AppState>,
) -> Result<app::s3_sync::SyncResult, String> {
    let (path, text) = with_doc(&state, &tab, |s| {
        Ok::<(String, String), String>((s.path.clone(), s.editor.doc.text().to_string()))
    })??;
    if path.is_empty() {
        return Err("先保存这个文档，再同步".to_string());
    }
    let cfg = app::settings::load_settings().sync;
    tauri::async_runtime::spawn_blocking(move || {
        app::s3_sync::sync_file(&cfg, &path, text.as_bytes())
    })
    .await
    .map_err(|e| format!("同步任务失败：{e}"))?
}

/// 反向链接：笔记库里谁链到了 target。
#[tauri::command]
fn find_backlinks(target: String) -> Result<Vec<app::notes::BacklinkHit>, String> {
    let root = app::settings::load_settings().notes_root;
    if root.trim().is_empty() {
        return Ok(vec![]);
    }
    app::notes::find_backlinks(&root, &target)
}

/// 笔记库：扫描选中目录里的 Markdown，返回卡片与截断/跳过报告。路径记入本会话授权。
#[tauri::command]
fn list_notes(state: tauri::State<AppState>) -> Result<app::notes::NoteScan, String> {
    let root = app::settings::load_settings().notes_root;
    if root.trim().is_empty() {
        return Ok(app::notes::NoteScan::default());
    }
    let scan = app::notes::scan(&root)?;
    for card in &scan.notes {
        let _ = grant(&state, &card.path);
    }
    Ok(scan)
}

/// 给笔记库里的一篇记标签和星标。不改 Markdown 正文。
#[tauri::command]
fn set_note_meta(
    path: String,
    tags: Vec<String>,
    starred: bool,
) -> Result<app::notes::NoteCard, String> {
    let root = app::settings::load_settings().notes_root;
    if root.trim().is_empty() {
        return Err("先选择笔记目录".to_string());
    }
    app::notes::set_meta(&root, &path, tags, starred)
}

/// 在笔记目录里新建一篇空文档，并授权打开。
#[tauri::command]
fn create_note(state: tauri::State<AppState>) -> Result<String, String> {
    let root = app::settings::load_settings().notes_root;
    if root.trim().is_empty() {
        return Err("先选择笔记目录".to_string());
    }
    let path = app::notes::create(&root)?;
    grant(&state, &path)?;
    Ok(path)
}

/// 选择笔记库目录：只弹文件夹选择并返回 canonical 路径，不读写设置。
///
/// 设置页暂存后由 `finish()` 统一落盘，主界面的 `pickNotesRoot()` 自己保存；
/// 这里落盘会让「取消设置」或旧值覆盖新路径。
#[tauri::command]
async fn pick_notes_root(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let Some(folder) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let path = folder.into_path().map_err(|e| e.to_string())?;
    let key = canonical_key(&path.to_string_lossy())?;
    Ok(Some(key))
}

/// 选择 S3 同步的本地根目录。
#[tauri::command]
async fn pick_sync_root(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let Some(folder) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let path = folder.into_path().map_err(|e| e.to_string())?;
    Ok(Some(path.to_string_lossy().to_string()))
}

/// 手动同步配置的整个笔记根目录（不删除文件）。
#[tauri::command]
async fn sync_root(
    open_paths: Vec<String>,
    allow_delete: Option<bool>,
) -> Result<app::s3_sync::SyncRootResult, String> {
    let cfg = app::settings::load_settings().sync;
    let allow = allow_delete.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || app::s3_sync::sync_root(&cfg, &open_paths, allow))
        .await
        .map_err(|e| format!("同步任务失败：{e}"))?
}

/// 把文件移入应用回收站（软删除）。
#[tauri::command]
fn trash_file(
    path: String,
    state: tauri::State<AppState>,
) -> Result<app::trash::TrashEntry, String> {
    let key = require_grant(&state, &path)?;
    app::trash::trash_path(&key)
}

#[tauri::command]
fn trash_list() -> Vec<app::trash::TrashEntry> {
    app::trash::list()
}

/// 从回收站恢复，并授权恢复后的路径以便前端直接打开。
#[tauri::command]
fn trash_restore(id: String, state: tauri::State<AppState>) -> Result<String, String> {
    let path = app::trash::restore(&id)?;
    grant(&state, &path)?;
    Ok(path)
}

#[tauri::command]
fn trash_purge(id: String) -> Result<(), String> {
    app::trash::purge(&id)
}

/// 取 `[from, from + count)` 区间的块 HTML（虚拟滚动器按视口范围来取）。
#[tauri::command]
fn get_blocks_html(
    tab: String,
    from: usize,
    count: usize,
    state: tauri::State<AppState>,
) -> Result<Vec<String>, String> {
    with_doc(&state, &tab, |s| s.blocks_html(from, count))
}

/// 编辑：把**全局 UTF-16** 区间 `[start, end)` 替换成 `text`。
///
/// 偏移是全局的而不是块内的，这样"删掉块间空白把两块合并"也能表达。
/// 撤销栈在 Rust 侧（字节偏移），见 `doc/edit.rs`。
#[tauri::command]
fn edit(
    tab: String,
    start: u32,
    end: u32,
    text: String,
    merge: Option<bool>,
    state: tauri::State<AppState>,
) -> Result<EditOut, String> {
    ensure_writable(&state)?;
    // CORE-13：连续单字符输入/删除可合并成一帧撤销；旧调用不传 merge → 默认 false（逐次）。
    let merge = merge.unwrap_or(false);
    with_doc(&state, &tab, |s| {
        s.editor.edit_with_merge(start, end, &text, merge)
    })
}

/// 撤销一步。返回 None 表示没有可撤销的步骤。
#[tauri::command]
fn undo(tab: String, state: tauri::State<AppState>) -> Result<Option<EditOut>, String> {
    ensure_writable(&state)?;
    with_doc(&state, &tab, |s| s.editor.undo())
}

/// 重做一步。返回 None 表示没有可重做的步骤。
#[tauri::command]
fn redo(tab: String, state: tauri::State<AppState>) -> Result<Option<EditOut>, String> {
    ensure_writable(&state)?;
    with_doc(&state, &tab, |s| s.editor.redo())
}

/// 取某个块的源码（代理 textarea 要的就是它）。
#[tauri::command]
fn get_block_source(
    tab: String,
    index: usize,
    state: tauri::State<AppState>,
) -> Result<Option<String>, String> {
    with_doc(&state, &tab, |s| s.editor.block_source(index).map(|s| s.to_string()))
}

/// 当前文档的块表（**不重读文件**）。源码模式改完文档后用它刷新前端。
#[tauri::command]
fn doc_meta(tab: String, state: tauri::State<AppState>) -> Result<DocMeta, String> {
    with_doc(&state, &tab, |s| s.meta())
}

/// 当前文档的全部源码（源码编辑模式用）。
#[tauri::command]
fn get_document_text(tab: String, state: tauri::State<AppState>) -> Result<String, String> {
    with_doc(&state, &tab, |s| s.editor.doc.text().to_string())
}

/// 脚注定义所在的**块索引**（前端点脚注引用 `<sup>` 时要跳过去）。
///
/// 返回 None = 没有这个脚注定义（悬空的引用）。
#[tauri::command]
fn footnote_block(
    tab: String,
    label: String,
    state: tauri::State<AppState>,
) -> Result<Option<u32>, String> {
    with_doc(&state, &tab, |s| {
        s.editor.footnote_block(&label).map(|i| i as u32)
    })
}

/// **保存**：原样写回磁盘（Model B）；落盘前刮掉 Enter 占位 ZWSP。
#[tauri::command]
fn save_document(tab: String, state: tauri::State<AppState>) -> Result<SaveOut, String> {
    let path = with_doc(&state, &tab, |s| Ok::<String, String>(s.path.clone()))??;
    if !path.is_empty() {
        let _ = history::snapshot_before_save(&path, "save");
    }
    with_doc(&state, &tab, |s| {
        let scrubbed = s.save()?;
        Ok(SaveOut {
            path: s.path.clone(),
            scrubbed,
        })
    })?
}

/// **另存为**：写到新路径，并把当前文档的归属路径换过去。
#[tauri::command]
async fn save_document_as(
    app: tauri::AppHandle,
    tab: String,
    state: tauri::State<'_, AppState>,
) -> Result<Option<SaveOut>, String> {
    let (default_name, current) = with_doc(&state, &tab, |s| {
        let name = if s.path.is_empty() {
            "未命名.md".to_string()
        } else {
            Path::new(&s.path)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "未命名.md".to_string())
        };
        (name, s.path.clone())
    })?;
    let mut dialog = app
        .dialog()
        .file()
        .add_filter("Markdown", &["md", "markdown"])
        .set_file_name(default_name);
    if !current.is_empty() {
        if let Some(dir) = Path::new(&current).parent() {
            dialog = dialog.set_directory(dir);
        }
    }
    let Some(file) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    let key = grant(&state, &path.to_string_lossy())?;
    {
        let docs = lock(&state.docs);
        if let Some((id, _)) = docs.iter().find(|(id, s)| s.path == key && *id != &tab) {
            return Err(format!("这个文件已经在标签 {id} 里打开"));
        }
    }
    if Path::new(&key).exists() {
        let _ = history::snapshot_before_save(&key, "save-as");
    }
    let out = with_doc(&state, &tab, |s| {
        let scrubbed = s.save_as(&key)?;
        Ok::<SaveOut, String>(SaveOut {
            path: s.path.clone(),
            scrubbed,
        })
    })??;
    // 另存为：新路径复制旧文件的标签/星标（未保存的新稿没有标签，会清掉目标路径的残留）；
    // 旧历史与旧同步状态仍归旧文件，不迁移。
    let _ = app::notes::copy_path_key(&current, &out.path);
    Ok(Some(out))
}

/// 补 Markdown 扩展名：只有整段文件名没有 md/markdown/mdown 后缀时才补 `.md`。
///
/// 不能只看 `extension().is_none()`：`周记.2026` 的 extension 是 `2026`，
/// 漏补后笔记库扫描不认，文件会从书架上消失。
fn markdown_file_name(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".md") || lower.ends_with(".markdown") || lower.ends_with(".mdown") {
        name.to_string()
    } else {
        format!("{name}.md")
    }
}

/// 两个路径是否指向同一个文件（大小写不敏感卷上仅大小写改名时 dest 已存在但就是自己）。
fn same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match (std::fs::metadata(a), std::fs::metadata(b)) {
            (Ok(ma), Ok(mb)) => ma.dev() == mb.dev() && ma.ino() == mb.ino(),
            _ => false,
        }
    }
    #[cfg(windows)]
    {
        match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
            (Ok(ca), Ok(cb)) => ca.to_string_lossy().eq_ignore_ascii_case(&cb.to_string_lossy()),
            _ => false,
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (a, b);
        false
    }
}

/// 仅大小写改名：大小写不敏感卷上直接 rename 会被当成同一项，经同目录临时名两步走。
/// Windows 先试直接 rename，失败再走两步。
fn rename_case_only(old: &Path, dest: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        if std::fs::rename(old, dest).is_ok() {
            return Ok(());
        }
    }
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let parent = old.parent().unwrap_or_else(|| Path::new("."));
    let tmp = loop {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp = parent.join(format!(
            ".markeditor-rename-{}-{}-{}.tmp",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed),
            nanos
        ));
        if !tmp.exists() {
            break tmp;
        }
    };
    std::fs::rename(old, &tmp)?;
    if let Err(e) = std::fs::rename(&tmp, dest) {
        let _ = std::fs::rename(&tmp, old);
        return Err(e);
    }
    Ok(())
}

/// 执行文件改名：同路径空操作；目标已存在且不是自己 → 同名冲突；仅大小写变化走两步 rename。
fn rename_file(old_key: &str, dest: &Path) -> Result<(), String> {
    let old = Path::new(old_key);
    if dest == old {
        return Ok(());
    }
    let same = dest.exists() && same_file(old, dest);
    if dest.exists() && !same {
        return Err("同名文件已存在".to_string());
    }
    let result = if same {
        rename_case_only(old, dest)
    } else {
        std::fs::rename(old, dest)
    };
    result.map_err(|e| format!("重命名失败：{e}"))
}

/// 重命名当前文档（同目录改文件名；内容与授权一并迁移）。
#[tauri::command]
fn rename_document(
    tab: String,
    new_name: String,
    state: tauri::State<AppState>,
) -> Result<String, String> {
    let name = new_name.trim();
    if name.is_empty() {
        return Err("文件名不能为空".to_string());
    }
    if name.contains('/') || name.contains('\\') || name == "." || name == ".." {
        return Err("文件名无效".to_string());
    }
    let old_path = with_doc(&state, &tab, |s| s.path.clone())?;
    if old_path.is_empty() {
        return Err("请先保存文档再重命名".to_string());
    }
    let old_key = require_grant(&state, &old_path)?;
    let parent = Path::new(&old_key)
        .parent()
        .ok_or_else(|| "路径无效".to_string())?;
    let dest = parent.join(markdown_file_name(name));
    if dest == Path::new(&old_key) {
        return Ok(old_key);
    }
    let dest_display = dest.to_string_lossy().to_string();
    let new_key_preview = canonical_key(&dest_display)?;
    // 仅大小写改名时 dest 在大小写不敏感卷上 exists() 为真，但它就是自己。
    let switching_case = dest.exists() && same_file(Path::new(&old_key), &dest);
    if dest.exists() && !switching_case {
        return Err("同名文件已存在".to_string());
    }
    {
        let docs = lock(&state.docs);
        if docs
            .iter()
            .any(|(id, s)| *id != tab && s.path == new_key_preview)
        {
            return Err("目标文件已在其他标签打开".to_string());
        }
    }
    rename_file(&old_key, &dest)?;
    let new_key = grant(&state, &dest.to_string_lossy())?;
    lock(&state.granted).remove(&old_key);
    with_doc(&state, &tab, |s| {
        s.path = new_key.clone();
        Ok::<(), String>(())
    })??;
    // 改名已落盘：迁移历史版本、标签星标、S3 同步状态。迁移失败不影响改名结果，
    // 旧数据仍留在旧键下，不会丢也不会挂到错误的新文件上。
    if old_key != new_key {
        let _ = history::rename_path_key(&old_key, &new_key);
        let _ = app::notes::rename_path_key(&old_key, &new_key);
        let _ = app::s3_sync::rename_path_key(&old_key, &new_key);
    }
    Ok(new_key)
}

/// 读当前文档目录里的一张图。路径出了这个目录就拒绝，不经过 asset 协议。
///
/// 回**原始字节**（`tauri::ipc::Response`）：`Vec<u8>` 默认会被序列化成 JSON 数字数组，
/// 一张 2 MB 的图 = 7 MB JSON 文本 + 200 万元素的 JS 数组（内存和 CPU 都差一个量级）；
/// 原始字节在 JS 那边就是一个 ArrayBuffer。
#[tauri::command]
fn read_doc_image(
    tab: String,
    src: String,
    state: tauri::State<AppState>,
) -> Result<tauri::ipc::Response, String> {
    let bytes = with_doc(&state, &tab, |s| app::media::read_image_in_doc(&s.path, &src))??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 导出 HTML：对话框由这里弹出，写到用户选中的路径。
#[tauri::command]
async fn export_html_file(
    app: tauri::AppHandle,
    tab: String,
    default_name: String,
    html: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    // 前端传入已渲染的舞台 HTML（图片 data URL/公式 KaTeX/内联 CSS）；未传时回退 Rust 简化导出。
    let html = match html.filter(|h| !h.trim().is_empty()) {
        Some(rendered) => rendered,
        None => with_doc(&state, &tab, |s| app::export::export_html(&s.editor, &s.title()))?,
    };
    let Some(file) = app
        .dialog()
        .file()
        .add_filter("HTML", &["html"])
        .set_file_name(default_name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    app::atomic::atomic_write(&path, html.as_bytes())?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// 导出 PNG：字节由前端画好，路径只来自这里的保存对话框。
#[tauri::command]
async fn export_png_file(
    app: tauri::AppHandle,
    default_name: String,
    bytes: Vec<u8>,
) -> Result<Option<String>, String> {
    let Some(file) = app
        .dialog()
        .file()
        .add_filter("PNG", &["png"])
        .set_file_name(default_name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    app::atomic::atomic_write(&path, &bytes)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// PDF 页面参数（英寸）：解析前端 `stageDocumentHtml` 写进 HTML 的 `@page{size:…;margin:…}`。
/// Windows WebView2 直出用；macOS 的 WKWebView createPDF 仍固定 A4（见 README）。
#[derive(Clone, Copy, Debug, PartialEq)]
struct PdfPageSpec {
    width_in: f64,
    height_in: f64,
    margin_in: f64,
}

#[allow(dead_code)]
fn parse_pdf_page_spec(html: &str) -> PdfPageSpec {
    let mut spec = PdfPageSpec {
        width_in: 8.27,
        height_in: 11.69,
        margin_in: 0.55,
    };
    let Some(open) = html.find("@page") else { return spec };
    let rest = &html[open..];
    let Some(b0) = rest.find('{') else { return spec };
    let Some(b1) = rest[b0..].find('}') else { return spec };
    let inner = &rest[b0 + 1..b0 + b1];
    for part in inner.split(';') {
        let Some((k, v)) = part.split_once(':') else { continue };
        let val = v.trim();
        match k.trim().to_ascii_lowercase().as_str() {
            "size" => {
                if val.to_ascii_lowercase().contains("letter") {
                    spec.width_in = 8.5;
                    spec.height_in = 11.0;
                } else if val.to_ascii_lowercase().contains("a4") {
                    spec.width_in = 8.27;
                    spec.height_in = 11.69;
                }
            }
            "margin" => {
                let first = val.split_whitespace().next().unwrap_or("");
                if let Some(n) = first.strip_suffix("mm").and_then(|x| x.trim().parse::<f64>().ok()) {
                    spec.margin_in = n / 25.4;
                } else if let Some(n) = first.strip_suffix("cm").and_then(|x| x.trim().parse::<f64>().ok()) {
                    spec.margin_in = n * 10.0 / 25.4;
                } else if let Some(n) = first.strip_suffix("in").and_then(|x| x.trim().parse::<f64>().ok()) {
                    spec.margin_in = n;
                }
            }
            _ => {}
        }
    }
    spec
}

/// 直接导出 PDF：用 WebView2 的 `PrintToPdf` 写到用户选的路径。取消则不写文件。
///
/// 前端会先把整篇文档摆到一个 `#print-root` 里、切到打印布局，再调这个命令。
/// `PrintToPdf` 是异步的，完成回调可能回到 UI 线程，所以命令通过 channel 等结果，
/// 不能在 `with_webview` 的闭包里同步阻塞。
#[cfg(target_os = "windows")]
#[tauri::command]
async fn export_pdf_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    tab: String,
    default_name: String,
    html: String,
) -> Result<Option<String>, String> {
    let _ = with_doc(&state, &tab, |s| s.path.clone())?;
    let page = parse_pdf_page_spec(&html);
    let Some(file) = app
        .dialog()
        .file()
        .add_filter("PDF", &["pdf"])
        .set_file_name(default_name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let out = file.into_path().map_err(|e| e.to_string())?;
    let out_str = out.to_string_lossy().into_owned();
    let print_path = out_str.clone();
    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    let tx_setup = tx.clone();
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "找不到主窗口".to_string())?;
    window
        .with_webview(move |webview| {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2Environment6, ICoreWebView2_7,
            };
            use webview2_com::PrintToPdfCompletedHandler;
            use windows::core::{Interface, PCWSTR};

            let result = (|| -> Result<(), String> {
                unsafe {
                    let core = webview
                        .controller()
                        .CoreWebView2()
                        .map_err(|e| e.to_string())?;
                    let core: ICoreWebView2_7 = core.cast().map_err(|e| e.to_string())?;
                    let env: ICoreWebView2Environment6 =
                        webview.environment().cast().map_err(|e| e.to_string())?;
                    let settings = env.CreatePrintSettings().map_err(|e| e.to_string())?;
                    // 按前端 @page 设置纸张/边距（A4/Letter、12–24mm）；打印底色，不要页眉页脚。
                    settings.SetPageWidth(page.width_in).map_err(|e| e.to_string())?;
                    settings.SetPageHeight(page.height_in).map_err(|e| e.to_string())?;
                    settings.SetMarginTop(page.margin_in).map_err(|e| e.to_string())?;
                    settings.SetMarginBottom(page.margin_in).map_err(|e| e.to_string())?;
                    settings.SetMarginLeft(page.margin_in).map_err(|e| e.to_string())?;
                    settings.SetMarginRight(page.margin_in).map_err(|e| e.to_string())?;
                    settings.SetScaleFactor(1.0).map_err(|e| e.to_string())?;
                    settings
                        .SetShouldPrintBackgrounds(true)
                        .map_err(|e| e.to_string())?;
                    settings
                        .SetShouldPrintHeaderAndFooter(false)
                        .map_err(|e| e.to_string())?;

                    let wide: Vec<u16> = print_path
                        .encode_utf16()
                        .chain(std::iter::once(0))
                        .collect();
                    let tx_pdf = tx.clone();
                    let handler = PrintToPdfCompletedHandler::create(Box::new(move |hr, ok| {
                        let res = if hr.is_ok() && ok {
                            Ok(())
                        } else {
                            Err(format!("WebView2 打印失败：{hr:?}"))
                        };
                        let _ = tx_pdf.send(res);
                        Ok(())
                    }));
                    core.PrintToPdf(PCWSTR(wide.as_ptr()), &settings, &handler)
                        .map_err(|e| e.to_string())?;
                }
                Ok(())
            })();
            if let Err(e) = result {
                let _ = tx_setup.send(Err(e));
            }
        })
        .map_err(|e| e.to_string())?;

    let printed = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(std::time::Duration::from_secs(120))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|_| "导出 PDF 超时".to_string())?;
    printed?;
    Ok(Some(out_str))
}

/// macOS：把当前已经摆好的打印页交给 WKWebView 写成 PDF 文件。
#[cfg(target_os = "macos")]
#[tauri::command]
async fn export_pdf_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    tab: String,
    default_name: String,
    html: String,
) -> Result<Option<String>, String> {
    let _ = html;
    let _ = with_doc(&state, &tab, |s| s.path.clone())?;
    let Some(file) = app
        .dialog()
        .file()
        .add_filter("PDF", &["pdf"])
        .set_file_name(default_name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let out = file.into_path().map_err(|e| e.to_string())?;
    let (tx, rx) = std::sync::mpsc::channel::<Result<Vec<u8>, String>>();
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "找不到主窗口".to_string())?;
    window
        .with_webview(move |webview| {
            use block2::RcBlock;
            use objc2::rc::Retained;
            use objc2_foundation::{NSData, NSError};
            use objc2_web_kit::WKWebView;
            let tx = tx.clone();
            unsafe {
                let Some(view) = Retained::<WKWebView>::retain(webview.inner().cast()) else {
                    let _ = tx.send(Err("找不到页面视图".into()));
                    return;
                };
                let block = RcBlock::new(move |data: *mut NSData, err: *mut NSError| {
                    if data.is_null() {
                        let msg = if err.is_null() {
                            "没有生成 PDF".to_string()
                        } else {
                            format!("生成 PDF 失败：{}", *err)
                        };
                        let _ = tx.send(Err(msg));
                        return;
                    }
                    let bytes = (&*data).to_vec();
                    let _ = tx.send(Ok(bytes));
                });
                // 回调晚于这个闭包返回，块必须活到完成。
                let block: &'static _ = Box::leak(Box::new(block));
                view.createPDFWithConfiguration_completionHandler(None, block);
            }
        })
        .map_err(|e| e.to_string())?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(std::time::Duration::from_secs(120))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|_| "导出 PDF 超时".to_string())??;
    app::atomic::atomic_write(&out, &bytes)?;
    Ok(Some(out.to_string_lossy().into_owned()))
}

/// Linux：有无头浏览器就写成 PDF 文件；没有则告诉前端改走打印。
#[cfg(target_os = "linux")]
#[tauri::command]
async fn export_pdf_file(
    app: tauri::AppHandle,
    _state: tauri::State<'_, AppState>,
    _tab: String,
    default_name: String,
    html: String,
) -> Result<Option<String>, String> {
    let Some(file) = app
        .dialog()
        .file()
        .add_filter("PDF", &["pdf"])
        .set_file_name(default_name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let out = file.into_path().map_err(|e| e.to_string())?;
    let tmp = std::env::temp_dir().join(format!("mo-pdf-{}.html", std::process::id()));
    std::fs::write(&tmp, html.as_bytes()).map_err(|e| e.to_string())?;
    let browsers = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
    let mut ran = false;
    for bin in browsers {
        let ok = std::process::Command::new(bin)
            .args([
                "--headless",
                "--disable-gpu",
                &format!("--print-to-pdf={}", out.display()),
                &tmp.display().to_string(),
            ])
            .status();
        if ok.map(|s| s.success()).unwrap_or(false) && out.is_file() {
            ran = true;
            break;
        }
    }
    let _ = std::fs::remove_file(&tmp);
    if !ran {
        return Err("这台系统没有可用的无头浏览器，请改用「打印…」存成 PDF".into());
    }
    Ok(Some(out.to_string_lossy().into_owned()))
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
#[tauri::command]
async fn export_pdf_file(
    _app: tauri::AppHandle,
    _state: tauri::State<'_, AppState>,
    _tab: String,
    _default_name: String,
    _html: String,
) -> Result<Option<String>, String> {
    Err("这个系统还不能直接写成 PDF 文件".into())
}

#[derive(serde::Serialize)]
struct DraftOut {
    text: String,
    path: String,
    title: String,
    mtime_ms: u64,
    newer: bool,
}

#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
fn refresh_app_menu(app: tauri::AppHandle) -> Result<(), String> {
    let menu = build_menu(&app).map_err(|e| e.to_string())?;
    app.set_menu(menu).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn export_docx_file(
    app: tauri::AppHandle,
    tab: String,
    default_name: String,
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    let (text, dir) = with_doc(&state, &tab, |s| {
        let dir = Path::new(&s.path)
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .to_path_buf();
        (s.editor.doc.text().to_string(), dir)
    })?;
    let bytes = app::docx::export_docx(&text, &dir);
    let Some(file) = app
        .dialog()
        .file()
        .add_filter("Word", &["docx"])
        .set_file_name(default_name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    app::atomic::atomic_write(&path, &bytes)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// 分页 PNG 的目标路径：第 1 页是保存框确认的路径，后续页是 `{stem}-2.png`、`{stem}-3.png`…
fn pages_target_plan(path: &Path, len: usize) -> Vec<PathBuf> {
    if len == 0 {
        return Vec::new();
    }
    let mut plan = Vec::with_capacity(len);
    plan.push(path.to_path_buf());
    if len > 1 {
        let parent = path.parent().unwrap_or_else(|| Path::new("."));
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("page");
        for i in 1..len {
            plan.push(parent.join(format!("{stem}-{}.png", i + 1)));
        }
    }
    plan
}

/// 后续页里已存在的目标（第 1 页是用户在保存框确认覆盖的，不算冲突）。
fn pages_conflicts(plan: &[PathBuf]) -> Vec<PathBuf> {
    plan.iter()
        .skip(1)
        // symlink_metadata：悬空符号链接也算已有文件，不能被后续页悄悄替换。
        .filter(|p| p.symlink_metadata().is_ok())
        .cloned()
        .collect()
}

fn write_png_pages(path: &Path, pages: &[Vec<u8>]) -> Result<(), String> {
    write_png_pages_with(path, pages, app::atomic::atomic_write)
}

/// 写分页 PNG：写任何文件前先检查后续页是否已有同名文件，有冲突就整体放弃；
/// 中途失败只清理本次新写出的后续页，用户确认过的第 1 页保留。
fn write_png_pages_with<F>(path: &Path, pages: &[Vec<u8>], mut write: F) -> Result<(), String>
where
    F: FnMut(&Path, &[u8]) -> Result<(), String>,
{
    if pages.is_empty() {
        return Err("没有可以保存的图片".into());
    }
    let plan = pages_target_plan(path, pages.len());
    let conflicts = pages_conflicts(&plan);
    if !conflicts.is_empty() {
        let names = conflicts
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join("、");
        return Err(format!(
            "导出取消：以下后续页文件已存在，请换一个文件名或先移走它们：{names}"
        ));
    }
    write(&plan[0], &pages[0])?;
    let mut written: Vec<&PathBuf> = Vec::new();
    for (i, bytes) in pages.iter().enumerate().skip(1) {
        match write(&plan[i], bytes) {
            Ok(()) => written.push(&plan[i]),
            Err(e) => {
                let mut leftover = Vec::new();
                for p in &written {
                    if std::fs::remove_file(p).is_err() {
                        leftover.push(p.display().to_string());
                    }
                }
                let cleanup = if leftover.is_empty() {
                    "已清理本次新写出的后续页".to_string()
                } else {
                    format!("以下后续页未能清理：{}", leftover.join("、"))
                };
                return Err(format!(
                    "写入第 {} 页（{}）失败：{e}；{cleanup}；第 1 页已写入 {}",
                    i + 1,
                    plan[i].display(),
                    plan[0].display()
                ));
            }
        }
    }
    Ok(())
}

#[tauri::command]
async fn export_png_pages(
    app: tauri::AppHandle,
    default_name: String,
    pages: Vec<Vec<u8>>,
) -> Result<Option<String>, String> {
    if pages.is_empty() {
        return Err("没有可以保存的图片".into());
    }
    let Some(file) = app
        .dialog()
        .file()
        .add_filter("PNG", &["png"])
        .set_file_name(default_name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    write_png_pages(&path, &pages)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
fn write_draft(key: String, path: String, title: String, text: String) -> Result<(), String> {
    app::drafts::write_draft(&key, &path, &title, &text)
}

#[tauri::command]
fn read_draft(key: String) -> Result<Option<DraftOut>, String> {
    let Some((text, meta)) = app::drafts::read_draft(&key)? else {
        return Ok(None);
    };
    let newer = if meta.path.is_empty() {
        true
    } else {
        app::drafts::draft_is_newer(&meta.path, meta.mtime_ms)
    };
    Ok(Some(DraftOut {
        text,
        path: meta.path,
        title: meta.title,
        mtime_ms: meta.mtime_ms,
        newer,
    }))
}

#[tauri::command]
fn list_untitled_drafts() -> Vec<app::drafts::DraftInfo> {
    app::drafts::list_untitled()
}

#[tauri::command]
fn delete_draft(key: String) -> Result<(), String> {
    app::drafts::delete_draft(&key)
}

#[tauri::command]
fn search_notes(query: String, limit: Option<usize>) -> Vec<app::search::VaultHit> {
    let root = app::settings::load_settings().notes_root;
    if root.is_empty() {
        return Vec::new();
    }
    let gen = app::search::begin_vault_search();
    app::search::search_vault(
        Path::new(&root),
        &query,
        limit.unwrap_or(80),
        gen,
    )
}

/// 当前稿子所在文件夹里的 Markdown（含截断/跳过报告）。没打开文件时用笔记库目录。
#[tauri::command]
fn list_folder_notes(state: tauri::State<AppState>, folder: String) -> Result<app::notes::NoteScan, String> {
    if folder.trim().is_empty() {
        return Ok(app::notes::NoteScan::default());
    }
    // 库外文档所在目录只是临时书架，不能按它清理笔记库的 notes-meta。
    let scan = app::notes::scan_folder(&folder)?;
    for card in &scan.notes {
        let _ = grant(&state, &card.path);
    }
    Ok(scan)
}

#[tauri::command]
fn app_arch() -> String {
    std::env::consts::ARCH.to_string()
}

/// 自动更新安装包大小上限（200MB）。
const MAX_UPDATE_BYTES: u64 = 200_000_000;

/// 更新下载取消标记：`download_update` 开始时复位，`cancel_update_download` 置位。
static UPDATE_CANCEL: AtomicBool = AtomicBool::new(false);

/// 只允许从本仓库的 Release 下载。
fn update_url_allowed(url: &str) -> bool {
    url.starts_with("https://github.com/laoertongxue/MarkEditor/releases/download/")
        || url.starts_with("https://release-assets.github.com/")
}

/// 从 URL 最后一段取文件名（去掉查询串），拒绝空名与路径穿越。
fn update_file_name(url: &str) -> Result<String, String> {
    let name = url.split('/').next_back().unwrap_or("update.bin");
    let name = name.split('?').next().unwrap_or(name);
    if name.is_empty() || name.contains("..") || name.contains('/') || name.contains('\\') {
        return Err("文件名无效".into());
    }
    Ok(name.to_string())
}

/// 校验 URL 并算出「下载」目录里的目标路径。
fn update_download_target(home: &Path, url: &str) -> Result<PathBuf, String> {
    if !update_url_allowed(url) {
        return Err("只下载这个仓库的发布文件".into());
    }
    Ok(home.join("Downloads").join(update_file_name(url)?))
}

fn update_size_exceeded(bytes: u64) -> bool {
    bytes > MAX_UPDATE_BYTES
}

/// 流式写入安装包：同目录 `.part` 临时文件写完再替换目标；超限/读失败/写失败都清掉半成品。
///
/// `max_bytes` 正常传 `MAX_UPDATE_BYTES`，单测用小值模拟超限。
#[cfg(test)]
fn save_update_stream(reader: impl Read, dest: &Path, max_bytes: u64) -> Result<u64, String> {
    save_update_stream_with(reader, dest, max_bytes, |_| true)
}

/// 同 `save_update_stream`，每写完一块回调进度；回调返回 false = 用户取消（按失败清理半成品）。
fn save_update_stream_with(
    mut reader: impl Read,
    dest: &Path,
    max_bytes: u64,
    mut on_progress: impl FnMut(u64) -> bool,
) -> Result<u64, String> {
    let name = dest.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = dest.with_file_name(format!("{name}.{}.{}.part", std::process::id(), nanos));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|e| format!("保存安装包失败：{e}"))?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    let write = (|| -> Result<(), String> {
        loop {
            let n = reader.read(&mut buf).map_err(|e| format!("下载失败：{e}"))?;
            if n == 0 {
                break;
            }
            total += n as u64;
            if total > max_bytes {
                return Err("安装包太大".into());
            }
            file.write_all(&buf[..n]).map_err(|e| format!("保存安装包失败：{e}"))?;
            if !on_progress(total) {
                return Err("下载已取消".into());
            }
        }
        file.sync_all().map_err(|e| format!("保存安装包失败：{e}"))?;
        Ok(())
    })();
    drop(file);
    if let Err(e) = write {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp, dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("保存安装包失败：{e}"));
    }
    Ok(total)
}

fn download_update_blocking(
    app: &tauri::AppHandle,
    url: &str,
    dest: &Path,
) -> Result<String, String> {
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(|e| format!("下载失败：{e}"))?;
    let resp = client
        .get(url)
        .send()
        .map_err(|e| format!("下载失败：{e}"))?
        .error_for_status()
        .map_err(|e| format!("下载失败：{e}"))?;
    let total = resp.content_length();
    if total.is_some_and(update_size_exceeded) {
        return Err("安装包太大".into());
    }
    let _ = app.emit("update-download-progress", (0u64, total));
    let mut last_bytes = 0u64;
    let mut last_emit = std::time::Instant::now();
    let saved = save_update_stream_with(resp, dest, MAX_UPDATE_BYTES, |bytes| {
        if UPDATE_CANCEL.load(Ordering::SeqCst) {
            return false;
        }
        if bytes - last_bytes >= 256 * 1024 || last_emit.elapsed() >= std::time::Duration::from_millis(180) {
            last_bytes = bytes;
            last_emit = std::time::Instant::now();
            let _ = app.emit("update-download-progress", (bytes, total));
        }
        true
    })?;
    let _ = app.emit("update-download-progress", (saved, Some(saved)));
    Ok(dest.to_string_lossy().into_owned())
}

#[tauri::command]
fn cancel_update_download() {
    UPDATE_CANCEL.store(true, Ordering::SeqCst);
}

/// 只下载本仓库的发布文件到「下载」，只返回路径，由用户决定是否打开/显示。
#[tauri::command]
async fn download_update(app: tauri::AppHandle, url: String) -> Result<String, String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map_err(|_| "找不到下载目录".to_string())?;
    let dest = update_download_target(Path::new(&home), &url)?;
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    UPDATE_CANCEL.store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || download_update_blocking(&app, &url, &dest))
        .await
        .map_err(|e| format!("下载任务失败：{e}"))?
}

#[tauri::command]
fn lookup_text(text: String) -> Result<(), String> {
    let phrase = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if phrase.is_empty() {
        return Err("先选中要查询的文字".into());
    }
    #[cfg(target_os = "macos")]
    {
        let enc = percent_encode(&phrase);
        std::process::Command::new("open")
            .arg(format!("dict://{enc}"))
            .spawn()
            .map_err(|e| format!("打开词典失败：{e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = phrase;
        Err("查询所选文字目前交给 macOS 词典".into())
    }
}

#[cfg(target_os = "macos")]
fn percent_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.') {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[tauri::command]
fn spellcheck_text(text: String) -> Result<app::spell::SpellOut, String> {
    app::spell::check(&text)
}


/// 全文搜索（M6.1）：返回命中位置（块索引 + 全局 UTF-16 偏移）。
#[tauri::command]
fn search_document(
    tab: String,
    query: String,
    limit: Option<usize>,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    regex: Option<bool>,
    state: tauri::State<AppState>,
) -> Result<Vec<SearchHit>, String> {
    let flags = app::search::SearchFlags {
        case_sensitive: case_sensitive.unwrap_or(false),
        whole_word: whole_word.unwrap_or(false),
        regex: regex.unwrap_or(false),
    };
    with_doc(&state, &tab, |s| {
        app::search::search_with(&s.editor, &query, limit.unwrap_or(200), flags)
    })?
}

/// 大纲（M6.2）：标题列表（块索引 + 级别 + 纯文本）。
#[tauri::command]
fn outline_document(
    tab: String,
    state: tauri::State<AppState>,
) -> Result<Vec<OutlineItem>, String> {
    with_doc(&state, &tab, |s| app::outline::outline_doc(&s.editor))
}

/// 存一张图片到文档旁边（M5.2）：粘贴/拖入图片时用。
///
/// 返回落盘的绝对路径 + 写进 markdown 的相对路径。
#[tauri::command]
fn save_image(
    tab: String,
    bytes: Vec<u8>,
    ext: String,
    folder: Option<String>,
    state: tauri::State<AppState>,
) -> Result<SavedImage, String> {
    with_doc(&state, &tab, |s| {
        app::media::save_image_near(&s.path, &bytes, &ext, folder.as_deref().unwrap_or(""))
    })?
}

/// 读应用级设置（M6.5）。
#[tauri::command]
fn load_settings() -> Settings {
    app::settings::load_settings()
}

/// 写应用级设置（M6.5）。
#[tauri::command]
fn save_settings(settings: Settings) -> Result<(), String> {
    app::settings::save_settings(&settings)
}

/// 当前平台（`windows` / `macos` / `linux`）。
///
/// "设为默认 Markdown 编辑器"要走各平台不同的入口（计划 17.3 节）。
#[tauri::command]
fn app_platform() -> String {
    std::env::consts::OS.to_string()
}

/// 前端说"关闭前确认的监听已经挂上了"。
///
/// 从这一刻起，窗口的关闭请求才交给前端处理（问"要不要保存"）。
/// 之前一律放行 —— 否则前端没起来时用户点 X 会毫无反应，只能杀进程。
#[tauri::command]
fn set_close_ready(state: tauri::State<AppState>) {
    state.close_ready.store(true, Ordering::Relaxed);
}

/// 前端处理完未保存的标签后，让 Rust 真正销毁主窗口。
///
/// 不用前端 `getCurrentWindow().destroy()`：那需要 `core:window:allow-destroy`
/// 权限，默认 capability 没有，Tauri 会拒绝 → 用户点右上角 X 看起来毫无反应。
/// 走 Rust 命令不走前端权限表，三平台行为一致。
#[tauri::command]
fn close_main_window(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.destroy();
    }
}

/// 原生菜单栏：`(分组名, [(id, 文案, 快捷键)])`。
///
/// id 必须能在前端找到对应的命令（`web/index.html` 的 `data-cmd` 或 `web/src/main.ts`
/// 里 `runCmd` 的 case）：点击后 Rust 只把 id 发给前端，由前端统一分发，所以这里不重复
/// 任何业务逻辑。空 id = 分隔线；`cut` / `paste` 走系统预置项（见 `build_menu`）。
/// 快捷键沿用前端已有的键位（见 index.html 的 `<kbd>`）。注册成原生加速键后，
/// Tauri 在 Windows 上会用 `TranslateAcceleratorW` 先吃掉按键（tauri/src/app.rs 的 msg_hook，
/// tao 命中就不再 DispatchMessage），webview 收不到 keydown —— 前端那套监听只是兜底。
type MenuGroup = (
    &'static str,
    &'static [(&'static str, &'static str, Option<&'static str>)],
);
/// 菜单骨架对齐 Typora：`文件 / 编辑 / 段落 / 显示 / 帮助`
///（macOS 另有应用菜单与窗口菜单）。同步、历史、回收站归入「文件」；
/// 设置进应用菜单（macOS）或「帮助」（其他平台）；不再单列「同步与历史」「系统」。
const MENU: &[MenuGroup] = &[
    (
        "文件",
        &[
            ("new", "新建文档", Some("CmdOrCtrl+N")),
            ("open", "打开…", Some("CmdOrCtrl+O")),
            ("pick-notes-root", "选择笔记库文件夹…", None),
            ("", "", None),
            ("save", "保存", Some("CmdOrCtrl+S")),
            ("save-as", "另存为…", Some("CmdOrCtrl+Shift+S")),
            ("save-all", "保存所有", Some("CmdOrCtrl+Alt+S")),
            ("", "", None),
            ("quick-export", "按默认格式导出", None),
            ("export", "导出…", None),
            ("export-docx", "导出 Word…", None),
            ("print", "打印…", None),
            ("", "", None),
            ("reveal-in-finder", "在访达中显示", None),
            ("copy-path", "复制路径", None),
            ("rename", "重命名…", None),
            ("edit-tags", "编辑标签…", None),
            ("", "", None),
            ("sync", "同步当前文档", None),
            ("sync-root", "同步笔记目录", None),
            ("", "", None),
            ("history", "版本历史…", None),
            ("trash", "回收站…", None),
            ("trash-file", "移入回收站", None),
            ("", "", None),
            ("close-tab", "关闭标签", Some("CmdOrCtrl+W")),
        ],
    ),
    (
        "编辑",
        &[
            ("undo", "撤销", Some("CmdOrCtrl+Z")),
            ("redo", "重做", Some("CmdOrCtrl+Shift+Z")),
            ("", "", None),
            ("cut", "剪切", None),
            ("copy", "复制", Some("CmdOrCtrl+C")),
            ("paste", "粘贴", None),
            ("select-all", "全选", Some("CmdOrCtrl+A")),
            ("", "", None),
            ("find", "查找…", Some("CmdOrCtrl+F")),
        ],
    ),
    (
        "段落",
        &[
            ("p", "正文", Some("CmdOrCtrl+0")),
            ("", "", None),
            ("h1", "标题 1", Some("CmdOrCtrl+1")),
            ("h2", "标题 2", Some("CmdOrCtrl+2")),
            ("h3", "标题 3", Some("CmdOrCtrl+3")),
            ("h4", "标题 4", Some("CmdOrCtrl+4")),
            ("h5", "标题 5", Some("CmdOrCtrl+5")),
            ("h6", "标题 6", Some("CmdOrCtrl+6")),
            ("", "", None),
            ("quote", "引用", None),
            ("ul", "无序列表", None),
            ("ol", "有序列表", None),
            ("task", "任务列表", None),
            ("", "", None),
            ("code", "代码块", None),
            ("math", "公式块", None),
            ("callout", "警告框", None),
            ("hr", "分割线", None),
            ("table", "表格", None),
            ("", "", None),
            ("footnote", "插入脚注", None),
            ("toc", "插入目录", None),
        ],
    ),
    (
        "格式",
        &[
            ("bold", "加粗", Some("CmdOrCtrl+B")),
            ("italic", "斜体", Some("CmdOrCtrl+I")),
            ("inline-code", "行内代码", Some("CmdOrCtrl+Shift+`")),
            ("strike", "删除线", Some("CmdOrCtrl+Shift+X")),
            ("highlight", "高亮", Some("CmdOrCtrl+Shift+H")),
            ("link", "链接", Some("CmdOrCtrl+K")),
            ("look-up", "查询所选文字", None),
            ("clear-format", "清除格式", Some("CmdOrCtrl+\\")),
            ("insert-image", "插入图片…", None),
            ("", "", None),
            ("copy-plain", "复制为纯文本", None),
            ("copy-html", "复制为 HTML", None),
            ("copy-markdown", "复制为 Markdown", Some("CmdOrCtrl+Shift+C")),
        ],
    ),
    (
        "视图",
        &[
            ("sidebar", "显示 / 隐藏书架", Some("CmdOrCtrl+Shift+M")),
            ("library", "笔记库", None),
            ("outline", "大纲", Some("CmdOrCtrl+Shift+O")),
            ("", "", None),
            ("source", "源码模式", Some("CmdOrCtrl+/")),
            ("split", "分栏预览", Some("CmdOrCtrl+Alt+/")),
            ("reading-settings", "阅读设置…", None),
            ("", "", None),
            ("focus", "专注模式", Some("F8")),
            ("typewriter", "打字机模式", Some("F9")),
            ("read-only", "只读模式", None),
            ("zen", "禅模式", Some("CmdOrCtrl+Shift+Enter")),
            ("", "", None),
            ("mindmap", "思维导图", Some("CmdOrCtrl+Alt+M")),
            ("present", "演示模式", Some("F5")),
            ("", "", None),
            ("fullscreen", "全屏", Some("F11")),
            ("zoom-in", "放大", Some("CmdOrCtrl+=")),
            ("zoom-out", "缩小", Some("CmdOrCtrl+-")),
            ("zoom-reset", "实际大小", Some("CmdOrCtrl+Alt+0")),
            ("", "", None),
            ("toggle-statusbar", "显示 / 隐藏状态栏", None),
            ("word-count", "字数统计", None),
        ],
    ),
    (
        "帮助",
        &[
            ("command-palette", "命令面板…", Some("CmdOrCtrl+Shift+P")),
            ("shortcuts", "快捷键", None),
            ("check-update", "检查更新", None),
            // Windows / Linux：设置与关于放这里。macOS 在应用菜单里挂同 id，构建时跳过以免重复。
            ("app-settings", "设置…", Some("CmdOrCtrl+,")),
            ("about", "关于墨", None),
            ("default", "设为默认 Markdown 编辑器", None),
        ],
    ),
];

fn reveal_label() -> &'static str {
    if cfg!(target_os = "windows") {
        "在资源管理器中显示"
    } else if cfg!(target_os = "linux") {
        "在文件管理器中显示"
    } else {
        "在访达中显示"
    }
}

fn recent_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> tauri::Result<tauri::menu::Submenu<R>> {
    use tauri::menu::{MenuItemBuilder, SubmenuBuilder};
    let mut sub = SubmenuBuilder::new(app, "打开最近");
    let top: Vec<String> = app::settings::load_settings()
        .recent
        .into_iter()
        .take(10)
        .collect();
    if top.is_empty() {
        let item = MenuItemBuilder::with_id("recent-empty", "没有最近文件").build(app)?;
        sub = sub.item(&item);
    } else {
        for (i, path) in top.iter().enumerate() {
            let name = Path::new(path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(path);
            let item = MenuItemBuilder::with_id(format!("recent-{i}"), name).build(app)?;
            sub = sub.item(&item);
        }
    }
    sub.build()
}

fn build_menu<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};

    let mut bar = MenuBuilder::new(app);

    // macOS 应用菜单对齐 Typora：About / 设置 / Services / Hide / Quit。
    // 第一个 submenu 必须是应用菜单，否则会显示成普通的“文件”菜单。
    // 显示名：中文环境「墨」，其他环境「Mo」。
    #[cfg(target_os = "macos")]
    {
        let about = MenuItemBuilder::with_id("about", "关于墨").build(app)?;
        let settings = MenuItemBuilder::with_id("app-settings", "设置…")
            .accelerator("CmdOrCtrl+,")
            .build(app)?;
        let app_menu = SubmenuBuilder::new(app, app_display_name())
            .item(&about)
            .separator()
            .item(&settings)
            .separator()
            .services()
            .separator()
            .hide()
            .hide_others()
            .show_all()
            .separator()
            .quit()
            .build()?;
        bar = bar.item(&app_menu);
    }

    for (title, items) in MENU {
        let mut group = SubmenuBuilder::new(app, *title);
        for (id, label, accel) in *items {
            // macOS 的设置已在应用菜单，这里跳过，避免同一 id 挂两次。
            #[cfg(target_os = "macos")]
            if *id == "app-settings" || *id == "about" {
                continue;
            }
            group = match *id {
                "" => group.separator(),
                // 剪切/粘贴前端没有实现，交给系统预置项：点它 = 给当前焦点发 Ctrl+X / Ctrl+V。
                // 预置项只把快捷键写进文字，不进加速键表（muda 只有 set_accelerator 才入表），
                // 所以 Ctrl+X / Ctrl+V 不会被菜单抢走，输入框里照常可用。
                "cut" => group.item(&PredefinedMenuItem::cut(app, Some(*label))?),
                "copy" => group.item(&PredefinedMenuItem::copy(app, Some(*label))?),
                "paste" => group.item(&PredefinedMenuItem::paste(app, Some(*label))?),
                _ => {
                    let label = if *id == "reveal-in-finder" {
                        reveal_label()
                    } else {
                        *label
                    };
                    let mut item = MenuItemBuilder::with_id(*id, label);
                    if let Some(accel) = accel {
                        item = item.accelerator(*accel);
                    }
                    let mut group = group.item(&item.build(app)?);
                    if *id == "open" {
                        group = group.item(&recent_menu(app)?);
                    }
                    group
                }
            };
        }
        bar = bar.item(&group.build()?);
    }

    #[cfg(target_os = "macos")]
    {
        let window_menu = SubmenuBuilder::new(app, "窗口")
            .minimize()
            .fullscreen()
            .separator()
            .close_window()
            .build()?;
        bar = bar.item(&window_menu);
    }

    bar.build()
}

pub fn run() {
    let pending = app::files::paths_in_args(&std::env::args().collect::<Vec<_>>());
    let mut granted = HashSet::new();
    for path in &pending {
        if let Ok(key) = canonical_key(path) {
            granted.insert(key);
        }
    }

    let app = tauri::Builder::default()
        // single-instance 必须第一个注册，否则热启动不生效
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let files = app::files::paths_in_args(&argv);
            if files.is_empty() {
                return;
            }
            let st = app.state::<AppState>();
            for path in &files {
                let _ = grant(&st, path);
            }
            lock(&st.pending).extend(files.clone());
            // 通知前端把文件打开：路径进队列还不够——前端只在启动时取一次，
            // 不发事件的话"应用已运行时再双击 .md"什么都不会发生。
            let _ = app.emit("open-request", files[0].clone());
            // 把已打开的窗口叫回来
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState {
            pending: Mutex::new(pending),
            docs: Mutex::new(HashMap::new()),
            granted: Mutex::new(granted),
            close_ready: AtomicBool::new(false),
            read_only: AtomicBool::new(false),
        })
        .menu(build_menu)
        // 菜单条目不做任何事：把 id 发给前端，由前端的命令分发统一处理。
        .on_menu_event(|app, event| {
            let _ = app.emit("menu-cmd", event.id().as_ref());
        })
        .invoke_handler(tauri::generate_handler![
            take_pending_paths,
            canonical_path,
            debug_grant_path,
            pick_open_path,
            claim_recent,
            open_document,
            new_document,
            close_document,
            get_blocks_html,
            edit,
            undo,
            redo,
            get_block_source,
            doc_meta,
            get_document_text,
            footnote_block,
            save_document,
            save_document_as,
            rename_document,
            history_list,
            history_read,
            history_delete,
            history_capture,
            s3_sync_test,
            sync_document,
            sync_root,
            pick_sync_root,
            list_notes,
            find_backlinks,
            set_note_meta,
            create_note,
            pick_notes_root,
            trash_file,
            trash_list,
            trash_restore,
            trash_purge,
            search_document,
            outline_document,
            read_doc_image,
            export_html_file,
            export_png_file,
            export_pdf_file,
            export_docx_file,
            export_png_pages,
            save_image,
            write_draft,
            read_draft,
            list_untitled_drafts,
            delete_draft,
            search_notes,
            list_folder_notes,
            app_arch,
            download_update,
            cancel_update_download,
            app_version,
            lookup_text,
            spellcheck_text,
            history_trashed,
            history_untrash,
            refresh_app_menu,
            load_settings,
            save_settings,
            app_platform,
            set_close_ready,
            close_main_window,
            set_read_only,
            doc_html,
            set_view_zoom,
            set_fullscreen
        ])
        .on_webview_event(|webview, event| {
            if let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                let st = webview.state::<AppState>();
                for path in paths {
                    let _ = grant(&st, &path.to_string_lossy());
                }
            }
        })
        .setup(|app| {
            // 窗口标题按系统语言显示「墨」/「Mo」（配置里的初始标题仅作占位）。
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_title(app_display_name());
            }
            Ok(())
        })
        .on_page_load(|webview, payload| {
            // 页面重新加载（前端崩了、被刷新）→ 先当"没就绪"，
            // 否则前端没了、标志还在，窗口就再也关不掉。
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                webview.state::<AppState>().close_ready.store(false, Ordering::Relaxed);
            }
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // 前端没就绪就别拦：拦了也没人处理，用户点 X 会毫无反应。
                if !window.state::<AppState>().close_ready.load(Ordering::Relaxed) {
                    return;
                }
                api.prevent_close();
                let _ = window.emit("close-requested", ());
            }
        })
        .build(tauri::generate_context!())
        .expect("启动 Tauri 应用失败");

    app.run(|app_handle, event| {
        // macOS：Finder / 打开方式 / Dock 拖入传的是 Apple Event，不是命令行参数。
        // 不接 RunEvent::Opened，冷启动和已运行状态都会"看起来什么都没发生"。
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = event {
            let state = app_handle.state::<AppState>();
            let mut files = Vec::new();
            for url in urls {
                if let Ok(path) = url.to_file_path() {
                    let path = path.to_string_lossy().to_string();
                    if let Ok(key) = grant(&state, &path) {
                        files.push(key);
                    }
                }
            }
            if files.is_empty() {
                return;
            }
            lock(&state.pending).extend(files.clone());
            let _ = app_handle.emit("open-request", files[0].clone());
            if let Some(window) = app_handle.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (app_handle, event);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 只读模式必须真的拦住改动。
    ///
    /// 这是信任边界：前端有十几处 `invoke('edit')` 调用点（打字、粘贴、段落命令、
    /// 任务勾选、查找替换、源码模式…），只读要管用就得在 Rust 侧这一处拦住。
    #[test]
    fn 只读时拒绝改动() {
        let st = AppState {
            pending: Mutex::new(Vec::new()),
            docs: Mutex::new(HashMap::new()),
            granted: Mutex::new(HashSet::new()),
            close_ready: AtomicBool::new(false),
            read_only: AtomicBool::new(false),
        };
        assert!(ensure_writable(&st).is_ok(), "默认不是只读");
        st.read_only.store(true, Ordering::Relaxed);
        assert!(ensure_writable(&st).is_err(), "只读时必须拒绝");
        st.read_only.store(false, Ordering::Relaxed);
        assert!(ensure_writable(&st).is_ok(), "关掉只读后恢复");
    }

    /// 持锁线程 panic 导致锁中毒后，后续访问仍能拿到内部数据，不二次 panic。
    #[test]
    fn 锁中毒后状态仍可访问() {
        fn poison<T>(m: &Mutex<T>) {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _guard = lock(m);
                panic!("模拟持锁线程 panic");
            }));
            assert!(m.is_poisoned());
        }

        let st = AppState {
            pending: Mutex::new(vec!["a.md".to_string()]),
            docs: Mutex::new(HashMap::from([("t".to_string(), DocSession::empty())])),
            granted: Mutex::new(HashSet::from(["k".to_string()])),
            close_ready: AtomicBool::new(false),
            read_only: AtomicBool::new(false),
        };
        poison(&st.docs);
        poison(&st.pending);
        poison(&st.granted);

        assert_eq!(
            with_doc(&st, "t", |s| s.editor.doc.text().to_string()).unwrap(),
            ""
        );
        let pending = std::mem::take(&mut *lock(&st.pending));
        assert_eq!(pending, vec!["a.md".to_string()]);
        assert!(lock(&st.granted).contains("k"));
    }

    /// 原生菜单的 id 必须都能在前端找到对应的命令。
    ///
    /// 对不上就是"点了没反应"，而这种错在界面上很难看出来。三个方向都查：
    /// id 不重复、更多菜单的按钮都在原生菜单里、菜单里每个会发事件的条目都有 `case`。
    #[test]
    fn 菜单_id_与前端命令一致() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
        let html = std::fs::read_to_string(format!("{root}/web/index.html")).expect("读 index.html");
        let ts = std::fs::read_to_string(format!("{root}/web/src/main.ts")).expect("读 main.ts");

        let mut menu: HashSet<&str> = HashSet::new();
        for (_, items) in MENU {
            for (id, _, _) in *items {
                if !id.is_empty() {
                    assert!(menu.insert(id), "菜单 id 重复：{id}");
                }
            }
        }
        for part in html.split("data-cmd=\"").skip(1) {
            let cmd = part.split('"').next().unwrap();
            assert!(menu.contains(cmd), "更多菜单的 {cmd} 不在原生菜单里");
        }
        // 剪切/粘贴是预置项，不发事件；其余每个 id 都得有 case。
        for id in &menu {
            if matches!(*id, "cut" | "paste") {
                continue;
            }
            assert!(
                ts.contains(&format!("case '{id}':")),
                "菜单条目 {id} 在前端没有对应的 case"
            );
        }
    }

    fn png_tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("md_export_png_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn 分页png目标命名() {
        let plan = pages_target_plan(Path::new("/tmp/report.png"), 3);
        assert_eq!(
            plan,
            vec![
                PathBuf::from("/tmp/report.png"),
                PathBuf::from("/tmp/report-2.png"),
                PathBuf::from("/tmp/report-3.png"),
            ]
        );
        assert_eq!(
            pages_target_plan(Path::new("/tmp/report.png"), 1),
            vec![PathBuf::from("/tmp/report.png")]
        );
        assert!(pages_target_plan(Path::new("/tmp/report.png"), 0).is_empty());
    }

    #[test]
    fn 分页png后续页撞名时写前整体失败() {
        let d = png_tmp_dir("conflict");
        let first = d.join("report.png");
        let second = d.join("report-2.png");
        std::fs::write(&first, b"OLD-FIRST").unwrap();
        std::fs::write(&second, b"OLD-SECOND").unwrap();
        let pages = vec![b"NEW-1".to_vec(), b"NEW-2".to_vec(), b"NEW-3".to_vec()];
        let plan = pages_target_plan(&first, pages.len());
        assert_eq!(pages_conflicts(&plan), vec![second.clone()]);

        let err = write_png_pages(&first, &pages).unwrap_err();
        assert!(err.contains("report-2.png"), "错误信息要指出冲突文件名：{err}");
        // 预检失败时连第 1 页也不能写，用户已有文件保持原样。
        assert_eq!(std::fs::read(&first).unwrap(), b"OLD-FIRST");
        assert_eq!(std::fs::read(&second).unwrap(), b"OLD-SECOND");
        assert!(!d.join("report-3.png").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn 分页png全部成功时写出所有页面() {
        let d = png_tmp_dir("ok");
        let first = d.join("report.png");
        let pages = vec![b"P1".to_vec(), b"P2".to_vec(), b"P3".to_vec()];
        write_png_pages(&first, &pages).unwrap();
        assert_eq!(std::fs::read(&first).unwrap(), b"P1");
        assert_eq!(std::fs::read(d.join("report-2.png")).unwrap(), b"P2");
        assert_eq!(std::fs::read(d.join("report-3.png")).unwrap(), b"P3");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn 分页png中途失败只清理新写出的后续页() {
        let d = png_tmp_dir("fail_mid");
        let first = d.join("report.png");
        // 用户在保存框确认覆盖的旧文件：后续页失败也不能删它。
        std::fs::write(&first, b"OLD-FIRST").unwrap();
        let pages = vec![b"NEW-1".to_vec(), b"NEW-2".to_vec(), b"NEW-3".to_vec()];
        let calls = std::cell::Cell::new(0u32);
        let err = write_png_pages_with(&first, &pages, |p, b| {
            let n = calls.get() + 1;
            calls.set(n);
            if n == 3 {
                return Err("模拟磁盘写满".into());
            }
            std::fs::write(p, b).map_err(|e| e.to_string())
        })
        .unwrap_err();
        assert!(err.contains("模拟磁盘写满"), "err={err}");
        assert!(err.contains("已清理"), "错误信息应说明已清理后续页：{err}");
        assert_eq!(std::fs::read(&first).unwrap(), b"NEW-1", "第 1 页是确认过的目标，不能删");
        assert!(!d.join("report-2.png").exists(), "中途失败要清理本次新写出的后续页");
        assert!(!d.join("report-3.png").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    fn rename_tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("md_rename_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn 重命名补md扩展名按整个文件名判断() {
        assert_eq!(markdown_file_name("周记.2026"), "周记.2026.md");
        assert_eq!(markdown_file_name("周记"), "周记.md");
        assert_eq!(markdown_file_name("a.md"), "a.md");
        assert_eq!(markdown_file_name("a.markdown"), "a.markdown");
        assert_eq!(markdown_file_name("a.mdown"), "a.mdown");
        assert_eq!(markdown_file_name("A.MD"), "A.MD");
        assert_eq!(markdown_file_name("a.txt"), "a.txt.md");
    }

    #[test]
    fn 仅大小写改名得到新大小写路径() {
        let d = rename_tmp_dir("case");
        let old = d.join("readme.md");
        std::fs::write(&old, b"hi").unwrap();
        let dest = d.join(markdown_file_name("README.md"));
        rename_file(old.to_str().unwrap(), &dest).unwrap();
        let names: Vec<String> = std::fs::read_dir(&d)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec!["README.md".to_string()], "仅大小写改名没有落到新大小写");
        assert_eq!(std::fs::read_to_string(d.join("README.md")).unwrap(), "hi");
        let new_key = canonical_key(dest.to_str().unwrap()).unwrap();
        assert!(new_key.ends_with("README.md"), "新键应使用新大小写：{new_key}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn 带点文件名补md且同路径安全_冲突仍拒绝() {
        let d = rename_tmp_dir("dot");
        let old = d.join("旧名.md");
        std::fs::write(&old, b"x").unwrap();

        // 同路径：安全空操作，不改名也不动内容。
        rename_file(old.to_str().unwrap(), &old).unwrap();
        assert_eq!(std::fs::read_to_string(&old).unwrap(), "x");

        // `周记.2026` 必须补成 `周记.2026.md`，否则笔记库不认。
        let dest = d.join(markdown_file_name("周记.2026"));
        assert_eq!(dest.file_name().unwrap(), "周记.2026.md");
        rename_file(old.to_str().unwrap(), &dest).unwrap();
        assert!(dest.is_file());
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "x");

        // 目标有别的文件：拒绝，双方内容都不动。
        let other = d.join("另一篇.md");
        std::fs::write(&other, b"other").unwrap();
        let err = rename_file(dest.to_str().unwrap(), &other).unwrap_err();
        assert_eq!(err, "同名文件已存在");
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "x");
        assert_eq!(std::fs::read_to_string(&other).unwrap(), "other");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn 同路径不同大小写被识别为同一文件() {
        let d = rename_tmp_dir("samefile");
        let a = d.join("same.md");
        let b = d.join("other.md");
        std::fs::write(&a, b"a").unwrap();
        std::fs::write(&b, b"b").unwrap();
        assert!(same_file(&a, &a), "同一路径必须判定为同一文件");
        assert!(!same_file(&a, &b), "不同文件不能判定为同一文件");
        assert!(!same_file(&a, &d.join("missing.md")));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn 更新下载_只认本仓库地址并保留文件名() {
        let home = Path::new("/tmp/fake-home");
        let good = "https://github.com/laoertongxue/MarkEditor/releases/download/v1.2.3/MarkEditor_1.2.3_aarch64.dmg?token=x";
        assert!(update_url_allowed(good));
        assert_eq!(
            update_download_target(home, good).unwrap(),
            home.join("Downloads").join("MarkEditor_1.2.3_aarch64.dmg")
        );
        let direct = "https://release-assets.github.com/abc/App.Setup.exe";
        assert!(update_url_allowed(direct));
        assert_eq!(
            update_download_target(home, direct).unwrap(),
            home.join("Downloads").join("App.Setup.exe")
        );
        assert_eq!(update_file_name("https://x/pkg.tar.gz").unwrap(), "pkg.tar.gz");
        assert!(update_file_name("https://x/").is_err());
        assert!(update_file_name("https://x/..").is_err());
        assert!(update_file_name("https://x/a..b.dmg").is_err());
        assert!(update_download_target(home, "https://example.com/MarkEditor.dmg").is_err());
        assert!(update_download_target(
            home,
            "http://github.com/laoertongxue/MarkEditor/releases/download/v1/a.dmg"
        )
        .is_err());
    }

    #[test]
    fn 更新安装包_大小上限判断() {
        assert_eq!(MAX_UPDATE_BYTES, 200_000_000);
        assert!(!update_size_exceeded(0));
        assert!(!update_size_exceeded(MAX_UPDATE_BYTES - 1));
        assert!(!update_size_exceeded(MAX_UPDATE_BYTES), "恰好 200MB 允许");
        assert!(update_size_exceeded(MAX_UPDATE_BYTES + 1), "超过 200MB 拒绝");
    }

    fn update_tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("md_update_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn 更新下载流式写入_成功且超限或中断清理半成品() {
        let d = update_tmp_dir("stream");
        let names = |dir: &Path| -> Vec<String> {
            let mut v: Vec<String> = std::fs::read_dir(dir)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            v.sort();
            v
        };

        let dest = d.join("update.dmg");
        let written =
            save_update_stream(std::io::Cursor::new(b"hello".to_vec()), &dest, 8).unwrap();
        assert_eq!(written, 5);
        assert_eq!(std::fs::read(&dest).unwrap(), b"hello");
        assert_eq!(names(&d), vec!["update.dmg".to_string()], "成功后不留 .part");

        // 超限：不能覆盖已有的同名旧文件，并清掉写了一半的临时文件。
        std::fs::write(&dest, b"OLD").unwrap();
        let err = save_update_stream(std::io::Cursor::new(b"123456789".to_vec()), &dest, 8)
            .unwrap_err();
        assert_eq!(err, "安装包太大");
        assert_eq!(std::fs::read(&dest).unwrap(), b"OLD");
        assert_eq!(names(&d), vec!["update.dmg".to_string()], "超限要清理半成品");

        // 读失败（模拟下载中断）：同样清理半成品，旧文件不动。
        struct Broken;
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::new(
                    std::io::ErrorKind::ConnectionReset,
                    "connection reset",
                ))
            }
        }
        let err = save_update_stream(Broken, &dest, 8).unwrap_err();
        assert!(err.contains("下载失败"), "err={err}");
        assert_eq!(std::fs::read(&dest).unwrap(), b"OLD");
        assert_eq!(names(&d), vec!["update.dmg".to_string()], "中断要清理半成品");
        let _ = std::fs::remove_dir_all(&d);
    }
    #[test]
    fn pdf页面参数解析() {
        let a = parse_pdf_page_spec("<!doctype html><style>@page{size:A4;margin:16mm}</style>");
        assert!((a.width_in - 8.27).abs() < 1e-9);
        assert!((a.height_in - 11.69).abs() < 1e-9);
        assert!((a.margin_in - 16.0 / 25.4).abs() < 1e-9);
        let l = parse_pdf_page_spec("<style>@page { size: Letter; margin: 24mm }</style>");
        assert!((l.width_in - 8.5).abs() < 1e-9);
        assert!((l.height_in - 11.0).abs() < 1e-9);
        assert!((l.margin_in - 24.0 / 25.4).abs() < 1e-9);
        let d = parse_pdf_page_spec("<html></html>");
        assert_eq!(d, PdfPageSpec { width_in: 8.27, height_in: 11.69, margin_in: 0.55 });
    }

    #[test]
    fn 更新下载_取消回调清理半成品() {
        let d = update_tmp_dir("cancel");
        let dest = d.join("update.dmg");
        let mut seen = 0u64;
        let err = save_update_stream_with(std::io::Cursor::new(vec![b'x'; 256 * 1024]), &dest, 8_000_000, |n| {
            seen = n;
            false
        })
        .unwrap_err();
        assert_eq!(err, "下载已取消");
        assert!(seen > 0);
        assert!(!dest.exists());
        let leftovers: Vec<_> = std::fs::read_dir(&d).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert!(leftovers.is_empty(), "取消要清掉 .part：{leftovers:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn 草稿命令层_写入读取列出删除走临时数据根() {
        let d = app::settings::use_test_data_dir("draft_cmd");
        write_draft(
            "untitled-cmd1".into(),
            String::new(),
            "命令层草稿".into(),
            "正文命令层".into(),
        )
        .unwrap();
        let list = list_untitled_drafts();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].key, "untitled-cmd1");
        assert_eq!(list[0].title, "命令层草稿");
        let got = read_draft("untitled-cmd1".into()).unwrap().unwrap();
        assert_eq!(got.text, "正文命令层");
        assert_eq!(got.path, "");
        assert_eq!(got.title, "命令层草稿");
        assert!(got.newer, "未绑定路径的草稿应提示恢复");
        delete_draft("untitled-cmd1".into()).unwrap();
        assert!(read_draft("untitled-cmd1".into()).unwrap().is_none());
        assert!(list_untitled_drafts().is_empty());
        app::settings::clear_test_data_dir();
        let _ = std::fs::remove_dir_all(&d);
    }

}
