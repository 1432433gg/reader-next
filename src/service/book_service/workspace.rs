use super::{analyze_url, evaluate_login_check_js, BookService};
use crate::crawler::{
    fetcher::{FetchResponse, HttpMethod},
    remote_webview::RemoteWebView,
};
use crate::error::error::AppError;
use crate::model::book_source::BookSource;
use crate::parser::rule_engine::WorkspaceDocumentUnavailable;
use crate::util::text::split_url_options;
use anyhow::{anyhow, ensure};
use axum::response::sse::Event;
use scraper::{ElementRef, Html, Selector};
use serde::Serialize;
use tokio::{sync::mpsc, time::Duration};

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum WorkspaceOutcome {
    Search {
        count: usize,
        title: Option<String>,
        #[serde(rename = "bookUrl")]
        book_url: Option<String>,
    },
    Chapter {
        title: String,
        preview: String,
    },
}

struct WorkspaceProbe<'a> {
    service: &'a BookService,
    renderer: &'a RemoteWebView,
    user: &'a str,
    source: &'a BookSource,
    events: &'a mpsc::Sender<Event>,
}

impl BookService {
    pub(crate) async fn verify_source_in_workspace(
        &self,
        user: &str,
        source: &BookSource,
        keyword: &str,
        chapter: Option<usize>,
        events: mpsc::Sender<Event>,
    ) -> Result<WorkspaceOutcome, AppError> {
        if chapter == Some(0) {
            return Err(AppError::BadRequest("章节序号从 1 开始".into()));
        }
        let renderer = self.remote_webview.as_ref().ok_or_else(|| {
            AppError::BadRequest("未配置 WebView 服务，无法打开验证浏览器".into())
        })?;
        let _run = renderer
            .reserve_workspace(user)
            .map_err(|e| AppError::BadRequest(e.to_string()))?;
        let probe = WorkspaceProbe {
            service: self,
            renderer,
            user,
            source,
            events: &events,
        };
        tokio::time::timeout(Duration::from_secs(300), probe.run(keyword, chapter))
            .await
            .unwrap_or_else(|_| Err(AppError::Upstream("书源验证已过期".into())))
    }
}

impl WorkspaceProbe<'_> {
    async fn run(
        &self,
        keyword: &str,
        chapter: Option<usize>,
    ) -> Result<WorkspaceOutcome, AppError> {
        let search_rule = self
            .source
            .search_url
            .as_deref()
            .filter(|rule| !rule.trim().is_empty())
            .ok_or_else(|| AppError::BadRequest("当前书源没有搜索地址规则".into()))?;
        let parser = &self.service.parser;
        let books = self
            .read(search_rule, keyword, "search", |page| {
                let mut books = parser
                    .try_workspace_search_books(self.source, &page.body, &page.url)
                    .map_err(|error| {
                        match error.downcast_ref::<WorkspaceDocumentUnavailable>() {
                            Some(WorkspaceDocumentUnavailable::Json) => {
                                anyhow!("工作区未取得书源规则所需的有效 JSON 响应")
                            }
                            Some(WorkspaceDocumentUnavailable::XPath) => {
                                anyhow!("工作区未取得可供 XPath 解析的文档")
                            }
                            None => anyhow!("书源搜索规则解析失败"),
                        }
                    })?;
                books.retain(|book| {
                    !book.name.trim().is_empty() && !book.book_url.trim().is_empty()
                });
                let retain = !books.is_empty();
                Ok((books, retain))
            })
            .await?;
        let Some(index) = chapter else {
            let first = books.first();
            return Ok(WorkspaceOutcome::Search {
                count: books.len(),
                title: first.map(|book| book.name.chars().take(160).collect()),
                book_url: first.and_then(|book| reportable_book_url(&book.book_url)),
            });
        };
        let book = books.first().ok_or_else(|| {
            AppError::BadRequest("前置搜索未匹配到书籍，请换一个测试关键词".into())
        })?;
        let (catalog_url, mut embedded_catalog) = self
            .read(&book.book_url, "", "detail", |page| {
                let info = parser.book_info(self.source, &page.body, &page.url, &book.book_url);
                let toc = info.toc_url.filter(|url| !url.trim().is_empty());
                if let Some(toc) = toc.filter(|url| url != &book.book_url) {
                    return Ok(((toc, None), true));
                }
                let (chapters, next) = parser.chapter_list(self.source, &page.body, &page.url);
                ensure!(
                    !chapters.is_empty() || !next.is_empty(),
                    "书源详情和目录规则未匹配到章节入口"
                );
                Ok(((book.book_url.clone(), Some((chapters, next))), true))
            })
            .await?;
        let (chapters, _) = self
            .service
            .read_catalog_pages(&catalog_url, |url| {
                let cached = embedded_catalog.take();
                async move {
                    if let Some(catalog) = cached {
                        return Ok(catalog);
                    }
                    self.read(&url, "", "catalog", |page| {
                        let (chapters, next) =
                            parser.chapter_list(self.source, &page.body, &page.url);
                        ensure!(
                            !chapters.is_empty() || !next.is_empty(),
                            "书源目录规则未匹配到章节"
                        );
                        Ok(((chapters, next), true))
                    })
                    .await
                }
            })
            .await?;
        let chapter = chapters
            .get(index - 1)
            .ok_or_else(|| AppError::BadRequest("目录中没有该序号的章节".into()))?;
        self.read(&chapter.url, "", "chapter", |page| {
            let content = parser
                .try_content(self.source, &page.body, &page.url)
                .map_err(|_| anyhow!("书源正文规则解析失败"))?;
            let fragment = Html::parse_fragment(&content);
            let mut snippets = readable_text(&fragment);
            let text: String = snippets
                .by_ref()
                .flat_map(|text| text.chars().chain([' ']))
                .take(180)
                .collect();
            let image = Selector::parse("img[src]").expect("valid image selector");
            ensure!(
                !text.is_empty() || fragment.select(&image).next().is_some(),
                "书源正文规则未匹配到可读内容"
            );
            Ok((
                WorkspaceOutcome::Chapter {
                    title: chapter.title.chars().take(160).collect(),
                    preview: if text.is_empty() {
                        "已读取图片正文".to_owned()
                    } else {
                        text.trim_end().to_owned()
                    },
                },
                true,
            ))
        })
        .await
    }

    async fn read<T>(
        &self,
        rule: &str,
        keyword: &str,
        stage: &'static str,
        parse: impl FnOnce(FetchResponse) -> anyhow::Result<(T, bool)>,
    ) -> Result<T, AppError> {
        let mut spec = analyze_url(rule, keyword, 1, &self.source.book_source_url, self.source)
            .map_err(|_| AppError::BadRequest("书源请求规则解析失败".into()))?;
        if spec.proxy.is_some()
            || spec.server_id.is_some()
            || spec.response_type.is_some()
            || spec
                .charset
                .as_ref()
                .is_some_and(|value| !value.eq_ignore_ascii_case("utf-8"))
            || (spec.method == HttpMethod::GET && spec.body.is_some())
        {
            return Err(AppError::BadRequest(
                "验证浏览器无法保留该请求的代理、编码、返回类型或请求体设置".into(),
            ));
        }
        // An HTTP source's remembered login cookie is available only to its own origin here.
        let source_origin = url::Url::parse(&self.source.book_source_url)
            .ok()
            .map(|url| url.origin());
        let target_origin = url::Url::parse(&spec.url).ok().map(|url| url.origin());
        if source_origin.is_some() && source_origin == target_origin {
            self.service
                .apply_source_cookie(self.user, self.source, &mut spec)
                .await;
        }
        if !spec.web_view && !self.service.preference(self.user, self.source, None).await? {
            spec.web_js = None;
            spec.web_view_delay_time = 0;
        }
        self.renderer
            .verify_workspace(
                &spec,
                self.user,
                self.source,
                stage,
                Some(self.events.clone()),
                None,
                |mut page| {
                    ensure!(
                        page.is_successful,
                        "站点拒绝或未完成{}请求（HTTP {}）",
                        stage_label(stage),
                        page.status
                    );
                    // Chromium presents a JSON response inside its built-in document viewer.
                    if let Some(json) = browser_json(&page.body) {
                        page.body = json;
                        page.content_type = Some("application/json".to_owned());
                    }
                    let page = evaluate_login_check_js(self.source, &page)
                        .map_err(|_| anyhow!("书源登录检查规则执行失败"))?
                        .unwrap_or(page);
                    ensure!(
                        page.is_successful,
                        "{}未通过书源登录检查",
                        stage_label(stage)
                    );
                    ensure!(
                        readable_page(&page.body),
                        "站点为{}返回了空白页面",
                        stage_label(stage)
                    );
                    parse(page)
                },
            )
            .await
            .map_err(|error| AppError::Upstream(error.to_string()))
    }
}

fn reportable_book_url(rule: &str) -> Option<String> {
    let (address, _) = split_url_options(rule);
    let url = url::Url::parse(address).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| url.into())
}

pub(super) fn browser_json(body: &str) -> Option<String> {
    let document = Html::parse_document(body);
    let marker = Selector::parse("head > meta[name='color-scheme'][content='light dark']")
        .expect("valid document selector");
    document.select(&marker).next()?;
    let selector = Selector::parse("body").expect("valid body selector");
    let mut children = document.select(&selector).next()?.child_elements();
    let pre = children.next()?;
    if pre.value().name() != "pre" || pre.children().any(|node| !node.value().is_text()) {
        return None;
    }
    let viewer = match children.next() {
        Some(formatter) => {
            formatter.value().name() == "div"
                && formatter.attr("class") == Some("json-formatter-container")
                && formatter.children().next().is_none()
        }
        None => pre.attr("style") == Some("word-wrap: break-word; white-space: pre-wrap;"),
    };
    if !viewer || children.next().is_some() {
        return None;
    }
    let json = pre.text().collect::<String>();
    serde_json::from_str::<serde::de::IgnoredAny>(&json).ok()?;
    Some(json)
}

fn stage_label(stage: &str) -> &str {
    match stage {
        "search" => "搜索",
        "detail" => "书籍详情",
        "catalog" => "目录",
        "chapter" => "章节正文",
        _ => "书源",
    }
}

fn readable_text(document: &Html) -> impl Iterator<Item = &str> {
    document.tree.root().descendants().filter_map(|node| {
        let text = node.value().as_text()?.trim();
        let hidden = node
            .ancestors()
            .filter_map(ElementRef::wrap)
            .any(|element| {
                matches!(
                    element.value().name(),
                    "head" | "script" | "style" | "noscript" | "template"
                )
            });
        (!hidden && !text.is_empty()).then_some(text)
    })
}

fn readable_page(body: &str) -> bool {
    let document = Html::parse_document(body);
    let media = Selector::parse("img[src], video[src], audio[src]").expect("valid media selector");
    let has_text = readable_text(&document).next().is_some();
    has_text || document.select(&media).next().is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{model::rule::SearchRule, parser::rule_engine::RuleEngine};

    #[test]
    fn script_only_and_empty_pages_are_distinct_from_readable_pages() {
        assert!(!readable_page(
            "<head><title>Site</title></head><script>doWork()</script>"
        ));
        assert!(!readable_page("<main>  </main>"));
        assert!(readable_page("<main>No results found</main>"));
        assert!(readable_page("<main><img src='/page.png'></main>"));
    }

    #[test]
    fn workspace_recovers_only_the_chromium_json_viewer_document() {
        let wrapper = r#"<meta name="color-scheme" content="light dark"><body><pre>{"title":"A &amp; &lt;B&gt;"}</pre><div class="json-formatter-container"></div></body>"#;
        assert_eq!(
            browser_json(wrapper).as_deref(),
            Some(r#"{"title":"A & <B>"}"#)
        );
        let plain = r#"<meta name="color-scheme" content="light dark"><body><pre style="word-wrap: break-word; white-space: pre-wrap;">[1,2]</pre></body>"#;
        assert_eq!(browser_json(plain).as_deref(), Some("[1,2]"));
        assert!(browser_json(r#"<main><pre>{"title":"A"}</pre></main>"#).is_none());
        assert!(
            browser_json(&wrapper.replace(r#"{"title":"A &amp; &lt;B&gt;"}"#, "{invalid"))
                .is_none()
        );
    }

    #[test]
    fn workspace_search_link_omits_request_options_and_credentials() {
        assert_eq!(
            reportable_book_url(
                r#"https://book.example.test/read,{"method":"POST","body":"test"}"#
            )
            .as_deref(),
            Some("https://book.example.test/read")
        );
        assert!(reportable_book_url("https://user:secret@book.example.test/read").is_none());
        assert!(reportable_book_url("javascript:alert(0)").is_none());
    }

    #[test]
    fn workspace_reports_a_bad_javascript_rule_without_changing_ordinary_search() {
        let engine = RuleEngine::default();
        let source = BookSource {
            rule_search: Some(SearchRule {
                book_list: Some("@js:throw new Error('bad list rule')".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let body = "<main>Readable page</main>";
        let url = "https://book.example.test/list";
        assert!(engine
            .try_workspace_search_books(&source, body, url)
            .is_err());
        assert!(engine
            .try_search_books(&source, body, url)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn workspace_xpath_search_reads_rendered_html_and_reports_unavailable_documents() {
        let engine = RuleEngine::default();
        let url = "https://book.example.test/search";
        let mut source = BookSource {
            rule_search: Some(SearchRule {
                book_list: Some("@xpath://article".to_owned()),
                name: Some("./a".to_owned()),
                book_url: Some("./a/@href".to_owned()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let xml = r#"<html><head><title>Fixture</title><meta name="fixture" content="ok"/></head><body><article><a href="/book?a=1&amp;b=2">Book &amp; title</a></article></body></html>"#;
        let rendered = r#"<!DOCTYPE html><html><head><title>Fixture</title><meta name="fixture" content="ok"></head><body><article><img src="/cover"><a href="/book?a=1&amp;b=2">Book &amp; title</a><br></article></body></html>"#;
        for document in [xml, rendered] {
            let books = engine
                .try_workspace_search_books(&source, document, url)
                .unwrap();
            assert_eq!(books.len(), 1);
            assert_eq!(books[0].name, "Book & title");
            assert_eq!(books[0].book_url, "https://book.example.test/book?a=1&b=2");
        }
        assert_eq!(engine.try_search_books(&source, xml, url).unwrap().len(), 1);
        assert!(engine
            .try_search_books(&source, rendered, url)
            .unwrap()
            .is_empty());

        source.rule_search.as_mut().unwrap().book_list = Some("@xpath://missing".to_owned());
        assert!(engine
            .try_workspace_search_books(&source, rendered, url)
            .unwrap()
            .is_empty());
        for unusable in ["Plain output", r#"{"books":[]}"#, "<!-- missing root -->"] {
            let error = engine
                .try_workspace_search_books(&source, unusable, url)
                .unwrap_err();
            assert!(matches!(
                error.downcast_ref::<WorkspaceDocumentUnavailable>(),
                Some(WorkspaceDocumentUnavailable::XPath)
            ));
        }
    }

    #[test]
    fn workspace_search_distinguishes_malformed_paths_from_valid_empty_lists() {
        let engine = RuleEngine::default();
        let url = "https://book.example.test/search";
        let scenarios = [
            (
                "<html><article><a href='/book'>Book</a></article></html>",
                "./a/text()",
                "./a/@href",
                "@xpath://article",
                "@xpath://missing",
                "@xpath://article[",
            ),
            (
                r#"{"books":[{"title":"Book","link":"/book"}]}"#,
                "$.title",
                "$.link",
                "@json:$.books[*]",
                "@json:$.absent[*]",
                "@json:$.books[",
            ),
        ];
        for (body, title_rule, link_rule, positive, missing, malformed) in scenarios {
            let mut source = BookSource {
                rule_search: Some(SearchRule {
                    book_list: Some(positive.to_owned()),
                    name: Some(title_rule.to_owned()),
                    book_url: Some(link_rule.to_owned()),
                    ..Default::default()
                }),
                ..Default::default()
            };
            let books = engine
                .try_workspace_search_books(&source, body, url)
                .unwrap();
            assert_eq!(books.len(), 1);
            assert_eq!(books[0].name, "Book");
            assert_eq!(books[0].book_url, "https://book.example.test/book");
            source.rule_search.as_mut().unwrap().book_list = Some(missing.to_owned());
            assert!(engine
                .try_workspace_search_books(&source, body, url)
                .unwrap()
                .is_empty());
            source.rule_search.as_mut().unwrap().book_list = Some(malformed.to_owned());
            assert!(engine
                .try_workspace_search_books(&source, body, url)
                .is_err());
            assert!(engine
                .try_search_books(&source, body, url)
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn workspace_search_distinguishes_rule_errors_and_absent_json_from_no_matches() {
        let engine = RuleEngine::default();
        let body = "<main>Readable page</main>";
        let url = "https://book.example.test/list";
        for rule in [
            "@css:article[",
            "@css:article@span[",
            "@css:article||span[",
            "@regex:[",
        ] {
            let source = BookSource {
                rule_search: Some(SearchRule {
                    book_list: Some(rule.to_owned()),
                    ..Default::default()
                }),
                ..Default::default()
            };
            assert!(
                engine
                    .try_workspace_search_books(&source, body, url)
                    .is_err(),
                "{rule}"
            );
            assert!(
                engine
                    .try_search_books(&source, body, url)
                    .unwrap()
                    .is_empty(),
                "{rule}"
            );
        }
        for rule in [
            "@css:article.missing[0]",
            "@css:article||class.result",
            "@regex:unmatched",
        ] {
            let source = BookSource {
                rule_search: Some(SearchRule {
                    book_list: Some(rule.to_owned()),
                    ..Default::default()
                }),
                ..Default::default()
            };
            assert!(
                engine
                    .try_workspace_search_books(&source, body, url)
                    .unwrap()
                    .is_empty(),
                "{rule}"
            );
        }

        let source = BookSource {
            rule_search: Some(SearchRule {
                book_list: Some("@json:$.books[*]".to_owned()),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(engine
            .try_workspace_search_books(&source, body, url)
            .unwrap_err()
            .downcast_ref::<WorkspaceDocumentUnavailable>()
            .is_some_and(|error| matches!(error, WorkspaceDocumentUnavailable::Json)));
        assert!(engine
            .try_workspace_search_books(&source, r#"{"books":[]}"#, url)
            .unwrap()
            .is_empty());
    }
}
