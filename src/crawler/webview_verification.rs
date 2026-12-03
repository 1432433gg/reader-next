use super::{
    fetcher::{FetchResponse, RequestSpec},
    remote_webview::{RemoteWebView, RenderOutcome, SourceScope},
};
use crate::model::book_source::BookSource;
use anyhow::{anyhow, bail, ensure};
use axum::response::sse::Event;
use reqwest::{header::HeaderValue, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

const LIFETIME: Duration = Duration::from_secs(180);

#[derive(Clone)]
struct ActiveSession {
    user: String,
    operation: Uuid,
    remote: Uuid,
    cancelled: watch::Sender<bool>,
}

#[derive(Clone, Default)]
pub(super) struct VerificationRegistry {
    pub token: Option<HeaderValue>,
    sessions: Arc<Mutex<HashMap<Uuid, ActiveSession>>>,
    running: Arc<Mutex<HashSet<String>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionAction {
    id: String,
    operation: String,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Action {
    Frame,
    Input { input: Value },
    Cancel,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SessionReply {
    Frame { origin: String, jpeg: String },
    Busy,
    Accepted,
    Closed,
}

#[derive(Deserialize)]
struct Frame {
    origin: String,
    jpeg: String,
}

struct PendingGuard {
    id: Uuid,
    remote: Uuid,
    renderer: RemoteWebView,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.renderer.verification.sessions.lock().unwrap().remove(&self.id);
        let remote = self.remote;
        let renderer = self.renderer.clone();
        tokio::spawn(async move {
            let _ = renderer.verification_request(remote, "close", None).await;
        });
    }
}

pub(crate) struct WorkspaceRun {
    running: Arc<Mutex<HashSet<String>>>,
    user: String,
}

impl Drop for WorkspaceRun {
    fn drop(&mut self) {
        self.running.lock().unwrap().remove(&self.user);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceOutcome {
    Passed,
    Unnecessary,
}

struct PendingRender {
    guard: PendingGuard,
    origin: String,
    operation: Uuid,
    events: mpsc::Sender<Event>,
    cancelled: watch::Receiver<bool>,
}

impl RemoteWebView {
    pub(crate) fn reserve_workspace(&self, user: &str) -> anyhow::Result<WorkspaceRun> {
        ensure!(self.verification.token.is_some(), "WebView 服务未启用工作区验证");
        let running = self.verification.running.clone();
        ensure!(running.lock().unwrap().insert(user.to_owned()), "已有书源验证正在进行");
        Ok(WorkspaceRun { running, user: user.to_owned() })
    }

    pub(crate) async fn verify_workspace(
        &self,
        request: &RequestSpec,
        user: &str,
        source: &BookSource,
        events: mpsc::Sender<Event>,
        validate: impl FnOnce(&FetchResponse) -> anyhow::Result<()>,
    ) -> anyhow::Result<WorkspaceOutcome> {
        ensure!(!events.is_closed(), "已取消书源验证");
        let scope = self.saved_scope(user, source).await?.ok_or_else(|| anyhow!("书源已修改，请保存后重新验证"))?;
        match self.begin_workspace(request, &scope).await? {
            RenderOutcome::Ready(document) => {
                validate(&document)?;
                Ok(WorkspaceOutcome::Unnecessary)
            }
            RenderOutcome::Verification(session) => {
                let id = Uuid::new_v4();
                let operation = Uuid::new_v4();
                let remote = Uuid::parse_str(&session.session_id)
                    .map_err(|_| anyhow!("WebView returned an invalid verification handle"))?;
                let (cancel, cancelled) = watch::channel(false);
                self.verification.sessions.lock().unwrap().insert(id, ActiveSession {
                    user: user.to_owned(),
                    operation,
                    remote,
                    cancelled: cancel,
                });
                let guard = PendingGuard { id, remote, renderer: self.clone() };
                PendingRender { guard, origin: session.origin, operation, events, cancelled }
                    .complete(user, source, scope, validate).await
            }
        }
    }

    pub async fn verification_action(&self, user: &str, request: SessionAction) -> anyhow::Result<SessionReply> {
        let find = || {
            let id = Uuid::parse_str(&request.id).ok()?;
            let operation = Uuid::parse_str(&request.operation).ok()?;
            let sessions = self.verification.sessions.lock().unwrap();
            sessions.get(&id).filter(|s| s.user == user && s.operation == operation).cloned()
        };
        let Some(session) = find() else { return Ok(SessionReply::Closed) };
        let (operation, input) = match request.action {
            Action::Cancel => {
                session.cancelled.send_replace(true);
                return Ok(SessionReply::Closed);
            }
            Action::Frame => ("frame", None),
            Action::Input { ref input } => ("input", Some(input)),
        };
        let response = self.verification_request(session.remote, operation, input).await?;
        if find().is_none() || *session.cancelled.borrow() {
            return Ok(SessionReply::Closed);
        }
        match response.status() {
            StatusCode::CONFLICT => Ok(SessionReply::Busy),
            StatusCode::GONE => Ok(SessionReply::Closed),
            StatusCode::OK if operation == "frame" => {
                let body: Frame = response.json().await?;
                ensure!(body.jpeg.len() <= 2 * 1024 * 1024, "verification frame too large");
                Ok(SessionReply::Frame { origin: body.origin, jpeg: body.jpeg })
            }
            StatusCode::OK => Ok(SessionReply::Accepted),
            _ => bail!("书源验证暂时不可用"),
        }
    }
}

impl PendingRender {
    async fn complete(
        mut self,
        user: &str,
        source: &BookSource,
        scope: SourceScope,
        validate: impl FnOnce(&FetchResponse) -> anyhow::Result<()>,
    ) -> anyhow::Result<WorkspaceOutcome> {
        let id = self.guard.id;
        let events = &self.events;
        let request = Event::default().event("verification").data(json!({
            "id": id.to_string(), "operation": self.operation.to_string(),
            "origin": self.origin, "source": source.book_source_name,
        }).to_string());
        events.send(request).await.map_err(|_| anyhow!("已取消书源验证"))?;
        let wait = async {
            loop {
                tokio::time::sleep(Duration::from_millis(500)).await;
                let response = self.guard.renderer.verification_request(self.guard.remote, "result", None).await?;
                match response.status() {
                    StatusCode::ACCEPTED | StatusCode::CONFLICT => continue,
                    StatusCode::GONE => bail!("书源验证已过期"),
                    _ => return RemoteWebView::read_document(response, None).await,
                }
            }
        };
        let document = tokio::select! {
            biased;
            _ = events.closed() => Err(anyhow!("已取消书源验证")),
            _ = self.cancelled.changed() => Err(anyhow!("已取消书源验证")),
            settled = tokio::time::timeout(LIFETIME, wait) => {
                settled.unwrap_or_else(|_| Err(anyhow!("书源验证已过期")))
            }
        }?;
        validate(&document)?;
        ensure!(self.guard.renderer.saved_scope(user, source).await? == Some(scope), "书源已修改，请重新验证");
        ensure!(!events.is_closed() && !*self.cancelled.borrow(), "已取消书源验证");
        let response = self.guard.renderer.verification_request(self.guard.remote, "accept", None).await?;
        ensure!(response.status().is_success(), "无法保留已验证的站点会话");
        Ok(WorkspaceOutcome::Passed)
    }
}
