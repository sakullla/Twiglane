//! R9：应用内身份档案的校验与应用。
//!
//! 档案持久化在 `state.rs`（`identity_profiles` / `identity_prompt_dismissed`）。
//! - `validate_identity_profiles`：保存前校验并规范化（字段长度、邮箱格式、签名格式、规则数），
//!   并经 `reject_secret_draft` 拒绝私钥或凭据内容；
//! - `identity_profile_apply`：在一个配置动作守卫与写锁内依次写 local `user.name`、`user.email` 以及
//!   档案中有值的 `gpg.format`、`user.signingkey`、`commit.gpgsign`；部分失败时报告已写项与失败项，
//!   不回滚已写项。
//!
//! 远端仓库不经这里：前端逐项调用 agent 现有的 `gitConfigSet`。

// 远端 agent 也编译本模块但不调用（远端身份应用走 gitConfigSet）。
#![allow(dead_code)]

use std::collections::HashSet;

use crate::error::AppError;
use crate::git::config::{is_basic_email, set_local_config_values};
use crate::git::ops::Backend;
use crate::model::{
    IdentityApplyResult, IdentityProfile, IdentityProfilesState, IdentityRule, IdentityRuleKind,
};
use crate::redact::reject_secret_draft;

/// 最多保存的档案数。
pub const MAX_PROFILES: usize = 64;
/// 单个档案最多的匹配规则数。
pub const MAX_RULES: usize = 32;
const MAX_ID_CHARS: usize = 64;
const MAX_LABEL_CHARS: usize = 80;
const MAX_NAME_CHARS: usize = 200;
const MAX_EMAIL_CHARS: usize = 320;
const MAX_SIGNING_KEY_CHARS: usize = 4096;
const MAX_PATTERN_CHARS: usize = 512;
const MAX_DISMISSED_KEY_CHARS: usize = 4096;
const SIGNING_FORMATS: &[&str] = &["openpgp", "ssh", "x509"];

fn invalid(message: impl Into<String>) -> AppError {
    AppError::new("identity_profile_invalid", message)
}

fn has_control(value: &str) -> bool {
    value.chars().any(char::is_control)
}

/// 去首尾空白后校验：非空、不超长、无控制字符。
fn required_text(value: &str, field: &str, max: usize) -> Result<String, AppError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(invalid(format!("身份档案的{field}不能为空，未保存。")));
    }
    if trimmed.chars().count() > max || has_control(trimmed) {
        return Err(invalid(format!(
            "身份档案的{field}过长或包含控制字符，未保存。"
        )));
    }
    Ok(trimmed.to_string())
}

fn optional_text(value: Option<String>, field: &str, max: usize) -> Result<Option<String>, AppError> {
    match value.as_deref().map(str::trim) {
        None | Some("") => Ok(None),
        Some(trimmed) => required_text(trimmed, field, max).map(Some),
    }
}

fn validate_id(id: &str) -> Result<String, AppError> {
    let id = id.trim();
    let valid = !id.is_empty()
        && id.len() <= MAX_ID_CHARS
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    if valid {
        Ok(id.to_string())
    } else {
        Err(invalid("身份档案标识无效，未保存。"))
    }
}

fn validate_rule(rule: IdentityRule) -> Result<IdentityRule, AppError> {
    let pattern = required_text(&rule.pattern, "匹配规则", MAX_PATTERN_CHARS)?;
    let pattern = match rule.kind {
        IdentityRuleKind::RemoteHost => {
            if pattern.chars().any(char::is_whitespace) || pattern.contains('/') || pattern.contains('@') {
                return Err(invalid(
                    "远程主机规则只填写主机名（如 github.com 或 *.corp.example），未保存。",
                ));
            }
            pattern.to_ascii_lowercase()
        }
        IdentityRuleKind::PathPrefix => pattern,
    };
    Ok(IdentityRule {
        kind: rule.kind,
        pattern,
    })
}

fn validate_profile(profile: IdentityProfile) -> Result<IdentityProfile, AppError> {
    let id = validate_id(&profile.id)?;
    let label = required_text(&profile.label, "名称", MAX_LABEL_CHARS)?;
    let user_name = required_text(&profile.user_name, "用户名", MAX_NAME_CHARS)?;
    let user_email = required_text(&profile.user_email, "邮箱", MAX_EMAIL_CHARS)?;
    if !is_basic_email(&user_email) {
        return Err(invalid(format!(
            "身份档案「{label}」的邮箱格式不正确，应形如 name@example.com，未保存。"
        )));
    }
    let signing_format = optional_text(profile.signing_format, "签名格式", 16)?
        .map(|format| format.to_ascii_lowercase());
    if let Some(format) = &signing_format {
        if !SIGNING_FORMATS.contains(&format.as_str()) {
            return Err(invalid("签名格式只能是 openpgp、ssh 或 x509，未保存。"));
        }
    }
    let signing_key = optional_text(profile.signing_key, "签名密钥", MAX_SIGNING_KEY_CHARS)?;
    if profile.rules.len() > MAX_RULES {
        return Err(invalid(format!(
            "单个身份档案最多 {MAX_RULES} 条匹配规则，未保存。"
        )));
    }
    let rules = profile
        .rules
        .into_iter()
        .map(validate_rule)
        .collect::<Result<Vec<_>, _>>()?;
    let validated = IdentityProfile {
        id,
        label,
        user_name,
        user_email,
        signing_format,
        signing_key,
        sign_commits: profile.sign_commits,
        rules,
    };
    // 档案只存「密钥 ID 或公钥路径」，任何字段出现私钥块或凭据都拒绝落盘。
    let mut texts = vec![
        validated.label.as_str(),
        validated.user_name.as_str(),
        validated.user_email.as_str(),
    ];
    if let Some(key) = &validated.signing_key {
        texts.push(key);
    }
    texts.extend(validated.rules.iter().map(|rule| rule.pattern.as_str()));
    for text in texts {
        reject_secret_draft(text).map_err(|_| {
            AppError::new(
                "identity_profile_secret",
                "身份档案包含疑似私钥或凭据，未保存。签名密钥只填写密钥 ID 或公钥路径。",
            )
        })?;
    }
    Ok(validated)
}

/// 保存前校验并规范化身份档案。
pub fn validate_identity_profiles(
    state: IdentityProfilesState,
) -> Result<IdentityProfilesState, AppError> {
    if state.profiles.len() > MAX_PROFILES {
        return Err(invalid(format!(
            "最多保存 {MAX_PROFILES} 个身份档案，未保存。"
        )));
    }
    let mut ids = HashSet::new();
    let mut profiles = Vec::with_capacity(state.profiles.len());
    for profile in state.profiles {
        let profile = validate_profile(profile)?;
        if !ids.insert(profile.id.clone()) {
            return Err(invalid("身份档案标识重复，未保存。"));
        }
        profiles.push(profile);
    }
    // 「不再提示」只是仓库键列表：丢弃空值与异常值，去重与 500 条上限由 store 处理。
    let prompt_dismissed = state
        .prompt_dismissed
        .into_iter()
        .map(|key| key.trim().to_string())
        .filter(|key| {
            !key.is_empty() && key.chars().count() <= MAX_DISMISSED_KEY_CHARS && !has_control(key)
        })
        .collect();
    Ok(IdentityProfilesState {
        profiles,
        prompt_dismissed,
    })
}

/// 档案要写入的 local 配置项（按写入顺序）。
pub(crate) fn profile_config_values(profile: &IdentityProfile) -> Vec<(&'static str, String)> {
    let mut values = vec![
        ("user.name", profile.user_name.clone()),
        ("user.email", profile.user_email.clone()),
    ];
    if let Some(format) = profile.signing_format.as_deref().filter(|v| !v.is_empty()) {
        values.push(("gpg.format", format.to_string()));
    }
    if let Some(key) = profile.signing_key.as_deref().filter(|v| !v.is_empty()) {
        values.push(("user.signingkey", key.to_string()));
    }
    if let Some(sign) = profile.sign_commits {
        values.push(("commit.gpgsign", sign.to_string()));
    }
    values
}

/// 把档案写入本地仓库的 local 配置。
pub async fn identity_profile_apply(
    backend: &Backend,
    path: &str,
    profile: &IdentityProfile,
    generation: u64,
    request_id: u64,
) -> Result<IdentityApplyResult, AppError> {
    let values = profile_config_values(profile);
    let (written, failed, config) =
        set_local_config_values(backend, path, &values, generation, request_id).await?;
    Ok(IdentityApplyResult {
        generation: config.generation.unwrap_or(generation),
        profile_id: profile.id.clone(),
        written,
        failed,
        config,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::ops::{open_repository, repo_key};
    use crate::model::GitConfigSource;

    fn profile(id: &str) -> IdentityProfile {
        IdentityProfile {
            id: id.into(),
            label: " 工作 ".into(),
            user_name: "Ada Lovelace".into(),
            user_email: "ada@corp.example".into(),
            signing_format: Some("SSH".into()),
            signing_key: Some("ABCDEF0123456789".into()),
            sign_commits: Some(true),
            rules: vec![
                IdentityRule {
                    kind: IdentityRuleKind::RemoteHost,
                    pattern: "GitLab.Corp.Example".into(),
                },
                IdentityRule {
                    kind: IdentityRuleKind::PathPrefix,
                    pattern: "/work/".into(),
                },
            ],
        }
    }

    #[test]
    fn validates_and_normalizes_profiles() {
        let saved = validate_identity_profiles(IdentityProfilesState {
            profiles: vec![profile("work")],
            prompt_dismissed: vec!["/repo/a".into(), " ".into(), "bad\nkey".into()],
        })
        .unwrap();
        let work = &saved.profiles[0];
        assert_eq!(work.label, "工作");
        assert_eq!(work.signing_format.as_deref(), Some("ssh"));
        assert_eq!(work.rules[0].pattern, "gitlab.corp.example");
        assert_eq!(saved.prompt_dismissed, ["/repo/a"]);

        let mut empty_optional = profile("empty");
        empty_optional.signing_format = Some(" ".into());
        empty_optional.signing_key = Some(String::new());
        let saved = validate_identity_profiles(IdentityProfilesState {
            profiles: vec![empty_optional],
            prompt_dismissed: Vec::new(),
        })
        .unwrap();
        assert_eq!(saved.profiles[0].signing_format, None);
        assert_eq!(saved.profiles[0].signing_key, None);
    }

    #[test]
    fn rejects_invalid_and_secret_profiles() {
        let check = |profile: IdentityProfile| {
            validate_identity_profiles(IdentityProfilesState {
                profiles: vec![profile],
                prompt_dismissed: Vec::new(),
            })
            .unwrap_err()
            .code
        };
        let mut bad = profile("x");
        bad.user_email = "not-an-email".into();
        assert_eq!(check(bad), "identity_profile_invalid");
        let mut bad = profile("bad id!");
        bad.id = "bad id!".into();
        assert_eq!(check(bad), "identity_profile_invalid");
        let mut bad = profile("x");
        bad.signing_format = Some("pgp".into());
        assert_eq!(check(bad), "identity_profile_invalid");
        let mut bad = profile("x");
        bad.user_name = "  ".into();
        assert_eq!(check(bad), "identity_profile_invalid");
        let mut bad = profile("x");
        bad.rules = vec![IdentityRule {
            kind: IdentityRuleKind::RemoteHost,
            pattern: "https://github.com/acme".into(),
        }];
        assert_eq!(check(bad), "identity_profile_invalid");
        let mut bad = profile("x");
        bad.rules = (0..=MAX_RULES)
            .map(|i| IdentityRule {
                kind: IdentityRuleKind::PathPrefix,
                pattern: format!("/p{i}"),
            })
            .collect();
        assert_eq!(check(bad), "identity_profile_invalid");

        let mut secret = profile("x");
        secret.signing_key = Some(
            "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----".into(),
        );
        // 含换行先被控制字符校验拦下；单行私钥头同样拒绝
        assert_eq!(check(secret), "identity_profile_invalid");
        let mut secret = profile("x");
        secret.signing_key = Some("-----BEGIN OPENSSH PRIVATE KEY----- abc".into());
        assert_eq!(check(secret), "identity_profile_secret");
        let mut secret = profile("x");
        secret.label = "token=supersecretvalue".into();
        assert_eq!(check(secret), "identity_profile_secret");

        let duplicate = validate_identity_profiles(IdentityProfilesState {
            profiles: vec![profile("same"), profile("same")],
            prompt_dismissed: Vec::new(),
        })
        .unwrap_err();
        assert_eq!(duplicate.code, "identity_profile_invalid");
        let too_many = validate_identity_profiles(IdentityProfilesState {
            profiles: (0..=MAX_PROFILES).map(|i| profile(&format!("p{i}"))).collect(),
            prompt_dismissed: Vec::new(),
        })
        .unwrap_err();
        assert_eq!(too_many.code, "identity_profile_invalid");
    }

    #[test]
    fn profile_values_only_include_set_signing_fields() {
        let mut minimal = profile("m");
        minimal.signing_format = None;
        minimal.signing_key = None;
        minimal.sign_commits = None;
        let keys: Vec<&str> = profile_config_values(&minimal)
            .iter()
            .map(|(key, _)| *key)
            .collect();
        assert_eq!(keys, ["user.name", "user.email"]);
        let full = profile_config_values(&profile("f"));
        assert_eq!(
            full.iter().map(|(key, _)| *key).collect::<Vec<_>>(),
            ["user.name", "user.email", "gpg.format", "user.signingkey", "commit.gpgsign"]
        );
        assert_eq!(full[4].1, "true");
    }

    #[tokio::test]
    async fn applies_profile_to_local_config_and_rejects_invalid_profiles_whole() {
        let fixture = crate::test_support::git_fixture("identity-apply");
        let repo = fixture.repo("app");
        let status = std::process::Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["init", "-b", "main"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .status()
            .unwrap();
        assert!(status.success());
        let backend = fixture.backend();
        let key = repo_key(&repo);
        let opened = open_repository(&backend, &key, 1).await.unwrap();

        let work = validate_identity_profiles(IdentityProfilesState {
            profiles: vec![profile("work")],
            prompt_dismissed: Vec::new(),
        })
        .unwrap()
        .profiles
        .remove(0);
        let applied = identity_profile_apply(&backend, &key, &work, opened.generation, 2)
            .await
            .unwrap();
        assert_eq!(applied.profile_id, "work");
        assert_eq!(
            applied.written,
            ["user.name", "user.email", "gpg.format", "user.signingkey", "commit.gpgsign"]
        );
        assert!(applied.failed.is_empty());
        assert!(applied.generation > opened.generation);
        let find = |key: &str| {
            applied
                .config
                .entries
                .iter()
                .find(|entry| entry.key == key)
                .unwrap()
                .clone()
        };
        let email = find("user.email");
        assert_eq!(email.local_value.as_deref(), Some("ada@corp.example"));
        assert_eq!(email.source, GitConfigSource::Local);
        assert_eq!(find("gpg.format").local_value.as_deref(), Some("ssh"));
        assert_eq!(find("commit.gpgsign").local_value.as_deref(), Some("true"));

        // 签名密钥指向不存在的公钥路径：校验阶段整体拒绝，不写任何项，失败项单独报告
        let mut personal = profile("personal");
        personal.user_email = "me@home.example".into();
        personal.signing_key = Some(
            fixture
                .path()
                .join("missing")
                .join("id.pub")
                .to_string_lossy()
                .into_owned(),
        );
        let partial = identity_profile_apply(&backend, &key, &personal, applied.generation, 3)
            .await
            .unwrap();
        assert_eq!(partial.failed.len(), 1);
        assert_eq!(partial.failed[0].key, "user.signingkey");
        assert_eq!(partial.failed[0].code, "config_path_missing");
        assert!(partial.written.is_empty());
        assert_eq!(partial.generation, applied.generation);
        let email = partial
            .config
            .entries
            .iter()
            .find(|entry| entry.key == "user.email")
            .unwrap();
        assert_eq!(email.local_value.as_deref(), Some("ada@corp.example"));
        let signing = partial
            .config
            .entries
            .iter()
            .find(|entry| entry.key == "user.signingkey")
            .unwrap();
        assert_eq!(signing.local_value.as_deref(), Some("ABCDEF0123456789"));

        // 过期 generation 整体拒绝，不写任何项
        let stale = identity_profile_apply(&backend, &key, &work, opened.generation, 4)
            .await
            .unwrap_err();
        assert_eq!(stale.code, "stale");
    }
}
