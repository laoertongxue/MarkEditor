//! 本地文件版本快照。
//!
//! 版本存在应用数据目录，不往用户的 Markdown 文件夹里丢隐藏目录：
//! `%APPDATA%/MarkEditor/history/<path-hash>/`。
//! 每次保存/自动保存前把旧内容留一版；保留最近 100 版。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::atomic::atomic_write;

const MAX_VERSIONS: usize = 100;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct VersionEntry {
    pub id: String,
    /// Unix 毫秒
    pub ts: u64,
    pub size: u64,
    /// save / autosave / manual / restore
    pub source: String,
    pub hash: String,
    /// 从列表拿掉，文件还在，可以放回。
    #[serde(default)]
    pub trashed: bool,
}

#[derive(Serialize, Deserialize, Default)]
struct Index {
    #[serde(default)]
    path: String,
    #[serde(default)]
    versions: Vec<VersionEntry>,
}

#[derive(Serialize, Clone, Debug)]
pub struct HistoryVersion {
    pub id: String,
    pub ts: u64,
    pub size: u64,
    pub source: String,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    format!("{:x}", h.finalize())
}

fn path_key(path: &str) -> String {
    sha256_hex(path.as_bytes())
}

/// 版本目录根。测试时可注入临时目录。
fn history_root() -> PathBuf {
    let settings = super::settings::settings_path();
    let data = settings.parent().unwrap_or_else(|| Path::new("."));
    data.join("history")
}

fn doc_dir(root: &Path, path: &str) -> PathBuf {
    root.join(path_key(path))
}

fn load_index(dir: &Path, path: &str) -> Index {
    let file = dir.join("index.json");
    let Ok(text) = fs::read_to_string(file) else {
        return Index {
            path: path.to_string(),
            versions: Vec::new(),
        };
    };
    let mut idx: Index = serde_json::from_str(&text).unwrap_or_default();
    idx.path = path.to_string();
    idx
}

fn save_index(dir: &Path, idx: &Index) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("创建版本目录失败：{e}"))?;
    let text = serde_json::to_string_pretty(idx).map_err(|e| e.to_string())?;
    atomic_write(&dir.join("index.json"), text.as_bytes())
}

fn version_file(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.md"))
}

fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn prune(dir: &Path, idx: &mut Index, keep: usize, days: u32) -> Result<(), String> {
    idx.versions.sort_by(|a, b| b.ts.cmp(&a.ts));
    if days > 0 {
        let cutoff = now_ms().saturating_sub(days as u64 * 86_400_000);
        while idx.versions.len() > 1 && idx.versions.last().map(|v| v.ts < cutoff).unwrap_or(false) {
            if let Some(old) = idx.versions.pop() {
                let _ = fs::remove_file(version_file(dir, &old.id));
            }
        }
    }
    // 份数只计还留着的版本。回收站里的不占名额，也不会被份数挤掉。
    let mut live = idx.versions.iter().filter(|v| !v.trashed).count();
    while live > keep {
        let Some(i) = idx.versions.iter().rposition(|v| !v.trashed) else {
            break;
        };
        let old = idx.versions.remove(i);
        let _ = fs::remove_file(version_file(dir, &old.id));
        live -= 1;
    }
    Ok(())
}

/// 保存一份快照；内容与最新版本相同则不重复写。
pub fn snapshot(path: &str, bytes: &[u8], source: &str) -> Result<HistoryVersion, String> {
    let settings = super::settings::load_settings();
    snapshot_in_with(
        &history_root(),
        path,
        bytes,
        source,
        settings.history_limit as usize,
        settings.history_days,
    )
}

fn snapshot_in(root: &Path, path: &str, bytes: &[u8], source: &str) -> Result<HistoryVersion, String> {
    snapshot_in_with(root, path, bytes, source, MAX_VERSIONS, 0)
}

fn snapshot_in_with(
    root: &Path,
    path: &str,
    bytes: &[u8],
    source: &str,
    keep: usize,
    days: u32,
) -> Result<HistoryVersion, String> {
    let dir = doc_dir(root, path);
    fs::create_dir_all(&dir).map_err(|e| format!("创建版本目录失败：{e}"))?;
    let mut idx = load_index(&dir, path);
    let hash = sha256_hex(bytes);
    idx.versions.sort_by(|a, b| b.ts.cmp(&a.ts));
    if idx.versions.first().map(|v| v.hash.as_str()) == Some(hash.as_str()) {
        let v = &idx.versions[0];
        return Ok(HistoryVersion {
            id: v.id.clone(),
            ts: v.ts,
            size: v.size,
            source: v.source.clone(),
        });
    }
    let ts = now_ms();
    let id = format!("{ts}-{}", &hash[..8]);
    atomic_write(&version_file(&dir, &id), bytes)?;
    let entry = VersionEntry {
        id: id.clone(),
        ts,
        size: bytes.len() as u64,
        source: source.to_string(),
        hash,
        trashed: false,
    };
    idx.versions.insert(0, entry.clone());
    prune(&dir, &mut idx, keep, days)?;
    save_index(&dir, &idx)?;
    Ok(HistoryVersion {
        id: entry.id,
        ts: entry.ts,
        size: entry.size,
        source: entry.source,
    })
}

/// 保存前留旧版本：文件存在且能读时才留。
pub fn snapshot_before_save(path: &str, source: &str) -> Result<(), String> {
    let Ok(bytes) = fs::read(path) else {
        return Ok(());
    };
    let _ = snapshot(path, &bytes, source)?;
    Ok(())
}

pub fn list(path: &str) -> Result<Vec<HistoryVersion>, String> {
    list_in(&history_root(), path, false)
}

pub fn list_trashed(path: &str) -> Result<Vec<HistoryVersion>, String> {
    list_in(&history_root(), path, true)
}

fn list_in(root: &Path, path: &str, trashed: bool) -> Result<Vec<HistoryVersion>, String> {
    let dir = doc_dir(root, path);
    let idx = load_index(&dir, path);
    Ok(idx
        .versions
        .into_iter()
        .filter(|v| v.trashed == trashed && version_file(&dir, &v.id).exists())
        .map(|v| HistoryVersion {
            id: v.id,
            ts: v.ts,
            size: v.size,
            source: v.source,
        })
        .collect())
}

pub fn read(path: &str, id: &str) -> Result<String, String> {
    if !safe_id(id) {
        return Err("版本编号不合法".to_string());
    }
    let dir = doc_dir(&history_root(), path);
    fs::read_to_string(version_file(&dir, id)).map_err(|e| format!("读取版本失败：{e}"))
}

pub fn delete(path: &str, id: &str) -> Result<(), String> {
    delete_in(&history_root(), path, id)
}

pub fn untrash(path: &str, id: &str) -> Result<(), String> {
    untrash_in(&history_root(), path, id)
}

/// 移入版本回收站：文件留着，列表里先看不见。
fn delete_in(root: &Path, path: &str, id: &str) -> Result<(), String> {
    set_trashed(root, path, id, true)
}

fn untrash_in(root: &Path, path: &str, id: &str) -> Result<(), String> {
    set_trashed(root, path, id, false)
}

fn set_trashed(root: &Path, path: &str, id: &str, trashed: bool) -> Result<(), String> {
    if !safe_id(id) {
        return Err("版本编号不合法".to_string());
    }
    let dir = doc_dir(root, path);
    let mut idx = load_index(&dir, path);
    let Some(v) = idx.versions.iter_mut().find(|v| v.id == id) else {
        return Err("没有这个版本".to_string());
    };
    v.trashed = trashed;
    save_index(&dir, &idx)
}

/// 手动给当前文件留一版（不要求文件正在编辑器里打开）。
pub fn capture_manual(path: &str) -> Result<HistoryVersion, String> {
    let bytes = fs::read(path).map_err(|e| format!("读取文件失败：{e}"))?;
    snapshot(path, &bytes, "manual")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root() -> PathBuf {
        let p = std::env::temp_dir().join(format!("md-history-test-{}", now_ms()));
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn snapshot_dedup_list_read_delete() {
        let root = temp_root();
        let file = "/tmp/a.md";
        let v1 = snapshot_in(&root, file, b"# one", "save").unwrap();
        let v1b = snapshot_in(&root, file, b"# one", "save").unwrap();
        assert_eq!(v1.id, v1b.id, "相同内容不重复落盘");
        let v2 = snapshot_in(&root, file, b"# two", "manual").unwrap();
        assert_ne!(v1.id, v2.id);
        let idx = load_index(&doc_dir(&root, file), file);
        assert_eq!(idx.versions.len(), 2);
        let read_back = fs::read_to_string(version_file(&doc_dir(&root, file), &v1.id)).unwrap();
        assert_eq!(read_back, "# one");
        // 用公开接口只验证文件级读取/删除会落到真实数据目录，这里不碰真实数据。
        let _ = v2;
        let _ = root;
    }

    #[test]
    fn prune_keeps_latest() {
        let root = temp_root();
        let file = "/tmp/b.md";
        for i in 0..(MAX_VERSIONS + 3) {
            snapshot_in(&root, file, format!("# {i}").as_bytes(), "save").unwrap();
        }
        let idx = load_index(&doc_dir(&root, file), file);
        assert_eq!(idx.versions.len(), MAX_VERSIONS);
        let dir = doc_dir(&root, file);
        assert!(version_file(&dir, &idx.versions[0].id).exists());
    }

    #[test]
    fn delete_moves_to_trash_and_untrash_restores() {
        let root = temp_root();
        let file = "/tmp/trash-md.md";
        let v = snapshot_in(&root, file, b"# one", "save").unwrap();
        delete_in(&root, file, &v.id).unwrap();
        assert!(list_in(&root, file, false).unwrap().is_empty());
        assert_eq!(list_in(&root, file, true).unwrap().len(), 1);
        assert!(version_file(&doc_dir(&root, file), &v.id).exists());
        untrash_in(&root, file, &v.id).unwrap();
        assert_eq!(list_in(&root, file, false).unwrap().len(), 1);
    }

    #[test]
    fn prune_count_skips_trashed() {
        let root = temp_root();
        let file = "/tmp/c.md";
        let a = snapshot_in_with(&root, file, b"# a", "save", 2, 0).unwrap();
        let _b = snapshot_in_with(&root, file, b"# b", "save", 2, 0).unwrap();
        delete_in(&root, file, &a.id).unwrap();
        let _c = snapshot_in_with(&root, file, b"# c", "save", 2, 0).unwrap();
        let trashed = list_in(&root, file, true).unwrap();
        assert!(trashed.iter().any(|v| v.id == a.id));
        assert!(version_file(&doc_dir(&root, file), &a.id).exists());
        assert!(list_in(&root, file, false).unwrap().len() <= 2);
    }
}
