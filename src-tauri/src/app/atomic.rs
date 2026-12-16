//! 同目录写完再替换。先把字节写进临时文件并刷到磁盘，再替换目标。
//! 替换失败时原来的文件还在，不会留下被截断的半份。

use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 同目录里独占创建一个唯一的临时文件（pid + 进程内计数 + 纳秒）。
///
/// 只用 pid 的话，同一进程的并发保存（同步线程 + 自动保存 + 版本快照）
/// 会写到同一个临时名上互踩；`create_new` 保证撞名时换下一个，不会覆盖别人的。
fn create_tmp(path: &Path, parent: &Path) -> std::io::Result<(PathBuf, std::fs::File)> {
    let base = path.file_name().unwrap_or_default().to_os_string();
    loop {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let mut name = base.clone();
        name.push(format!(".{}.{}.{}.tmp", std::process::id(), seq, nanos));
        let tmp = parent.join(name);
        match OpenOptions::new().write(true).create_new(true).open(&tmp) {
            Ok(file) => return Ok((tmp, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
}

#[cfg(unix)]
fn sync_parent_dir(parent: &Path) {
    // 文件已经替换完成；目录 fsync 只是掉电后的持久性保证，个别文件系统不支持，
    // 失败不能反过来让调用方以为这次保存没落盘。
    if let Ok(dir) = std::fs::File::open(parent) {
        let _ = dir.sync_all();
    }
}

#[cfg(not(unix))]
fn sync_parent_dir(_parent: &Path) {}

/// 把 `bytes` 写到 `path`。写一半失败时，`path` 要么还是旧内容，要么已经是完整的新内容。
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent).map_err(|e| format!("创建目录 {} 失败：{e}", parent.display()))?;

    let (tmp, mut file) = create_tmp(path, parent).map_err(|e| format!("写入 {} 失败：{e}", path.display()))?;
    let write_tmp = (|| {
        // 保留原文件的权限位：临时文件是新建的（默认 0644），rename 之后
        // 原文件的 mode 就没了——`chmod 600` 的笔记保存一次就变成 644。
        #[cfg(unix)]
        {
            if let Ok(meta) = std::fs::metadata(path) {
                // 设不上就算了（比如 exFAT 这种没有 mode 的文件系统）：内容已经写对了。
                let _ = file.set_permissions(meta.permissions());
            }
        }
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok::<(), std::io::Error>(())
    })();
    drop(file);
    if let Err(e) = write_tmp {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("写入 {} 失败：{e}", tmp.display()));
    }
    if let Err(e) = replace_file(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("写入 {} 失败：{e}", path.display()));
    }
    sync_parent_dir(parent);
    Ok(())
}

fn replace_file(from: &Path, to: &Path) -> std::io::Result<()> {
    match std::fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(err) => {
            if !to.exists() {
                return Err(err);
            }
            move_replace(from, to)
        }
    }
}

#[cfg(windows)]
fn move_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }
    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
    }
    let from_w = wide(from);
    let to_w = wide(to);
    let ok = unsafe {
        MoveFileExW(
            from_w.as_ptr(),
            to_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn move_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    // 目标已存在时 Unix 的 rename 会直接替换。走到这里说明第一次 rename 失败了。
    std::fs::rename(from, to)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// 每个测试一个独立临时目录（进程号 + 测试名），跑完删掉。
    fn tmp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("md_editor_atomic_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[cfg(unix)]
    #[test]
    fn 原子写保留原文件权限位() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmp_dir("perm");
        let path = d.join("a.md");
        std::fs::write(&path, b"old").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();

        atomic_write(&path, b"new").unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), b"new", "内容没写对");
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "保存一次把权限位改了（600 → {:o}）", mode);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn 并发写同一路径最终内容完整且无临时残留() {
        let d = tmp_dir("concurrent");
        let path = d.join("shared.md");
        let mut handles = Vec::new();
        for t in 0..8u32 {
            let p = path.clone();
            handles.push(std::thread::spawn(move || {
                let payload = format!("{t:02}-{}", "x".repeat(4096));
                for _ in 0..20 {
                    atomic_write(&p, payload.as_bytes()).unwrap();
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let data = std::fs::read_to_string(&path).unwrap();
        assert_eq!(data.len(), 2 + 1 + 4096, "最终内容被并发写拼坏了");
        let prefix: u32 = data[..2].parse().unwrap();
        assert!(prefix < 8, "最终内容不是任何一个线程写的完整内容：{data:?}");
        assert_eq!(data, format!("{prefix:02}-{}", "x".repeat(4096)));
        let leftovers: Vec<String> = std::fs::read_dir(&d)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "残留临时文件：{leftovers:?}");
        let _ = std::fs::remove_dir_all(&d);
    }
}
