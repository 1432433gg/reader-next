# Optional WebView Next 2.0

Use [Reader 1.3.0 with one edition of WebView 2.0.0](../releases/v1.3.0.md). For published images select the [explicit pins](../README.md#pinned-pair), skip the three local exports and both build commands below, start at the first `docker compose` command and preserve the existing Reader volume.

Build the paired Reader checkout and **one** fresh renderer. Lite includes Chromium Headless Shell. Full includes complete Chromium with a private interaction window. Both are headless, sandboxed, include CJK fonts and support linux/amd64 and linux/arm64. The examples use local images. They make no assumptions about registry availability.

## Private Compose network

From the Reader checkout with WebView in a sibling directory, set a new random service key (for example, generate it with `openssl rand -hex 32`) as WEBVIEW_INTERACTIVE_TOKEN. Keep the same key on both services in a protected server-side environment. Avoid sharing interpolated Compose output or logging keys.

```sh
export READER_IMAGE=reader-next:paired-local
export EDITION=lite  # or full
export WEBVIEW_IMAGE=webview-next:2.0.0-$EDITION
docker build -t "$READER_IMAGE" .
docker build --build-arg EDITION="$EDITION" -t "$WEBVIEW_IMAGE" ../webview-next
docker compose -f docker/compose.yml -f docker/compose.webview.yml config --quiet
docker compose -f docker/compose.yml -f docker/compose.webview.yml up -d --wait
```

Use your existing project name, Reader configuration and storage volume. Only Reader uses the database. The overlay points Reader at http://webview:8050 without publishing a renderer port. Keep the included [sandbox profile](../docker/webview-seccomp.json) and [Playwright license](webview-playwright-license.txt). The host must allow sandboxed Chromium user namespaces.

## Two hosts

Use the renderer checkout's Compose file on the other host. Use an encrypted private network such as a VPN. In an additional private Compose override, bind 8050 only to the renderer's VPN interface (for example `10.20.0.2:8050:8050`). Limit access to Reader at the network firewall. On the Reader host use the base Compose file with REMOTE_WEBVIEW_URL=http://10.20.0.2:8050 and the same WEBVIEW_INTERACTIVE_TOKEN in docker/.env.docker. Do not expose the renderer through a public reverse proxy. Restrict outbound access to sensitive addresses. Use trusted rules only.

GET /health checks process availability only. The source overview in Reader shows the detected edition. If unavailable, check private connectivity, v2 pairing and the shared key (32 bytes minimum). Missing or mismatched credentials fail closed. Reader allows the advertised render budget plus five seconds for transport. An interactive page has its own three-minute limit. Allow long-running responses and unbuffered SSE in the Reader proxy.

## Source routing

In the saved source overview, 跟随书源规则 uses the existing HTTP path and marked webView requests. 强制 WebView sends compatible source pages through the renderer, including subsequent catalog and content pages. Select the first option to reset. This setting is separate from the source definition. Requests requiring a proxy, server selection, response type or GET body report an error. URL webJs and webViewDelayTime run at the renderer. Chapter rule webJs remains in Reader. Sessions stay in renderer memory.

### GBK form search

WebView accepts UTF-8 requests and a prepared GBK form POST. Other non-UTF-8 requests remain unsupported in WebView. For a source that expects GBK, a declarative search rule can use the following format.

```text
/search,{"method":"POST","charset":"gbk","retry":0,"body":"searchkey={{key}}&searchtype=all"}
```

Use the default form media type or set `Content-Type` to `application/x-www-form-urlencoded` with a compatible charset. Supply the raw keyword. Reader encodes names and values once before choosing direct HTTP, Lite, Full or the verification workspace. In the static template, `+` represents a space and `%2B` a literal plus. In the keyword, `+` and `%` are always data. Invalid static escapes, conflicting charsets and characters outside GBK stop the request before dispatch.

Reader disables automatic retries for these forms. A 307 or 308 that would repeat the submission stops the search. A 301, 302 or 303 can continue with a bodyless GET. For browser routes, update WebView alongside Reader. Reader requires the `single_submission` capability before sending a prepared form and reports an error if it is missing. Direct HTTP decodes the response using a valid response charset, then HTML meta, then GBK. Browser-rendered pages already contain Unicode text.

To disable rendering, reset forced sources, start Reader without the overlay and unset REMOTE_WEBVIEW_URL. Keep all Reader data. See [interaction](webview-verification.md).
