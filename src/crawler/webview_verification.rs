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
    resume: mpsc::Sender<()>,
    foreground: Option<Uuid>,
    origin: String,
    stage: &'static str,
    attempt: u32,
    source: Arc<BookSource>,
    scope: SourceScope,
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
    Continue,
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

struct PendingRender {
    guard: PendingGuard,
    origin: String,
    operation: Uuid,
    events: Option<mpsc::Sender<Event>>,
    cancelled: watch::Receiver<bool>,
    resume: mpsc::Receiver<()>,
}

impl RemoteWebView {
    pub(crate) fn reserve_workspace(&self, user: &str) -> anyhow::Result<WorkspaceRun> {
        ensure!(self.verification.token.is_some(), "WebView 服务未启用工作区验证");
        let running = self.verification.running.clone();
        ensure!(running.lock().unwrap().insert(user.to_owned()), "已有书源验证正在进行");
        Ok(WorkspaceRun { running, user: user.to_owned() })
    }

    pub(crate) fn pending(&self, user: &str, foreground: Uuid) -> Option<Value> {
        self.verification.sessions.lock().unwrap().iter().find_map(|(id,s)| {
            (s.user == user && s.foreground == Some(foreground) && !*s.cancelled.borrow()).then(|| json!({
                "id": id.to_string(), "operation": s.operation.to_string(), "origin": s.origin,
                "source": s.source.book_source_name, "stage": s.stage, "attempt": s.attempt
            }))
        })
    }

    pub(crate) async fn verify_workspace<T>(
        &self,
        request: &RequestSpec,
        user: &str,
        source: &BookSource,
        stage: &'static str,
        events: Option<mpsc::Sender<Event>>,
        foreground: Option<Uuid>,
        validate: impl FnOnce(FetchResponse) -> anyhow::Result<(T, bool)>,
    ) -> anyhow::Result<T> {
        ensure!(events.as_ref().is_none_or(|e| !e.is_closed()), "已取消书源验证");
        let scope = self.saved_scope(user, source).await?.ok_or_else(|| anyhow!("书源已修改，请保存后重新验证"))?;
        match self.begin_workspace(request, &scope, stage).await? {
            RenderOutcome::Ready(document) => {
                ensure!(self.saved_scope(user, source).await? == Some(scope), "书源已修改，请重新验证");
                validate(document).map(|(output, _)| output)
            }
            RenderOutcome::Verification(session) => {
                let id = Uuid::new_v4();
                let operation = Uuid::new_v4();
                let remote = Uuid::parse_str(&session.session_id)
                    .map_err(|_| anyhow!("WebView returned an invalid verification handle"))?;
                let (cancel, cancelled) = watch::channel(false);
                let (send_resume, resume) = mpsc::channel(1);
                self.verification.sessions.lock().unwrap().insert(id, ActiveSession {
                    user: user.to_owned(),
                    operation,
                    foreground, stage, attempt: 0, origin: session.origin.clone(),
                    remote,
                    cancelled: cancel,
                    resume: send_resume,
                    source: Arc::new(source.clone()),
                    scope: scope.clone(),
                });
                let guard = PendingGuard { id, remote, renderer: self.clone() };
                PendingRender { guard, origin: session.origin, operation, events, cancelled, resume }
                    .complete(user, source, stage, scope, validate).await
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
        if matches!(request.action, Action::Cancel)
            || self.saved_scope(user, &session.source).await? != Some(session.scope)
        {
            session.cancelled.send_replace(true);
            return Ok(SessionReply::Closed);
        }
        let (operation, input) = match request.action {
            Action::Cancel => return Ok(SessionReply::Closed),
            Action::Continue => {
                return Ok(if session.resume.try_send(()).is_ok() {
                    SessionReply::Accepted
                } else {
                    SessionReply::Busy
                });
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
            StatusCode::GONE => {
                session.cancelled.send_replace(true);
                Ok(SessionReply::Closed)
            },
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
    async fn complete<T>(
        mut self,
        user: &str,
        source: &BookSource,
        stage: &'static str,
        scope: SourceScope,
        validate: impl FnOnce(FetchResponse) -> anyhow::Result<(T, bool)>,
    ) -> anyhow::Result<T> {
        let id = self.guard.id;
        let events = &self.events;
        let request = Event::default().event("verification").data(json!({
            "id": id.to_string(), "operation": self.operation.to_string(),
            "origin": self.origin, "source": source.book_source_name, "stage": stage,
        }).to_string());
        if let Some(tx) = events {
            tx.send(request).await.map_err(|_| anyhow!("已取消书源验证"))?;
        }
        let wait = async {
            while self.resume.recv().await.is_some() {
                let started = tokio::time::Instant::now();
                loop {
                    let response = self.guard.renderer.verification_request(self.guard.remote, "result", None).await?;
                    match response.status() {
                        StatusCode::CONFLICT => tokio::time::sleep(Duration::from_millis(80)).await,
                        StatusCode::ACCEPTED => {
                            let event = Event::default().event("verification_pending").data(id.to_string());
                            if started.elapsed() < Duration::from_secs(4) {
                                tokio::time::sleep(Duration::from_millis(200)).await;
                                continue;
                            }
                            if let Some(tx) = events {
                                tx.send(event).await.map_err(|_| anyhow!("已取消书源验证"))?;
                            } else if let Some(s) = self.guard.renderer.verification.sessions.lock().unwrap().get_mut(&id) {
                                s.attempt += 1;
                            }
                            break;
                        }
                        StatusCode::GONE => bail!("书源验证已过期"),
                        _ => return RemoteWebView::read_document(response, None).await,
                    }
                }
            }
            bail!("已取消书源验证")
        };
        let document = tokio::select! {
            biased;
            _ = async { if let Some(tx) = events { tx.closed().await } else { std::future::pending::<()>().await } } => Err(anyhow!("已取消书源验证")),
            _ = self.cancelled.changed() => Err(anyhow!("已取消书源验证")),
            settled = tokio::time::timeout(LIFETIME, wait) => {
                settled.unwrap_or_else(|_| Err(anyhow!("书源验证已过期")))
            }
        }?;
        let (result, retain) = validate(document)?;
        ensure!(retain, "站点验证后书源规则未匹配到可用内容");
        ensure!(self.guard.renderer.saved_scope(user, source).await? == Some(scope), "书源已修改，请重新验证");
        ensure!(events.as_ref().is_none_or(|e| !e.is_closed()) && !*self.cancelled.borrow(), "已取消书源验证");
        let response = self.guard.renderer.verification_request(self.guard.remote, "accept", None).await?;
        ensure!(response.status().is_success(), "无法保留已验证的站点会话");
        if let Some(tx) = events {
            let _ = tx.send(Event::default().event("verification_resolved").data(id.to_string())).await;
        }
        Ok(result)
    }
}
