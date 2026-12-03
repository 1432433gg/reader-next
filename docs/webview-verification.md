# Interactive WebView verification

Reader forwards existing `webView: true` rules to the configured renderer. Set the same secret of at least 32 bytes as `WEBVIEW_INTERACTIVE_TOKEN` on Reader and WebView Next to enable retained sessions. Keep the renderer on the private application network. The browser uses the authenticated Reader API and never receives the private renderer address or token.

The opt-in applies to foreground combined search and foreground renderer-backed chapter reads. Reader keeps the original operation open while the user interacts with the page. After confirmation on the site, parsing resumes with the final document and URL from that Chromium context. Existing HTTP and background operations continue to use the one-shot contract.

Deploy the compatible renderer first, then Reader, then enable the shared token. An older Reader continues using one-shot responses. A new Reader paired with an older renderer falls back to the existing HTML response and metadata when available. With the renderer disabled, Reader keeps its existing HTTP path. Clear the shared token to return both services to one-shot rendering. Then roll back the Reader and renderer images if needed. Open verification sessions do not survive service restarts.
