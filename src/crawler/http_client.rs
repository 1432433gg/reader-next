use reqwest::{cookie::Jar, redirect::Policy, Client, Proxy, StatusCode};
use std::{sync::Arc, time::Duration};

pub(crate) const FORM_RESUBMISSION_BLOCKED: &str =
    "站点重定向要求重复提交表单，已停止本次搜索";

#[derive(Clone)]
pub struct HttpClient {
    client: Client,
    single_submission: Client,
}

impl HttpClient {
    pub fn new(timeout_secs: u64, proxy: Option<String>) -> anyhow::Result<Self> {
        let cookies = Arc::new(Jar::default());
        let builder = || {
            Client::builder()
                .timeout(Duration::from_secs(timeout_secs))
                .cookie_provider(cookies.clone())
                .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
        };
        // Alternating with the separate form transport can leave an ordinary
        // socket idle beyond a common five-second server keep-alive window.
        let mut normal = builder().pool_idle_timeout(Duration::from_secs(4));
        let policy = Policy::custom(|attempt| {
            // Only the initial hop can still be a POST. Following 301/302/303
            // changes it to GET, which can then follow ordinary redirects.
            if attempt.previous().len() == 1
                && matches!(
                    attempt.status(),
                    StatusCode::TEMPORARY_REDIRECT | StatusCode::PERMANENT_REDIRECT
                )
            {
                attempt.stop()
            } else {
                Policy::default().redirect(attempt)
            }
        });
        // A single-use form cannot safely recover from a stale idle connection
        // by resending the request. Share cookies, but start with a fresh socket.
        let mut single = builder()
            .pool_max_idle_per_host(0)
            .retry(reqwest::retry::never())
            .redirect(policy);
        if let Some(p) = proxy {
            let proxy = Proxy::all(p)?;
            normal = normal.proxy(proxy.clone());
            single = single.proxy(proxy);
        }
        Ok(Self {
            client: normal.build()?,
            single_submission: single.build()?,
        })
    }

    pub(super) fn single_submission(&self) -> &Client {
        &self.single_submission
    }

    pub fn client(&self) -> &Client {
        &self.client
    }
}
