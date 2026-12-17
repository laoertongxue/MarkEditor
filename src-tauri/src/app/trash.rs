//! 文件回收站：把文件移到应用数据目录，而不是直接删除。
//!
//! 恢复时若原路径已被占用，会生成 `姓名 (恢复 时间).md`，不覆盖现有文件。
//! 回收站里的文件不会参与同步。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::atomic::atomic_write;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TrashEntry {
    pub id: String,
    pub original_path: String,
    pub name: String,
    pub deleted_at: u64,
    pub size: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn trash_root() -> PathBuf {
    super::settings::data_dir().join("trash")
}

fn entry_dir(id: &str) -> PathBuf {
    trash_root().join(id)
}

fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 原子占用一个唯一的回收站条目目录：`{now}-{sanitize(name)}`，撞名则 `-2`、`-3`…
///
/// 用 `fs::create_dir` 的 AlreadyExists 判断冲突，而不是先查 exists 再建；
/// 同一毫秒批量回收中文名（sanitize 后都变成 `file`）也不会互相覆盖。
fn allocate_entry_dir(root: &Path, now: u64, name: &str) -> Result<(String, PathBuf), String> {
    fs::create_dir_all(root).map_err(|e| format!("创建回收站目录失败：{e}"))?;
    let base = format!("{now}-{}", sanitize(name));
    if !safe_id(&base) {
        return Err("回收站条目编号不合法".to_string());
    }
    for n in 1..=10_000u32 {
        let id = if n == 1 { base.clone() } else { format!("{base}-{n}") };
        if !safe_id(&id) {
            return Err("回收站条目编号过长".to_string());
        }
        let dir = root.join(&id);
        match fs::create_dir(&dir) {
            Ok(()) => return Ok((id, dir)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("创建回收站目录失败：{e}")),
        }
    }
    Err("回收站条目过多，无法分配新的目录".to_string())
}

fn read_entry(dir: &Path) -> Option<TrashEntry> {
    let text = fs::read_to_string(dir.join("meta.json")).ok()?;
    serde_json::from_str(&text).ok()
}

/// 把 `src` 移到 `dest`；跨盘等 rename 失败时退回 copy + remove。
/// 失败时不留下半份副本，也不删原文件（删除失败会把副本清掉）。
fn move_content(src: &Path, dest: &Path) -> Result<(), String> {
    if fs::rename(src, dest).is_ok() {
        return Ok(());
    }
    fs::copy(src, dest).map_err(|e| format!("复制失败：{e}"))?;
    if let Err(e) = fs::remove_file(src) {
        let _ = fs::remove_file(dest);
        return Err(format!("删除原文件失败：{e}"));
    }
    Ok(())
}

/// 写 meta 失败后把 content 移回原路径。
///
/// 优先用硬链接原子占住原路径：原路径若已被重新占用会失败而不是覆盖别人的新文件；
/// 硬链接不可用时再退回 copy + remove。回滚失败返回 false，调用方保留回收站现场。
fn rollback_content(dest: &Path, src: &Path) -> bool {
    if fs::hard_link(dest, src).is_ok() {
        let _ = fs::remove_file(dest);
        return true;
    }
    if src.exists() {
        return false;
    }
    if fs::copy(dest, src).is_err() {
        // 复制失败可能留下半个原文件；它不是完整内容，清掉以免误以为恢复成功。
        let _ = fs::remove_file(src);
        return false;
    }
    let _ = fs::remove_file(dest);
    true
}

/// 把文件移入指定回收站根目录（测试可传临时目录，不依赖真实 HOME）。
fn trash_path_with<F>(
    root: &Path,
    path: &str,
    now: u64,
    write_meta: F,
) -> Result<TrashEntry, String>
where
    F: FnOnce(&Path, &[u8]) -> Result<(), String>,
{
    let src = Path::new(path)
        .canonicalize()
        .map_err(|e| format!("文件不存在：{e}"))?;
    if !src.is_file() {
        return Err("只能移入回收站一个普通文件".to_string());
    }
    let size = fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
    let name = src
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "未命名".to_string());
    let (id, dir) = allocate_entry_dir(root, now, &name)?;
    let dest = dir.join("content");
    let original = src.to_string_lossy();
    let original = original.strip_prefix(r"\\?\").unwrap_or(&original).to_string();
    let entry = TrashEntry {
        id,
        original_path: original,
        name,
        deleted_at: now,
        size,
    };
    let json = match serde_json::to_string_pretty(&entry) {
        Ok(json) => json,
        Err(e) => {
            let _ = fs::remove_dir_all(&dir);
            return Err(e.to_string());
        }
    };
    if let Err(e) = move_content(&src, &dest) {
        // 源文件还在（或 move_content 已自行清掉半份副本），清掉刚占用的空目录。
        let _ = fs::remove_dir_all(&dir);
        return Err(format!("移入回收站失败：{e}"));
    }
    if let Err(e) = write_meta(&dir.join("meta.json"), json.as_bytes()) {
        if rollback_content(&dest, &src) {
            // 内容已回到原路径；meta 临时文件/空目录一并清掉。
            let _ = fs::remove_dir_all(&dir);
            return Err(format!("写入回收站索引失败：{e}（原文件已还原）"));
        }
        // 回滚失败：内容仍在回收站目录里，保留现场并明确告知位置，绝不删掉。
        return Err(format!(
            "写入回收站索引失败：{e}；原文件未能还原，内容已移到回收站目录 {}（{}），请手动移回 {}",
            dir.display(),
            dest.display(),
            src.display()
        ));
    }
    Ok(entry)
}

/// 把文件移入回收站。返回条目信息。
pub fn trash_path(path: &str) -> Result<TrashEntry, String> {
    trash_path_with(&trash_root(), path, now_ms(), |meta, bytes| {
        atomic_write(meta, bytes)
    })
}

fn sanitize(name: &str) -> String {
    let stem = Path::new(name)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let cleaned: String = stem
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(24)
        .collect();
    if cleaned.is_empty() {
        "file".to_string()
    } else {
        cleaned
    }
}

pub fn list() -> Vec<TrashEntry> {
    let root = trash_root();
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut out: Vec<TrashEntry> = entries
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| read_entry(&e.path()))
        .filter(|e| entry_dir(&e.id).join("content").exists())
        .collect();
    out.sort_by_key(|b| std::cmp::Reverse(b.deleted_at));
    out
}

fn restore_stamp() -> String {
    // 带毫秒：同一秒内连续恢复也不会落到同一个候选名。
    chrono::Local::now().format("%Y%m%d-%H%M%S%3f").to_string()
}

/// 恢复重名时的目标路径：`姓名 (恢复 时间).md`；候选名已存在就继续加 `-2`、`-3`…，绝不覆盖。
fn free_restore_dest(original: &Path, name: &str, stamp: &str) -> PathBuf {
    let parent = original.parent().unwrap_or_else(|| Path::new("."));
    let stem = original
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| name.to_string());
    let ext = original
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let mut n = 1u32;
    loop {
        let label = if n == 1 {
            stamp.to_string()
        } else {
            format!("{stamp}-{n}")
        };
        let candidate = parent.join(format!("{stem} (恢复 {label}){ext}"));
        // 用 symlink_metadata：悬空符号链接也算已占用的名字，不能直接覆盖。
        if fs::symlink_metadata(&candidate).is_err() {
            return candidate;
        }
        n += 1;
    }
}

pub fn restore(id: &str) -> Result<String, String> {
    if !safe_id(id) {
        return Err("回收站条目编号不合法".to_string());
    }
    let dir = entry_dir(id);
    let entry = read_entry(&dir).ok_or_else(|| "回收站条目不存在".to_string())?;
    let src = dir.join("content");
    if !src.exists() {
        return Err("回收站内容已丢失".to_string());
    }
    let original = PathBuf::from(&entry.original_path);
    let dest = if fs::symlink_metadata(&original).is_ok() {
        free_restore_dest(&original, &entry.name, &restore_stamp())
    } else {
        original
    };
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    if fs::rename(&src, &dest).is_err() {
        fs::copy(&src, &dest).map_err(|e| format!("恢复失败：{e}"))?;
        let _ = fs::remove_file(&src);
    }
    let _ = fs::remove_dir_all(&dir);
    Ok(dest.to_string_lossy().to_string())
}

pub fn purge(id: &str) -> Result<(), String> {
    if !safe_id(id) {
        return Err("回收站条目编号不合法".to_string());
    }
    let dir = entry_dir(id);
    if !dir.exists() {
        return Err("回收站条目不存在".to_string());
    }
    fs::remove_dir_all(dir).map_err(|e| format!("彻底删除失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("md_trash_{tag}_{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn sanitize_keeps_safe_stem() {
        assert_eq!(sanitize("笔记 Name.md"), "Name");
        assert_eq!(sanitize("***.md"), "file");
    }

    #[test]
    fn 同一毫秒连续分配中文名得到不同且合法的目录() {
        let root = tmp_dir("alloc");
        let now = 1_700_000_000_000u64;
        let mut ids = Vec::new();
        for name in ["周记.md", "周记.md", "日记.md", "笔记.md", "周记.md"] {
            let (id, dir) = allocate_entry_dir(&root, now, name).unwrap();
            assert!(safe_id(&id), "id 不合法：{id}");
            assert!(id.len() <= 80, "id 过长：{id}");
            assert_eq!(dir, root.join(&id));
            assert!(dir.is_dir(), "条目目录应已创建：{}", dir.display());
            assert!(!ids.contains(&id), "同一毫秒内的中文名不应复用条目 id：{id}");
            ids.push(id);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn 旧条目file已存在时仍能分配新目录() {
        let root = tmp_dir("old_file");
        let now = 1_700_000_000_001u64;
        let old = root.join(format!("{now}-file"));
        fs::create_dir_all(&old).unwrap();

        let (id, dir) = allocate_entry_dir(&root, now, "周记.md").unwrap();
        assert_ne!(id, format!("{now}-file"), "不能复用已有旧条目目录");
        assert!(safe_id(&id));
        assert_eq!(dir, root.join(&id));
        assert!(dir.is_dir());
        assert!(old.is_dir(), "旧条目目录不应被动到");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn 同一毫秒回收同名中文文件不互相覆盖() {
        let root = tmp_dir("same_ms");
        let src_root = tmp_dir("same_ms_src");
        fs::create_dir_all(src_root.join("a")).unwrap();
        fs::create_dir_all(src_root.join("b")).unwrap();
        let first = src_root.join("a").join("周记.md");
        let second = src_root.join("b").join("周记.md");
        fs::write(&first, "第一份内容").unwrap();
        fs::write(&second, "第二份内容").unwrap();
        let now = 1_700_000_000_002u64;

        let e1 = trash_path_with(&root, first.to_str().unwrap(), now, atomic_write).unwrap();
        let e2 = trash_path_with(&root, second.to_str().unwrap(), now, atomic_write).unwrap();

        assert_ne!(e1.id, e2.id, "同毫秒同名中文文件必须得到不同条目");
        assert!(safe_id(&e1.id) && safe_id(&e2.id));
        assert!(!first.exists() && !second.exists(), "回收后原文件应移走");
        let c1 = fs::read(root.join(&e1.id).join("content")).unwrap();
        let c2 = fs::read(root.join(&e2.id).join("content")).unwrap();
        assert_eq!(c1, "第一份内容".as_bytes());
        assert_eq!(c2, "第二份内容".as_bytes());
        assert!(read_entry(&root.join(&e1.id)).is_some(), "第一条应有 meta");
        assert!(read_entry(&root.join(&e2.id)).is_some(), "第二条应有 meta");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2, "只应留下两个回收条目目录");
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&src_root);
    }

    #[test]
    fn 写回收站索引失败时回滚原文件并清理空目录() {
        let root = tmp_dir("meta_fail");
        let src_root = tmp_dir("meta_fail_src");
        let src = src_root.join("重要.md");
        fs::write(&src, "不能丢的内容").unwrap();

        let err = trash_path_with(&root, src.to_str().unwrap(), 42, |_, _| Err("模拟写索引失败".into()))
            .unwrap_err();
        assert!(err.contains("索引失败"), "错误信息应说明索引写入失败：{err}");
        assert_eq!(fs::read(&src).unwrap(), "不能丢的内容".as_bytes(), "回滚后原文件内容必须完好");
        assert_eq!(
            fs::read_dir(&root).unwrap().count(),
            0,
            "回滚后不应留下空目录或无 meta 的孤儿目录"
        );
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&src_root);
    }

    #[test]
    fn 回滚也失败时保留回收站内容并说明位置() {
        let root = tmp_dir("rollback_fail");
        let src_root = tmp_dir("rollback_fail_src");
        let src = src_root.join("重要.md");
        fs::write(&src, "不能丢的内容").unwrap();
        let src_for_closure = src.clone();

        let err = trash_path_with(&root, src.to_str().unwrap(), 43, move |_, _| {
            // 模拟回滚时原路径已被重新占用（例如用户又新建了同名目录），移回/复制都失败。
            fs::create_dir_all(&src_for_closure).unwrap();
            Err("模拟写索引失败".into())
        })
        .unwrap_err();
        let entries: Vec<PathBuf> = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .collect();
        assert_eq!(entries.len(), 1, "无法回滚时应保留唯一的回收站目录：{err}");
        let content = entries[0].join("content");
        assert_eq!(fs::read(&content).unwrap(), "不能丢的内容".as_bytes(), "内容不能丢");
        assert!(
            err.contains(&entries[0].display().to_string()),
            "错误信息要指出残留的回收站目录：{err}"
        );
        assert!(
            err.contains(&content.display().to_string()),
            "错误信息要指出 content 位置：{err}"
        );
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&src_root);
    }

    #[test]
    fn 恢复重名用毫秒时间戳并继续避让已有文件() {
        let d = tmp_dir("restore_name");
        let original = d.join("笔记.md");
        fs::write(&original, "原文件").unwrap();
        let stamp = "20261216-220000123";
        assert_eq!(restore_stamp().len(), 18, "恢复时间戳应精确到毫秒");
        assert!(restore_stamp().chars().all(|c| c.is_ascii_digit() || c == '-'));

        let first = free_restore_dest(&original, "笔记.md", stamp);
        assert_eq!(first, d.join("笔记 (恢复 20261216-220000123).md"));
        fs::write(&first, "第一次恢复").unwrap();
        let second = free_restore_dest(&original, "笔记.md", stamp);
        assert_eq!(second, d.join("笔记 (恢复 20261216-220000123-2).md"));
        assert!(!second.exists());
        fs::write(&second, "第二次恢复").unwrap();
        let third = free_restore_dest(&original, "笔记.md", stamp);
        assert_eq!(third, d.join("笔记 (恢复 20261216-220000123-3).md"));
        assert_ne!(first, second);
        assert_ne!(second, third);
        let _ = fs::remove_dir_all(&d);
    }
    #[test]
    fn 真实回收站入口跟随数据目录覆盖_回收列表恢复() {
        let d = crate::app::settings::use_test_data_dir("trash_real");
        let docs = d.join("docs");
        fs::create_dir_all(&docs).unwrap();
        let file = docs.join("真实笔记.md");
        fs::write(&file, "回收内容").unwrap();
        let entry = trash_path(file.to_str().unwrap()).unwrap();
        assert!(!file.exists(), "回收后原路径应移走");
        let listed = list();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, entry.id);
        let restored = restore(&entry.id).unwrap();
        assert_eq!(fs::read_to_string(&restored).unwrap(), "回收内容");
        assert!(!listed.is_empty());
        assert!(list().is_empty(), "恢复后回收站条目应移除");
        crate::app::settings::clear_test_data_dir();
        let _ = fs::remove_dir_all(&d);
    }

}
