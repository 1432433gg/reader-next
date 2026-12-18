# Interactive verification

Full can hold a pending page for the foreground search, book, catalog or chapter that opened it. Reader displays the site origin. Only interact with a site you trust. Complete the prompt yourself and choose the continue button for the named step. The request stays open. A brief loading transition is polled without repeating the original POST. If the prompt is still present, finish the site's instructions before continuing again.

Tap or click the page. Swipe or use the wheel to scroll the remote site at normal scale. Zoom for detail and pan the enlarged image on touch screens. Use the text box and send button to enter text. Refresh updates the displayed frame without reloading the site. Cancel ends the pending interaction. Background caching never opens a window.

The saved source workspace also supports a search probe and chapter probe in Full. Reader checks the source revision, login rule and parsed page before accepting the session. A retained context is limited to the same user, source revision and exact origin. It expires after 15 minutes or on renderer restart. A pending page times out after 45 seconds without frame or input activity or three minutes total. Sites can refuse access, invalidate sessions earlier or require a new prompt. No acceptance is guaranteed. Lite reports a verification requirement without an interactive page.

Keep the [service configuration](webview-next.md) private. Only Reader receives the renderer handle. Browser controls require both the corresponding Reader session and the pending operation identifier.
