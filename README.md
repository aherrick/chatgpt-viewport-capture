# ChatGPT Viewport Capture

A minimal, dependency-free Manifest V3 extension for Chrome and Microsoft Edge. It captures a conversation as separate full browser-content viewport PNGs, not one tall stitched image. All capture and download operations are local; no network requests, telemetry, API keys, or third-party libraries are included.

## Install and run

1. Extract the project into a folder.
2. In Edge open `edge://extensions` (Chrome: `chrome://extensions`).
3. Enable Developer mode and choose Load unpacked. Select the folder containing `manifest.json`.
4. Open a finished conversation on `https://chatgpt.com/`. Pin the extension if desired.
5. Click its toolbar icon. It scrolls to the top, captures numbered PNGs and advances by 85% of the scroll container's height. Stay on that tab; do not scroll or resize the window during capture.
6. Click the toolbar icon again to stop. The original scroll position is restored when possible. Hover over the icon for status.
7. Find `ChatGPT-Capture/<timestamp>/0001.png`, etc. in your downloads folder. Browser download preferences may affect whether prompts appear. The final status reports downloads started, not verified completed.

## Files

- `manifest.json`: permissions and MV3 configuration.
- `background.js`: toolbar action, capture loop, cancellation and downloads.
- `page.js`: scroll-container detection and commands executed in the page.
- `AGENTS.md`: implementation instructions and acceptance criteria for a coding agent.

## Limitations / development status

This is a starter scaffold, not a production-tested extension. It captures the full web content viewport (not browser chrome), including any persistent sidebar, header, composer and overlays. Overlap is measured against the scrollable container. ChatGPT's DOM can change; message ancestors are preferred, but the fallback heuristic needs real-browser testing. Virtualized conversations, lazy loading, dynamic content, nested scroll panels, and very long chats may require additional handling. It does not expand collapsed content. A maximum of 250 captures protects against runaway jobs. The job lives in a service worker; interruption or browser shutdown can leave partial output, and automatic recovery is not implemented. Individual PNG downloads are implemented; ZIP and PDF export are not yet implemented. No screenshot content is retained by the extension after download initiation. Never assume downloaded screenshots are safe to share: they may contain personal data.

API references: https://developer.chrome.com/docs/extensions/reference/api/tabs and https://developer.chrome.com/docs/extensions/reference/api/scripting
