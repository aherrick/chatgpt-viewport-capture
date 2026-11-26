# Coding agent handoff

## Objective
Build a small, trustworthy Chrome/Edge extension optimized for exporting long ChatGPT conversations as ordered, full-resolution screenshots suitable for feeding into another LLM. Do not create one giant stitched image. Keep the solution KISS and dependency-light; reuse existing patterns and avoid unnecessary framework, backend, account, or service abstractions.

## Existing baseline
Manifest V3, toolbar action, temporary activeTab access, scripting, downloads, actual browser viewport capture, ChatGPT message-ancestor scroll detection, 15% overlap, 850 ms capture delay, numbered PNGs, cancellation, and best-effort scroll restoration. Read the code before changing it. It has not been tested in a real browser.

## MVP priorities
1. Test and fix scrolling against the current ChatGPT UI. Detect the conversation scroll container reliably, including short conversations. Handle lazy-loaded images and long conversations without skipped or repeated content. If a conversation is virtualized or cannot be fully loaded, report incomplete capture rather than silently claiming success.
2. Add a minimal popup or other extension-owned UI: Start, Cancel, progress, overlap (default 15%), export format, and optional conversation-only mode. Full viewport is the default. Avoid popup or on-page progress overlays appearing in captured images. Keep the capture job independent of popup lifetime.
3. Export separate PNGs as a single ZIP by default; retain individual PNG export. Use a locally bundled ZIP library if necessary; no CDN. Consider an extension-owned offscreen document for Blob URL download and memory management. Export a multipage PDF only as an optional second format, with one screenshot per page and appropriate page aspect ratio; do not rasterize the entire conversation into one oversized image. No remote conversion.
4. Optional conversation-only mode: crop each captured viewport to the conversation area, accounting for browser zoom and device pixel ratio; optionally hide sidebar/composer/sticky elements only after verifying this does not obscure messages. Restore all temporary changes on success, error or cancellation.
5. Harden job state: abort on tab changes/navigation; verify target before and after every capture; avoid duplicate frames; support dynamic height changes and clear partial-result status; prevent concurrent jobs; bound memory and frame count; handle service-worker interruption and downloads errors. Respect Chromium capture rate limits (2/sec). Avoid storing screenshot content persistently except explicit user exports.

## Acceptance checks
- Short chat yields one PNG; a long chat yields sequential frames from top to bottom, readable at native screenshot resolution, with overlap and no missing content.
- Final screen is included even when the scroll offset is clamped at the bottom.
- Image-heavy chats, code blocks, browser zoom, narrow viewport, expanded/collapsed sidebar, long chats, light/dark mode, and Windows display scaling are tested in Chrome and Edge.
- Original scroll position and any changed styling are restored when possible.
- Switching tabs, navigating, cancelling or closing the conversation stops the job without exporting an unrelated tab; partial results are clearly identified.
- ZIP contains ordered PNGs and optionally a small local manifest with capture dimensions and frame offsets; PDF (if added) has one readable frame per page.
- No host wildcard permission, network uploads, analytics, AI calls, remote code, or unnecessary permissions. Only user-initiated capture of chatgpt.com; never silently capture other sites.
- Include a short manual test checklist and report what was actually tested versus assumed.

## Non-goals
No React, server, database, user accounts, cloud sync, or generalized screenshot editor for MVP. Do not overengineer. Prefer a few straightforward files. Keep all processing local.
