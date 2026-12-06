use serde_json::Value;

pub fn jsonpath_query(value: &Value, rule: &str) -> Vec<Value> {
    query(value, rule, false).unwrap_or_default()
}

pub(crate) fn try_jsonpath_query(value: &Value, rule: &str) -> anyhow::Result<Vec<Value>> {
    query(value, rule, true)
}

fn query(value: &Value, rule: &str, strict: bool) -> anyhow::Result<Vec<Value>> {
    if let Some(rendered) = render_embedded_paths(value, rule, strict)? {
        return Ok(vec![Value::String(rendered)]);
    }
    let mut out = Vec::new();
    for item in jsonpath_lib::select(value, rule)? {
        match item {
            Value::Array(items) => out.extend(items.iter().cloned()),
            other => out.push(other.clone()),
        }
    }
    Ok(out)
}

pub fn jsonpath_first_string(value: &Value, rule: &str) -> Option<String> {
    jsonpath_query(value, rule)
        .first()
        .and_then(value_to_string)
}

pub fn value_to_string(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Array(items) => Some(
            items
                .iter()
                .filter_map(value_to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        Value::Object(_) => Some(v.to_string()),
    }
}

fn render_embedded_paths(
    value: &Value,
    rule: &str,
    strict: bool,
) -> anyhow::Result<Option<String>> {
    if !rule.contains("{$") {
        return Ok(None);
    }
    let re = regex::Regex::new(r"\{\s*(\$[^}]+)\}").unwrap();
    let mut rendered = String::new();
    let mut end = 0;
    for captures in re.captures_iter(rule) {
        let span = captures.get(0).expect("matched template");
        let path = &captures[1];
        rendered.push_str(&rule[end..span.start()]);
        let fields = if strict {
            try_jsonpath_query(value, path)?
        } else {
            jsonpath_query(value, path)
        };
        if let Some(text) = fields.first().and_then(value_to_string) {
            rendered.push_str(&text);
        }
        end = span.end();
    }
    if end == 0 {
        anyhow::ensure!(!strict, "invalid embedded JSONPath");
    } else {
        rendered.push_str(&rule[end..]);
    }
    Ok(Some(rendered))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_queries_keep_supported_embedded_paths_and_report_malformed_paths() {
        let value = serde_json::json!({"name": "Book"});
        assert_eq!(
            try_jsonpath_query(&value, "title={$.name}, unknown={$.missing}").unwrap(),
            vec![Value::String("title=Book, unknown=".to_owned())]
        );
        assert!(try_jsonpath_query(&value, "title={$.name[}").is_err());
        assert_eq!(
            jsonpath_query(&value, "title={$.name[}"),
            vec![Value::String("title=".to_owned())]
        );
    }
}
