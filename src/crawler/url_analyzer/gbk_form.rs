//! Prepare explicitly declared GBK forms before interpolating the URL rule.
use super::{
    eval_js_url, headers_from_value, merge_headers, parse_url_options, split_url_options, AppError,
    HeaderSpec,
};
use encoding_rs::GBK;
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

const FORM: &str = "application/x-www-form-urlencoded";

const CHARSET_CONFLICT: &str = "GBK 表单编码冲突，请将 Content-Type 的 charset 设为 GBK";
const INVALID_ESCAPE: &str = "GBK 表单中的百分号转义无效，请使用 %HH 或 %25 表示百分号";
const UNREPRESENTABLE: &str = "GBK 表单含有无法表示的字符，请修改关键词或表单内容";

// Only fixed, actionable messages may cross the multi-source stream boundary.
pub(crate) fn gbk_validation_message(message: &str) -> Option<&'static str> {
    [CHARSET_CONFLICT, INVALID_ESCAPE, UNREPRESENTABLE]
        .into_iter()
        .find(|&allowed| allowed == message)
}

pub(super) fn prepare(
    rule: &mut String,
    headers: &HeaderSpec,
    key: &str,
    page: i32,
    source_key: &str,
    base_url: &str,
) -> Result<Option<String>, AppError> {
    let (url, options) = split_url_options(rule);
    let Some(raw) = options else { return Ok(None) };
    // Dynamic non-form rules may only become valid JSON after interpolation.
    if !raw.to_ascii_lowercase().contains("gbk") {
        return Ok(None);
    }
    let Ok(mut options) = parse_url_options(raw) else {
        return Ok(None);
    };
    let string = |name: &str| options.get(name).and_then(Value::as_str).unwrap_or_default();
    if !string("method").eq_ignore_ascii_case("POST")
        || !string("charset").trim().eq_ignore_ascii_case("gbk")
    {
        return Ok(None);
    }
    let Some(template) = options.get("body").and_then(Value::as_str) else {
        return Ok(None);
    };
    let mut merged = headers.clone();
    if let Some(extra) = options.get("headers") {
        merge_headers(&mut merged, headers_from_value(extra)?);
    }
    if let Some((_, media)) = merged.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")) {
        let mut parts = media.split(';');
        if !parts.next().unwrap_or_default().trim().eq_ignore_ascii_case(FORM) {
            return Ok(None);
        }
        for part in parts {
            if let Some((name, value)) = part.split_once('=') {
                if name.trim().eq_ignore_ascii_case("charset")
                    && !value.trim().trim_matches(['"', '\'']).trim().eq_ignore_ascii_case("gbk")
                {
                    return Err(AppError::BadRequest(CHARSET_CONFLICT.into()));
                }
            }
        }
    } else {
        let body = template.trim_start();
        if !template.contains('=') || body.starts_with(['[', '<'])
            || (body.starts_with('{') && !body.starts_with("{{") && !body.starts_with("{key}"))
        {
            return Ok(None);
        }
    }

    // Keep the prepared body outside JSON and all later placeholder passes.
    let mut output = String::new();
    for (i, field) in template.split('&').enumerate() {
        if i != 0 {
            output.push('&');
        }
        let (name, value) = field.split_once('=').map_or((field, None), |(k, v)| (k, Some(v)));
        for (part, is_value) in [(Some(name), false), (value, true)] {
            let Some(part) = part else { continue };
            if is_value {
                output.push('=');
            }
            component(part, &mut output, |expression| match expression {
                "key" => Ok(key.to_owned()),
                "page" => Ok(page.to_string()),
                other => eval_js_url(other, "", key, page, source_key, base_url)
                    .map_err(AppError::Internal),
            })?;
        }
    }
    options.as_object_mut().unwrap().remove("body");
    *rule = format!("{url},{options}");
    Ok(Some(output))
}

fn component(
    template: &str,
    out: &mut String,
    expand: impl Fn(&str) -> Result<String, AppError>,
) -> Result<(), AppError> {
    static PARTS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?s)\{\{(.*?)\}\}|\{(key|page)\}|searchKey|searchPage|%[0-9A-Fa-f]{2}|%|\+").unwrap()
    });
    let mut offset = 0;
    for caps in PARTS.captures_iter(template) {
        let token = caps.get(0).unwrap();
        encode(&template[offset..token.start()], out)?;
        match token.as_str() {
            "%" => return Err(AppError::BadRequest(INVALID_ESCAPE.into())),
            literal if literal == "+" || literal.starts_with('%') => out.push_str(literal),
            expression => {
                let name = match expression {
                    "searchKey" => "key",
                    "searchPage" => "page",
                    _ => caps.get(1).or_else(|| caps.get(2)).unwrap().as_str().trim(),
                };
                encode(&expand(name)?, out)?;
            }
        }
        offset = token.end();
    }
    encode(&template[offset..], out)
}

fn encode(text: &str, out: &mut String) -> Result<(), AppError> {
    let (bytes, _, errors) = GBK.encode(text);
    if errors {
        return Err(AppError::BadRequest(UNREPRESENTABLE.into()));
    }
    out.extend(url::form_urlencoded::byte_serialize(&bytes));
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::crawler::{fetcher::RequestSpec, url_analyzer::analyze_url};
    use crate::model::book_source::BookSource;
    use serde_json::{json, Value};

    fn request(key: &str, options: Value) -> Result<RequestSpec, crate::error::error::AppError> {
        analyze_url(
            &format!("/search,{options}"),
            key,
            1,
            "https://example.test",
            &BookSource::default(),
        )
    }

    fn form(body: &str) -> Value {
        json!({"method":"POST","charset":" GbK ","retry":3,"body":body})
    }

    #[test]
    fn literal_values_and_static_escapes() {
        let template = form("搜索={{key}}&tag=%2B&tag=&tag=%C8%FD&space=+&x=&flag&&");
        let req = request("三国演义 &+%", template).unwrap();
        assert_eq!(req.body.as_deref(), Some("%CB%D1%CB%F7=%C8%FD%B9%FA%D1%DD%D2%E5+%26%2B%25&tag=%2B&tag=&tag=%C8%FD&space=+&x=&flag&&"));
        assert!(req.webview_compatible());
        assert_eq!(req.retry, 0);
        let mut explicit = form("k={{key}}&page={{page}}");
        explicit["headers"] = json!({"Content-Type":"Application/X-Www-Form-Urlencoded; charset=\"GBK\""});
        for (key, value) in [
            ("a+b&c=d%20", "a%2Bb%26c%3Dd%2520"),
            ("\"'\\{{key}}{page}searchKey", "%22%27%5C%7B%7Bkey%7D%7D%7Bpage%7DsearchKey"),
        ] {
            let req = request(key, explicit.clone()).unwrap();
            assert_eq!(req.body.unwrap(), format!("k={value}&page=1"));
        }
    }

    #[test]
    fn reject_lossy_or_ambiguous_forms() {
        let mut conflict = form("k={{key}}");
        conflict["headers"] = json!({"content-type":"application/x-www-form-urlencoded; charset=UTF-8"});
        for (key, options) in [
            ("😀", form("k={{key}}")),
            ("x", form("k=%ZZ")),
            ("x", form("k=%2")),
            ("x", conflict),
        ] {
            assert!(request(key, options).unwrap_err().to_string().contains("GBK"));
        }
    }

    #[test]
    fn only_prepared_forms_can_use_gbk_in_webview() {
        let mut req = request("三", form("k={{key}}")).unwrap();
        req.proxy = Some("proxy".into());
        assert!(!req.webview_compatible());
        req.proxy = None;
        req.server_id = Some(1);
        assert!(!req.webview_compatible());
        req.server_id = None;
        req.response_type = Some("hex".into());
        assert!(!req.webview_compatible());
        for options in [
            json!({"charset":"GBK"}),
            json!({"method":"GET","body":"k=x"}),
            json!({"method":"POST","body":{"k":"x"},"charset":"gbk"}),
            json!({"method":"POST","body":"x=y","charset":"gbk","headers":{"Content-Type":"text/plain"}}),
        ] {
            let spec = request("三", options).unwrap();
            assert!(!spec.gbk_form);
            assert!(!spec.webview_compatible());
        }
        let utf = request("三", json!({"method":"POST","body":"k={{key}}"})).unwrap();
        assert_eq!(utf.body.as_deref(), Some("k=%E4%B8%89"));
        assert!(utf.webview_compatible());
    }
}
