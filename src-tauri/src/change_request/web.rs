//! 保守网页回退：只有适配器明确证明当前实例不支持创建时才走到这里。
//!
//! 网页地址来自已确认实例的仓库网页基址，路径段和 query 值分别百分号编码，
//! 分支名里的斜杠、空格和 Unicode 不改变 URL 结构。超过网页地址长度上限时
//! 先省略标题与描述，仍超限则报错而不是打开截断地址。

use crate::error::AppError;

use super::provider::Provider;

/// 与 validate_web_url 的既有上限一致：超过就不打开。
const MAX_URL_BYTES: usize = 8192;

#[derive(Debug)]
pub(crate) struct FallbackPage {
    pub url: String,
    /// 是否把标题和描述带进网页。GitLab 的新建页接受 merge_request[...] 表单参数
    /// （来源、目标、标题与描述），超长时只保留分支参数。
    pub prefilled: bool,
}

/// 打开系统浏览器的最小接口。lib.rs 用 tauri-plugin-opener 实现，测试用 fake。
pub trait WebOpener: Send + Sync {
    fn open(&self, url: &str) -> Result<(), AppError>;
}

#[cfg(test)]
pub(crate) fn fallback_page(
    provider: Provider,
    repo_web: &str,
    source: &str,
    target: &str,
    title: &str,
    body: &str,
) -> Result<FallbackPage, AppError> {
    fallback_page_with_project(provider, repo_web, source, target, title, body, None)
}

pub(crate) fn fallback_page_with_project(
    provider: Provider,
    repo_web: &str,
    source: &str,
    target: &str,
    title: &str,
    body: &str,
    gitlab_project_id: Option<u64>,
) -> Result<FallbackPage, AppError> {
    let base = repo_web.trim_end_matches('/');
    if !base.starts_with("http://") && !base.starts_with("https://") {
        return Err(fallback_url_error());
    }
    let encoded_target = encode_component(target);
    let encoded_source = encode_component(source);
    let page = match provider {
        Provider::GitHub => format!(
            "{base}/compare/{encoded_target}...{encoded_source}?quick_pull=1&title={}&body={}",
            encode_component(title),
            encode_component(body)
        ),
        Provider::Gitea => format!(
            "{base}/compare/{encoded_target}...{encoded_source}?expand=1&title={}&body={}",
            encode_component(title),
            encode_component(body)
        ),
        Provider::GitLab => gitlab_new_mr_url(
            base,
            &encoded_source,
            &encoded_target,
            gitlab_project_id,
            (!title.is_empty()).then_some(title),
            (!body.is_empty()).then_some(body),
        ),
    };
    if page.len() <= MAX_URL_BYTES {
        return Ok(FallbackPage {
            url: page,
            prefilled: true,
        });
    }
    // 超长时先去掉标题与描述，保留分支、项目 ID 与新建表单参数。
    let shortened = match provider {
        Provider::GitHub => format!(
            "{base}/compare/{encoded_target}...{encoded_source}?quick_pull=1"
        ),
        Provider::Gitea => {
            format!("{base}/compare/{encoded_target}...{encoded_source}?expand=1")
        }
        Provider::GitLab => gitlab_new_mr_url(
            base,
            &encoded_source,
            &encoded_target,
            gitlab_project_id,
            None,
            None,
        ),
    };
    if !shortened.is_empty() && shortened.len() <= MAX_URL_BYTES {
        return Ok(FallbackPage {
            url: shortened,
            prefilled: false,
        });
    }
    Err(fallback_url_error())
}

fn gitlab_new_mr_url(
    base: &str,
    encoded_source: &str,
    encoded_target: &str,
    project_id: Option<u64>,
    title: Option<&str>,
    body: Option<&str>,
) -> String {
    let mut url = match project_id {
        Some(id) => format!(
            "{base}/-/merge_requests/new?merge_request%5Bsource_project_id%5D={id}&merge_request%5Bsource_branch%5D={encoded_source}&merge_request%5Btarget_project_id%5D={id}&merge_request%5Btarget_branch%5D={encoded_target}"
        ),
        None => format!(
            "{base}/-/merge_requests/new?merge_request%5Bsource_branch%5D={encoded_source}&merge_request%5Btarget_branch%5D={encoded_target}"
        ),
    };
    if let Some(title) = title {
        url.push_str("&merge_request%5Btitle%5D=");
        url.push_str(&encode_component(title));
    }
    if let Some(body) = body {
        url.push_str("&merge_request%5Bdescription%5D=");
        url.push_str(&encode_component(body));
    }
    url
}

fn fallback_url_error() -> AppError {
    AppError::new(
        "change_request_fallback_url",
        "无法构造可信的新建网页地址，未打开浏览器，也未创建 MR/PR。",
    )
}

/// 打开网页前重新按既有网页地址规则校验；打开失败返回 browser_open，
/// 不显示创建成功，也不把回退当作已创建。
pub(crate) fn open_page(opener: &dyn WebOpener, page: &FallbackPage) -> Result<(), AppError> {
    crate::git::document::validate_web_url(&page.url)
        .map_err(|_| fallback_url_error())?;
    opener.open(&page.url)
}

/// RFC 3986 非保留字符之外的字节全部百分号编码。斜杠也编码，
/// 保证分支名里的 / 只改变参数值而不改变 URL 结构。
pub(crate) fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(*byte as char)
            }
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out
}
