//! 纯解析、网页地址与打开失败：不触网、不读写钥匙串。

use std::sync::Mutex;

use crate::error::AppError;

use super::super::provider::Provider;
use super::super::remote::{
    host_is_loopback, parse_remote_location, same_origin, Repository,
};
use super::super::web::{fallback_page, fallback_page_with_project, WebOpener};
use super::super::{complete_fallback, ensure_secure_channel, FallbackPending};

pub(crate) fn remote_location_rejects_untrusted_inputs() {
    for input in [
        "",
        "file:///tmp/repo",
        "/tmp/repo",
        "C:\\repo",
        "https://example.com/only-one-segment",
        "https://example.com/a/../b",
        "https://example.com/a/%2e%2e/b",
        "git@example.com:",
        "https://example.com/owner/re po",
    ] {
        let parsed = parse_remote_location(input);
        assert!(parsed.is_err(), "应拒绝 {input:?}");
        if let Err(error) = parsed {
            assert_eq!(error.code, "change_request_remote_url", "{input:?}");
        }
    }
}

pub(crate) fn fallback_urls_encode_components_and_degrade_when_too_long() {
    let page = fallback_page(
        Provider::GitHub,
        "https://github.com/acme/app/",
        "feat/x y",
        "ma#in",
        "a&b",
        "line1\nline2",
    )
    .unwrap();
    assert_eq!(
        page.url,
        "https://github.com/acme/app/compare/ma%23in...feat%2Fx%20y?quick_pull=1&title=a%26b&body=line1%0Aline2"
    );
    assert!(page.prefilled);

    let gitea = fallback_page(
        Provider::Gitea,
        "https://gitea.example/acme/app",
        "feat/x y",
        "main",
        "标题",
        "",
    )
    .unwrap();
    assert!(gitea.url.contains("/compare/main...feat%2Fx%20y?expand=1&title="));
    assert!(gitea.prefilled);

    // GitLab 新建页用 merge_request[...] 表单参数预填来源、目标、标题与描述。
    let gitlab = fallback_page(
        Provider::GitLab,
        "https://gitlab.example/acme/app",
        "feat/x y",
        "main",
        "a&b",
        "x",
    )
    .unwrap();
    assert_eq!(
        gitlab.url,
        "https://gitlab.example/acme/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fx%20y&merge_request%5Btarget_branch%5D=main&merge_request%5Btitle%5D=a%26b&merge_request%5Bdescription%5D=x"
    );
    assert!(gitlab.prefilled);

    // GitLab 携带项目 ID 时锁定同仓 source_project_id 与 target_project_id，避免 Fork 仓库默认指向上游。
    let gitlab_fork = fallback_page_with_project(
        Provider::GitLab,
        "https://gitlab.example/frontend/etoe/etoe-h5",
        "develop",
        "master",
        "",
        "",
        Some(42),
    )
    .unwrap();
    assert_eq!(
        gitlab_fork.url,
        "https://gitlab.example/frontend/etoe/etoe-h5/-/merge_requests/new?merge_request%5Bsource_project_id%5D=42&merge_request%5Bsource_branch%5D=develop&merge_request%5Btarget_project_id%5D=42&merge_request%5Btarget_branch%5D=master"
    );
    assert!(gitlab_fork.prefilled);

    // GitLab 超长时去掉标题与描述，保留项目 ID 与两个分支参数。
    let long_body = "描".repeat(4000);
    let gitlab_long = fallback_page_with_project(
        Provider::GitLab,
        "https://gitlab.example/acme/app",
        "feature",
        "main",
        "t",
        &long_body,
        Some(99),
    )
    .unwrap();
    assert!(gitlab_long.url.ends_with(
        "merge_request%5Bsource_project_id%5D=99&merge_request%5Bsource_branch%5D=feature&merge_request%5Btarget_project_id%5D=99&merge_request%5Btarget_branch%5D=main"
    ));
    assert!(!gitlab_long.prefilled);

    // 超长时先省略标题与描述，保留新建表单参数。
    let long_title = "标".repeat(4000);
    let degraded = fallback_page(
        Provider::GitHub,
        "https://github.com/acme/app",
        "feature",
        "main",
        &long_title,
        &long_title,
    )
    .unwrap();
    assert!(degraded.url.len() <= 8192);
    assert!(!degraded.url.contains("title="));
    assert!(!degraded.prefilled);

    // 省略后仍超限：报错，不打开截断地址。
    let long_repo = format!("https://github.com/{}", "a".repeat(8180));
    let error = fallback_page(
        Provider::GitHub,
        &long_repo,
        "feature",
        "main",
        "t",
        "b",
    )
    .unwrap_err();
    assert_eq!(error.code, "change_request_fallback_url");
}

pub(crate) fn insecure_plain_http_instances_never_receive_tokens() {
    let insecure = Repository {
        provider: Provider::Gitea,
        api_base: "http://git.example.test/api/v1".to_string(),
        web_base: "http://git.example.test".to_string(),
        namespace: "acme".to_string(),
        name: "app".to_string(),
        host: "git.example.test".to_string(),
        loopback: false,
        gitlab_instance: None,
    };
    assert_eq!(
        ensure_secure_channel(&insecure).unwrap_err().code,
        "change_request_insecure"
    );

    // loopback 明文只用于可控测试。
    let loopback = Repository {
        api_base: "http://127.0.0.1:9/api/v1".to_string(),
        web_base: "http://127.0.0.1:9".to_string(),
        loopback: true,
        ..insecure.clone()
    };
    assert!(ensure_secure_channel(&loopback).is_ok());


    let secure = Repository {
        api_base: "https://git.example.test/api/v1".to_string(),
        web_base: "https://git.example.test".to_string(),
        ..insecure
    };
    assert!(ensure_secure_channel(&secure).is_ok());
    assert!(host_is_loopback("localhost"));
    assert!(host_is_loopback("127.0.0.1"));
    assert!(host_is_loopback("[::1]"));
    assert!(!host_is_loopback("git.example.test"));
    assert!(same_origin("https://a.test/x", "https://a.test"));
    assert!(!same_origin("https://a.test/x", "http://a.test"));
}

struct FailingOpener;

impl WebOpener for FailingOpener {
    fn open(&self, _url: &str) -> Result<(), AppError> {
        Err(AppError::new("browser_open", "无法打开系统浏览器。"))
    }
}

struct RecordingOpener(Mutex<Vec<String>>);

impl WebOpener for RecordingOpener {
    fn open(&self, url: &str) -> Result<(), AppError> {
        self.0.lock().unwrap().push(url.to_string());
        Ok(())
    }
}

pub(crate) fn opener_failure_never_reports_created_or_fallback_success() {
    let pending = || FallbackPending {
        url: "https://github.com/acme/app/compare/main...feature?quick_pull=1".to_string(),
        web_prefilled: true,
        provider: "github".to_string(),
        provider_label: "GitHub".to_string(),
        repository: "acme/app".to_string(),
        source_branch: "feature".to_string(),
        target_branch: "main".to_string(),
    };
    let error = complete_fallback(&FailingOpener, pending()).unwrap_err();
    assert_eq!(error.code, "browser_open");

    let opener = RecordingOpener(Mutex::new(Vec::new()));
    let outcome = complete_fallback(&opener, pending()).unwrap();
    assert_eq!(outcome.status, "fallbackOpened");
    assert_eq!(outcome.url, pending().url);
    assert_eq!(opener.0.lock().unwrap().len(), 1);

    // 无法通过既有网页校验的地址不会被打开。
    let mut invalid = pending();
    invalid.url = "file:///etc/passwd".to_string();
    let error = complete_fallback(&opener, invalid).unwrap_err();
    assert_eq!(error.code, "change_request_fallback_url");
    assert_eq!(opener.0.lock().unwrap().len(), 1);
}
