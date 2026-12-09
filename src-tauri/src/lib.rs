pub mod app;
pub mod doc;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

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
    state.granted.lock().unwrap().insert(key.clone());
    Ok(key)
}

fn require_grant(state: &AppState, path: &str) -> Result<String, String> {
    let key = canonical_key(path)?;
    if state.granted.lock().unwrap().contains(&key) {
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
    let mut docs = state.docs.lock().unwrap();
    let session = docs
        .get_mut(tab)
        .ok_or_else(|| format!("没有这个标签页：{tab}"))?;
    Ok(f(session))
}

/// 取走待打开的文件路径（取走后清空）。
#[tauri::command]
fn take_pending_paths(state: tauri::State<AppState>) -> Vec<String> {
    std::mem::take(&mut *state.pending.lock().unwrap())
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
        let docs = state.docs.lock().unwrap();
        if let Some((id, _)) = docs.iter().find(|(id, s)| s.path == path && *id != &tab) {
            return Err(format!("already-open:{id}"));
        }
    }
    let session = DocSession::open(&path)?;
    let meta = session.meta();
    state.docs.lock().unwrap().insert(tab, session);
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
    state.docs.lock().unwrap().insert(tab, session);
    Ok(meta)
}

/// 关掉一个标签页（把文档从内存里放掉）。返回是否真的关掉了。
#[tauri::command]
fn close_document(tab: String, state: tauri::State<AppState>) -> bool {
    state.docs.lock().unwrap().remove(&tab).is_some()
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

/// 笔记库：列出选中目录里的 Markdown。这些路径是用户自己选的目录，记入本会话授权。
#[tauri::command]
fn list_notes(state: tauri::State<AppState>) -> Result<Vec<app::notes::NoteCard>, String> {
    let root = app::settings::load_settings().notes_root;
    if root.trim().is_empty() {
        return Ok(Vec::new());
    }
    let cards = app::notes::list(&root)?;
    for card in &cards {
        let _ = grant(&state, &card.path);
    }
    Ok(cards)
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

/// 选择笔记库目录，写入设置。
#[tauri::command]
async fn pick_notes_root(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let Some(folder) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let path = folder.into_path().map_err(|e| e.to_string())?;
    let key = canonical_key(&path.to_string_lossy())?;
    let mut settings = app::settings::load_settings();
    settings.notes_root = key.clone();
    app::settings::save_settings(&settings)?;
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
async fn sync_root(open_paths: Vec<String>) -> Result<app::s3_sync::SyncRootResult, String> {
    let cfg = app::settings::load_settings().sync;
    tauri::async_runtime::spawn_blocking(move || app::s3_sync::sync_root(&cfg, &open_paths))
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
    state: tauri::State<AppState>,
) -> Result<EditOut, String> {
    ensure_writable(&state)?;
    Ok(with_doc(&state, &tab, |s| s.editor.edit(start, end, &text))?)
}

/// 撤销一步。返回 None 表示没有可撤销的步骤。
#[tauri::command]
fn undo(tab: String, state: tauri::State<AppState>) -> Result<Option<EditOut>, String> {
    ensure_writable(&state)?;
    Ok(with_doc(&state, &tab, |s| s.editor.undo())?)
}

/// 重做一步。返回 None 表示没有可重做的步骤。
#[tauri::command]
fn redo(tab: String, state: tauri::State<AppState>) -> Result<Option<EditOut>, String> {
    ensure_writable(&state)?;
    Ok(with_doc(&state, &tab, |s| s.editor.redo())?)
}

/// 取某个块的源码（代理 textarea 要的就是它）。
#[tauri::command]
fn get_block_source(
    tab: String,
    index: usize,
    state: tauri::State<AppState>,
) -> Result<Option<String>, String> {
    Ok(with_doc(&state, &tab, |s| s.editor.block_source(index).map(|s| s.to_string()))?)
}

/// 当前文档的块表（**不重读文件**）。源码模式改完文档后用它刷新前端。
#[tauri::command]
fn doc_meta(tab: String, state: tauri::State<AppState>) -> Result<DocMeta, String> {
    Ok(with_doc(&state, &tab, |s| s.meta())?)
}

/// 当前文档的全部源码（源码编辑模式用）。
#[tauri::command]
fn get_document_text(tab: String, state: tauri::State<AppState>) -> Result<String, String> {
    Ok(with_doc(&state, &tab, |s| s.editor.doc.text().to_string())?)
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
    Ok(with_doc(&state, &tab, |s| {
        s.editor.footnote_block(&label).map(|i| i as u32)
    })?)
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
        let docs = state.docs.lock().unwrap();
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
    Ok(Some(out))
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
    let mut dest = parent.join(name);
    if dest.extension().is_none() {
        dest.set_extension("md");
    }
    let dest_display = dest.to_string_lossy().to_string();
    let new_key_preview = canonical_key(&dest_display)?;
    if new_key_preview == old_key {
        return Ok(old_key);
    }
    if dest.exists() {
        return Err("同名文件已存在".to_string());
    }
    {
        let docs = state.docs.lock().unwrap();
        if docs
            .iter()
            .any(|(id, s)| *id != tab && s.path == new_key_preview)
        {
            return Err("目标文件已在其他标签打开".to_string());
        }
    }
    std::fs::rename(&old_key, &dest).map_err(|e| format!("重命名失败：{e}"))?;
    let new_key = grant(&state, &dest.to_string_lossy())?;
    state.granted.lock().unwrap().remove(&old_key);
    with_doc(&state, &tab, |s| {
        s.path = new_key.clone();
        Ok::<(), String>(())
    })??;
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
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    let html = with_doc(&state, &tab, |s| app::export::export_html(&s.editor, &s.title()))?;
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

/// 把 `foo (1).pdf`、`foo (2).pdf` 这类候选找一个不存在的。
#[cfg(target_os = "windows")]
fn unique_pdf_path(base: PathBuf) -> PathBuf {
    if !base.exists() {
        return base;
    }
    let parent = base.parent().map(Path::to_path_buf).unwrap_or_default();
    let stem = base
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("未命名")
        .to_string();
    let ext = base
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("pdf")
        .to_string();
    for n in 1..1000 {
        let candidate = parent.join(format!("{stem} ({n}).{ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    base
}

/// PDF 直接落盘的位置：优先文档同目录同名 `.pdf`；未保存文档放「文档/墨」。
#[cfg(target_os = "windows")]
fn pdf_output_path(app: &tauri::AppHandle, doc_path: &str) -> Result<PathBuf, String> {
    if doc_path.is_empty() {
        let dir = app
            .path()
            .document_dir()
            .map_err(|e| format!("取文档目录失败：{e}"))?
            .join("墨");
        std::fs::create_dir_all(&dir).map_err(|e| format!("建目录失败：{e}"))?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        return Ok(unique_pdf_path(dir.join(format!("未命名-{stamp}.pdf"))));
    }
    let p = Path::new(doc_path);
    let parent = p.parent().ok_or_else(|| "文档没有父目录".to_string())?;
    let stem = p
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("未命名");
    Ok(unique_pdf_path(parent.join(format!("{stem}.pdf"))))
}

/// 直接导出 PDF：用 WebView2 的 `PrintToPdf` 写文件，**不弹系统打印框**。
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
) -> Result<String, String> {
    let doc_path = with_doc(&state, &tab, |s| s.path.clone())?;
    let out = pdf_output_path(&app, &doc_path)?;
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
                    // A4（英寸），四周 0.55in ≈ 14mm；打印底色，不要页眉页脚。
                    settings.SetPageWidth(8.27).map_err(|e| e.to_string())?;
                    settings.SetPageHeight(11.69).map_err(|e| e.to_string())?;
                    settings.SetMarginTop(0.55).map_err(|e| e.to_string())?;
                    settings.SetMarginBottom(0.55).map_err(|e| e.to_string())?;
                    settings.SetMarginLeft(0.55).map_err(|e| e.to_string())?;
                    settings.SetMarginRight(0.55).map_err(|e| e.to_string())?;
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
    Ok(out_str)
}

/// 非 Windows（项目主要目标是 Windows）没有 WebView2，保留明确报错。
#[cfg(not(target_os = "windows"))]
#[tauri::command]
async fn export_pdf_file(
    _app: tauri::AppHandle,
    _state: tauri::State<'_, AppState>,
    _tab: String,
) -> Result<String, String> {
    Err("直接导出 PDF 目前只支持 Windows（WebView2 PrintToPdf）".to_string())
}


/// 全文搜索（M6.1）：返回命中位置（块索引 + 全局 UTF-16 偏移）。
#[tauri::command]
fn search_document(
    tab: String,
    query: String,
    limit: Option<usize>,
    state: tauri::State<AppState>,
) -> Result<Vec<SearchHit>, String> {
    Ok(with_doc(&state, &tab, |s| {
        app::search::search_doc(&s.editor, &query, limit.unwrap_or(200))
    })?)
}

/// 大纲（M6.2）：标题列表（块索引 + 级别 + 纯文本）。
#[tauri::command]
fn outline_document(
    tab: String,
    state: tauri::State<AppState>,
) -> Result<Vec<OutlineItem>, String> {
    Ok(with_doc(&state, &tab, |s| app::outline::outline_doc(&s.editor))?)
}

/// 导出**自包含 HTML**（M6.3）：内联 CSS，不依赖外部资源。
#[tauri::command]
fn export_html(tab: String, state: tauri::State<AppState>) -> Result<String, String> {
    with_doc(&state, &tab, |s| app::export::export_html(&s.editor, &s.title()))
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
            ("", "", None),
            ("save", "保存", Some("CmdOrCtrl+S")),
            ("save-as", "另存为…", Some("CmdOrCtrl+Shift+S")),
            ("save-all", "保存所有", Some("CmdOrCtrl+Alt+S")),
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
            ("quick-export", "按默认格式导出", None),
            ("export", "导出…", None),
            ("", "", None),
            ("close-tab", "关闭标签", None),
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
            ("p", "正文", None),
            ("", "", None),
            ("h1", "标题 1", None),
            ("h2", "标题 2", None),
            ("h3", "标题 3", None),
            ("h4", "标题 4", None),
            ("h5", "标题 5", None),
            ("h6", "标题 6", None),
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
        ],
    ),
    (
        "格式",
        &[
            ("copy-plain", "复制为纯文本", None),
            ("copy-html", "复制为 HTML", None),
        ],
    ),
    (
        "视图",
        &[
            ("sidebar", "显示 / 隐藏侧边栏", None),
            ("library", "笔记库", None),
            ("outline", "大纲", Some("CmdOrCtrl+Shift+O")),
            ("", "", None),
            ("source", "源码模式", Some("CmdOrCtrl+E")),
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
        "主题",
        &[
            ("theme", "主题设置…", None),
            ("code-theme", "代码主题…", None),
        ],
    ),
    (
        "帮助",
        &[
            ("command-palette", "命令面板…", Some("CmdOrCtrl+K")),
            // Windows / Linux：设置放这里。macOS 在应用菜单里挂同 id，构建时跳过本条以免重复。
            ("app-settings", "设置…", Some("CmdOrCtrl+,")),
            ("default", "设为默认 Markdown 编辑器", None),
        ],
    ),
];

fn build_menu<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};

    let mut bar = MenuBuilder::new(app);

    // macOS 应用菜单对齐 Typora：About / 设置 / Services / Hide / Quit。
    // 第一个 submenu 必须是应用菜单，否则会显示成普通的“文件”菜单。
    // 显示名：中文环境「墨」，其他环境「Mo」。
    #[cfg(target_os = "macos")]
    {
        let settings = MenuItemBuilder::with_id("app-settings", "设置…")
            .accelerator("CmdOrCtrl+,")
            .build(app)?;
        let app_menu = SubmenuBuilder::new(app, app_display_name())
            .about(None)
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

    // 与 web/src/code-themes-data.json 对齐的常用代码主题（原生子菜单；更多仍走设置）。
    const CODE_THEME_ITEMS: &[(&str, &str)] = &[
        ("auto", "跟随界面"),
        ("github", "竹简 · GitHub"),
        ("quiet", "晨雾 · Quiet"),
        ("solarized-light", "素笺 · Solarized Light"),
        ("xcode", "霜华 · Xcode"),
        ("one-light", "清昼 · One Light"),
        ("rose-dawn", "桃霞 · Rosé Pine Dawn"),
        ("github-dark", "玄墨 · GitHub Dark"),
        ("monokai", "焦墨 · Monokai"),
        ("dracula", "紫夜 · Dracula"),
        ("nord", "北溟 · Nord"),
        ("one-dark", "夜窗 · One Dark"),
        ("tokyo-night", "江户 · Tokyo Night"),
        ("solarized-dark", "暮色 · Solarized Dark"),
        ("ayu-mirage", "蜃楼 · Ayu Mirage"),
    ];

    for (title, items) in MENU {
        let mut group = SubmenuBuilder::new(app, *title);
        for (id, label, accel) in *items {
            // macOS 的设置已在应用菜单，这里跳过，避免同一 id 挂两次。
            #[cfg(target_os = "macos")]
            if *id == "app-settings" {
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
                    let mut item = MenuItemBuilder::with_id(*id, *label);
                    if let Some(accel) = accel {
                        item = item.accelerator(*accel);
                    }
                    group.item(&item.build(app)?)
                }
            };
        }
        if *title == "主题" {
            let mut code_sub = SubmenuBuilder::new(app, "切换代码主题");
            for (id, label) in CODE_THEME_ITEMS {
                let item = MenuItemBuilder::with_id(format!("set-code-theme:{id}"), *label).build(app)?;
                code_sub = code_sub.item(&item);
            }
            group = group.item(&code_sub.build()?);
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
            st.pending.lock().unwrap().extend(files.clone());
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
            export_html,
            read_doc_image,
            export_html_file,
            export_png_file,
            export_pdf_file,
            save_image,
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
            state.pending.lock().unwrap().extend(files.clone());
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
}
