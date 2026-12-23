use crate::crawler::{
    fetcher::{FetchResponse, HttpMethod, RequestSpec},
    http_client::FORM_RESUBMISSION_BLOCKED,
    url_analyzer::webview_link,
};
use crate::error::error::AppError;
use crate::model::book_source::{book_source_from_value, BookSource};
use crate::storage::db::repo::BookSourceRepo;
use crate::util::{
    hash::md5_hex,
    text::{normalize_source_url, repair_encoded_url},
    time::now_ts,
};
use anyhow::{anyhow, ensure};
use reqwest::{header, Client, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use std::{collections::BTreeMap, time::Duration};
use url::Url;

pub(crate) const VERIFICATION_REQUIRED: &str = "站点要求验证，请使用 Full 版在前台继续";
pub(crate) const WEBVIEW_EMPTY_DOCUMENT: &str = "WebView 收到空白页面，请稍后重试或在浏览器中检查书源页面";
pub(crate) const WEBVIEW_DOCUMENT_FAILED: &str = "WebView 无法读取页面，请重试或检查 WebView 服务日志";
pub(crate) const WEBVIEW_RENDER_TIMEOUT: &str = "WebView 等待页面加载超时，请稍后重试";

#[derive(Clone)]
pub struct RemoteWebView {
    endpoint: Url,
    instance: uuid::Uuid,
    client: Client,
    pool: SqlitePool,
    pub(super) verification: super::webview_verification::VerificationRegistry,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemoteSession {
    pub session_id: String,
    pub origin: String,
}

pub(super) enum RenderOutcome {
    Ready(FetchResponse),
    Verification(RemoteSession),
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct SourceScope {
    user: String,
    source: String,
    revision: String,
}

impl SourceScope {
    fn new(user: &str, source: &BookSource, generation: &str) -> anyhow::Result<Self> {
        let digest = |input: &[u8]| hex::encode(Sha256::digest(input));
        Ok(Self {
            user: digest(user.as_bytes()),
            source: digest(normalize_source_url(&source.book_source_url).as_bytes()),
            revision: digest(&serde_json::to_vec(&serde_json::json!([generation, source]))?),
        })
    }

    fn attach(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        req.header("x-webview-user", self.user.as_str())
            .header("x-webview-source", self.source.as_str())
            .header("x-webview-revision", self.revision.as_str())
    }
}

#[derive(Clone, Copy)]
pub enum LinkRole {
    Book,
    Catalog,
    Chapter,
}

impl LinkRole {
    pub(crate) fn plain_chapter_id(user: &str, source: &str, url: &str) -> String {
        let scope = Self::Chapter.key(source, url);
        md5_hex(&format!("follow\0{user}\0{scope}\0"))
    }

    fn key(self, source: &str, url: &str) -> String {
        let scope = match self {
            Self::Book => "book",
            Self::Catalog => "catalog",
            Self::Chapter => "chapter",
        };
        let key = format!(
            "{}\0{}",
            normalize_source_url(source),
            repair_encoded_url(url)
        );
        format!("webview-request-{scope}-{}", md5_hex(&key))
    }
}

#[derive(Serialize)]
struct RenderRequest<'a> {
    url: &'a str,
    http_method: &'a HttpMethod,
    headers: BTreeMap<String, &'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    single_submission: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    js_source: Option<&'a str>,
    wait_ms: u64,
    purpose: &'static str,
}

impl RemoteWebView {
    pub(super) async fn saved_scope(&self, user: &str, source: &BookSource) -> anyhow::Result<Option<SourceScope>> {
        let stored = BookSourceRepo::new(self.pool.clone()).verification_source(user, &source.book_source_url).await?;
        let Some((json, generation)) = stored else { return Ok(None) };
        let saved = book_source_from_value(serde_json::from_str(&json)?)?;
        if serde_json::to_value(&saved)? != serde_json::to_value(source)? { return Ok(None); }
        Ok(Some(SourceScope::new(user, &saved, &format!("{}:{generation}", self.instance))?))
    }

    pub fn new(base_url: &str, timeout: Duration, pool: SqlitePool) -> anyhow::Result<Self> {
        let mut endpoint = http_url(base_url)
            .ok_or_else(|| anyhow!("REMOTE_WEBVIEW_URL must be an HTTP(S) service URL"))?;
        ensure!(
            endpoint.query().is_none() && endpoint.fragment().is_none(),
            "REMOTE_WEBVIEW_URL must not contain a query or fragment"
        );
        let path = endpoint.path().trim_end_matches('/').to_owned();
        if path.ends_with("/render.html") {
            endpoint.set_path(&path);
        } else {
            endpoint.set_path(&format!("{path}/render.html"));
        }
        let client = Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            // Retire idle connections before the Node server's five-second
            // keep-alive limit. Keep short-lived reuse during active polling.
            .pool_idle_timeout(Duration::from_secs(2))
            .retry(reqwest::retry::never())
            .no_proxy()
            .build()?;
        Ok(Self {
            endpoint,
            instance: uuid::Uuid::new_v4(),
            client,
            pool,
            verification: Default::default(),
        })
    }

    pub async fn capabilities(&self) -> anyhow::Result<(&'static str, Duration)> {
        self.render_capabilities(false).await
    }

    async fn render_capabilities(&self, single_submission: bool) -> anyhow::Result<(&'static str, Duration)> {
        let reply = self.private_request("/capabilities")?.timeout(Duration::from_secs(5))
            .send().await.map_err(|_| anyhow!("WebView 服务无法连接"))?;
        ensure!(reply.status() == StatusCode::OK, "WebView 服务密钥不一致或版本不兼容");
        let data = reply.json::<serde_json::Value>().await.map_err(|_| anyhow!("WebView 能力响应无效"))?;
        let timeout = data["timeout_ms"].as_u64().filter(|n| (1..=120_000).contains(n))
            .ok_or_else(|| anyhow!("WebView 超时配置无效"))?;
        ensure!(data["version"] == 2, "WebView 版本不兼容");
        ensure!(
            !single_submission || data["single_submission"] == true,
            "WebView 暂不支持防止表单重复提交，请更新 WebView 后再搜索"
        );
        let edition = match data["edition"].as_str() {
            Some("lite") => "lite",
            Some("full") => "full",
            _ => anyhow::bail!("WebView 版本无法识别"),
        };
        Ok((edition, Duration::from_millis(timeout + 5000)))
    }

    pub(crate) async fn can_prompt(&self, user: &str, source: &BookSource) -> anyhow::Result<bool> {
        Ok(self.saved_scope(user, source).await?.is_some() && self.capabilities().await?.0 == "full")
    }

    pub async fn fetch_for_source(&self, req: &RequestSpec, user: &str, source: &BookSource, purpose: &'static str) -> anyhow::Result<FetchResponse> {
        let request = match self.saved_scope(user, source).await? {
            Some(scope) => scope.attach(self.private_request("/verification/render")?),
            None => self.private_request("/render.html")?,
        };
        let (_, budget) = self.render_capabilities(req.gbk_form).await?;
        let response = self.send_render(req, request.timeout(budget), purpose).await?;
        Self::read_document(response, Some(&req.url)).await
    }

    pub async fn verified_source_active(&self, user: &str, source: &BookSource) -> anyhow::Result<bool> {
        if self.verification.token.is_none() { return Ok(false); }
        let Some(scope) = self.saved_scope(user, source).await? else { return Ok(false) };
        let response = scope.attach(self.private_request("/verification/status")?)
            .send().await.map_err(|e| anyhow!("WebView 服务请求失败：{}", if e.is_timeout() { "等待超时" } else { "请检查服务连接" }))?;
        if response.status() == StatusCode::NOT_FOUND { return Ok(false); }
        ensure!(response.status().is_success(), "书源验证暂时不可用");
        Ok(response.json::<serde_json::Value>().await?["active"].as_bool() == Some(true))
    }

    pub fn with_verification_token(mut self, token: &str) -> anyhow::Result<Self> {
        ensure!(token.len() >= 32, "WEBVIEW_INTERACTIVE_TOKEN must contain at least 32 bytes");
        let mut secret = header::HeaderValue::from_str(token)?;
        secret.set_sensitive(true);
        self.verification.token = Some(secret);
        Ok(self)
    }

    async fn send_render(&self, req: &RequestSpec, request: reqwest::RequestBuilder, purpose: &'static str) -> anyhow::Result<reqwest::Response> {
        let mut headers = req
            .headers
            .iter()
            .map(|(name, value)| (name.to_ascii_lowercase(), value.as_str()))
            .collect::<BTreeMap<_, _>>();
        let body = if req.method == HttpMethod::POST {
            req.body.as_deref()
        } else {
            None
        };
        if body.is_some() {
            headers
                .entry("content-type".to_string())
                .or_insert("application/x-www-form-urlencoded");
        }
        let payload = RenderRequest {
            url: &req.url,
            http_method: &req.method,
            headers,
            body,
            single_submission: req.gbk_form.then_some(true),
            js_source: req.web_js.as_deref(),
            wait_ms: req.web_view_delay_time,
            purpose,
        };
        request.json(&payload).send().await
            .map_err(|e| anyhow!("WebView 服务请求失败：{}", if e.is_timeout() { "等待超时" } else { "请检查服务连接" }))
    }

    pub(super) async fn begin_workspace(&self, req: &RequestSpec, scope: &SourceScope, purpose: &'static str) -> anyhow::Result<RenderOutcome> {
        let request = scope.attach(self.private_request("/verification/start")?);
        let (edition, budget) = self.render_capabilities(req.gbk_form).await?;
        ensure!(edition == "full", "WebView Lite 不支持手动验证");
        let response = self.send_render(req, request.timeout(budget), purpose).await?;
        match response.status() {
            StatusCode::NOT_FOUND => anyhow::bail!("当前 WebView 服务不支持工作区验证，或验证密钥未配置一致"),
            StatusCode::BAD_REQUEST => anyhow::bail!("浏览器无法按书源配置执行该请求"),
            StatusCode::CONFLICT => anyhow::bail!("已有书源验证正在进行"),
            StatusCode::SERVICE_UNAVAILABLE => anyhow::bail!("WebView 服务暂时繁忙或不可用"),
            _ => {}
        }
        if response.status() == StatusCode::ACCEPTED {
            let pending = response.json::<RemoteSession>().await?;
            ensure!(
                http_url(&pending.origin).is_some_and(|url| url.origin().ascii_serialization() == pending.origin),
                "WebView service returned an invalid verification origin"
            );
            return Ok(RenderOutcome::Verification(pending));
        }
        Ok(RenderOutcome::Ready(Self::read_document(response, Some(&req.url)).await?))
    }

    pub(super) async fn read_document(response: reqwest::Response, fallback: Option<&str>) -> anyhow::Result<FetchResponse> {
        let service_status = response.status();
        if !service_status.is_success() {
            if matches!(service_status, StatusCode::BAD_GATEWAY | StatusCode::GATEWAY_TIMEOUT) {
                let mut reply = response;
                let mut body = Vec::new();
                while let Ok(Some(chunk)) = reply.chunk().await {
                    if chunk.len() > 1024 - body.len() {
                        body.clear();
                        break;
                    }
                    body.extend_from_slice(&chunk);
                }
                if let Ok(error) = serde_json::from_slice::<serde_json::Value>(&body) {
                    match (service_status, error["error"].as_str()) {
                        (StatusCode::BAD_GATEWAY, Some("form_resubmission_blocked")) =>
                            anyhow::bail!(FORM_RESUBMISSION_BLOCKED),
                        (StatusCode::BAD_GATEWAY, Some("empty_document")) =>
                            anyhow::bail!(WEBVIEW_EMPTY_DOCUMENT),
                        (StatusCode::BAD_GATEWAY, Some("document_failed")) =>
                            anyhow::bail!(WEBVIEW_DOCUMENT_FAILED),
                        (StatusCode::GATEWAY_TIMEOUT, Some("render_timeout")) =>
                            anyhow::bail!(WEBVIEW_RENDER_TIMEOUT),
                        _ => {}
                    }
                }
            }
            anyhow::bail!("WebView service returned HTTP {}", service_status.as_u16());
        }
        let headers = response.headers();
        ensure!(
            !headers.get("x-webview-result").is_some_and(|v| v == "verification_required"),
            VERIFICATION_REQUIRED
        );
        let final_url = match headers.get("x-webview-final-url") {
            Some(value) => {
                let decoded = urlencoding::decode(value.to_str()?)?;
                http_url(&decoded)
                    .ok_or_else(|| anyhow!("WebView service returned an invalid final URL"))?
                    .to_string()
            }
            None => fallback.ok_or_else(|| anyhow!("WebView service omitted the final URL"))?.to_string(),
        };
        let status = match headers.get("x-webview-status") {
            Some(value) => StatusCode::from_u16(value.to_str()?.parse()?)?,
            None => response.status(),
        };
        let content_type = headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let body = response
            .text()
            .await
            .map_err(|e| anyhow!("WebView 服务响应读取失败：{}", if e.is_timeout() { "等待超时" } else { "连接中断" }))?;
        ensure!(
            !body.trim().is_empty(),
            "WebView service returned an empty document"
        );
        Ok(FetchResponse {
            url: final_url,
            status: status.as_u16(),
            is_successful: status.is_success(),
            body,
            content_type,
            headers: Vec::new(),
        })
    }

    pub(super) async fn verification_request(
        &self,
        id: uuid::Uuid,
        operation: &'static str,
        input: Option<&serde_json::Value>,
    ) -> anyhow::Result<reqwest::Response> {
        let mut request = self.private_request(&format!("/verification/{id}/{operation}"))?
            .timeout(Duration::from_secs(5));
        if let Some(input) = input {
            request = request.json(input);
        }
        request.send().await.map_err(|error| anyhow!("WebView verification request failed: {}", error.without_url()))
    }

    fn private_request(&self, path: &str) -> anyhow::Result<reqwest::RequestBuilder> {
        let token = self.verification.token.as_ref().ok_or_else(|| anyhow!("WebView 服务密钥未配置"))?;
        let mut endpoint = self.endpoint.clone();
        let prefix = endpoint.path().trim_end_matches("/render.html");
        endpoint.set_path(&format!("{prefix}{path}"));
        Ok(self.client.post(endpoint).header("x-webview-interactive-token", token.clone()))
    }

    pub async fn remember_request(
        &self,
        user: &str,
        source: &str,
        role: LinkRole,
        link: &str,
    ) -> Result<Option<String>, AppError> {
        let mut ids = self.remember_requests(user, source, role, &[link]).await?;
        Ok(ids.pop().flatten())
    }

    pub async fn remember_requests(
        &self,
        user: &str,
        source: &str,
        role: LinkRole,
        links: &[&str],
    ) -> Result<Vec<Option<String>>, AppError> {
        let repo = BookSourceRepo::new(self.pool.clone());
        let force = repo.webview_preference(user, source, None).await?;
        // Saved plain chapter URLs need an opaque identity too. Otherwise two
        // accounts on the same device share the browser's legacy "http" key.
        let scoped_chapter = matches!(role, LinkRole::Chapter) && repo.get(user, source).await?.is_some();
        let mut ids = Vec::new();
        let mut transaction = None;
        for link in links {
            let Some((url, options)) = webview_link(link).or_else(|| (force || scoped_chapter).then_some((*link, ""))) else {
                ids.push(None);
                continue;
            };
            let scope = role.key(source, url);
            let id = if force {
                md5_hex(&format!("force\0{user}\0{scope}\0{options}"))
            } else if scoped_chapter && options.is_empty() {
                LinkRole::plain_chapter_id(user, source, url)
            } else if user == "default" && !options.is_empty() {
                // Continue reading the existing single-user rendered caches.
                md5_hex(&format!("{scope}\0{options}"))
            } else {
                md5_hex(&format!("follow\0{user}\0{scope}\0{options}"))
            };
            let name = format!("{scope}-{id}");
            let json =
                serde_json::to_string(options).map_err(|err| AppError::Internal(err.into()))?;
            if transaction.is_none() {
                transaction = Some(self.pool.begin().await?);
            }
            sqlx::query(
                "INSERT INTO json_documents (namespace, name, json, updated_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(namespace, name) DO NOTHING",
            )
            .bind(user)
            .bind(name)
            .bind(json)
            .bind(now_ts() * 1000)
            .execute(&mut **transaction.as_mut().expect("transaction opened for marked link"))
            .await?;
            ids.push(Some(id));
        }
        if let Some(transaction) = transaction {
            transaction.commit().await?;
        }
        Ok(ids)
    }

    pub async fn remember_book_catalog(
        &self,
        user: &str,
        source: &str,
        book_url: &str,
        book_id: &str,
        toc_url: &str,
        toc_id: Option<&str>,
    ) -> Result<(), AppError> {
        let name = book_catalog_key(source, book_url, book_id);
        let json =
            serde_json::to_string(&(toc_url, toc_id)).map_err(|e| AppError::Internal(e.into()))?;
        sqlx::query(
            "INSERT INTO json_documents (namespace, name, json, updated_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(namespace, name) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at
             WHERE json_documents.json <> excluded.json",
        ).bind(user).bind(name).bind(json).bind(now_ts() * 1000)
        .execute(&self.pool).await?;
        Ok(())
    }

    pub async fn book_catalog(
        &self,
        user: &str,
        source: &str,
        book_url: &str,
        book_id: &str,
    ) -> Result<Option<(String, Option<String>)>, AppError> {
        let json: Option<String> =
            sqlx::query_scalar("SELECT json FROM json_documents WHERE namespace=?1 AND name=?2")
                .bind(user)
                .bind(book_catalog_key(source, book_url, book_id))
                .fetch_optional(&self.pool)
                .await?;
        json.map(|value| serde_json::from_str(&value).map_err(|err| AppError::Internal(err.into())))
            .transpose()
    }

    pub async fn request_by_id(
        &self,
        user: &str,
        source: &str,
        role: LinkRole,
        url: &str,
        id: &str,
    ) -> Result<String, AppError> {
        let name = format!("{}-{id}", role.key(source, url));
        let json: Option<String> =
            sqlx::query_scalar("SELECT json FROM json_documents WHERE namespace=?1 AND name=?2")
                .bind(user)
                .bind(name)
                .fetch_optional(&self.pool)
                .await?;
        let json = json.ok_or_else(|| {
            AppError::BadRequest("书源请求选项不存在，请重新搜索或刷新详情".to_owned())
        })?;
        let options: String =
            serde_json::from_str(&json).map_err(|err| AppError::Internal(err.into()))?;
        Ok(if options.is_empty() { url.to_owned() } else { format!("{url},{options}") })
    }
}

fn book_catalog_key(source: &str, book_url: &str, book_id: &str) -> String {
    format!(
        "{}-{book_id}-resolved-catalog",
        LinkRole::Book.key(source, book_url)
    )
}

fn http_url(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn renderer_document_errors_get_bounded_actionable_messages() {
        use axum::{body::Body, extract::Path, http::Response, routing::get, Router};

        let app = Router::new().route(
            "/:case",
            get(|Path(case): Path<String>| async move {
                let (status, payload) = match case.as_str() {
                    "replay" => (502, r#"{"error":"form_resubmission_blocked"}"#.to_string()),
                    "blank" => (502, r#"{"error":"empty_document"}"#.to_string()),
                    "document" => (502, r#"{"error":"document_failed"}"#.to_string()),
                    "timeout" => (504, r#"{"error":"render_timeout"}"#.to_string()),
                    "oversized" => (502, format!(r#"{{"error":"empty_document","other":"{}"}}"#, "x".repeat(1024))),
                    _ => (502, "legacy response with private text".to_string()),
                };
                Response::builder().status(status).body(Body::from(payload)).unwrap()
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = Client::new();
        for (case, expected) in [
            ("replay", FORM_RESUBMISSION_BLOCKED),
            ("blank", "收到空白页面"),
            ("document", "无法读取页面"),
            ("timeout", "等待页面加载超时"),
            ("oversized", "WebView service returned HTTP 502"),
            ("legacy", "WebView service returned HTTP 502"),
        ] {
            let response = client.get(format!("http://{address}/{case}")).send().await.unwrap();
            let message = RemoteWebView::read_document(response, None).await.unwrap_err().to_string();
            assert!(message.contains(expected), "{case}");
            assert!(!message.contains("private text"), "{case}");
        }
        server.abort();
    }

    #[tokio::test]
    async fn saved_source_modes_and_users_have_distinct_identities() {
        let pool = crate::storage::db::init_pool("sqlite::memory:").await.unwrap();
        let client = RemoteWebView::new("http://webview:8050", Duration::from_secs(15), pool.clone()).unwrap();
        let repo = BookSourceRepo::new(pool);
        let url = "https://fixture.invalid/chapter";
        let mut ids = std::collections::HashSet::new();
        for user in ["alice", "bob"] {
            for site in ["https://a.invalid", "https://b.invalid"] {
                let source = BookSource { book_source_url: site.into(), ..Default::default() };
                let raw = serde_json::to_string(&source).unwrap();
                repo.upsert(user, &source, &raw).await.unwrap();
                for force in [false, true] {
                    assert_eq!(repo.webview_preference(user, site, Some(force)).await.unwrap(), force);
                    let id = client.remember_request(user, site, LinkRole::Chapter, url).await.unwrap().unwrap();
                    assert_eq!(client.request_by_id(user, site, LinkRole::Chapter, url, &id).await.unwrap(), url);
                    assert!(ids.insert(id));
                }
                assert_eq!(repo.get(user, site).await.unwrap().as_ref(), Some(&raw));
                repo.delete(user, site).await.unwrap();
                assert!(!repo.webview_preference(user, site, None).await.unwrap());
            }
        }
    }

    #[tokio::test]
    async fn a_chapter_request_survives_a_plain_catalog_and_is_bound_to_its_scope() {
        let pool = crate::storage::db::init_pool("sqlite::memory:")
            .await
            .unwrap();
        let webview =
            RemoteWebView::new("http://webview:8050", Duration::from_secs(15), pool).unwrap();
        let source = "https://source.example";
        let url = "https://site.example/chapter";
        let marked = format!(r#"{url},{{"webView":true}}"#);
        let ids = webview
            .remember_requests("alice", source, LinkRole::Chapter, &[marked.as_str(), url])
            .await
            .unwrap();
        assert!(ids[1].is_none());
        let id = ids[0].as_deref().unwrap();
        assert_eq!(
            webview
                .request_by_id("alice", source, LinkRole::Chapter, url, id)
                .await
                .unwrap(),
            marked
        );
        for (user, source, role, url) in [
            ("bob", source, LinkRole::Chapter, url),
            ("alice", "https://other.example", LinkRole::Chapter, url),
            ("alice", source, LinkRole::Catalog, url),
            (
                "alice",
                source,
                LinkRole::Chapter,
                "https://site.example/different",
            ),
        ] {
            assert!(webview
                .request_by_id(user, source, role, url, id)
                .await
                .is_err());
        }
    }
}
