use axum::Router;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tracing_subscriber::EnvFilter;

use crate::api::{self, AppState};
use crate::app::config;
use crate::crawler::{http_client::HttpClient, remote_webview::RemoteWebView};
use crate::parser::rule_engine::RuleEngine;
use crate::service::{
    book_group_service::BookGroupService, book_service::BookService,
    book_source_service::BookSourceService, chapter_update_service::ChapterUpdateService,
    json_document_service::JsonDocumentService, local_epub_book::LocalEpubBookService,
    local_mobi_book::LocalMobiBookService, local_pdf_book::LocalPdfBookService,
    local_txt_book::LocalTxtBookService, update_service::UpdateService, user_service::UserService,
};
use crate::storage::{cache::file_cache::FileCache, db, fs::storage_fs::StorageFs};

pub async fn run() -> anyhow::Result<()> {
    let cfg = config::load()?;

    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::new(cfg.log_level.clone()))
        .init();

    let storage_fs = StorageFs::new(&cfg.storage_dir, &cfg.assets_dir);
    storage_fs.ensure().await?;

    let pool = db::init_pool(&cfg.database_url).await?;
    tracing::debug!("db pool initialized");
    let repo = db::repo::BookSourceRepo::new(pool.clone());

    let http = HttpClient::new(cfg.request_timeout_secs, None)?;
    tracing::debug!("http client created");
    let parser = RuleEngine::new()?;
    tracing::debug!("rule engine created");
    let cache = FileCache::new(format!("{}/cache", cfg.storage_dir));

    let mut book_service = BookService::new(http, parser, cache, &cfg.storage_dir).with_sources(repo.clone());
    if let Some(url) = cfg
        .remote_webview_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
    {
        let mut webview = RemoteWebView::new(
            url,
            Duration::from_secs(cfg.request_timeout_secs),
            pool.clone(),
        )?;
        if let Ok(token) = std::env::var("WEBVIEW_INTERACTIVE_TOKEN") {
            if !token.is_empty() {
                webview = webview.with_verification_token(&token)?;
            }
        }
        book_service = book_service.with_remote_webview(webview);
    }
    let book_service = Arc::new(book_service);
    let book_source_service = Arc::new(BookSourceService::new(repo, &cfg.storage_dir));
    let local_txt_book_service = Arc::new(LocalTxtBookService::new(&cfg.storage_dir));
    let local_epub_book_service = Arc::new(LocalEpubBookService::new(&cfg.storage_dir));
    let local_mobi_book_service = Arc::new(LocalMobiBookService::new(&cfg.storage_dir));
    let local_pdf_book_service = Arc::new(LocalPdfBookService::new(&cfg.storage_dir));
    let json_document_service = Arc::new(JsonDocumentService::new(pool.clone(), &cfg.storage_dir));
    let user_service = Arc::new(UserService::new(cfg.clone(), pool.clone()));
    user_service.migrate_legacy_users_from_json().await?;
    let book_group_service = Arc::new(BookGroupService::new(json_document_service.clone()));
    let chapter_update_service = Arc::new(ChapterUpdateService::new(
        book_service.clone(),
        book_source_service.clone(),
        user_service.clone(),
        json_document_service.clone(),
        cfg.chapter_update_interval_hours,
        cfg.chapter_update_concurrency,
    ));
    chapter_update_service.spawn_scheduler();
    let update_service = Arc::new(UpdateService::new(
        json_document_service.clone(),
        cfg.request_timeout_secs,
        format!("v{}", env!("CARGO_PKG_VERSION")),
    )?);

    let state = AppState {
        config: cfg.clone(),
        book_service,
        book_source_service,
        user_service,
        book_group_service,
        local_txt_book_service,
        local_epub_book_service,
        local_mobi_book_service,
        local_pdf_book_service,
        json_document_service,
        chapter_update_service,
        update_service,
    };

    let app: Router = api::router::build_router(state);

    let addr = SocketAddr::new(cfg.server_host.parse()?, cfg.server_port);
    tracing::info!("listening on {}", addr);
    axum::serve(tokio::net::TcpListener::bind(addr).await?, app).await?;
    Ok(())
}
