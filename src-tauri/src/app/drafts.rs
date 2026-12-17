//! 崩溃草稿：写在应用数据目录的 drafts/，不进版本历史，也不写用户的文件。

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::atomic::atomic_write;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DraftInfo {
    pub key: String,
    pub path: String,
    pub title: String,
    pub mtime_ms: u64,
}

#[derive(Serialize, Deserialize)]
pub struct DraftMeta {
    pub path: String,
    pub title: String,
    pub mtime_ms: u64,
}

fn drafts_root() -> PathBuf {
    super::settings::data_dir().join("drafts")
}

fn safe_key(key: &str) -> Result<String, String> {
    if key.is_empty() || key.len() > 200 || key.contains('/') || key.contains('\\') || key.contains("..") {
        return Err("草稿键无效".into());
    }
    if !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("草稿键无效".into());
    }
    Ok(key.to_string())
}

pub fn write_draft(key: &str, path: &str, title: &str, text: &str) -> Result<(), String> {
    let key = safe_key(key)?;
    let dir = drafts_root();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建草稿目录失败：{e}"))?;
    let meta = DraftMeta {
        path: path.to_string(),
        title: title.to_string(),
        mtime_ms: now_ms(),
    };
    let json = serde_json::to_string(&meta).map_err(|e| e.to_string())?;
    atomic_write(&dir.join(format!("{key}.json")), json.as_bytes())?;
    atomic_write(&dir.join(format!("{key}.md")), text.as_bytes())?;
    Ok(())
}

pub fn read_draft(key: &str) -> Result<Option<(String, DraftMeta)>, String> {
    let key = safe_key(key)?;
    let dir = drafts_root();
    let meta_path = dir.join(format!("{key}.json"));
    let body_path = dir.join(format!("{key}.md"));
    if !body_path.is_file() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(&body_path).map_err(|e| e.to_string())?;
    let meta = std::fs::read_to_string(&meta_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(DraftMeta {
            path: String::new(),
            title: String::new(),
            mtime_ms: 0,
        });
    Ok(Some((text, meta)))
}

/// 草稿比磁盘上的文件新，才值得问要不要恢复。文件不存在时也算更新。
pub fn draft_is_newer(path: &str, draft_mtime_ms: u64) -> bool {
    let Ok(modified) = std::fs::metadata(path).and_then(|m| m.modified()) else {
        return true;
    };
    let file_ms = modified
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    draft_mtime_ms > file_ms
}

pub fn delete_draft(key: &str) -> Result<(), String> {
    let key = safe_key(key)?;
    let dir = drafts_root();
    let _ = std::fs::remove_file(dir.join(format!("{key}.json")));
    let _ = std::fs::remove_file(dir.join(format!("{key}.md")));
    Ok(())
}

pub fn list_untitled() -> Vec<DraftInfo> {
    untitled_in(&drafts_root())
}

/// 列出目录里所有未绑定文件路径的草稿，按修改时间倒序。
fn untitled_in(dir: &Path) -> Vec<DraftInfo> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for ent in rd.flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        let Some(key) = name.strip_suffix(".json") else { continue };
        if !key.starts_with("untitled-") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(ent.path()) else { continue };
        let Ok(meta) = serde_json::from_str::<DraftMeta>(&text) else { continue };
        if !meta.path.is_empty() {
            continue;
        }
        out.push(DraftInfo {
            key: key.to_string(),
            path: meta.path,
            title: if meta.title.is_empty() { "未命名".into() } else { meta.title },
            mtime_ms: meta.mtime_ms,
        });
    }
    out.sort_by_key(|b| std::cmp::Reverse(b.mtime_ms));
    out
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 草稿键只接受安全文件名() {
        assert!(safe_key("untitled-abc123").is_ok());
        assert!(safe_key("0123456789abcdef").is_ok());
        assert!(safe_key("").is_err());
        assert!(safe_key("../x").is_err());
        assert!(safe_key("a/b").is_err());
        assert!(safe_key("a\\b").is_err());
        assert!(safe_key(&"a".repeat(201)).is_err());
    }

    #[test]
    fn 未命名草稿列表不截断且按时间倒序() {
        let d = std::env::temp_dir().join(format!("md_drafts_list_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        // 7 条真实未命名草稿（超过原来的 5 条上限），再加一条绑定文件的草稿干扰。
        for i in 1..=7u64 {
            let meta = DraftMeta {
                path: String::new(),
                title: format!("草稿{i}"),
                mtime_ms: 1_000 + i,
            };
            std::fs::write(
                d.join(format!("untitled-t{i}.json")),
                serde_json::to_vec(&meta).unwrap(),
            )
            .unwrap();
        }
        let bound = DraftMeta {
            path: "/tmp/real.md".into(),
            title: "已保存文档".into(),
            mtime_ms: 9_999,
        };
        std::fs::write(d.join("untitled-t8.json"), serde_json::to_vec(&bound).unwrap()).unwrap();
        std::fs::write(d.join("other-t9.json"), b"not json").unwrap();

        let list = untitled_in(&d);
        assert_eq!(list.len(), 7, "7 条未命名草稿都应返回，不能截断到 5");
        assert_eq!(list[0].key, "untitled-t7");
        assert_eq!(list[6].key, "untitled-t1");
        assert!(list.iter().all(|x| x.path.is_empty() && x.title.starts_with("草稿")));
        assert!(list.windows(2).all(|w| w[0].mtime_ms >= w[1].mtime_ms), "应按 mtime 倒序");
        let _ = std::fs::remove_dir_all(&d);
    }
    #[test]
    fn 真实草稿入口跟随数据目录覆盖_写入读取列出删除() {
        let d = crate::app::settings::use_test_data_dir("drafts_real");
        write_draft("untitled-real", "", "真实草稿", "正文内容").unwrap();
        let list = list_untitled();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].key, "untitled-real");
        let (text, meta) = read_draft("untitled-real").unwrap().unwrap();
        assert_eq!(text, "正文内容");
        assert_eq!(meta.title, "真实草稿");
        delete_draft("untitled-real").unwrap();
        assert!(read_draft("untitled-real").unwrap().is_none());
        assert!(list_untitled().is_empty());
        crate::app::settings::clear_test_data_dir();
        let _ = std::fs::remove_dir_all(&d);
    }

}
