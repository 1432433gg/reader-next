# Interactive WebView verification

Reader forwards existing `webView: true` rules to the configured renderer. Set the same secret of at least 32 bytes as `WEBVIEW_INTERACTIVE_TOKEN` on Reader and WebView Next to enable retained sessions. Keep the renderer on the private application network. The browser uses the authenticated Reader API and never receives the private renderer address or token.

Open the saved source's workspace and choose `验证调试` next to `登录调试`. Use a matching book keyword for a search probe or a chapter number from the first search result. Reader opens the browser panel only after an authorized user starts a probe and the source requires interaction. Reader checks the returned document with the source's configured parser before accepting the result.

The successful Chromium context stays in the renderer for up to 15 minutes. Only requests for the same saved source, Reader user, source revision, and HTTP(S) origin can use it. Saving, deleting, or replacing the source changes its verification generation. Search, chapter reads and scheduled jobs use one-shot renders and report when verification is required. Clearing or restarting the renderer discards browser state.

Deploy the compatible renderer first, then Reader, then enable the shared token. An older Reader continues using one-shot responses. A new Reader paired with an older renderer uses the existing HTML contract for ordinary requests and reports workspace verification as unavailable. With the renderer disabled, Reader keeps its existing HTTP path. Clear the shared token and restart both services to discard retained contexts and return to legacy rendering. Roll back the Reader and renderer images if needed. The configuration uses the existing SQLite schema.
