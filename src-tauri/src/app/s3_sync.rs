//! S3 兼容存储的文件同步（SigV4，直连）。
//!
//! 这是**同步**配置：和 `S3Config`（图片预签名服务）分开。
//! 同步是手动触发的；发生冲突时把远端内容另存为同目录的
//! `<文件名>.s3-remote-时间.md`，绝不静默覆盖本地。
//!
//! 密钥暂时保存在本机 settings.json（后续可迁移到系统钥匙串）。

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use chrono::Utc;
use hmac::{Hmac, Mac};
use reqwest::blocking::Client;
use reqwest::Method;
use quick_xml::events::Event;
use quick_xml::Reader;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::settings::SyncConfig;

#[derive(Serialize, Clone, Debug)]
pub struct SyncResult {
    pub action: String,
    pub message: String,
    pub remote_key: String,
    pub conflict_path: Option<String>,
    /// 本地未改、远端更新时，把远端全文交给前端先落进编辑器，保存后写盘。
    pub remote_text: Option<String>,
}

#[derive(Serialize, Deserialize, Default)]
struct SyncState {
    #[serde(default)]
    files: HashMap<String, String>,
    #[serde(default)]
    root: String,
    #[serde(default)]
    prefix: String,
}

fn state_path() -> PathBuf {
    super::settings::data_dir().join("sync-state.json")
}

fn load_state_at(path: &Path) -> SyncState {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn load_state() -> SyncState {
    load_state_at(&state_path())
}

fn save_state_at(path: &Path, state: &SyncState) -> Result<(), String> {
    let text = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    super::atomic::atomic_write(path, text.as_bytes())
}

fn save_state(state: &SyncState) -> Result<(), String> {
    save_state_at(&state_path(), state)
}

/// 同步状态里的键来自 `canonicalize`：Windows 上带 `\\?\` 前缀，迁移时按去前缀后的路径匹配。
fn same_state_key(stored: &str, path: &str) -> bool {
    let norm = |p: &str| super::files::strip_verbatim(Path::new(p));
    norm(stored) == norm(path)
}

/// 沿用旧键的写法（Windows 的 `\\?\` / `\\?\UNC\` 前缀）生成新键。
fn with_verbatim_style(template: &str, key: &str) -> String {
    let key = super::files::strip_verbatim(Path::new(key));
    if template.starts_with(r"\\?\UNC\") {
        format!(r"\\?\UNC\{key}")
    } else if template.starts_with(r"\\?\") {
        format!(r"\\?\{key}")
    } else {
        key
    }
}

/// 重命名后把 S3 同步状态里的文件键从旧路径迁到新路径（只改本地状态，不搬远端对象）。
pub fn rename_path_key(old: &str, new: &str) -> Result<(), String> {
    rename_path_key_at(&state_path(), old, new)
}

fn rename_path_key_at(path: &Path, old: &str, new: &str) -> Result<(), String> {
    if old == new || !path.exists() {
        return Ok(());
    }
    let Ok(text) = std::fs::read_to_string(path) else {
        return Ok(());
    };
    let Ok(mut state) = serde_json::from_str::<SyncState>(&text) else {
        return Ok(());
    };
    let Some(stored_old) = state.files.keys().find(|k| same_state_key(k, old)).cloned() else {
        return Ok(());
    };
    let Some(hash) = state.files.remove(&stored_old) else {
        return Ok(());
    };
    // 目标键已有记录时保留目标：那是目标位置上次同步的基线，用旧源覆盖会误判远端更新。
    let stored_new = with_verbatim_style(&stored_old, new);
    state.files.entry(stored_new).or_insert(hash);
    save_state_at(path, &state)
}

fn uri_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn canonical_query(query: &[(&str, &str)]) -> String {
    let mut pairs: Vec<(String, String)> = query
        .iter()
        .map(|(k, v)| (uri_encode(k), uri_encode(v)))
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    format!("{:x}", h.finalize())
}

fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC key");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

struct S3Client {
    endpoint: reqwest::Url,
    bucket: String,
    region: String,
    access_key: String,
    secret_key: String,
    http: Client,
}

impl S3Client {
    fn new(cfg: &SyncConfig) -> Result<Self, String> {
        if cfg.endpoint.trim().is_empty() {
            return Err("请填写 S3 地址".to_string());
        }
        let endpoint = reqwest::Url::parse(cfg.endpoint.trim())
            .map_err(|e| format!("S3 地址不合法：{e}"))?;
        if endpoint.scheme() != "https" && endpoint.scheme() != "http" {
            return Err("S3 地址必须是 http(s)".to_string());
        }
        if cfg.bucket.trim().is_empty() {
            return Err("请填写 bucket".to_string());
        }
        if cfg.region.trim().is_empty() {
            return Err("请填写 region".to_string());
        }
        let mut secret = cfg.secret_key.clone();
        if secret.is_empty() {
            if let Ok(Some(s)) = super::secrets::get_secret() {
                secret = s;
            }
        }
        if cfg.access_key.trim().is_empty() || secret.is_empty() {
            return Err("请填写 Access Key / Secret Key".to_string());
        }
        let http = Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            endpoint,
            bucket: cfg.bucket.trim().to_string(),
            region: cfg.region.trim().to_string(),
            access_key: cfg.access_key.trim().to_string(),
            secret_key: secret,
            http,
        })
    }

    fn object_url(&self, key: &str) -> Result<reqwest::Url, String> {
        let mut url = self.endpoint.clone();
        let base = url.path().trim_end_matches('/').to_string();
        // 交给 Url 按路径规则编码：保留 `/` 和 `.`，空格等会变成 %20。
        let path = format!("{base}/{}/{}", self.bucket, key);
        url.set_path(&path);
        Ok(url)
    }

    fn bucket_url(&self) -> Result<reqwest::Url, String> {
        let mut url = self.endpoint.clone();
        let base = url.path().trim_end_matches('/').to_string();
        url.set_path(&format!("{base}/{}", self.bucket));
        Ok(url)
    }

    fn request(
        &self,
        method: Method,
        mut url: reqwest::Url,
        query: &[(&str, &str)],
        body: Vec<u8>,
    ) -> Result<reqwest::blocking::Response, String> {
        if !query.is_empty() {
            url.query_pairs_mut().clear().extend_pairs(query.iter().copied());
        }
        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date = now.format("%Y%m%d").to_string();
        let payload_hash = sha256_hex(&body);
        let host = match url.port() {
            Some(p) => format!("{}:{}", url.host_str().unwrap_or(""), p),
            None => url.host_str().unwrap_or("").to_string(),
        };
        let canonical_headers = format!(
            "host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n"
        );
        let signed_headers = "host;x-amz-content-sha256;x-amz-date";
        let canonical_request = format!(
            "{}\n{}\n{}\n{}\n{}\n{}",
            method.as_str(),
            url.path(),
            canonical_query(query),
            canonical_headers,
            signed_headers,
            payload_hash
        );
        let scope = format!("{date}/{}/s3/aws4_request", self.region);
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{}\n{}\n{}",
            amz_date,
            scope,
            sha256_hex(canonical_request.as_bytes())
        );
        let k_date = hmac(format!("AWS4{}", self.secret_key).as_bytes(), date.as_bytes());
        let k_region = hmac(&k_date, self.region.as_bytes());
        let k_service = hmac(&k_region, b"s3");
        let k_signing = hmac(&k_service, b"aws4_request");
        let signature = hmac(&k_signing, string_to_sign.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let authorization = format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
            self.access_key
        );
        let mut req = self
            .http
            .request(method, url)
            .header("x-amz-content-sha256", payload_hash)
            .header("x-amz-date", amz_date)
            .header("authorization", authorization);
        if !body.is_empty() {
            req = req
                .header("content-type", "text/markdown; charset=utf-8")
                .body(body);
        }
        req.send().map_err(|e| format!("S3 请求失败：{e}"))
    }

    fn test(&self) -> Result<String, String> {
        let url = self.bucket_url()?;
        let res = self.request(Method::HEAD, url, &[], Vec::new())?;
        if res.status().is_success() {
            Ok(format!("S3 连接正常 · {} / {}", self.endpoint.host_str().unwrap_or(""), self.bucket))
        } else {
            Err(format!(
                "S3 返回 HTTP {}（检查地址、bucket、region、Access Key 和策略）",
                res.status().as_u16()
            ))
        }
    }

    fn get(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        let url = self.object_url(key)?;
        let res = self.request(Method::GET, url, &[], Vec::new())?;
        if res.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !res.status().is_success() {
            return Err(format!("读取远端失败：HTTP {}", res.status().as_u16()));
        }
        Ok(Some(res.bytes().map_err(|e| e.to_string())?.to_vec()))
    }

    fn put(&self, key: &str, body: &[u8]) -> Result<(), String> {
        let url = self.object_url(key)?;
        let res = self.request(Method::PUT, url, &[], body.to_vec())?;
        if !res.status().is_success() {
            return Err(format!("上传远端失败：HTTP {}", res.status().as_u16()));
        }
        Ok(())
    }


    fn delete(&self, key: &str) -> Result<(), String> {
        let url = self.object_url(key)?;
        let res = self.request(Method::DELETE, url, &[], Vec::new())?;
        if res.status().is_success() || res.status() == reqwest::StatusCode::NOT_FOUND {
            Ok(())
        } else {
            Err(format!("删除远端失败：HTTP {}", res.status().as_u16()))
        }
    }

    fn list_keys(&self, prefix: &str) -> Result<Vec<String>, String> {
        let mut all = Vec::new();
        let mut token: Option<String> = None;
        for _ in 0..100 {
            let mut query: Vec<(&str, &str)> = vec![
                ("list-type", "2"),
                ("prefix", prefix),
                ("max-keys", "1000"),
            ];
            if let Some(t) = &token {
                query.push(("continuation-token", t.as_str()));
            }
            let url = self.bucket_url()?;
            let res = self.request(Method::GET, url, &query, Vec::new())?;
            if !res.status().is_success() {
                return Err(format!(
                    "列取远端失败：HTTP {}（需要 ListBucket 权限）",
                    res.status().as_u16()
                ));
            }
            let text = res.text().map_err(|e| e.to_string())?;
            let (keys, truncated, next) = parse_list_xml(&text)?;
            all.extend(keys);
            if !truncated {
                return Ok(all);
            }
            let Some(next) = next else {
                return Ok(all);
            };
            token = Some(next);
        }
        Err("远端对象超过单次同步上限（100,000 个）".to_string())
    }
}

fn parse_list_xml(xml: &str) -> Result<(Vec<String>, bool, Option<String>), String> {
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    let mut keys = Vec::new();
    let mut truncated = false;
    let mut next: Option<String> = None;
    let mut current: Vec<u8> = Vec::new();
    let mut text = String::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                current = e.name().as_ref().to_vec();
                text.clear();
            }
            Ok(Event::Text(e)) => {
                if matches!(current.as_slice(), b"Key" | b"IsTruncated" | b"NextContinuationToken") {
                    text.push_str(&String::from_utf8_lossy(e.as_ref()));
                }
            }
            Ok(Event::End(e)) => {
                match e.name().as_ref() {
                    b"Key" => keys.push(text.clone()),
                    b"IsTruncated" => truncated = text.eq_ignore_ascii_case("true"),
                    b"NextContinuationToken" => next = Some(text.clone()),
                    _ => {}
                }
                current.clear();
                text.clear();
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("解析远端列表失败：{e}")),
            _ => {}
        }
        buf.clear();
    }
    Ok((keys, truncated, next))
}

fn relative_key(cfg: &SyncConfig, path: &str) -> Result<String, String> {
    let root = Path::new(cfg.root.trim())
        .canonicalize()
        .map_err(|e| format!("同步根目录不可用：{e}"))?;
    let file = Path::new(path)
        .canonicalize()
        .map_err(|e| format!("文件路径不可用：{e}"))?;
    let rel = file
        .strip_prefix(&root)
        .map_err(|_| "当前文件不在同步根目录下".to_string())?;
    let rel = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/");
    let prefix = cfg.prefix.trim().trim_matches('/');
    Ok(if prefix.is_empty() {
        rel
    } else {
        format!("{prefix}/{rel}")
    })
}

/// 同步一个文件；冲突时只写 conflict 副本，不覆盖本地。
pub fn sync_file(cfg: &SyncConfig, path: &str, local: &[u8]) -> Result<SyncResult, String> {
    if !cfg.enabled {
        return Err("S3 同步未启用".to_string());
    }
    let client = S3Client::new(cfg)?;
    let key = relative_key(cfg, path)?;
    let local_hash = sha256_hex(local);
    let remote = client.get(&key)?;
    let mut state = load_state();
    let path_key = Path::new(path)
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(path))
        .to_string_lossy()
        .to_string();

    let Some(remote) = remote else {
        client.put(&key, local)?;
        state.files.insert(path_key, local_hash);
        save_state(&state)?;
        return Ok(SyncResult {
            action: "uploaded".to_string(),
            message: "远端没有这个文件，已上传".to_string(),
            remote_key: key,
            conflict_path: None,
            remote_text: None,
        });
    };
    let remote_hash = sha256_hex(&remote);
    if remote_hash == local_hash {
        state.files.insert(path_key, local_hash);
        save_state(&state)?;
        return Ok(SyncResult {
            action: "in_sync".to_string(),
            message: "本地与远端一致".to_string(),
            remote_key: key,
            conflict_path: None,
            remote_text: None,
        });
    }

    let last = state.files.get(&path_key).cloned();
    if last.as_deref() == Some(remote_hash.as_str()) {
        client.put(&key, local)?;
        state.files.insert(path_key, local_hash);
        save_state(&state)?;
        return Ok(SyncResult {
            action: "uploaded".to_string(),
            message: "本地较新，已上传".to_string(),
            remote_key: key,
            conflict_path: None,
            remote_text: None,
        });
    }

    // 本地没变、远端变了：把远端内容交给前端落进编辑器，保存后写盘。
    if last.as_deref() == Some(local_hash.as_str()) {
        if let Ok(text) = String::from_utf8(remote.clone()) {
            return Ok(SyncResult {
                action: "downloaded".to_string(),
                message: "远端有新版本，已取回并写盘".to_string(),
                remote_key: key,
                conflict_path: None,
                remote_text: Some(text),
            });
        }
    }

    // 本地没变、远端变了，或者双方都变了：先把远端落成 conflict 副本。
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let path_obj = Path::new(path);
    let stem = path_obj
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "document".to_string());
    let conflict = path_obj.with_file_name(format!("{stem}.s3-remote-{stamp}.md"));
    super::atomic::atomic_write(&conflict, &remote)?;
    let conflict_str = conflict.to_string_lossy().to_string();
    let action = "conflict";
    Ok(SyncResult {
        action: action.to_string(),
        message: "本地和远端都改过，已另存为 conflict 副本；本地未覆盖".to_string(),
        remote_key: key,
        conflict_path: Some(conflict_str),
        remote_text: None,
    })
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct SyncRootResult {
    pub uploaded: usize,
    pub downloaded: usize,
    pub deleted_remote: usize,
    pub trashed_local: usize,
    pub conflicts: usize,
    pub in_sync: usize,
    pub skipped: usize,
    pub errors: Vec<String>,
    pub conflict_paths: Vec<String>,
    /// 这次因为没确认而没有执行的删除（远端删除 + 本地回收站）。
    pub pending_deletes: usize,
    pub pending_delete_names: Vec<String>,
}

fn collect_local_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        if path.is_dir() {
            if name.starts_with('.') || name == "node_modules" || name == "target" {
                continue;
            }
            collect_local_files(&path, out);
        } else if syncable(&path) && !name.contains(".s3-remote-") {
            out.push(path);
        }
    }
}

fn syncable(path: &Path) -> bool {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "md" | "markdown" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "pdf"
    )
}

fn conflict_copy(path: &Path, bytes: &[u8], stamp: &str) -> Result<String, String> {
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "document".to_string());
    let conflict = path.with_file_name(format!("{stem}.s3-remote-{stamp}.md"));
    super::atomic::atomic_write(&conflict, bytes)?;
    Ok(conflict.to_string_lossy().to_string())
}

/// 同步整个本地根目录。
///
/// 保守方向：
/// - 本地新增/修改上传；
/// - 远端新增下载；
/// - 冲突生成 conflict 副本；
/// - 删除传播只对“上次同步记录里存在”的路径生效：
///   * 本地没了、远端还在 → 删除远端；
///   * 远端没了、本地没改 → 把本地移入回收站；
///   * 远端没了、本地改过 → 重新上传，避免误删。
pub fn sync_root(cfg: &SyncConfig, open_paths: &[String], allow_delete: bool) -> Result<SyncRootResult, String> {
    if !cfg.enabled {
        return Err("S3 同步未启用".to_string());
    }
    let client = S3Client::new(cfg)?;
    let root = Path::new(cfg.root.trim())
        .canonicalize()
        .map_err(|e| format!("同步根目录不可用：{e}"))?;
    let open: HashSet<String> = open_paths
        .iter()
        .filter_map(|p| Path::new(p).canonicalize().ok())
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let prefix = cfg.prefix.trim().trim_matches('/');
    let mut local_files = Vec::new();
    collect_local_files(&root, &mut local_files);
    let mut result = SyncRootResult::default();
    let root_str = root.to_string_lossy().to_string();
    {
        let mut state = load_state();
        if !state.root.is_empty() && (state.root != root_str || state.prefix != prefix) {
            // 同步根或远端前缀变了：旧记录不能用来判断删除，清空重新建立基线。
            state.files.clear();
            state.root = root_str.clone();
            state.prefix = prefix.to_string();
            let _ = save_state(&state);
        }
    }

    let (remote_keys, list_ok) = match client.list_keys(prefix) {
        Ok(keys) => (keys, true),
        Err(e) => {
            result.errors.push(e);
            (Vec::new(), false)
        }
    };
    let mut remote: HashMap<String, String> = HashMap::new();
    for key in &remote_keys {
        let rel = if prefix.is_empty() {
            key.as_str()
        } else {
            let Some(rest) = key.strip_prefix(&format!("{prefix}/")) else {
                continue;
            };
            rest
        };
        match safe_remote_rel(rel) {
            Some(rel) => {
                remote.insert(rel, key.clone());
            }
            // 非法 key 不参与下载/删除，并让用户看到被忽略的条目。
            None => result.errors.push(format!("远端 key 已忽略（路径不安全）：{key}")),
        }
    }

    if list_ok {
    // 删除传播：只处理上次同步状态里记录过的路径。
    let mut state = load_state();
    let mut state_paths: Vec<String> = state.files.keys().cloned().collect();
    state_paths.sort();
    for path in state_paths {
        let Some(rel) = relative_path(&root, Path::new(&path)) else {
            continue;
        };
        let Some(last_hash) = state.files.get(&path).cloned() else {
            continue;
        };
        let local_exists = Path::new(&path).is_file();
        let remote_exists = remote.contains_key(&rel);
        if !local_exists && remote_exists {
            let key = format!("{prefix}/{rel}");
            // 先移出本次下载集合：即使 DELETE 失败，也不要把用户刚删掉的文件
            // 又从远端下载回来。
            remote.remove(&rel);
            if !allow_delete {
                result.pending_deletes += 1;
                if result.pending_delete_names.len() < 12 {
                    result.pending_delete_names.push(rel);
                }
                continue;
            }
            match client.delete(key.trim_start_matches('/')) {
                Ok(()) => {
                    result.deleted_remote += 1;
                    state.files.remove(&path);
                }
                Err(e) => result.errors.push(format!("{rel}：{e}")),
            }
            continue;
        }
        if local_exists && !remote_exists {
            let bytes = std::fs::read(&path).unwrap_or_default();
            let hash = sha256_hex(&bytes);
            if hash != last_hash {
                // 本地改过：复活远端，而不是把本地删掉。
                let key = format!("{prefix}/{rel}");
                match client.put(key.trim_start_matches('/'), &bytes) {
                    Ok(()) => {
                        result.uploaded += 1;
                        state.files.insert(path.clone(), hash);
                    }
                    Err(e) => result.errors.push(format!("{rel}：{e}")),
                }
            } else if open.contains(&path) {
                // 打开中的文件不静默移走。
                result.skipped += 1;
            } else if !allow_delete {
                result.pending_deletes += 1;
                if result.pending_delete_names.len() < 12 {
                    result.pending_delete_names.push(rel);
                }
            } else {
                match super::trash::trash_path(&path) {
                    Ok(_) => {
                        result.trashed_local += 1;
                        state.files.remove(&path);
                    }
                    Err(e) => result.errors.push(format!("{rel}：{e}")),
                }
            }
        } else if !local_exists && !remote_exists {
            state.files.remove(&path);
        }
    }
    }

    for path in &local_files {
        let path_str = path.to_string_lossy().to_string();
        if !path.is_file() {
            continue;
        }
        let Ok(bytes) = std::fs::read(path) else {
            result.errors.push(format!("{}：读取失败", path.display()));
            continue;
        };
        match sync_file(cfg, &path_str, &bytes) {
            Ok(r) => match r.action.as_str() {
                "uploaded" => result.uploaded += 1,
                "in_sync" => result.in_sync += 1,
                "downloaded" => {
                    if open.contains(&path_str) {
                        if let Some(text) = r.remote_text {
                            match conflict_copy(path, text.as_bytes(), &stamp) {
                                Ok(p) => {
                                    result.conflicts += 1;
                                    result.conflict_paths.push(p);
                                }
                                Err(e) => result.errors.push(e),
                            }
                        }
                    } else if let Some(text) = r.remote_text {
                        match super::atomic::atomic_write(path, text.as_bytes()) {
                            Ok(()) => {
                                result.downloaded += 1;
                                if let Some(rel) = relative_path(&root, path) {
                                    let mut state = load_state();
                                    state
                                        .files
                                        .insert(path_str.clone(), sha256_hex(text.as_bytes()));
                                    let _ = save_state(&state);
                                    let _ = rel;
                                }
                            }
                            Err(e) => result.errors.push(format!("{}：{e}", path.display())),
                        }
                    }
                }
                "conflict" => {
                    result.conflicts += 1;
                    if let Some(p) = r.conflict_path {
                        result.conflict_paths.push(p);
                    }
                }
                _ => result.in_sync += 1,
            },
            Err(e) => result.errors.push(format!("{}：{e}", path.display())),
        }
    }

    // 远端有、本地没有的文件：下载。
    for (rel, key) in &remote {
        // 落盘前再校验一次，且目标只从同步根逐段拼出来，绝不直接 join 未校验的远端 key。
        let Some(local) = download_target(&root, rel) else {
            result.errors.push(format!("远端 key 已忽略（路径不安全）：{key}"));
            continue;
        };
        if local.exists() || !syncable(&local) {
            continue;
        }
        let Ok(remote_body) = client.get(key) else {
            result.errors.push(format!("{key}：下载失败"));
            continue;
        };
        let Some(bytes) = remote_body else {
            continue;
        };
        if open.contains(&local.to_string_lossy().to_string()) {
            match conflict_copy(&local, &bytes, &stamp) {
                Ok(p) => {
                    result.conflicts += 1;
                    result.conflict_paths.push(p);
                }
                Err(e) => result.errors.push(e),
            }
            continue;
        }
        if let Some(dir) = local.parent() {
            if let Err(e) = std::fs::create_dir_all(dir) {
                result.errors.push(format!("{}：创建目录失败：{e}", local.display()));
                continue;
            }
            // 目录建好后解析真实路径，确认没被同步根里的符号链接带到根外。
            match dir.canonicalize() {
                Ok(real) if real.starts_with(&root) => {}
                _ => {
                    result
                        .errors
                        .push(format!("{}：目标目录不在同步根内，已跳过", local.display()));
                    continue;
                }
            }
        }
        match super::atomic::atomic_write(&local, &bytes) {
            Ok(()) => {
                result.downloaded += 1;
                let mut state = load_state();
                state.files.insert(
                    local.to_string_lossy().to_string(),
                    sha256_hex(&bytes),
                );
                let _ = save_state(&state);
            }
            Err(e) => result.errors.push(format!("{}：{e}", local.display())),
        }
    }

    let mut state = load_state();
    state.root = root_str;
    state.prefix = prefix.to_string();
    let _ = save_state(&state);
    result.skipped += result.errors.len();
    Ok(result)
}

/// 校验并规范化远端相对 key（去掉同步前缀后的部分），只接受同步根内的普通相对路径。
///
/// 先把 `\` 当分隔符归一化，再逐段检查：空段、`.`、`..`、NUL、冒号（盘符/ADS）以及
/// 任何非 `Component::Normal` 的段一律拒绝。这样 `/abs.md`、`a/../../b.md`、`C:/x.md`、
/// `a\..\b.md`、`a//b.md` 都进不了 `root.join(rel)`。
fn safe_remote_rel(rel: &str) -> Option<String> {
    let normalized = rel.replace('\\', "/");
    if normalized.contains('\0') || normalized.contains(':') {
        return None;
    }
    let mut segs = Vec::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return None;
        }
        // 逐段交给 Path 再确认一次：只允许普通段，拒绝根/前缀/父目录等组件。
        let mut comps = Path::new(seg).components();
        if !matches!((comps.next(), comps.next()), (Some(Component::Normal(_)), None)) {
            return None;
        }
        segs.push(seg);
    }
    Some(segs.join("/"))
}

/// 远端 key 在同步根下的落盘目标：基于 canonical 的 `root` 逐段拼接，
/// 每一段都必须是普通相对段；非法 key 返回 None（调用方跳过并记错误）。
fn download_target(root: &Path, rel: &str) -> Option<PathBuf> {
    let rel = safe_remote_rel(rel)?;
    let mut target = root.to_path_buf();
    for seg in rel.split('/') {
        let mut comps = Path::new(seg).components();
        if !matches!((comps.next(), comps.next()), (Some(Component::Normal(_)), None)) {
            return None;
        }
        target.push(seg);
    }
    Some(target)
}

fn relative_path(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    Some(
        rel.components()
            .map(|c| c.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/"),
    )
}

pub fn test_connection(cfg: &SyncConfig) -> Result<String, String> {
    S3Client::new(cfg)?.test()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> SyncConfig {
        SyncConfig {
            enabled: true,
            endpoint: "https://s3.example.com".to_string(),
            bucket: "notes".to_string(),
            region: "us-east-1".to_string(),
            access_key: "AK".to_string(),
            secret_key: "SK".to_string(),
            ..SyncConfig::default()
        }
    }

    #[test]
    fn object_url_keeps_path_style_and_encodes_space() {
        let c = S3Client::new(&cfg()).unwrap();
        let u = c.object_url("folder/a b.md").unwrap();
        assert_eq!(u.path(), "/notes/folder/a%20b.md");
        assert_eq!(u.host_str(), Some("s3.example.com"));
    }

    #[test]
    fn parse_list_page_reads_keys_and_token() {
        let xml = r#"<?xml version="1.0"?><ListBucketResult>
            <Contents><Key>notes/a.md</Key></Contents>
            <Contents><Key>notes/b.md</Key></Contents>
            <IsTruncated>true</IsTruncated>
            <NextContinuationToken>tok+/=</NextContinuationToken>
        </ListBucketResult>"#;
        let (keys, truncated, next) = parse_list_xml(xml).unwrap();
        assert_eq!(keys, vec!["notes/a.md", "notes/b.md"]);
        assert!(truncated);
        assert_eq!(next.as_deref(), Some("tok+/="));
    }

    #[test]
    fn 远端key只接受同步根内的普通相对路径() {
        let root = Path::new("/tmp/md-sync-root");
        let rejected = [
            "",
            "/abs.md",
            "a/../../b.md",
            "a/../b.md",
            "../b.md",
            "..",
            ".",
            "C:/x.md",
            "C:\\x.md",
            "a\\..\\b.md",
            "\\abs.md",
            "a//b.md",
            "a/./b.md",
            "dir/",
            "a\0b.md",
            "a:b.md",
            "//server/share/x.md",
        ];
        for bad in rejected {
            assert!(safe_remote_rel(bad).is_none(), "应拒绝非法远端 key：{bad:?}");
            assert!(
                download_target(root, bad).is_none(),
                "非法 key 不应得到落盘路径：{bad:?}"
            );
        }

        for (raw, want) in [
            ("dir/ok.md", "dir/ok.md"),
            ("a b.md", "a b.md"),
            ("a/带 空格.md", "a/带 空格.md"),
            ("a\\b.md", "a/b.md"),
        ] {
            assert_eq!(safe_remote_rel(raw).as_deref(), Some(want), "raw={raw:?}");
            let target = download_target(root, raw).expect("合法 key 应有落盘路径");
            assert_eq!(target, root.join(want));
            assert!(target.starts_with(root), "落盘目标必须在同步根内：{}", target.display());
        }
    }

    fn state_tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("md_s3_state_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn rename_path_key_迁移同步状态文件键() {
        let d = state_tmp_dir("migrate");
        let file = d.join("sync-state.json");
        // 状态文件不存在：忽略，不凭空创建。
        rename_path_key_at(&file, "/root/a.md", "/root/b.md").unwrap();
        assert!(!file.exists());

        let mut state = SyncState::default();
        state.files.insert("/root/a.md".into(), "h-a".into());
        state.files.insert("/root/keep.md".into(), "h-keep".into());
        state.root = "/root".into();
        state.prefix = "notes".into();
        save_state_at(&file, &state).unwrap();

        rename_path_key_at(&file, "/root/a.md", "/root/b.md").unwrap();
        let after = load_state_at(&file);
        assert!(!after.files.contains_key("/root/a.md"));
        assert_eq!(after.files.get("/root/b.md").map(String::as_str), Some("h-a"));
        assert_eq!(after.files.get("/root/keep.md").map(String::as_str), Some("h-keep"));
        assert_eq!(after.root, "/root");
        assert_eq!(after.prefix, "notes");

        // 目标键已有记录：保留目标已有基线，迁走的源键不覆盖它。
        let mut state = SyncState::default();
        state.files.insert("/root/a.md".into(), "h-a".into());
        state.files.insert("/root/b.md".into(), "h-b".into());
        save_state_at(&file, &state).unwrap();
        rename_path_key_at(&file, "/root/a.md", "/root/b.md").unwrap();
        let after = load_state_at(&file);
        assert_eq!(after.files.get("/root/b.md").map(String::as_str), Some("h-b"));
        assert!(!after.files.contains_key("/root/a.md"));

        // Windows 的 canonicalize 键带 \\?\ 前缀：按去前缀比较，并沿用原写法。
        let mut state = SyncState::default();
        state.files.insert(r"\\?\C:\root\a.md".into(), "h-a".into());
        save_state_at(&file, &state).unwrap();
        rename_path_key_at(&file, r"C:\root\a.md", r"C:\root\b.md").unwrap();
        let after = load_state_at(&file);
        assert_eq!(after.files.get(r"\\?\C:\root\b.md").map(String::as_str), Some("h-a"));
        assert!(!after.files.contains_key(r"\\?\C:\root\a.md"));
        let _ = std::fs::remove_dir_all(&d);
    }
    #[test]
    fn 真实同步状态入口跟随数据目录覆盖_保存迁移() {
        let d = crate::app::settings::use_test_data_dir("s3_real");
        let state = SyncState {
            root: "/root".into(),
            files: [("/root/a.md".to_string(), "h-a".to_string())].into(),
            ..Default::default()
        };
        save_state(&state).unwrap();
        assert_eq!(state_path(), d.join("sync-state.json"));
        rename_path_key("/root/a.md", "/root/b.md").unwrap();
        let after = load_state();
        assert_eq!(after.files.get("/root/b.md").map(String::as_str), Some("h-a"));
        assert!(!after.files.contains_key("/root/a.md"));
        crate::app::settings::clear_test_data_dir();
        let _ = std::fs::remove_dir_all(&d);
    }

}
