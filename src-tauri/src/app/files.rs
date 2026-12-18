//! 打开文件 → 建块索引 → **按需**渲染块。
//!
//! M1 的前提：打开时不能把整篇渲染出来（实测 2.6 MB 全量渲染要 79.6 ms Rust 加
//! 523 ms 首次布局），所以这里只做「读文件 + 建块索引」，块 HTML 由前端
//! 按视口范围来取。
//!
//! M2 起这里多了一件事：文档要能被编辑，所以持有的是 `Editor`
//! （源码 + 块索引 + 撤销栈），不是只读的 `Document`。

use std::path::Path;

use serde::Serialize;

use super::atomic::atomic_write;
use crate::doc::blocks::BlockMeta;
use crate::doc::edit::Editor;

/// 块类型编码搬到 `doc::blocks::kind` 了，这里转出一下保持调用点不变。
pub use crate::doc::blocks::kind;

/// 打开后的文档概览。
#[derive(Serialize)]
pub struct DocMeta {
    pub path: String,
    pub byte_len: u64,
    pub block_count: u32,
    pub blocks: Vec<BlockMeta>,
}

/// 保存结果：路径 + 是否刮掉了 Enter 占位 ZWSP（前端据此重同步块表）。
#[derive(Serialize)]
pub struct SaveOut {
    pub path: String,
    pub scrubbed: bool,
}

/// 上次和磁盘对齐时的版本。保存前用它判断文件有没有被别人改过。
struct DiskStamp {
    len: u64,
    fp: u64,
}

/// 已打开的文档：源码 + 块索引 + 撤销栈。
pub struct DocSession {
    pub path: String,
    pub editor: Editor,
    /// `None`：这份文档还没和磁盘上的文件对齐过（新建、还没另存为）。
    stamp: Option<DiskStamp>,
}

impl DocSession {
    pub fn open(path: &str) -> Result<Self, String> {
        let path = canonical_key(path)?;
        let bytes = std::fs::read(&path).map_err(|e| format!("读取 {path} 失败：{e}"))?;
        let text = String::from_utf8(bytes.clone()).map_err(|_| format!("{path} 不是合法的 UTF-8"))?;
        Ok(Self {
            path,
            editor: Editor::new(&text),
            stamp: Some(DiskStamp::from_bytes(&bytes)),
        })
    }

    /// **新建的空文档**（还没存过盘，路径为空）。
    ///
    /// 存盘走 `save_as`（另存为）——没有路径就没法"原样写回"。
    pub fn empty() -> Self {
        Self {
            path: String::new(),
            editor: Editor::new(""),
            stamp: None,
        }
    }

    /// 文档标题（文件名；没存过盘就是"未命名"）。
    pub fn title(&self) -> String {
        if self.path.is_empty() {
            return "未命名".to_string();
        }
        std::path::Path::new(&self.path)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| self.path.clone())
    }

    /// 块元数据（前端算高度用）。
    pub fn meta(&self) -> DocMeta {
        DocMeta {
            path: self.path.clone(),
            byte_len: self.editor.doc.len() as u64,
            block_count: self.editor.index.len() as u32,
            blocks: self.editor.meta_all(),
        }
    }

    /// 渲染 `[from, from + count)` 区间的块。
    pub fn blocks_html(&self, from: usize, count: usize) -> Vec<String> {
        self.editor.blocks_html(from, count)
    }

    /// **原样写回磁盘**（Model B：磁盘上的字节就是内存里这段文本）。
    ///
    /// 不做任何行尾转换、不重排格式 → 没改过的文件写回去后 `git diff` 为空。
    /// 磁盘上的版本和打开时（或上次保存时）对不上，就拒绝覆盖。
    /// 落盘前会刮掉文末 Enter 占位 ZWSP（不入撤销栈）；`scrubbed` 表示改过内存文本。
    pub fn save(&mut self) -> Result<bool, String> {
        if self.path.is_empty() {
            return Err("还没有保存路径".to_string());
        }
        self.ensure_disk_current()?;
        let scrubbed = self.editor.scrub_zwsp_placeholders();
        let bytes = self.editor.doc.text().as_bytes();
        atomic_write(Path::new(&self.path), bytes)?;
        self.stamp = Some(DiskStamp::from_bytes(bytes));
        Ok(scrubbed)
    }

    /// 另存为：写到新路径，并把当前文档的归属路径换过去。
    pub fn save_as(&mut self, path: &str) -> Result<bool, String> {
        let path = canonical_key(path)?;
        let scrubbed = self.editor.scrub_zwsp_placeholders();
        let bytes = self.editor.doc.text().as_bytes();
        atomic_write(Path::new(&path), bytes)?;
        self.path = path;
        self.stamp = Some(DiskStamp::from_bytes(bytes));
        Ok(scrubbed)
    }

    /// 文件还在，并且内容和上次对齐时一致（只改了修改时间也算一致）。
    ///
    /// 不能因为 mtime/长度相同就放行：rsync -t、云盘回写、粗粒度时间戳
    /// （FAT/exFAT 2 秒窗口）都可能让同长度改写保留原 mtime。同长度时一律读盘比指纹，
    /// 只有长度变化才提前拒绝。
    fn ensure_disk_current(&self) -> Result<(), String> {
        let path = Path::new(&self.path);
        let Some(stamp) = &self.stamp else {
            return Ok(());
        };
        if !path.exists() {
            return Err("磁盘上的文件已经不在了，没有覆盖。请另存为。".to_string());
        }
        let meta = std::fs::metadata(path).map_err(|e| format!("读取 {} 失败：{e}", self.path))?;
        if stamp.len != meta.len() {
            return Err("磁盘上的文件已被其他程序修改，没有覆盖。请另存为。".to_string());
        }
        let disk = std::fs::read(path).map_err(|e| format!("读取 {} 失败：{e}", self.path))?;
        if disk.len() as u64 == stamp.len && fingerprint(&disk) == stamp.fp {
            return Ok(());
        }
        Err("磁盘上的文件已被其他程序修改，没有覆盖。请另存为。".to_string())
    }
}

impl DiskStamp {
    fn from_bytes(bytes: &[u8]) -> Self {
        Self {
            len: bytes.len() as u64,
            fp: fingerprint(bytes),
        }
    }
}

/// 把路径收成稳定的绝对路径，用来判断两个标签是不是同一份文件。
pub fn canonical_key(path: &str) -> Result<String, String> {
    let path = Path::new(path);
    let resolved = if path.exists() {
        std::fs::canonicalize(path).map_err(|e| format!("路径无效：{e}"))?
    } else {
        let name = path
            .file_name()
            .ok_or_else(|| format!("路径无效：{}", path.display()))?;
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let parent = std::fs::canonicalize(parent).map_err(|e| format!("路径无效：{e}"))?;
        parent.join(name)
    };
    Ok(strip_verbatim(&resolved))
}

pub(crate) fn strip_verbatim(path: &Path) -> String {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    s.into_owned()
}

fn fingerprint(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash ^ (bytes.len() as u64)
}

/// 从命令行参数里挑出真实存在的文件路径。
///
/// Windows/Linux 双击 .md 打开本应用时，路径就在 argv 里（M0.10）。
pub fn paths_in_args(args: &[String]) -> Vec<String> {
    args.iter()
        .skip(1)
        .filter(|a| std::path::Path::new(a).is_file())
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 打开后能按需渲染指定区间的块() {
        let p = std::env::temp_dir().join("md_editor_files_test.md");
        std::fs::write(&p, "# 标题\n\n正文 **粗体**\n\n- 项一\n- 项二\n").unwrap();
        let s = DocSession::open(p.to_str().unwrap()).unwrap();
        let meta = s.meta();
        assert_eq!(meta.block_count, 3);
        assert_eq!(meta.blocks[0].kind, kind::H1);
        assert_eq!(meta.blocks[1].kind, kind::PARAGRAPH);
        assert_eq!(meta.blocks[2].kind, kind::LIST);
        assert_eq!(meta.blocks[1].lines, 1);
        assert!(meta.blocks[1].chars > 0);
        // 块的全局 UTF-16 起点：第 2 块在 "# 标题\n\n" 之后
        assert_eq!(meta.blocks[0].u16_start, 0);
        assert_eq!(meta.blocks[1].u16_start, "# 标题\n\n".chars().count() as u32);

        // 按需渲染：只取第 2 块
        let htmls = s.blocks_html(1, 1);
        assert_eq!(htmls.len(), 1);
        assert!(htmls[0].contains("data-src="));
        assert!(htmls[0].contains("粗体"));

        // 越界要夹住，不能 panic
        assert_eq!(s.blocks_html(99, 5).len(), 0);
        assert_eq!(s.blocks_html(2, 99).len(), 1);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn 读不存在的文件报错而不是崩() {
        assert!(DocSession::open("definitely-not-here-12345.md").is_err());
    }

    /// 旧 Mac CR-only 文件：打开时块索引/meta/按需渲染都不能因越界或重叠 panic；
    /// 保存时按内存里的 LF 规范写回。
    #[test]
    #[allow(non_snake_case)]
    fn 裸CR文件能打开渲染并按LF保存() {
        let p = std::env::temp_dir().join(format!(
            "md_editor_cr_open_test_{}.md",
            std::process::id()
        ));
        std::fs::write(&p, "alpha\rbeta\r\r# 标题\r\r[c]: http://x\r").unwrap();
        let mut s = DocSession::open(p.to_str().unwrap()).unwrap();
        let meta = s.meta();
        assert_eq!(meta.block_count, 3, "块数不对：{:?}", meta.blocks);
        assert_eq!(meta.blocks[0].kind, kind::PARAGRAPH);
        assert_eq!(meta.blocks[1].kind, kind::H1);
        assert_eq!(meta.blocks[2].kind, kind::REFDEF);
        let htmls = s.blocks_html(0, meta.block_count as usize);
        assert_eq!(htmls.len(), 3);
        assert!(htmls.iter().all(|h| !h.contains("data-sourcepos")));
        assert!(htmls[0].contains("alpha"));
        s.save().unwrap();
        assert_eq!(
            std::fs::read_to_string(&p).unwrap(),
            "alpha\nbeta\n\n# 标题\n\n[c]: http://x\n"
        );
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn 同长度同修改时间的外部改写也会被检测() {
        let p = std::env::temp_dir().join(format!("md_editor_stamp_test_{}.md", std::process::id()));
        let orig = "# 标题\n\nabcd\n";
        let changed = "# 标题\n\nwxyz\n";
        assert_eq!(orig.len(), changed.len());
        std::fs::write(&p, orig).unwrap();
        let mut s = DocSession::open(p.to_str().unwrap()).unwrap();
        let mtime = std::fs::metadata(&p).unwrap().modified().unwrap();

        std::fs::write(&p, changed).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&p)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().modified().unwrap(), mtime);
        assert_eq!(std::fs::metadata(&p).unwrap().len(), orig.len() as u64);

        let err = s.save().unwrap_err();
        assert!(err.contains("其他程序"), "同长度同 mtime 改写被漏过了：{err}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), changed, "外部修改被覆盖了");
        let _ = std::fs::remove_file(&p);
    }

    /// M0.6：保存是**原样写回**——没改过的文件写回去后字节一模一样。
    #[test]
    fn 保存是原样写回() {
        let p = std::env::temp_dir().join("md_editor_save_test.md");
        let orig = "# 标题\r\n\r\n正文 **粗体**\r\n";
        std::fs::write(&p, orig).unwrap();
        let mut s = DocSession::open(p.to_str().unwrap()).unwrap();

        // 没改过 → 写回去字节不变
        s.save().unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), orig.as_bytes(), "未改动却写坏了文件");

        // 改一个字 → 写回去只有那一处变了（行尾仍是 CRLF）
        // 注意：`edit` 收的是**全局 UTF-16** 偏移，不是字节偏移（"标题"是中文，两者不等）。
        let at = orig.find("正文").unwrap();
        let u16 = s.editor.doc.byte_to_utf16(at) as u32;
        s.editor.edit(u16, u16, "新");
        s.save().unwrap();
        let after = std::fs::read_to_string(&p).unwrap();
        assert!(after.starts_with("# 标题\r\n\r\n新正文"), "写回内容不对：{after:?}");
        assert!(after.contains("\r\n"), "行尾风格被改了：{after:?}");

        // 另存为：内容写到新路径，归属路径换过去
        let p2 = std::env::temp_dir().join("md_editor_save_test2.md");
        assert!(!s.save_as(p2.to_str().unwrap()).unwrap());
        assert_eq!(s.path, canonical_key(p2.to_str().unwrap()).unwrap());
        assert_eq!(std::fs::read_to_string(&p2).unwrap(), after);

        // Enter 占位 ZWSP 落盘前刮掉，磁盘上不留幽灵字符
        let p3 = std::env::temp_dir().join("md_editor_save_zwsp.md");
        let mut z = DocSession::empty();
        z.editor.edit(0, 0, "hi");
        let end = z.editor.doc.text().encode_utf16().count() as u32;
        z.editor.edit(end, end, "\n\n\u{200b}");
        assert!(z.editor.doc.text().contains('\u{200b}'));
        assert!(z.save_as(p3.to_str().unwrap()).unwrap());
        let disk = std::fs::read_to_string(&p3).unwrap();
        assert!(!disk.contains('\u{200b}'), "磁盘仍有 ZWSP：{disk:?}");
        assert_eq!(disk, "hi\n\n");
        let _ = std::fs::remove_file(&p3);

        // 别人改过盘 → 拒绝覆盖，磁盘上仍是那份改动
        std::fs::write(&p2, "外部修改\n").unwrap();
        let err = s.save().unwrap_err();
        assert!(err.contains("其他程序"), "{err}");
        assert_eq!(std::fs::read_to_string(&p2).unwrap(), "外部修改\n");

        let _ = std::fs::remove_file(&p);
        let _ = std::fs::remove_file(&p2);
    }
}
