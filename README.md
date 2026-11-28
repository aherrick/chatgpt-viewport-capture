# ChatGPT Viewport Capture

A small, dependency-free Manifest V3 extension for Chrome and Microsoft Edge. It scrolls a ChatGPT conversation from top to bottom, screenshots each screenful, crops every frame to the conversation column, and saves the ordered PNGs as one ZIP. Frames are not stitched into one giant image. Everything runs locally: no network requests, telemetry, API keys, or third-party libraries.

## Install and run

1. In Edge open `edge://extensions` (Chrome: `chrome://extensions`).
2. Enable Developer mode, choose **Load unpacked**, and select the folder containing `manifest.json`. After pulling changes, click the extension's reload button.
3. Open a finished conversation on `https://chatgpt.com/` (not one that is still generating). Pin the extension if you like.
4. Click the toolbar icon. First it scrolls up to the start of the conversation the way you would: a screen at a time, pausing while ChatGPT loads older messages, until it can't go any higher. The card says "Scrolling up to the start of the conversation… ≈N screens so far". A long chat, such as a scheduled task that posts every hour, can take a minute or more. Then it captures frame after frame from the top down. A small card at the top of the page shows progress, over whichever side margin is free; the toolbar badge shows the frame count. Stay on the tab and don't scroll, resize, or toggle the sidebar until it finishes. To keep working meanwhile, drag the ChatGPT tab into its own window first and keep that window at least partly visible. If it's minimized or completely covered, Edge stops drawing it; the capture then pauses (the icon shows **WAIT** in other windows) and resumes when the window is visible again.
5. Click **Stop** on the card (or the toolbar icon) to stop early. Your scroll position and the page's look are restored either way. The position is kept relative to the bottom, because older messages load in above.
6. When it's done, click **Show ZIP** on the card, or find `ChatGPT-Capture/<title>_<date>_<time>.zip` in your downloads folder. Hovering over the toolbar icon also shows the final status.

## What's in the ZIP

- `0001.png`, `0002.png`, … in reading order, top to bottom. Each frame repeats about the last 15% of the previous one, so nothing falls between frames; the final frame may overlap more because the scroll stops at the bottom.
- Images shown in the conversation (your uploads and generated images, at least 48 px on screen) are saved as full-size originals right after the frame where they first appear: `0001.png`, `0001_image1.jpg`, `0001_image2.png`, `0002.png`, … PNG and JPEG are kept as they are; WebP and GIF become PNG; anything the browser can't decode (e.g. an uploaded SVG) is kept as it is. Charts that ChatGPT draws as inline SVG are not saved separately; they're already in the frames.
- `manifest.json`: title, URL, capture time, `status` (`complete` or `partial` plus a `reason`), device pixel ratio, viewport size, and for each frame its scroll offset, pixel size and `overlapWithPrevious` (the overlap actually measured, in CSS px). Frames can also carry `blankPx` (part of the conversation had not rendered yet) or `imagesStillLoading`. `images` lists each saved image with the frame it follows, its size, and `role` (`user` or `assistant`, when ChatGPT marks it). `imageErrors` lists images that could not be saved and why.
- `capture-log.txt`: a timestamped log of the run. It records the conversation's size, loading the start of the conversation, each frame (scroll position, measured overlap), every wait and what it was waiting for, pauses and resumes, retaken frames, and each image. The same lines appear live in the extension's service worker console (`edge://extensions` > the extension's "service worker" link).
- The file name ends in `_PARTIAL`, and `manifest.json` says why, if the capture did not reach the bottom (you stopped it, switched tabs, navigated, hit an error or the 500-frame / 1 GB limit) or if a frame may have a gap. A frame may have a gap if it was still partly blank, if content moved so far that it no longer overlaps the frame before, or if the page jumped so that none of the previous frame was still loaded. The ZIP is also marked partial if the first frame isn't the top of the conversation. If nothing was captured, no ZIP is saved.

## How it works

- **Finding the conversation.** ChatGPT doesn't scroll the page; it scrolls an inner panel. In the current ChatGPT layout (as of November 2026) that panel is `[data-app-action-timeline-scroll]`, the conversation column is `[data-rail-chat-transcript]`, and each turn is `[data-turn-key]`. The older layout's `[data-message-author-role]` messages are still supported as a fallback. After you switch chats, ChatGPT keeps the previous one in the page, hidden; only the conversation actually on screen is used. If none of these are found, capture stops with an error instead of guessing.
- **Content area only.** Each screenshot is cropped to the panel's visible area, narrowed to the conversation column plus 24 px on each side, so the sidebar and scrollbar are left out. The crop accounts for browser zoom and display scaling.
- **Overlays.** Anything drawn over the conversation (title bar, top fade, message box, scroll-to-bottom button, bottom fade) is hidden with `visibility: hidden` during capture, so no text is hidden behind it. Layout does not change, nothing inside the conversation column is ever hidden, and everything is restored at the end. If the extension stops talking to the page, the page restores itself after 15 seconds.
- **Scrolling up to the start.** ChatGPT loads older messages a batch at a time, once you scroll up to them. It also keeps a chat it opened at the bottom pinned there until you scroll up yourself. Jumping straight to the top (versions up to 0.4.5) didn't count as scrolling up, so ChatGPT threw the page back to the bottom every time. Now the extension scrolls up the way a person does. It sends the mouse-wheel event a real scroll makes, and its first step is a small one, which is what lets ChatGPT unpin the page. Then it climbs 90% of a screen every 0.4 s. At the top it keeps scrolling down a little and back up, every half second, until nothing older has loaded for 8 seconds. If the window is minimized or covered meanwhile, it pauses, because a hidden page may not load anything, and that time doesn't count. There is no overall time limit; click Stop to end it. If ChatGPT throws the page back to the bottom anyway, the extension starts climbing again. If the page keeps going back down (6 steps in a row without getting higher, or 8 throws to the bottom), the capture stops with a message and saves nothing. In that case, scroll up a little yourself and start again.
- **Staying in place.** Before every frame the extension checks that the page is where it scrolled it. The first frame must be the top of the conversation, and nothing older may have loaded since scrolling up ended; otherwise it scrolls up again. A later frame must not be more than a screen past where it scrolled, which is what happens if ChatGPT throws the page to the bottom. If either check fails, the extension goes back and tries again, up to 3 times. If the first frame still isn't the top, the ZIP is marked partial.
- **Long chats.** ChatGPT only keeps the turns near the screen in the page and adds the rest as you scroll. Before each frame the extension waits until the visible part of the conversation is filled with turns. It then measures the real overlap with the previous frame from where each turn's top and bottom edges moved, instead of assuming 15%.
- **Images.** When a conversation image scrolls into view, the page downloads the original file (a normal request with your ChatGPT session, so nothing leaves your browser except to ChatGPT itself). If that's refused, it copies the image as displayed. If both fail (an image from another site that forbids it), the image is listed in `imageErrors` and the capture continues.
- **Progress card.** It sits in a margin outside the cropped column, so it never appears in frames. If neither margin has room, it hides while frames are taken.
- **Stale screens.** Before each frame it checks that the page is visible, pausing for up to 5 minutes if not. After each frame it compares the pixels with the previous frame: identical pixels after a scroll mean the window wasn't redrawn, so the frame is discarded and retaken. If it's still identical after about 10 seconds, it's kept, marked `sameAsPrevious`, and the ZIP is marked partial.
- **Timing.** It waits 850 ms after each scroll (Chromium allows at most 2 captures per second), plus up to 4 s for turns and images in view to finish rendering.
- **Safety checks.** The active tab and its URL are checked before and after every capture. A frame is discarded if the tab changed while it was being taken. Capture stops on tab switch, navigation, tab close, or window/layout resize.

## Files

- `manifest.json`: permissions (`activeTab`, `scripting`, `downloads`, `offscreen`; no host permissions).
- `background.js`: toolbar button, capture loop, job state, status badge, ZIP download.
- `page.js`: runs inside the ChatGPT tab; finds the scroll panel, measures the crop, hides and restores overlays.
- `offscreen.html` / `offscreen.js`: hidden extension page that crops frames and builds the ZIP (a service worker can't create a download URL for it).
- `zip.js`: minimal ZIP writer (stored, no compression; PNGs are already compressed).
- `AGENTS.md`: requirements for coding agents.

## Testing status

**Tested on the real ChatGPT page (2026-11-26, Edge 159, version 0.3.0):** a 28,360 px conversation produced 26 frames, all marked complete. The measured overlap was 197 px (15%) at every seam, the crop was exactly the conversation column, no overlays appeared in any frame, and the last frame showed the final reply. Version 0.4.0 on the same chat also saved all 11 uploaded screenshots as their full-resolution originals (1206×2622), each placed right after the frame that shows it, with no image errors. One ChatGPT-drawn SVG chart was saved too, with a broken name, and `role` was empty for every image. Version 0.4.1 skips such charts, fixes the file name and fills in `role`; a real 0.4.1 run confirmed all three. That run also showed the window going undrawn mid-capture: 10 of its 22 frames were pixel-identical copies of the frame before. It was only partly flagged, because ChatGPT kept updating the page while nothing was drawn. Version 0.4.2 pauses while the page is hidden and retakes identical frames. A real 0.4.2 run on the same chat was complete: 26 frames with no duplicates (checked by hash), every seam overlapping by 195 px, and all 11 uploaded images (`role: user`, 1206×2622) with no errors. A real 0.4.3 run (2026-11-27) on a 12,676 px conversation with code blocks, tables and interactive previews was complete. It produced 12 unique frames from the first message to the final reply, plus 3 full-size uploads saved via download, and it included `capture-log.txt`. Checking the top took 3.3 s; that chat was already fully loaded. Every seam was compared pixel by pixel at its measured overlap (197 px, then 1,050 px for the bottom-clamped last frame), and the content lined up exactly. The only differences were text anti-aliasing at the frame edge and a code block's sticky header (see Limitations).

A real 0.4.6 run (2026-11-27) on a scheduled-task chat that posts every hour was complete. Earlier versions had failed on this same chat: 0.4.4 gave up after 60 s while it was still loading, and 0.4.5 loaded all of it (2,982 to 36,029 px in 11 s) but ChatGPT threw the page back to the bottom after every jump to the top, so both saved only the bottom frame. In the 0.4.6 run:
- The chat was 3,132 px tall when the capture started. Scrolling up took 61 s while older messages loaded, and ended at 160,563 px. The first frame starts with the chat's first message, the Nov 21 sweep. The user confirmed this by scrolling to the top by hand.
- 149 frames then covered it down to the final reply. Every frame is different (checked by hash), none was flagged, and the manifest says `complete`. The capture took 6 min 6 s and the ZIP is 30.6 MB.
- Every seam overlapped by 197 px (1,002 px for the bottom-clamped last frame). The page's height changed during the last frames, ending at 164,931 px, and the capture followed it.
- I compared every seam pixel by pixel. No seam is shifted vertically. At 83 of the 148 seams the overlapping strips are identical. At the other 65 the text is the same and in the same place, but drawn differently: one frame has coloured (ClearType) edges on the text and its neighbour has plain gray ones. Each of those 65 shows a change in colour fringing between the two strips, and I looked at two up close.

**Tested by the developer (2026-11-26, Edge, headless, against mock pages):**
- **Images and progress card:**
  - JPEG kept as is; WebP converted to PNG; SVG kept as is; an assistant image saved; a 16 px favicon skipped.
  - An image from another site that forbids copying was listed in `imageErrors` and the capture continued.
  - ZIP order was `0001.png`, `0001_image1.jpg`, …, `0002.png`.
  - The card stayed outside the crop; when moved over the column it was moved clear again before the next frame.
  - Show ZIP sends its request to the extension.
- **Current-layout mock.** Built from the real ChatGPT page structure (read with a console script on a live chat), with turns that only render near the screen:
  - **Normal case:** 24 turns produced 10 frames, every line was fully covered across frames, and the measured overlap was 137 px (15%) throughout. The title bar, top fade, message box and bottom fade were hidden; turns and the "Worked for …" button stayed visible.
  - **Turns that render 2.5 s late:** the extension waited for them, with no gaps and no flags.
  - **Virtualizer that leaves part of the screen blank:** 2 lines were really missing, and exactly the frames involved were flagged, so the ZIP is marked partial.
  - **A turn that shrinks after it was captured:** an overlap of −503 px was measured and flagged.
  - **Short chat whose transcript stretches to fill the screen:** no false flag.
  - **Previous chat kept hidden ahead of the current one** (0.4.4, 2026-11-27). This reproduces a real failure: after switching chats, 0.4.3 stopped with "Could not measure the conversation column". 0.4.4 used the conversation on screen and gave the same result as the normal case.
- **Scrolling up to the start** (0.4.6, 2026-11-27, Edge 159 headless).
  - **Setup.** The real `background.js`, `page.js` and `offscreen.js` ran in a test page, with stand-ins for the extension APIs, against a mock chat:
    - It started with only the newest 4 turns. Five older batches of 6 turns (about 18,000 px in all) each loaded 0.5–0.9 s after the page came near the top.
    - Turns were only in the page near the screen, with estimated heights. Each turn showed a placeholder every time it mounted.
    - The chat was pinned to the bottom.
  - **Checking.** Every screenshot was checked line by line.
  - **Pinned until a wheel-up event**, which matches the real failure:
    - 0.4.5 reproduced it exactly. It loaded everything, failed 3 times to get back to the top, and saved 1 frame at the bottom, marked partial.
    - 0.4.6 was complete: 27 frames covering every line of all 34 turns, from the first to the last, with every seam overlapping by 122 px.
  - **Pinned until a scroll that doesn't change the page height** (how the react-scroll-to-bottom library behaves), on two different chats: complete, 27 and 29 frames, no gaps.
  - **Not pinned, and the view stays at the top when older messages load** (it isn't kept in place): complete, 27 frames, no gaps.
  - **Pinned again halfway through the capture**, so the page snapped to the bottom: detected, scrolled back, complete with no gaps.
  - **Pinned until a real mouse-wheel event**, which an extension can't send: stopped after 5 s with the "scroll up a little yourself" message and saved nothing.
  - **Other cases:**
    - A short chat of one screen gave 1 frame, complete.
    - Stopping while scrolling up showed "Stopped by user: nothing captured".
    - Stopping while capturing gave a partial ZIP of the 8 frames taken.
- **Reaching the true start** (0.4.7, 2026-11-27, same mock setup, compared with 0.4.6):
  - **Every older batch takes 6 s to arrive, and the view stays at the top when it does:** 0.4.6 decided it was at the start after one batch. It saved 13 frames marked `complete`, but only 16 of the 34 turns. 0.4.7 waited out every batch: complete, all 34 turns, 27 frames, no gaps.
  - **Window minimized for 12 s while scrolling up, with nothing loading meanwhile:** 0.4.7 paused, resumed, and was complete with no gaps. 0.4.6 wrongly decided it was at the start while the window was hidden. A late batch happened to move the page, so it scrolled up again.
  - **Every batch takes 6 s, with the view kept in place:** 0.4.7 complete, no gaps.
  - **Pinned again mid-capture, and a short chat:** still pass. A short chat now takes about 9 s instead of 5.
  - **Not exercised:** the re-check for older messages that arrive after scrolling up ends but before the first frame. Batches of 8.7 s still arrived within the 8 s wait, and the window is too narrow to hit reliably.
- **Older-layout mocks** (overlays inside the panel and floating over it, short chat): all lines covered, correct elements hidden, scroll position and styles restored.
- **Crop and ZIP:** at a 2x pixel ratio, crops had the expected size and position and clamped at the image edge. Python's `zipfile` read the ZIP with valid CRCs.
- **Loading:** the unpacked extension loads in Edge and its service worker starts.

**Not yet tested on the real page:**
- Going back after ChatGPT moves the page (0.4.6). In the real run above, ChatGPT never threw the page back to the bottom, so scrolling up again, going back between frames and the "Could not scroll up" error have only run against the mock.
- The retake of identical frames. The pause did fire on a real run: the user covered the window and the capture paused and resumed cleanly.
- Show ZIP opening the folder. (The progress card itself works on chatgpt.com: in a narrower window it sat top left over the sidebar, clear of the column, and showed frame and image counts during a capture.)
- Chrome, display scaling, zoom, light mode, and image-heavy chats.

## Manual test checklist

- [ ] Short chat (no scrollbar) → ZIP with `0001.png` + `manifest.json`, `status: complete`.
- [ ] Long chat → frames run top to bottom, each starting with the end of the previous one; last frame shows the final message; no header, message box or scroll button in frames; text is sharp.
- [ ] Chat with images and code blocks → images loaded (no blank placeholders), code readable.
- [ ] Browser zoom 80% and 125%; Windows display scaling 125/150% → crop still matches the column.
- [ ] Narrow window; sidebar expanded and collapsed; light and dark theme.
- [ ] Click the icon mid-capture → `_PARTIAL` ZIP, reason "Stopped by user"; page scroll position and message box restored.
- [ ] Switch tab mid-capture → stops, `_PARTIAL` ZIP of the ChatGPT tab only.
- [ ] Navigate to another chat mid-capture → stops; the new page's message box is visible.
- [ ] Run in both Chrome and Edge.
- [ ] If frames are wrong, open the service worker console from the extensions page and note the error and the badge tooltip.

## Limitations

- ChatGPT's page structure changes over time. If the conversation can't be found, capture stops with an error rather than guessing; the selectors are at the top of `page.js`.
- If ChatGPT keeps the page pinned to the bottom no matter what the extension does, the capture stops with "Could not scroll up to the start of the conversation". Scroll up a little with the mouse wheel, then start it again.
- The start counts as reached once nothing older has loaded for 8 seconds at the top. If a batch takes longer than that (a very slow connection, or ChatGPT failing to load it), the capture begins below the true start and the ZIP still says `complete`. The extension can't tell older messages exist until they load. Check that the first frame is the start you expect.
- Collapsed content (e.g. "Worked for 16s", "show more") is not expanded.
- A code block's header bar (language name, copy button) stays pinned at the top of the panel while its code scrolls past. When a code block crosses a frame boundary, that bar covers about the first 45 px of the next frame. Those lines are not lost: they sit in the overlap, fully visible at the bottom of the previous frame. The bar is part of the conversation, so it is deliberately left alone.
- Text can be drawn with coloured (ClearType) edges in one frame and plain gray edges in the next, so the overlapping strips of two frames often aren't identical pixel for pixel (65 of 148 seams in one real run). The text is the same and in the same place; the browser decides how to draw it, and the extension can't control that.
- A frame flagged in `manifest.json` (`blankPx`, or a small or negative `overlapWithPrevious`) may have a gap; the ZIP is marked partial when that happens.
- If the browser stops the background worker in the middle of a capture, the frames taken so far are lost (they are only kept in memory until the ZIP is built).
- Screenshots may contain personal data; check them before sharing.
