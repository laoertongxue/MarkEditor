//! 系统拼写。macOS 走 NSSpellChecker，不自带词表。
//! 这台电脑没装中文词典时，中文不会被标出来。

use serde::Serialize;

#[derive(Serialize)]
pub struct SpellOut {
    pub system: bool,
    pub ranges: Vec<(u32, u32)>,
}

pub fn check(text: &str) -> Result<SpellOut, String> {
    let text = text.chars().take(20_000).collect::<String>();
    if text.trim().is_empty() {
        return Ok(SpellOut {
            system: cfg!(target_os = "macos"),
            ranges: Vec::new(),
        });
    }
    #[cfg(target_os = "macos")]
    {
        let ranges = macos_ranges(&text)?;
        return Ok(SpellOut {
            system: true,
            ranges,
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = text;
        Ok(SpellOut {
            system: false,
            ranges: Vec::new(),
        })
    }
}

#[cfg(target_os = "macos")]
fn macos_ranges(text: &str) -> Result<Vec<(u32, u32)>, String> {
    let script = r#"
ObjC.import("AppKit");
var b64 = $.NSProcessInfo.processInfo.environment.objectForKey($("MD_SPELL_B64")).js;
var data = $.NSData.alloc.initWithBase64EncodedStringOptions($(b64), 0);
var s = $.NSString.alloc.initWithDataEncoding(data, 4);
var result = "";
if (s) {
  var c = $.NSSpellChecker.sharedSpellChecker;
  var n = s.length;
  var rs = c.checkStringRangeTypesOptionsInSpellDocumentWithTagOrthographyWordCount(s, {location:0, length:n}, 2, $.NSDictionary.dictionary, 0, null, null);
  var out = [];
  var limit = Math.min(rs.count, 400);
  for (var i = 0; i < limit; i++) {
    var r = rs.objectAtIndex(i).range;
    if (r.length > 0) out.push(r.location + ":" + r.length);
  }
  result = out.join(",");
}
result
"#;
    let out = std::process::Command::new("osascript")
        .args(["-l", "JavaScript", "-e", script])
        .env("MD_SPELL_B64", b64(text.as_bytes()))
        .output()
        .map_err(|e| format!("系统拼写不可用：{e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("系统拼写不可用：{err}"));
    }
    Ok(parse_ranges(&String::from_utf8_lossy(&out.stdout)))
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn parse_ranges(s: &str) -> Vec<(u32, u32)> {
    s.split(',')
        .filter_map(|p| {
            let (a, b) = p.split_once(':')?;
            let start = a.trim().parse::<u32>().ok()?;
            let len = b.trim().parse::<u32>().ok()?;
            if len == 0 { None } else { Some((start, len)) }
        })
        .collect()
}

#[cfg(any(target_os = "macos", test))]
fn b64(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        let n = ((data[i] as u32) << 16) | ((data[i + 1] as u32) << 8) | data[i + 2] as u32;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(T[((n >> 6) & 63) as usize] as char);
        out.push(T[(n & 63) as usize] as char);
        i += 3;
    }
    if i < data.len() {
        let rem = data.len() - i;
        let mut n = (data[i] as u32) << 16;
        if rem == 2 {
            n |= (data[i + 1] as u32) << 8;
        }
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        if rem == 2 {
            out.push(T[((n >> 6) & 63) as usize] as char);
            out.push('=');
        } else {
            out.push('=');
            out.push('=');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_parse() {
        assert_eq!(parse_ranges("0:10,4:7"), vec![(0, 10), (4, 7)]);
        assert!(parse_ranges("").is_empty());
        assert!(parse_ranges("1:0").is_empty());
    }

    #[test]
    fn b64_round_trip_alphabet() {
        assert_eq!(b64(b"definately"), "ZGVmaW5hdGVseQ==");
    }
}
