//! 系统钥匙串里的 S3 Secret Key。
//!
//! Windows 用 Credential Manager，macOS 用 Keychain。
//! Linux 先试 Secret Service；失败时调用方才把密钥留在设置文件里。

const SERVICE: &str = "MarkEditor";
const ACCOUNT: &str = "s3-sync-secret";

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, ACCOUNT).map_err(|e| format!("打开系统钥匙串失败：{e}"))
}

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
pub fn set_secret(secret: &str) -> Result<(), String> {
    entry()?
        .set_password(secret)
        .map_err(|e| format!("写入系统钥匙串失败：{e}"))
}

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
pub fn get_secret() -> Result<Option<String>, String> {
    match entry()?.get_password() {
        Ok(s) => Ok(Some(s)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("读取系统钥匙串失败：{e}")),
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn set_secret(_secret: &str) -> Result<(), String> {
    Err("这个系统没有 Secret Service".into())
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn get_secret() -> Result<Option<String>, String> {
    Ok(None)
}

pub fn has_secret() -> bool {
    matches!(get_secret(), Ok(Some(s)) if !s.is_empty())
}
