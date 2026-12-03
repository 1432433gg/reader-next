use axum::{extract::State, http::HeaderMap, response::Html, routing::get, Router};
use reader_next::crawler::fetcher::HttpMethod;
use reader_next::crawler::http_client::HttpClient;
use reader_next::crawler::url_analyzer::analyze_url;
use reader_next::model::book_source::{book_source_from_value, BookSource};
use reader_next::model::rule::{BookInfoRule, ContentRule, SearchRule, TocRule};
use reader_next::parser::rule_engine::RuleEngine;
use reader_next::parser::{html, jsonpath};
use reader_next::service::book_service::BookService;
use reader_next::storage::cache::file_cache::FileCache;
use serde_json::json;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use uuid::Uuid;

#[test]
fn book_source_deserializes_stringified_rule_objects() {
    let source: BookSource = serde_json::from_value(json!({
        "bookSourceName": "String rules",
        "bookSourceUrl": "https://example.test",
        "ruleSearch": "{\"bookList\":\".item\",\"name\":\".title@text\"}"
    }))
    .unwrap();

    let rule = source.rule_search.unwrap();
    assert_eq!(rule.book_list.as_deref(), Some(".item"));
    assert_eq!(rule.name.as_deref(), Some(".title@text"));
}

#[test]
fn legacy_book_source_fields_are_migrated_to_current_shape() {
    let source = book_source_from_value(json!({
        "bookSourceName": "Legacy",
        "bookSourceUrl": "https://legacy.example",
        "httpUserAgent": "LegacyUA",
        "ruleSearchUrl": "/search?keyword=searchKey&page=searchPage@Header:{\"X-Legacy\":\"1\"}",
        "ruleSearchList": ".item",
        "ruleSearchName": ".name@text",
        "ruleSearchAuthor": ".author@text",
        "ruleBookName": "h1@text",
        "ruleChapterList": "a",
        "ruleChapterName": "a@text",
        "ruleContentUrl": "a@href",
        "ruleBookContent": "#content@text"
    }))
    .unwrap();

    assert_eq!(
        source.header.as_deref(),
        Some("{\"User-Agent\":\"LegacyUA\"}")
    );
    assert_eq!(
        source.search_url.as_deref(),
        Some("/search?keyword={{key}}&page={{page}},{\"headers\":{\"X-Legacy\":\"1\"}}")
    );
    assert_eq!(
        source
            .rule_search
            .as_ref()
            .and_then(|rule| rule.book_list.as_deref()),
        Some(".item")
    );
    assert_eq!(
        source
            .rule_book_info
            .as_ref()
            .and_then(|rule| rule.name.as_deref()),
        Some("h1@text")
    );
    assert_eq!(
        source
            .rule_toc
            .as_ref()
            .and_then(|rule| rule.chapter_url.as_deref()),
        Some("a@href")
    );
    assert_eq!(
        source
            .rule_content
            .as_ref()
            .and_then(|rule| rule.content.as_deref()),
        Some("#content@text")
    );
}

#[test]
fn search_last_chapter_extracts_latest_from_toc_text() {
    let engine = RuleEngine::new().unwrap();
    let source = BookSource {
        book_source_name: "TOC text".to_string(),
        book_source_url: "https://toc-text.example".to_string(),
        rule_search: Some(SearchRule {
            book_list: Some(".book".to_string()),
            name: Some(".name@text".to_string()),
            book_url: Some("a@href".to_string()),
            last_chapter: Some(".latest@text".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    };

    let results = engine.search_books(
        &source,
        r#"<div class="book"><a href="/b"><span class="name">没钱修什么仙？</span></a><p class="latest">第1章 面试
第2章 学校
第924章 代价</p></div>"#,
        "https://toc-text.example",
    );

    assert_eq!(results[0].last_chapter.as_deref(), Some("第924章 代价"));
}

#[test]
fn book_info_last_chapter_extracts_latest_from_toc_text() {
    let engine = RuleEngine::new().unwrap();
    let source = BookSource {
        book_source_name: "TOC text".to_string(),
        book_source_url: "https://toc-text.example".to_string(),
        rule_book_info: Some(BookInfoRule {
            name: Some("h1@text".to_string()),
            last_chapter: Some(".latest@text".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    };

    let book = engine.book_info(
        &source,
        r#"<h1>没钱修什么仙？</h1><p class="latest">第1章 面试
第2章 学校
第924章 代价</p>"#,
        "https://toc-text.example",
        "https://toc-text.example/b",
    );

    assert_eq!(book.latest_chapter_title.as_deref(), Some("第924章 代价"));
}

#[test]
fn book_source_accepts_numeric_metadata_as_strings() {
    let source = book_source_from_value(json!({
        "bookSourceName": "String metadata",
        "bookSourceUrl": "https://metadata.example",
        "lastUpdateTime": "1778603539900",
        "respondTime": "180000"
    }))
    .unwrap();

    assert_eq!(source.last_update_time, Some(1_778_603_539_900));
    assert_eq!(source.respond_time, Some(180_000));
}

#[test]
fn url_analyzer_supports_inline_js_page_choices_headers_and_response_type() {
    let source = BookSource {
        book_source_name: "URL compat".to_string(),
        book_source_url: "https://a.test/root/".to_string(),
        header: Some("@js:JSON.stringify({'X-Token':'ok'})".to_string()),
        ..Default::default()
    };

    let spec = analyze_url(
        "/search?q={{key}}&page=<1,2,3>,{\"headers\":{\"Referer\":\"https://a.test\"},\"retry\":3,\"type\":\"hex\"}",
        "斗破",
        2,
        &source.book_source_url,
        &source,
    )
    .unwrap();

    assert_eq!(spec.method, HttpMethod::GET);
    assert_eq!(
        spec.url,
        "https://a.test/search?q=%E6%96%97%E7%A0%B4&page=2"
    );
    assert_eq!(spec.retry, 3);
    assert_eq!(spec.response_type.as_deref(), Some("hex"));
    assert!(spec
        .headers
        .iter()
        .any(|(name, value)| name == "X-Token" && value == "ok"));
    assert!(spec
        .headers
        .iter()
        .any(|(name, value)| name == "Referer" && value == "https://a.test"));
    assert!(spec
        .headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("user-agent")));
}

#[test]
fn url_analyzer_encodes_get_query_with_declared_charset() {
    let source = BookSource {
        book_source_name: "GBK query".to_string(),
        book_source_url: "https://b.faloo.com".to_string(),
        ..Default::default()
    };

    let spec = analyze_url(
        "/l/0/1.html?t=1&k={{key}},{\"charset\":\"gbk\"}",
        "斗破",
        1,
        &source.book_source_url,
        &source,
    )
    .unwrap();

    assert_eq!(spec.charset.as_deref(), Some("gbk"));
    assert!(
        spec.url.ends_with("/l/0/1.html?t=1&k=%B6%B7%C6%C6"),
        "{}",
        spec.url
    );
}

#[test]
fn url_analyzer_accepts_raw_newlines_in_option_strings() {
    let source = BookSource {
        book_source_name: "Relaxed options".to_string(),
        book_source_url: "https://options.example".to_string(),
        ..Default::default()
    };

    let spec = analyze_url(
        r#"https://options.example/post,{
  "method": "POST",
  "headers": {"Content-Type": "text/plain"},
  "body": "line1
line2"
}"#,
        "",
        1,
        &source.book_source_url,
        &source,
    )
    .unwrap();

    assert_eq!(spec.method, HttpMethod::POST);
    assert_eq!(spec.body.as_deref(), Some("line1\nline2"));
}

#[test]
fn url_analyzer_accepts_js_object_style_url_options() {
    let source = BookSource {
        book_source_name: "JS object options".to_string(),
        book_source_url: "https://login.example".to_string(),
        ..Default::default()
    };

    let spec = analyze_url(
        r#"https://login.example/signin,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:'a=1',}"#,
        "",
        1,
        &source.book_source_url,
        &source,
    )
    .unwrap();

    assert_eq!(spec.method, HttpMethod::POST);
    assert_eq!(spec.body.as_deref(), Some("a=1"));
    assert!(spec.headers.iter().any(|(name, value)| {
        name == "Content-Type" && value == "application/x-www-form-urlencoded"
    }));
}

#[test]
fn url_analyzer_supports_single_brace_key_and_page_placeholders() {
    let source = BookSource {
        book_source_name: "Legacy placeholders".to_string(),
        book_source_url: "https://m.cuoceng.com".to_string(),
        ..Default::default()
    };

    let spec = analyze_url(
        "/book/so/{key}/{page}.html",
        "星门",
        3,
        &source.book_source_url,
        &source,
    )
    .unwrap();

    assert_eq!(
        spec.url,
        "https://m.cuoceng.com/book/so/%E6%98%9F%E9%97%A8/3.html"
    );
}

#[test]
fn html_rule_split_ignores_delimiters_inside_attribute_selectors() {
    let doc = html::parse_document(r#"<div data-x="a&&b">Bad</div><span>Good</span>"#);

    assert_eq!(
        html::select_text_list(&doc, r#"div[data-x="a&&b"]@text||span@text"#),
        vec!["Bad".to_string()]
    );
}

#[test]
fn jsonpath_supports_embedded_path_templates() {
    let value = json!({"data":{"name":"书名","author":"作者"}});

    assert_eq!(
        jsonpath::jsonpath_first_string(&value, "作者：{$.data.author}"),
        Some("作者：作者".to_string())
    );
}

#[test]
fn chapter_list_strips_css_mode_prefix() {
    let engine = RuleEngine::new().unwrap();
    let source = BookSource {
        book_source_name: "TOC".to_string(),
        book_source_url: "https://toc.example".to_string(),
        rule_toc: Some(TocRule {
            chapter_list: Some("@css:.dirList li a".to_string()),
            chapter_name: Some("text".to_string()),
            chapter_url: Some("href".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    };

    let (chapters, _) = engine.chapter_list(
        &source,
        r#"<ul class="dirList"><li><a href="/c1.html">第一章</a></li></ul>"#,
        "https://toc.example/book/",
    );

    assert_eq!(chapters.len(), 1);
    assert_eq!(chapters[0].title, "第一章");
    assert_eq!(chapters[0].url, "https://toc.example/c1.html");
}

#[test]
fn chapter_list_follows_nested_at_selectors() {
    let engine = RuleEngine::new().unwrap();
    let source = BookSource {
        book_source_name: "Nested TOC".to_string(),
        book_source_url: "https://toc.example".to_string(),
        rule_toc: Some(TocRule {
            chapter_list: Some(".chapter.1@li@a".to_string()),
            chapter_name: Some("text".to_string()),
            chapter_url: Some("href".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    };

    let (chapters, _) = engine.chapter_list(
        &source,
        r#"
        <ul class="chapter"><li><a href="/old.html">旧章</a></li></ul>
        <ul class="chapter">
          <li><a href="/c1.html">第1章 面试</a></li>
          <li><a href="/c2.html">第2章 学校</a></li>
        </ul>
        "#,
        "https://toc.example/book/",
    );

    assert_eq!(chapters.len(), 2);
    assert_eq!(chapters[0].title, "第1章 面试");
    assert_eq!(chapters[0].url, "https://toc.example/c1.html");
    assert_eq!(chapters[1].title, "第2章 学校");
    assert_eq!(chapters[1].url, "https://toc.example/c2.html");
}

#[test]
fn chapter_list_keeps_duplicate_chapter_at_full_catalog_position() {
    let engine = RuleEngine::new().unwrap();
    let source = BookSource {
        book_source_name: "Duplicated TOC".to_string(),
        book_source_url: "https://toc.example".to_string(),
        rule_toc: Some(TocRule {
            chapter_list: Some("#list@dd".to_string()),
            chapter_name: Some("a@text".to_string()),
            chapter_url: Some("a@href".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    };

    let (chapters, _) = engine.chapter_list(
        &source,
        r#"
        <dl id="list">
          <dt>最新章节</dt>
          <dd><a href="/c3.html">第3章</a></dd>
          <dd><a href="/c2.html">第2章</a></dd>
          <dt>全部章节</dt>
          <dd><a href="/c1.html">第1章</a></dd>
          <dd><a href="/c2.html">第2章</a></dd>
          <dd><a href="/c3.html">第3章</a></dd>
        </dl>
        "#,
        "https://toc.example/book/",
    );

    assert_eq!(
        chapters
            .iter()
            .map(|chapter| chapter.title.as_str())
            .collect::<Vec<_>>(),
        vec!["第1章", "第2章", "第3章"]
    );
}

#[test]
fn all_in_one_regex_keeps_group_zero_literal() {
    let source = BookSource {
        book_source_name: "Regex".to_string(),
        book_source_url: "https://regex.example".to_string(),
        rule_search: Some(SearchRule {
            book_list: Some(r#":<a href="([^"]+)">([^<]+)</a>"#.to_string()),
            name: Some("$0".to_string()),
            book_url: Some("$1".to_string()),
            author: Some("$2".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    };

    let results = RuleEngine::new().unwrap().search_books(
        &source,
        r#"<li><a href="/1">第一章</a></li>"#,
        "https://regex.example",
    );

    assert_eq!(results.len(), 1);
    assert_eq!(results[0].name, "$0");
    assert_eq!(results[0].book_url, "https://regex.example/1");
    assert_eq!(results[0].author, "第一章");
}

#[test]
fn explore_books_falls_back_to_search_rule_when_rule_explore_is_empty() {
    let source = BookSource {
        book_source_name: "Explore fallback".to_string(),
        book_source_url: "https://fallback.example".to_string(),
        rule_explore: Some(SearchRule::default()),
        rule_search: Some(SearchRule {
            book_list: Some("$.data[*]".to_string()),
            name: Some("$.novelName".to_string()),
            author: Some("$.authorName".to_string()),
            book_url: Some("/novel/{{$.novelId}}".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    };

    let books = RuleEngine::new().unwrap().explore_books(
        &source,
        r#"{"data":[{"novelName":"书海结果","authorName":"作者","novelId":"abc"}]}"#,
        "https://fallback.example",
    );

    assert_eq!(books.len(), 1);
    assert_eq!(books[0].name, "书海结果");
    assert_eq!(books[0].book_url, "https://fallback.example/novel/abc");
}

async fn search_page(headers: HeaderMap) -> Html<&'static str> {
    if headers
        .get("x-search-token")
        .and_then(|value| value.to_str().ok())
        == Some("ok")
    {
        Html(
            r#"<div class="item"><a class="title" href="/book/1">Raw</a><span class="author">Tester</span></div>"#,
        )
    } else {
        Html("")
    }
}

#[tokio::test]
async fn search_pipeline_uses_url_analyzer_final_url_and_login_check_js() {
    let app = Router::new().route("/search", get(search_page));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let storage_dir =
        std::env::temp_dir().join(format!("reader-next-search-compat-{}", Uuid::new_v4()));
    let service = BookService::new(
        HttpClient::new(5, None).unwrap(),
        RuleEngine::new().unwrap(),
        FileCache::new(storage_dir.join("cache")),
        storage_dir.to_str().unwrap(),
    );
    let source = BookSource {
        book_source_name: "Runtime".to_string(),
        book_source_url: format!("http://{}", addr),
        search_url: Some(
            "/search?q={{key}}&page=<1,2>,{\"headers\":{\"X-Search-Token\":\"ok\"}}"
                .to_string(),
        ),
        login_check_js: Some(
            r#"JSON.stringify({body: result.body.replace("Raw", "Checked"), url: result.url, code: result.code, headers: result.headers, isSuccessful: result.isSuccessful})"#.to_string(),
        ),
        rule_search: Some(SearchRule {
            book_list: Some(".item".to_string()),
            name: Some(".title@text".to_string()),
            author: Some(".author@text".to_string()),
            book_url: Some(".title@href".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    };

    let books = service
        .search_book("default", &source, "斗破", 2)
        .await
        .unwrap();

    server.abort();
    let _ = tokio::fs::remove_dir_all(&storage_dir).await;

    assert_eq!(books.len(), 1);
    assert_eq!(books[0].name, "Checked");
    assert_eq!(books[0].book_url, format!("http://{}/book/1", addr));
}

async fn content_page_one() -> Html<&'static str> {
    Html(
        r#"<html><body><div id="content">第一页正文</div><a class="next" href="/chapters/1-2.html">下一页</a></body></html>"#,
    )
}

async fn content_page_two() -> Html<&'static str> {
    Html(
        r#"<html><body><div id="content">第二页正文</div><a class="next" href="/chapters/2.html">下一章</a></body></html>"#,
    )
}

async fn next_chapter_page(State(hits): State<Arc<AtomicUsize>>) -> Html<&'static str> {
    hits.fetch_add(1, Ordering::SeqCst);
    Html(r#"<html><body><div id="content">第二章正文</div></body></html>"#)
}

#[tokio::test]
async fn content_pagination_stops_before_next_chapter_url() {
    let next_chapter_hits = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route("/chapters/1.html", get(content_page_one))
        .route("/chapters/1-2.html", get(content_page_two))
        .route("/chapters/2.html", get(next_chapter_page))
        .with_state(next_chapter_hits.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let storage_dir =
        std::env::temp_dir().join(format!("reader-next-content-test-{}", Uuid::new_v4()));
    let service = BookService::new(
        HttpClient::new(5, None).unwrap(),
        RuleEngine::new().unwrap(),
        FileCache::new(storage_dir.join("cache")),
        storage_dir.to_str().unwrap(),
    );
    let source = BookSource {
        book_source_name: "Content pagination".to_string(),
        book_source_url: format!("http://{}", addr),
        rule_content: Some(ContentRule {
            content: Some("#content@text".to_string()),
            next_content_url: Some("a.next@href".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    };

    let content = service
        .get_content(
            "default",
            &format!("http://{}/books/1", addr),
            &source,
            &format!("http://{}/chapters/1.html", addr),
        )
        .await
        .unwrap();

    server.abort();
    let _ = tokio::fs::remove_dir_all(&storage_dir).await;

    assert!(content.contains("第一页正文"));
    assert!(content.contains("第二页正文"));
    assert!(!content.contains("第二章正文"));
    assert_eq!(next_chapter_hits.load(Ordering::SeqCst), 0);
}

#[test]
fn explore_kinds_support_text_and_js_rules() {
    let service = BookService::new(
        HttpClient::new(5, None).unwrap(),
        RuleEngine::new().unwrap(),
        FileCache::new(std::env::temp_dir().join("reader-next-explore-kinds")),
        std::env::temp_dir().to_str().unwrap(),
    );
    let text_source = BookSource {
        book_source_name: "Explore".to_string(),
        book_source_url: "https://explore.example".to_string(),
        explore_url: Some("排行::/rank&&完本::/done".to_string()),
        ..Default::default()
    };
    let js_source = BookSource {
        explore_url: Some(
            r#"@js:JSON.stringify([{title:"玄幻",url:"/xuanhuan",style:{layout:"grid"}}])"#
                .to_string(),
        ),
        ..text_source.clone()
    };

    let text = service.explore_kinds(&text_source).unwrap();
    let js = service.explore_kinds(&js_source).unwrap();

    assert_eq!(text.len(), 2);
    assert_eq!(text[0].title, "排行");
    assert_eq!(text[0].url.as_deref(), Some("/rank"));
    assert_eq!(js.len(), 1);
    assert_eq!(js[0].title, "玄幻");
    assert_eq!(
        js[0].style.as_ref().and_then(|style| style.get("layout")),
        Some(&json!("grid"))
    );
}

#[test]
fn explore_kinds_accept_relaxed_style_objects() {
    let service = BookService::new(
        HttpClient::new(5, None).unwrap(),
        RuleEngine::new().unwrap(),
        FileCache::new(std::env::temp_dir().join("reader-next-explore-kinds-relaxed")),
        std::env::temp_dir().to_str().unwrap(),
    );
    let source = BookSource {
        book_source_name: "Relaxed explore".to_string(),
        book_source_url: "https://explore.example".to_string(),
        explore_url: Some(
            r#"[{"title":"排行🏷榜单","url":"","style":<"layout_flexBasisPercent":1,"layout_flexGrow":1>},{"title":"总排行榜","url":"/rank/","style":<"layout_flexBasisPercent":0.4,"layout_flexGrow":1>}]"#
                .to_string(),
        ),
        ..Default::default()
    };

    let kinds = service.explore_kinds(&source).unwrap();

    assert_eq!(kinds.len(), 2);
    assert_eq!(kinds[0].title, "排行🏷榜单");
    assert_eq!(kinds[0].url.as_deref(), Some(""));
    assert_eq!(kinds[1].title, "总排行榜");
    assert_eq!(kinds[1].url.as_deref(), Some("/rank/"));
    assert_eq!(
        kinds[1]
            .style
            .as_ref()
            .and_then(|style| style.get("layout_flexBasisPercent")),
        Some(&json!(0.4))
    );
}

#[test]
fn explore_kinds_accept_relaxed_angle_item_objects() {
    let service = BookService::new(
        HttpClient::new(5, None).unwrap(),
        RuleEngine::new().unwrap(),
        FileCache::new(std::env::temp_dir().join("reader-next-explore-kinds-angle-items")),
        std::env::temp_dir().to_str().unwrap(),
    );
    let source = BookSource {
        book_source_name: "Relaxed explore items".to_string(),
        book_source_url: "https://explore.example".to_string(),
        explore_url: Some(
            r#"[<"style":<"layout_flexBasisPercent":1.0,"layout_flexGrow":1>,"title":"书 库","url":"/book/category/catalog.html">,<"style":<"layout_flexBasisPercent":0.25,"layout_flexGrow":1>,"title":"排 行","url":"/book/ranking.html">,<"style":<"layout_flexBasisPercent":0.25,"layout_flexGrow":1>,"title":">","url":"/ranking/hits/2.html">]"#
                .to_string(),
        ),
        ..Default::default()
    };

    let kinds = service.explore_kinds(&source).unwrap();

    assert_eq!(kinds.len(), 3);
    assert_eq!(kinds[0].title, "书 库");
    assert_eq!(kinds[0].url.as_deref(), Some("/book/category/catalog.html"));
    assert_eq!(kinds[1].title, "排 行");
    assert_eq!(kinds[1].url.as_deref(), Some("/book/ranking.html"));
    assert_eq!(kinds[2].title, ">");
    assert_eq!(kinds[2].url.as_deref(), Some("/ranking/hits/2.html"));
    assert_eq!(
        kinds[1]
            .style
            .as_ref()
            .and_then(|style| style.get("layout_flexBasisPercent")),
        Some(&json!(0.25))
    );
}

#[tokio::test]
async fn json_chapter_post_and_templated_content_survive_the_reading_pipeline() {
    let app = Router::new()
        .route("/search", get(|| async {
            axum::Json(json!({"books":[{"id":7,"name":"Fixture book"}]}))
        }))
        .route("/books/7", get(|headers: HeaderMap| async move {
            assert_eq!(headers.get("x-detail").unwrap(), "book-7");
            axum::Json(json!({"book":{"id":7,"name":"Fixture book"}}))
        }))
        .route("/books/7/catalog", get(|| async {
            axum::Json(json!({"chapters":[{"id":42,"title":"First chapter"}]}))
        }))
        .route("/read", axum::routing::post(|headers: HeaderMap, body: String| async move {
            assert_eq!(headers.get("content-type").unwrap(), "application/json");
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&body).unwrap(),
                json!({"chapterId":42,"nested":{"flags":[true,false],"markup":"<p>keep</p>"}})
            );
            axum::Json(json!({"data":{"html":"<em>Known chapter text</em>","note":"end"}}))
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let source = book_source_from_value(json!({
        "bookSourceName":"Local compatibility fixture",
        "bookSourceUrl":format!("http://{addr}"),
        "searchUrl":"/search",
        "ruleSearch":{
            "bookList":"$.books[*]",
            "name":"$.name",
            "bookUrl":r#"/books/{{$.id}},{"headers":{"X-Detail":"book-{{$.id}}"}}"#
        },
        "ruleBookInfo":{"init":"$.book","name":"$.name","tocUrl":"/books/{{$.id}}/catalog"},
        "ruleToc":{
            "chapterList":"$.chapters[*]",
            "chapterName":"$.title",
            "chapterUrl":r#"/read,{"method":"POST","body":{"chapterId":{{$.id}},"nested":{"flags":[true,false],"markup":"<p>keep</p>"}}}"#
        },
        "ruleContent":{"content":"<article>{{$.data.html}}<span>{{JSON.parse(result).data.note.toUpperCase()}}</span></article>"}
    }))
    .unwrap();
    let storage_dir = std::env::temp_dir().join(format!("reader-next-chapter-{}", Uuid::new_v4()));
    let service = BookService::new(
        HttpClient::new(5, None).unwrap(), RuleEngine::new().unwrap(),
        FileCache::new(storage_dir.join("cache")), storage_dir.to_str().unwrap(),
    );
    let books = service.search_book("default", &source, "fixture", 1).await.unwrap();
    let book = service.get_book_info("default", &source, &books[0].book_url).await.unwrap();
    let chapters = service.get_chapter_list("default", &source, book.toc_url.as_deref().unwrap()).await.unwrap();
    assert_eq!(chapters[0].title, "First chapter");
    let content = service.get_content("default", &book.book_url, &source, &chapters[0].url).await.unwrap();
    assert_eq!(content, "<article><em>Known chapter text</em><span>END</span></article>");
    server.abort();
    let _ = tokio::fs::remove_dir_all(&storage_dir).await;
}

#[test]
fn json_post_inference_respects_explicit_types_and_existing_form_encoding() {
    let base = "https://fixture.invalid";
    let source = BookSource { book_source_url: base.to_string(), ..Default::default() };
    for (url, content_type, body) in [
        (r#"/read,{"method":"POST","body":[{"chapterId":42},null]}"#, Some("application/json"), r#"[{"chapterId":42},null]"#),
        (r#"/read,{"method":"POST","body":"[1,2]"}"#, Some("application/json"), "[1,2]"),
        (r#"/read,{"method":"POST","headers":{"content-type":"text/plain"},"body":{"id":42}}"#, Some("text/plain"), r#"{"id":42}"#),
        (r#"/read,{"method":"POST","body":"title=章节&number=42"}"#, None, "title=%E7%AB%A0%E8%8A%82&number=42"),
        (r#"/read,{"method":"POST","body":"{invalid"}"#, None, "{invalid"),
    ] {
        let spec = analyze_url(url, "", 1, base, &source).unwrap();
        assert_eq!(spec.method, HttpMethod::POST);
        assert_eq!(spec.body.as_deref(), Some(body));
        assert_eq!(
            spec.headers.iter().find(|(name, _)| name.eq_ignore_ascii_case("content-type")).map(|(_, value)| value.as_str()),
            content_type,
        );
    }
    assert!(analyze_url("/read,{invalid", "", 1, base, &source).is_err());
}

#[test]
fn rule_scripts_bind_source_and_keep_library_and_cache_values_scoped() {
    use reader_next::parser::js::{eval_js, with_book_source};

    let first = BookSource {
        book_source_url: "https://source-a.invalid".into(),
        js_lib: Some("function decorate(value) { return [source.getKey(), value]; }".into()),
        ..Default::default()
    };
    let second = BookSource {
        book_source_url: "https://source-b.invalid".into(),
        ..Default::default()
    };
    with_book_source(&first, || {
        assert_eq!(
            eval_js(
                "cache.put('fixture', 'A'); decorate(result)",
                "payload",
                "https://source-a.invalid/chapter",
            )
            .unwrap(),
            r#"["https://source-a.invalid","payload"]"#
        );
    });
    with_book_source(&second, || {
        assert_eq!(
            eval_js(
                "({url: source.bookSourceUrl, value: cache.get('fixture') ?? null, helper: typeof decorate})",
                "",
                "https://source-b.invalid/chapter",
            )
            .unwrap(),
            r#"{"url":"https://source-b.invalid","value":null,"helper":"undefined"}"#
        );
    });
    with_book_source(&first, || {
        assert_eq!(eval_js("kv_get('fixture')", "", "").unwrap(), "A");
    });
}

#[test]
fn content_rule_failure_is_distinct_from_an_empty_result() {
    let engine = RuleEngine::new().unwrap();
    let mut source = BookSource {
        rule_content: Some(ContentRule {
            content: Some("$.data.text".into()),
            ..Default::default()
        }),
        ..Default::default()
    };
    assert_eq!(engine.try_content(&source, "{}", "").unwrap(), "");
    assert!(engine.try_content(&source, "<html>Wrong upstream format</html>", "").is_err());
    source.rule_content.as_mut().unwrap().content = Some("@js: throw new Error('fixture')".into());
    assert!(engine.try_content(&source, "payload", "").unwrap_err().to_string().contains("chapter content JavaScript"));
    source.rule_content.as_mut().unwrap().content = Some("<p>{$.data.text}</p>".into());
    assert_eq!(
        engine.try_content(&source, r#"{"data":{"text":"Chapter text"}}"#, "").unwrap(),
        "<p>Chapter text</p>"
    );
}

#[tokio::test]
async fn imported_modern_request_rules_and_scripts_survive_storage_and_export() {
    use reader_next::service::book_source_service::BookSourceService;
    use reader_next::storage::db::{init_pool, repo::BookSourceRepo};

    let fixture = json!({
        "bookSourceUrl": "https://storage-fixture.invalid",
        "bookSourceName": "Storage fixture",
        "searchUrl": r#"/search,{"method":"POST","body":{"q":"{{key}}","filters":{"a":1,"b":2}}}"#,
        "exploreUrl": r#"@js: JSON.stringify([{title: "New", url: "/new"}])"#,
        "loginUrl": r#"<js>function login() { return {ok: true, label: 'searchKey'}; }</js>"#,
        "header": r#"{"Accept":"application/json","X-Test":"fixture"}"#,
        "jsLib": "function formatName(value) { return value.toUpperCase(); }",
        "ruleSearch": {"bookList":"$.data[*]", "name":"$.name@js: formatName(result)"},
        "ruleToc": {"chapterUrl":r#"/read,{"method":"POST","body":{"id":{{$.id}},"flags":[true,false]}}"#},
        "ruleContent": {"content":"<p>{{$.data.text}}</p>"}
    });
    let source = book_source_from_value(fixture.clone()).unwrap();
    let pool = init_pool("sqlite::memory:").await.unwrap();
    let service = BookSourceService::new(BookSourceRepo::new(pool), ".");
    service.save("compat-fixture", source.clone()).await.unwrap();
    let reloaded = service.get("compat-fixture", &source.book_source_url).await.unwrap().unwrap();
    let rows = service.list("compat-fixture").await.unwrap();
    assert_eq!(rows.len(), 1);
    let reloaded = serde_json::to_value(reloaded).unwrap();
    let exported = serde_json::to_value(&rows[0]).unwrap();
    assert_eq!(reloaded, exported);
    for key in ["searchUrl", "exploreUrl", "loginUrl", "header", "jsLib"] {
        assert_eq!(exported[key], fixture[key], "{key}");
    }
    assert_eq!(exported["ruleSearch"]["name"], fixture["ruleSearch"]["name"]);
    assert_eq!(exported["ruleToc"]["chapterUrl"], fixture["ruleToc"]["chapterUrl"]);
    assert_eq!(exported["ruleContent"]["content"], fixture["ruleContent"]["content"]);
}

async fn replay_songhe_rules(source: BookSource) {
    use reader_next::crawler::fetcher::fetch;

    let engine = RuleEngine::new().unwrap();
    let search = analyze_url(
        source.search_url.as_deref().unwrap(), "Fixture", 1, &source.book_source_url, &source,
    ).unwrap();
    let search_url = url::Url::parse(&search.url).unwrap();
    assert!(search_url.query_pairs().any(|(k, v)| k == "keyword" && v == "Fixture"));
    let books = engine.search_books(&source, &json!({
        "booklist":[{"bid":"123","title":"Fixture book","author":"Author","intro":"Intro",
            "categoryInfoV4":"1:科幻:2","updateInfo":"已更新至第一章","totalWords":100}]
    }).to_string(), &search.url);
    assert_eq!(books.len(), 1);
    let book_url = url::Url::parse(&books[0].book_url).unwrap();
    assert!(book_url.query_pairs().any(|(k, v)| k == "bookid" && v == "1100000123"));
    let book = engine.book_info(&source, &json!({"data":{"bookInfo":{
        "resourceID":"1100000123","resourceName":"Fixture book","author":"Author",
        "tag":"科幻|冒险","summary":"Synthetic summary","userscore":"8.5","subject":"科幻",
        "isfinish":true,"lastUpdatetime":1700000000,"contentsize":100
    }}}).to_string(), &books[0].book_url, &books[0].book_url);
    let intro = book.intro.as_deref().unwrap_or_default();
    assert!(intro.contains("科幻, 冒险"));
    assert!(intro.contains("Synthetic summary"));
    let toc = book.toc_url.as_deref().unwrap();
    let (chapters, _) = engine.chapter_list(&source, &json!({"rows":[
        {"serialID":42,"serialName":"First chapter"}
    ]}).to_string(), toc);
    assert_eq!(chapters.len(), 1);
    let mut request = analyze_url(&chapters[0].url, "", 1, toc, &source).unwrap();
    assert_eq!(request.method, HttpMethod::POST);
    // Only the transport destination is replaced. Keep the original source and computed headers/body.
    let app = Router::new().route("/capture", axum::routing::post(|headers: HeaderMap, body: String| async move {
        assert_eq!(headers.get("content-type").unwrap(), "application/json");
        assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), json!({
            "Scene":"chapter", "ContentAnchorBatch":[{"BookID":"1100000123","ChapterSeqNo":[42]}]
        }));
        axum::Json(json!({"data":{"Content":[{"Content":"<em>Known chapter text</em>"}]}}))
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    request.url = format!("http://{}/capture", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let response = fetch(&HttpClient::new(5, None).unwrap(), request).await.unwrap();
    server.abort();
    assert!(response.is_successful);
    assert_eq!(
        engine.try_content(&source, &response.body, &response.url).unwrap(),
        "<p><em>Known chapter text</em></p>"
    );
}

#[tokio::test]
async fn songhe_shaped_rule_chain_and_json_helpers_match_the_request_contract() {
    let source = book_source_from_value(json!({
        "bookSourceName":"Songhe-shaped synthetic contract",
        "bookSourceUrl":"https://fixture.invalid",
        "searchUrl":"/search?keyword={{key}}&start={{page-1}}",
        "ruleSearch":{
            "bookList":"$.booklist[*]",
            "name":"$.title",
            "bookUrl":"$.bid\n<js>1100000000+parseInt(result)</js>\n/intro?bookid={{result}}"
        },
        "ruleBookInfo":{
            "init":"$.data.bookInfo","name":"$.resourceName",
            "intro":"<p>{{(fixtureTag=java.getString('$.tag')).replace(/\\|/g, ', ')}}</p><p>{{$.summary}}</p>",
            "kind":"{{java.put('time', 'fixture')}}{{@get:{time}}}",
            "tocUrl":"/all-chapter?bookId={{$.resourceID}}"
        },
        "ruleToc":{
            "chapterList":"$.rows","chapterName":"$.serialName",
            "chapterUrl":r#"/read,{"method":"POST","body":{"Scene":"chapter","ContentAnchorBatch":[{"BookID":"{{baseUrl.match(/bookId=(\d+)/)[1]}}","ChapterSeqNo":[{{$.serialID}}]}]}}"#
        },
        "ruleContent":{"content":"<p>{{$.data.Content[0].Content}}</p>"}
    })).unwrap();
    replay_songhe_rules(source).await;
}

#[tokio::test]
#[ignore = "requires the externally supplied, unmodified book source collection"]
async fn replay_user_supplied_songhe_source() {
    let path = std::env::var("READER_SONGHE_SOURCE_FILE").expect("path to source collection");
    let raw = std::fs::read_to_string(path).unwrap();
    let value: serde_json::Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).unwrap();
    let source = value.as_array().expect("source array").iter()
        .find(|source| source["bookSourceName"].as_str().is_some_and(|name| name.contains("松鹤庭沐")))
        .expect("松鹤庭沐 source").clone();
    use reader_next::service::book_source_service::BookSourceService;
    use reader_next::storage::db::{init_pool, repo::BookSourceRepo};

    let imported = book_source_from_value(source.clone()).unwrap();
    let pool = init_pool("sqlite::memory:").await.unwrap();
    let service = BookSourceService::new(BookSourceRepo::new(pool), ".");
    service.save("songhe-test", imported.clone()).await.unwrap();
    let reloaded = service.get("songhe-test", &imported.book_source_url).await.unwrap().unwrap();
    let exported = serde_json::to_value(&reloaded).unwrap();
    for key in ["searchUrl", "header", "jsLib"] {
        assert_eq!(exported[key], source[key], "{key}");
    }
    for (stage, field) in [
        ("ruleSearch", "bookUrl"),
        ("ruleBookInfo", "intro"),
        ("ruleToc", "chapterUrl"),
        ("ruleContent", "content"),
    ] {
        assert_eq!(exported[stage][field], source[stage][field], "{stage}.{field}");
    }
    replay_songhe_rules(reloaded).await;
}

#[test]
fn import_preserves_legacy_options_with_modern_url_interpolation() {
    let base = "https://fixture.invalid";
    for key in ["{{key}}", "searchKey"] {
        let source = book_source_from_value(json!({
            "bookSourceName":"Mixed legacy URL",
            "bookSourceUrl":base,
            "ruleSearchUrl":format!("/search?q={key}@Header:{{\"X-Legacy\":\"1\"}}@body:q=test")
        })).unwrap();
        let spec = analyze_url(source.search_url.as_deref().unwrap(), "Fixture", 1, base, &source).unwrap();
        assert_eq!(spec.url, "https://fixture.invalid/search?q=Fixture");
        assert_eq!(spec.method, HttpMethod::POST);
        assert_eq!(spec.body.as_deref(), Some("q=test"));
        assert!(spec.headers.iter().any(|(name, value)| name.eq_ignore_ascii_case("x-legacy") && value == "1"));
    }

    let mixed = r#"/search?q={{"@body:literal"}}@Header:{"X-Legacy":"one}two"}@body:q=fixture"#;
    let source = book_source_from_value(json!({"bookSourceUrl":base,"searchUrl":mixed})).unwrap();
    let imported = source.search_url.as_deref().unwrap();
    assert!(imported.starts_with(r#"/search?q={{"@body:literal"}},"#));
    let spec = analyze_url(imported, "", 1, base, &source).unwrap();
    assert_eq!(spec.body.as_deref(), Some("q=fixture"));
    assert!(spec.headers.iter().any(|(name,value)| name.eq_ignore_ascii_case("x-legacy") && value == "one}two"));

    let modern = r#"/search?q={{key}},{"method":"POST","body":{"q":"{{key}}","nested":{"literal":"@body:x","enabled":true}}}"#;
    let source = book_source_from_value(json!({"bookSourceUrl":base,"searchUrl":modern})).unwrap();
    assert_eq!(source.search_url.as_deref(), Some(modern));
    let spec = analyze_url(modern, "Fixture", 1, base, &source).unwrap();
    assert_eq!(spec.method, HttpMethod::POST);
    assert!(spec.headers.iter().any(|(name,value)| name.eq_ignore_ascii_case("content-type") && value == "application/json"));
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(spec.body.as_deref().unwrap()).unwrap(),
        json!({"q":"Fixture","nested":{"literal":"@body:x","enabled":true}})
    );
}

#[tokio::test]
async fn search_field_error_is_not_an_empty_result_or_a_raw_json_title() {
    let response = r#"{"items":[{"title":"Fixture title","url":"/detail","other":"Fixture metadata"}]}"#;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/search", get(move || async move { response }))
        .route("/mixed", get(|| async {
            r#"{"items":[{"title":"bad-title","url":"/ignored"},{"title":"bad-url","url":"/ignored"},{"title":"Good title","url":"/detail"}]}"#
        }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let storage_dir = std::env::temp_dir().join(format!("reader-next-field-error-{}", Uuid::new_v4()));
    let service = BookService::new(
        HttpClient::new(5, None).unwrap(), RuleEngine::new().unwrap(),
        FileCache::new(storage_dir.join("cache")), storage_dir.to_str().unwrap(),
    );
    let mut source = book_source_from_value(json!({
        "bookSourceName":"JSON search diagnostic",
        "bookSourceUrl":format!("http://{addr}"),
        "searchUrl":"/search",
        "ruleSearch":{"bookList":"$.items[*]","bookUrl":"$.url","name":"<js>throw new Error('fixture')</js>"}
    })).unwrap();

    for rule in [
        "<js>throw new Error('fixture')</js>",
        "{{ (() => { throw new Error('fixture'); })() }}",
    ] {
        source.rule_search.as_mut().unwrap().name = Some(rule.into());
        let error = service.search_book("default", &source, "Fixture", 1).await.unwrap_err().to_string();
        assert!(error.contains("JSON search result name JavaScript failed"));
        assert!(!error.contains("Fixture metadata"));
        assert!(RuleEngine::new().unwrap().search_books(&source, response, &source.book_source_url).is_empty());
    }

    for (rule, expected_name) in [
        ("<js>''</js>", ""),
        ("{{ '' }}", ""),
        ("<js>JSON.parse(result).title</js>", "Fixture title"),
        ("{{ java.getString('$.title') }}", "Fixture title"),
    ] {
        source.rule_search.as_mut().unwrap().name = Some(rule.into());
        let results = service.search_book("default", &source, "Fixture", 1).await.unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].name, expected_name);
        assert_eq!(results[0].book_url, format!("http://{addr}/detail"));
        assert_eq!(results[0].author, "");
        assert_eq!(results[0].intro, None);
    }

    source.rule_search.as_mut().unwrap().name = Some("$.title".into());
    for rule in [
        "<js>throw new Error('fixture')</js>",
        "{{ (() => { throw new Error('fixture'); })() }}",
    ] {
        source.rule_search.as_mut().unwrap().book_url = Some(rule.into());
        let error = service.search_book("default", &source, "Fixture", 1).await.unwrap_err().to_string();
        assert!(error.contains("JSON search result bookUrl JavaScript failed"));
    }
    for rule in ["<js>''</js>", "{{ '' }}"] {
        source.rule_search.as_mut().unwrap().book_url = Some(rule.into());
        let results = service.search_book("default", &source, "Fixture", 1).await.unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].name, "Fixture title");
        assert_eq!(results[0].book_url, "");
    }

    source.search_url = Some("/mixed".into());
    let search_rule = source.rule_search.as_mut().unwrap();
    search_rule.name = Some("{{ (() => { const title = java.getString('$.title'); if (title === 'bad-title') throw new Error('fixture'); return title; })() }}".into());
    search_rule.book_url = Some("<js>if (java.getString('$.title') === 'bad-url') throw new Error('fixture'); java.getString('$.url')</js>".into());
    let results = service.search_book("default", &source, "Fixture", 1).await.unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].name, "Good title");
    assert_eq!(results[0].book_url, format!("http://{addr}/detail"));
    server.abort();
    let _ = tokio::fs::remove_dir_all(&storage_dir).await;
}

#[tokio::test]
async fn failed_json_chapter_template_is_reported_and_can_be_retried() {
    let calls = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/chapter", get(|State(calls): State<Arc<AtomicUsize>>| async move {
            let text = match calls.fetch_add(1, Ordering::Relaxed) {
                0 => "reject",
                _ => "Known chapter text",
            };
            axum::Json(json!({"text": text}))
        }))
        .with_state(Arc::clone(&calls));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let storage_dir = std::env::temp_dir().join(format!("reader-next-chapter-error-{}", Uuid::new_v4()));
    let service = BookService::new(
        HttpClient::new(5, None).unwrap(), RuleEngine::new().unwrap(),
        FileCache::new(storage_dir.join("cache")), storage_dir.to_str().unwrap(),
    );
    let book_url = format!("http://{addr}/detail");
    let chapter_url = format!("http://{addr}/chapter");
    let template = "<p>{{ (() => { const text = java.getString('$.text'); if (text === 'reject') throw new Error('fixture'); return text; })() }}</p>";
    let mut source = book_source_from_value(json!({
        "bookSourceName": "JSON chapter diagnostic",
        "bookSourceUrl": format!("http://{addr}"),
        "ruleContent": {"content":template},
    })).unwrap();

    let error = service.get_content("default", &book_url, &source, &chapter_url).await.unwrap_err().to_string();
    assert!(error.contains("chapter content JavaScript failed"));
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    for _ in 0..2 {
        let html = service.get_content("default", &book_url, &source, &chapter_url).await.unwrap();
        assert_eq!(html, "<p>Known chapter text</p>");
        assert_eq!(calls.load(Ordering::Relaxed), 2);
    }

    let parser = RuleEngine::new().unwrap();
    for (rule, expected) in [("<p>{{ '' }}</p>", "<p></p>"), ("<p>{{ $.text }}</p>", "<p>Known chapter text</p>")] {
        source.rule_content.as_mut().unwrap().content = Some(rule.into());
        let actual = parser.try_content(&source, r#"{"text":"Known chapter text"}"#, &chapter_url).unwrap();
        assert_eq!(actual, expected);
    }
    server.abort();
    let _ = tokio::fs::remove_dir_all(&storage_dir).await;
}
