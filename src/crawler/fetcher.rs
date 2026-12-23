use crate::crawler::http_client::{HttpClient, FORM_RESUBMISSION_BLOCKED};
use encoding_rs::Encoding;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::time::sleep;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum HttpMethod {
    GET,
    POST,
}

impl Default for HttpMethod {
    fn default() -> Self {
        Self::GET
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequestSpec {
    pub url: String,
    pub method: HttpMethod,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    pub retry: usize,
    pub response_type: Option<String>,
    pub charset: Option<String>,
    // Only the URL analyzer can mark a form as prepared. Never trust serialized input.
    #[serde(skip)]
    pub(crate) gbk_form: bool,
    pub proxy: Option<String>,
    pub server_id: Option<i64>,
    pub web_view: bool,
    pub web_js: Option<String>,
    pub web_view_delay_time: u64,
}

impl Default for RequestSpec {
    fn default() -> Self {
        Self {
            url: String::new(),
            method: HttpMethod::GET,
            headers: Vec::new(),
            body: None,
            retry: 2,
            response_type: None,
            charset: None,
            gbk_form: false,
            proxy: None,
            server_id: None,
            web_view: false,
            web_js: None,
            web_view_delay_time: 0,
        }
    }
}

impl RequestSpec {
    pub(crate) fn webview_compatible(&self) -> bool {
        self.proxy.is_none()
            && self.server_id.is_none()
            && self.response_type.is_none()
            && (self.gbk_form || self.charset.as_deref().is_none_or(|s| s.eq_ignore_ascii_case("utf-8")))
            && !(self.method == HttpMethod::GET && self.body.is_some())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FetchResponse {
    pub url: String,
    pub status: u16,
    pub body: String,
    pub content_type: Option<String>,
    pub headers: Vec<(String, String)>,
    pub is_successful: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct StrResponse {
    pub body: String,
    pub url: String,
    pub code: u16,
    pub headers: Vec<(String, String)>,
    pub is_successful: bool,
}

pub async fn fetch(client: &HttpClient, req: RequestSpec) -> anyhow::Result<FetchResponse> {
    let mut last_err: Option<anyhow::Error> = None;
    let max_retries = if req.gbk_form { 0 } else { req.retry };
    let transport = if req.gbk_form { client.single_submission() } else { client.client() };
    for attempt in 0..=max_retries {
        let req = req.clone();
        let mut builder = match req.method {
            HttpMethod::GET => transport.get(&req.url),
            HttpMethod::POST => transport.post(&req.url),
        };

        let mut has_content_type = false;
        for (k, v) in &req.headers {
            if k.to_lowercase() == "content-type" {
                has_content_type = true;
            }
            builder = builder.header(k, v);
        }

        if let Some(body) = req.body {
            if matches!(req.method, HttpMethod::POST) && !has_content_type {
                builder = builder.header(
                    reqwest::header::CONTENT_TYPE,
                    "application/x-www-form-urlencoded",
                );
            }
            tracing::debug!("fetch sending body: {}", body);
            builder = builder.body(body);
        }

        tracing::debug!(
            "fetch executing {} request to: {}",
            match req.method {
                HttpMethod::GET => "GET",
                HttpMethod::POST => "POST",
            },
            req.url
        );
        match builder.send().await {
            Ok(res) => {
                let status = res.status().as_u16();
                if req.gbk_form && matches!(status, 307 | 308) {
                    anyhow::bail!(FORM_RESUBMISSION_BLOCKED);
                }
                tracing::debug!("fetch response status: {}", status);
                let is_successful = res.status().is_success();
                let url = res.url().to_string();
                let content_type = res
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string());
                let headers = res
                    .headers()
                    .iter()
                    .filter_map(|(name, value)| {
                        value
                            .to_str()
                            .ok()
                            .map(|value| (name.to_string(), value.to_string()))
                    })
                    .collect::<Vec<_>>();
                let bytes = res.bytes().await?;
                let mut body = if req
                    .response_type
                    .as_deref()
                    .map(|value| !value.trim().is_empty())
                    .unwrap_or(false)
                {
                    hex::encode(&bytes)
                } else if req.gbk_form {
                    decode_form_response(&bytes, content_type.as_deref())
                } else {
                    decode_body(&bytes, req.charset.as_deref(), content_type.as_deref())
                };
                if is_xml_response(content_type.as_deref(), &body)
                    && !body.trim_start().starts_with("<?xml")
                {
                    body = format!("<?xml version=\"1.0\"?>{}", body);
                }
                if status >= 500 && attempt < max_retries {
                    last_err = Some(anyhow::anyhow!("server error status {}", status));
                } else {
                    return Ok(FetchResponse {
                        url,
                        status,
                        body,
                        content_type,
                        headers,
                        is_successful,
                    });
                }
            }
            Err(e) => {
                last_err = Some(e.into());
            }
        }

        if attempt < max_retries {
            let backoff = 200u64 * (attempt as u64 + 1);
            sleep(Duration::from_millis(backoff)).await;
        }
    }
    Err(last_err.unwrap_or_else(|| anyhow::anyhow!("fetch failed")))
}

fn decode_form_response(bytes: &[u8], content_type: Option<&str>) -> String {
    fn encoding(label: String) -> Option<&'static Encoding> {
        Encoding::for_label_no_replacement(label.trim().as_bytes())
    }
    let response = charset_from_content_type(content_type)
        .and_then(encoding)
        .or_else(|| {
            let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]);
            let document = scraper::Html::parse_document(&head);
            let selector = scraper::Selector::parse("meta").ok()?;
            let mut tags = document.select(&selector);
            tags.find_map(|tag| {
                let meta = tag.value();
                let label = meta.attr("charset").map(str::to_owned).or_else(|| {
                    meta.attr("http-equiv")?
                        .eq_ignore_ascii_case("content-type")
                        .then(|| charset_from_content_type(meta.attr("content")))?
                });
                label.and_then(encoding)
            })
        })
        .unwrap_or(encoding_rs::GBK);
    response.decode(bytes).0.into_owned()
}

fn decode_body(bytes: &[u8], charset: Option<&str>, content_type: Option<&str>) -> String {
    let label = charset
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| charset_from_content_type(content_type))
        .or_else(|| charset_from_html_meta(bytes));

    if let Some(label) = label {
        if let Some(encoding) = Encoding::for_label(label.trim().as_bytes()) {
            let (text, _, _) = encoding.decode(bytes);
            return text.into_owned();
        }
    }

    String::from_utf8_lossy(bytes).into_owned()
}

fn charset_from_content_type(content_type: Option<&str>) -> Option<String> {
    content_type.and_then(|content_type| {
        content_type.split(';').find_map(|part| {
            let (key, value) = part.split_once('=')?;
            if key.trim().eq_ignore_ascii_case("charset") {
                let value = value.trim().trim_matches('"').trim_matches('\'');
                (!value.is_empty()).then(|| value.to_string())
            } else {
                None
            }
        })
    })
}

fn charset_from_html_meta(bytes: &[u8]) -> Option<String> {
    let sniff_len = bytes.len().min(4096);
    let head = String::from_utf8_lossy(&bytes[..sniff_len]);
    let lower = head.to_ascii_lowercase();
    let index = lower.find("charset")?;
    let after = &head[index + "charset".len()..];
    let after = after.trim_start();
    let after = after.strip_prefix('=').unwrap_or(after).trim_start();
    let after = after
        .strip_prefix('"')
        .or_else(|| after.strip_prefix('\''))
        .unwrap_or(after);
    let label = after
        .chars()
        .take_while(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
        .collect::<String>();
    (!label.is_empty()).then_some(label)
}

impl From<FetchResponse> for StrResponse {
    fn from(value: FetchResponse) -> Self {
        Self {
            body: value.body,
            url: value.url,
            code: value.status,
            headers: value.headers,
            is_successful: value.is_successful,
        }
    }
}

impl From<StrResponse> for FetchResponse {
    fn from(value: StrResponse) -> Self {
        Self {
            url: value.url,
            status: value.code,
            body: value.body,
            content_type: None,
            headers: value.headers,
            is_successful: value.is_successful,
        }
    }
}

fn is_xml_response(content_type: Option<&str>, body: &str) -> bool {
    content_type
        .map(|value| value.to_ascii_lowercase().contains("xml"))
        .unwrap_or(false)
        || body.trim_start().starts_with("<rss")
        || body.trim_start().starts_with("<feed")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn prepared_form_stops_before_replay_and_allows_redirects_after_get() {
        use axum::{http::Method, response::Redirect, routing::any, Router};
        use std::sync::{Arc, Mutex};

        let hits = Arc::new(Mutex::new(Vec::new()));
        let requests = hits.clone();
        let app = Router::new()
            .route("/submit", any(|| async { Redirect::temporary("/result") }))
            .route("/other", any(|| async { Redirect::to("/submit") }))
            .route("/result", any(move |method: Method, body: String| async move {
                requests.lock().unwrap().push((method, body));
                "ok"
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = HttpClient::new(5, None).unwrap();
        let mut spec = RequestSpec {
            url: format!("http://{address}/submit"),
            method: HttpMethod::POST,
            body: Some("q=%C8%FD".into()),
            gbk_form: true,
            ..Default::default()
        };
        let error = fetch(&client, spec.clone()).await.unwrap_err();
        assert_eq!(error.to_string(), FORM_RESUBMISSION_BLOCKED);
        assert!(hits.lock().unwrap().is_empty());
        spec.url = format!("http://{address}/other");
        assert_eq!(fetch(&client, spec).await.unwrap().body, "ok");
        assert_eq!(*hits.lock().unwrap(), vec![(Method::GET, String::new())]);
        server.abort();
    }

    #[test]
    fn form_response_uses_valid_header_then_meta_then_gbk() {
        let utf = "<meta charset='gbk'>三";
        assert_eq!(decode_form_response(utf.as_bytes(), Some("text/html; charset=UTF-8")), utf);
        let meta = "<meta http-equiv='Content-Type' content='text/html; charset=utf-8'>三";
        assert_eq!(decode_form_response(meta.as_bytes(), Some("text/html; charset=unknown")), meta);
        assert_eq!(decode_form_response(b"\xc8\xfd", None), "三");
    }

    #[test]
    fn decode_body_uses_response_charset() {
        let bytes = b"\xd0\xa1\xcb\xb5\xca\xd5\xb2\xd8\xc5\xc5\xd0\xd0\xb0\xf1";

        let text = decode_body(bytes, None, Some("text/html; charset=gb2312"));

        assert_eq!(text, "小说收藏排行榜");
    }

    #[test]
    fn decode_body_detects_html_meta_charset() {
        let bytes = b"<meta http-equiv=\"content-type\" content=\"text/html;charset=gb2312\"><title>\xb7\xc9\xc2\xac\xd0\xa1\xcb\xb5</title>";

        let text = decode_body(bytes, None, None);

        assert!(text.contains("飞卢小说"));
    }
}
