use std::sync::LazyLock;

use regex::Regex;

use crate::error::AppError;

static URL_USERINFO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b([a-z][a-z0-9+.-]*)://([^/\s:@]+):([^/\s@]+)@").expect("url regex")
});
/// http(s) URL 中任意 userinfo（含仅用户名位置的裸 token，如 `https://<token>@host`）。
/// 仅用于配置全量查看等需要更严格遮蔽的场景；普通 `ssh://git@` 不受影响。
static HTTP_URL_ANY_USERINFO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(https?)://[^/\s@]+@").expect("http userinfo regex")
});
static BEARER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._\-]{8,}").expect("bearer regex"));
/// 一次性认证头 `Authorization: Basic <base64>`（同步就地登录、克隆登录）。
static BASIC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(authorization\s*:\s*)Basic\s+[A-Za-z0-9+/]{8,}={0,2}").expect("basic regex"));
static GH_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b").expect("gh token regex")
});
static GH_PAT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b").expect("github pat regex"));
static GL_PAT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bglpat-[A-Za-z0-9_\-]{20,}\b").expect("gitlab pat regex"));
static PEM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----")
        .expect("pem regex")
});
static PEM_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----").expect("pem header regex")
});
static ASSIGNMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(password|passwd|token|secret|api[_-]?key|authorization)\b(\s*[:=]\s*)(\S+)")
        .expect("assignment regex")
});
/// Git `-c http.extraHeader=...` 或 `http.<url>.extraHeader=...` 参数值一律遮蔽，避免自定义头泄露凭据。
static HTTP_EXTRA_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(http(?:\.[^=]+)?\.extraheader\s*=\s*)(.+)$").expect("extraheader regex")
});

pub fn redact(input: &str) -> String {
    let mut text = PEM
        .replace_all(input, "[redacted-private-key]")
        .into_owned();
    text = PEM_HEADER
        .replace_all(&text, "[redacted-private-key]")
        .into_owned();
    text = URL_USERINFO
        .replace_all(&text, "$1://[redacted]@")
        .into_owned();
    text = BEARER.replace_all(&text, "Bearer [redacted]").into_owned();
    text = BASIC.replace_all(&text, "${1}Basic [redacted]").into_owned();
    text = GH_TOKEN.replace_all(&text, "[redacted-token]").into_owned();
    text = GH_PAT.replace_all(&text, "[redacted-token]").into_owned();
    text = GL_PAT.replace_all(&text, "[redacted-token]").into_owned();
    ASSIGNMENT.replace_all(&text, "$1$2[redacted]").into_owned()
}

/// 配置值 / 键名脱敏：在通用管道之外，遮蔽 http(s) URL 中任何 userinfo，
/// 覆盖 `https://<token>@host` 这类仅用户名位置携带凭据的写法（R8 / ADR-C2）。
pub fn redact_config_text(input: &str) -> String {
    let text = redact(input);
    HTTP_URL_ANY_USERINFO
        .replace_all(&text, "$1://[redacted]@")
        .into_owned()
}

/// 活动日志与诊断文本统一脱敏入口。
#[allow(dead_code)]
pub fn redact_text(input: &str) -> String {
    redact(input)
}

/// 对单条命令参数做脱敏：先遮蔽 `http.*.extraHeader=...`，再过通用凭据脱敏管道。
pub fn redact_arg(arg: &str) -> String {
    let masked = HTTP_EXTRA_HEADER.replace(arg, "${1}[redacted]");
    redact(&masked)
}

/// 先脱敏再按 UTF-8 字符边界截断到 `max_bytes` 字节以内，供活动日志 stdout/stderr 摘要使用。
pub fn redact_excerpt(bytes: &[u8], max_bytes: usize) -> String {
    if bytes.is_empty() || max_bytes == 0 {
        return String::new();
    }
    // 先取有界窗口（至少 16 KiB）做脱敏，避免对 8 MiB 输出跑全量正则，同时覆盖跨 2 KiB 边界的密钥块。
    let scan_limit = max_bytes.saturating_mul(8).max(16 * 1024);
    let was_clipped_raw = bytes.len() > scan_limit;
    let slice = if was_clipped_raw {
        &bytes[..scan_limit]
    } else {
        bytes
    };
    let normalized = String::from_utf8_lossy(slice).replace('\0', " ");
    let redacted = redact(&normalized);
    if !was_clipped_raw && redacted.len() <= max_bytes {
        return redacted;
    }
    const ELLIPSIS: &str = "…";
    let ellipsis_len = ELLIPSIS.len();
    if max_bytes < ellipsis_len {
        let mut end = max_bytes.min(redacted.len());
        while end > 0 && !redacted.is_char_boundary(end) {
            end -= 1;
        }
        return redacted[..end].to_string();
    }
    let budget = max_bytes - ellipsis_len;
    let mut end = budget.min(redacted.len());
    while end > 0 && !redacted.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{ELLIPSIS}", &redacted[..end])
}

pub fn contains_secret(input: &str) -> bool {
    PEM.is_match(input)
        || PEM_HEADER.is_match(input)
        || URL_USERINFO.is_match(input)
        || BEARER.is_match(input)
        || BASIC.is_match(input)
        || GH_TOKEN.is_match(input)
        || GH_PAT.is_match(input)
        || GL_PAT.is_match(input)
        || ASSIGNMENT.is_match(input)
}

pub fn redact_error_text(input: &str) -> String {
    let redacted = redact(input);
    const MAX: usize = 400;
    if redacted.chars().count() <= MAX {
        return redacted;
    }
    let truncated: String = redacted.chars().take(MAX).collect();
    format!("{truncated}…")
}

pub fn reject_secret_draft(message: &str) -> Result<(), AppError> {
    if contains_secret(message) {
        return Err(AppError::new(
            "draft_secret",
            "草稿包含疑似凭据或私钥，未写入应用数据。",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 地址、令牌、私钥、Basic 与参数被隐藏，普通路径与句子保持原样。
    #[test]
    fn secrets_are_redacted_without_hiding_ordinary_text() {
        crate::test_support::steps![
            redacts_url_userinfo_tokens_and_keys,
            config_text_masks_any_http_userinfo,
            redacts_basic_auth_headers,
            leaves_ordinary_paths_and_sentences,
            redacts_args_and_bounded_excerpts_safely,
        ];
    }

    fn redacts_url_userinfo_tokens_and_keys() {
        let raw = "failed https://user:ghp_abcdefghijklmnopqrstuvwxyz1234@github.com/acme/app token=supersecret Authorization: Bearer abc.def.ghi\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----";
        let cleaned = redact(raw);
        assert!(!cleaned.contains("user:ghp_"));
        assert!(!cleaned.contains("ghp_abcdefghijklmnopqrstuvwxyz1234"));
        assert!(!cleaned.contains("supersecret"));
        assert!(!cleaned.contains("abc.def.ghi"));
        assert!(!cleaned.contains("BEGIN OPENSSH"));
        assert!(cleaned.contains("https://[redacted]@github.com/acme/app"));
        assert!(cleaned.contains("[redacted-private-key]"));
    }

    fn config_text_masks_any_http_userinfo() {
        let bare = "https://0123456789abcdef0123456789abcdef01234567@github.com/a/b.git";
        assert_eq!(redact_config_text(bare), "https://[redacted]@github.com/a/b.git");
        let key = "url.https://0123456789abcdef0123456789abcdef01234567@host/.insteadof";
        let cleaned = redact_config_text(key);
        assert!(!cleaned.contains("0123456789abcdef"), "{cleaned}");
        assert_eq!(cleaned, "url.https://[redacted]@host/.insteadof");
        assert_eq!(
            redact_config_text("HTTP://user:pw@example.com/x"),
            "HTTP://[redacted]@example.com/x"
        );
        // 普通 SSH 用户名不属于 http(s) userinfo，保持原样
        assert_eq!(redact_config_text("ssh://git@github.com/a/b.git"), "ssh://git@github.com/a/b.git");
        assert_eq!(redact_config_text("git@github.com:a/b.git"), "git@github.com:a/b.git");
        assert_eq!(redact_config_text("https://github.com/a/b.git"), "https://github.com/a/b.git");
        assert_eq!(redact_config_text("ada@example.com"), "ada@example.com");
    }

    fn redacts_basic_auth_headers() {
        let raw = "http.extraHeader=Authorization: Basic YWxpY2U6czNjcmV0LXRva2Vu failed";
        let cleaned = redact(raw);
        assert!(!cleaned.contains("YWxpY2U6czNjcmV0LXRva2Vu"), "{cleaned}");
        assert!(contains_secret(raw));
        assert!(!contains_secret("basic implementation details"));
    }

    fn leaves_ordinary_paths_and_sentences() {
        let raw = "pathspec 'src/app.ts' did not match /Users/me/project";
        assert_eq!(redact(raw), raw);
        assert!(!contains_secret("修正 token 解析逻辑"));
    }

    fn redacts_args_and_bounded_excerpts_safely() {
        assert_eq!(
            redact_arg("http.extraHeader=X-Custom-Auth: super-secret-value"),
            "http.extraHeader=[redacted]"
        );
        assert_eq!(
            redact_arg("http.https://git.example.com.extraHeader=Cookie: session=abc"),
            "http.https://git.example.com.extraHeader=[redacted]"
        );
        assert_eq!(
            redact_arg("https://alice:topsecret@example.com/repo.git"),
            "https://[redacted]@example.com/repo.git"
        );
        assert_eq!(redact_arg("--porcelain=v2"), "--porcelain=v2");

        // 多字节 UTF-8 截断与脱敏先于截断
        let long_utf8 = format!(
            "{}https://user:pass1234@example.com/repo.git\0{}",
            "汉".repeat(700),
            "字".repeat(400)
        );
        let excerpt = redact_excerpt(long_utf8.as_bytes(), 2048);
        assert!(excerpt.len() <= 2048);
        assert!(excerpt.ends_with('…'));
        assert!(!excerpt.contains("pass1234"));
        assert!(!excerpt.contains('\0'));

        // 凭据在 2 KiB 窗口内先被完整脱敏
        let secret_prefix = format!(
            "token=very_secret_value_123 {}",
            "a".repeat(3000)
        );
        let excerpt = redact_excerpt(secret_prefix.as_bytes(), 2048);
        assert!(excerpt.len() <= 2048);
        assert!(!excerpt.contains("very_secret_value_123"));
        assert!(excerpt.contains("token=[redacted]"));
    }
}
