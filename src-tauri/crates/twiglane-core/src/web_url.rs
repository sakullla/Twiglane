use url::Url;

use crate::error::AppError;

pub fn validate_web_url(value: &str) -> Result<Url, AppError> {
    if value.len() > 8192 || value.chars().any(char::is_control) {
        return Err(AppError::new("document_url", "网页地址无效。"));
    }
    let url =
        Url::parse(value).map_err(|_| AppError::new("document_url", "网页地址无效。"))?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(AppError::new(
            "document_url",
            "只允许不含凭据的 HTTP(S) 网页地址。",
        ));
    }
    Ok(url)
}
