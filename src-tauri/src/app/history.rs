//! 本地文件版本快照。
//!
//! 版本存在应用数据目录，不往用户的 Markdown 文件夹里丢隐藏目录：
//! `%APPDATA%/MarkEditor/history/<path-hash>/`。
//! 每次保存/自动保存前把旧内容留一版；保留最近 100 版。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::atomic::atomic_write;

/// 测试里默认保留份数；运行时份数来自设置 `history_limit`。
#[cfg(test)]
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

/// 版本目录根（应用数据目录下 history/；测试可注入临时数据目录）。
fn history_root() -> PathBuf {
    super::settings::data_dir().join("history")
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
    idx.versions.sort_by_key(|b| std::cmp::Reverse(b.ts));
    if days > 0 {
        let cutoff = now_ms().saturating_sub(days as u64 * 86_400_000);
        // 按天只清「还留着」的版本：回收站里的版本不占名额、也不该被保留天数删掉，
        // 否则用户想放回时文件已经没了。至少保留最新的一份未删除版本。
        let newest_live = idx.versions.iter().position(|v| !v.trashed);
        let mut i = idx.versions.len();
        while i > 0 {
            i -= 1;
            if Some(i) == newest_live {
                continue;
            }
            if !idx.versions[i].trashed && idx.versions[i].ts < cutoff {
                let old = idx.versions.remove(i);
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

/// 重命名/改名成功后，把历史版本目录的键从旧路径迁到新路径。
pub fn rename_path_key(old: &str, new: &str) -> Result<(), String> {
    rename_path_key_in(&history_root(), old, new)
}

/// 把 `old` 的历史目录搬到 `new` 的键下。
///
/// 目标不存在时直接整体改名；目标已存在时合并索引（同 id 保留目标已有条目），
/// 把缺失的版本文件搬过去，再删掉旧目录。
fn rename_path_key_in(root: &Path, old: &str, new: &str) -> Result<(), String> {
    if old == new {
        return Ok(());
    }
    let src = doc_dir(root, old);
    let dst = doc_dir(root, new);
    if !src.exists() {
        return Ok(());
    }
    if !dst.exists() {
        fs::rename(&src, &dst).map_err(|e| format!("迁移版本目录失败：{e}"))?;
        let mut idx = load_index(&dst, new);
        idx.path = new.to_string();
        return save_index(&dst, &idx);
    }
    let src_idx = load_index(&src, old);
    let dst_idx = load_index(&dst, new);
    let mut merged = dst_idx;
    merged.path = new.to_string();
    let mut seen: HashSet<String> = merged.versions.iter().map(|v| v.id.clone()).collect();
    for v in src_idx.versions {
        if seen.insert(v.id.clone()) {
            merged.versions.push(v);
        }
    }
    merged.versions.sort_by_key(|b| std::cmp::Reverse(b.ts));
    for v in &merged.versions {
        let from = version_file(&src, &v.id);
        let to = version_file(&dst, &v.id);
        if from.exists() && !to.exists() {
            fs::rename(&from, &to).map_err(|e| format!("迁移版本文件失败：{e}"))?;
        }
    }
    save_index(&dst, &merged)?;
    let _ = fs::remove_dir_all(&src);
    Ok(())
}

/// 保存一份快照；内容与最新版本相同则不重复写。
pub fn snapshot(path: &str, bytes: &[u8], source: &str) -> Result<HistoryVersion, String> {
    let settings = super::settings::load_settings_from(&super::settings::data_dir().join("settings.json"));
    snapshot_in_with(
        &history_root(),
        path,
        bytes,
        source,
        settings.history_limit as usize,
        settings.history_days,
    )
}

#[cfg(test)]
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
    idx.versions.sort_by_key(|b| std::cmp::Reverse(b.ts));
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
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_root() -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "md-history-test-{}-{}",
            std::process::id(),
            TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&p);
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

    #[test]
    fn prune_days_skips_trashed_and_keeps_newest_live() {
        let root = temp_root();
        let file = "/tmp/days.md";
        let dir = doc_dir(&root, file);
        fs::create_dir_all(&dir).unwrap();
        let old_ts = now_ms().saturating_sub(40 * 86_400_000);
        let entries = vec![
            VersionEntry {
                id: "trashed-old".into(),
                ts: old_ts,
                size: 1,
                source: "save".into(),
                hash: "a".into(),
                trashed: true,
            },
            VersionEntry {
                id: "live-old".into(),
                ts: old_ts + 1,
                size: 1,
                source: "save".into(),
                hash: "b".into(),
                trashed: false,
            },
            VersionEntry {
                id: "live-recent".into(),
                ts: now_ms(),
                size: 1,
                source: "save".into(),
                hash: "c".into(),
                trashed: false,
            },
        ];
        for v in &entries {
            fs::write(version_file(&dir, &v.id), b"x").unwrap();
        }
        save_index(
            &dir,
            &Index {
                path: file.to_string(),
                versions: entries,
            },
        )
        .unwrap();

        snapshot_in_with(&root, file, b"# newest", "save", MAX_VERSIONS, 30).unwrap();

        let idx = load_index(&dir, file);
        let ids: Vec<&str> = idx.versions.iter().map(|v| v.id.as_str()).collect();
        assert!(ids.contains(&"trashed-old"), "按天清理误删了回收站版本：{ids:?}");
        assert!(version_file(&dir, "trashed-old").exists(), "回收站版本文件被删了");
        assert!(ids.contains(&"live-recent"), "较新的版本不该被清：{ids:?}");
        assert!(!ids.contains(&"live-old"), "超过保留天数的未删除版本应被清：{ids:?}");
        assert!(!version_file(&dir, "live-old").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_path_key_moves_history_to_new_key() {
        let root = temp_root();
        let old = "/tmp/old-name.md";
        let new = "/tmp/new-name.md";
        let v1 = snapshot_in(&root, old, b"# one", "save").unwrap();
        let v2 = snapshot_in(&root, old, b"# two", "save").unwrap();
        rename_path_key_in(&root, old, new).unwrap();
        assert!(!doc_dir(&root, old).exists(), "旧键目录应已迁走");
        let idx = load_index(&doc_dir(&root, new), new);
        assert_eq!(idx.path, new);
        let ids: Vec<&str> = idx.versions.iter().map(|v| v.id.as_str()).collect();
        assert!(ids.contains(&v1.id.as_str()) && ids.contains(&v2.id.as_str()), "{ids:?}");
        assert_eq!(list_in(&root, new, false).unwrap().len(), 2);
        assert!(list_in(&root, old, false).unwrap().is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_path_key_merges_into_existing_target() {
        let root = temp_root();
        let old = "/tmp/src.md";
        let new = "/tmp/dst.md";
        let a = snapshot_in(&root, old, b"# from-src", "save").unwrap();
        let b = snapshot_in(&root, new, b"# from-dst", "save").unwrap();
        rename_path_key_in(&root, old, new).unwrap();
        let idx = load_index(&doc_dir(&root, new), new);
        let ids: Vec<&str> = idx.versions.iter().map(|v| v.id.as_str()).collect();
        assert!(ids.contains(&a.id.as_str()), "来源版本丢了：{ids:?}");
        assert!(ids.contains(&b.id.as_str()), "目标已有版本丢了：{ids:?}");
        assert_eq!(idx.versions.len(), 2);
        assert_eq!(fs::read_to_string(version_file(&doc_dir(&root, new), &a.id)).unwrap(), "# from-src");
        assert_eq!(fs::read_to_string(version_file(&doc_dir(&root, new), &b.id)).unwrap(), "# from-dst");
        assert!(!doc_dir(&root, old).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_path_key_noop_when_source_missing_or_same() {
        let root = temp_root();
        let old = "/tmp/none.md";
        let new = "/tmp/other.md";
        rename_path_key_in(&root, old, new).unwrap();
        assert!(!doc_dir(&root, new).exists(), "没有旧历史时不应凭空建目标目录");
        let v = snapshot_in(&root, old, b"# one", "save").unwrap();
        rename_path_key_in(&root, old, old).unwrap();
        assert!(doc_dir(&root, old).exists());
        assert!(list_in(&root, old, false).unwrap().iter().any(|x| x.id == v.id));
        let _ = fs::remove_dir_all(&root);
    }
    #[test]
    fn 真实版本入口跟随数据目录覆盖_快照列表读取删除() {
        let d = crate::app::settings::use_test_data_dir("history_real");
        let path = "/tmp/vault/真实笔记.md";
        let v = snapshot(path, "第一版".as_bytes(), "save").unwrap();
        let versions = list(path).unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].id, v.id);
        assert_eq!(read(path, &v.id).unwrap(), "第一版");
        delete(path, &v.id).unwrap();
        assert!(list(path).unwrap().is_empty());
        crate::app::settings::clear_test_data_dir();
        let _ = fs::remove_dir_all(&d);
    }

}
