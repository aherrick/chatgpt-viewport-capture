# ChatGPT Viewport Capture

A small, dependency-free Manifest V3 extension for Chrome and Microsoft Edge. It scrolls a ChatGPT conversation from the top to the bottom and screenshots each screenful. Every frame is cropped to the conversation column and saved as a numbered PNG in a folder in your Downloads, ready to hand to another LLM. Frames are not stitched into one giant image.

Everything runs locally: no network requests, telemetry, API keys or third-party libraries. It has no host permissions. It only runs on chatgpt.com, when you click it.

## Install

1. Download the latest `chatgpt-viewport-capture-*.zip` from [Releases](../../releases) and unzip it. Or clone this repo.
2. Open `edge://extensions` (Chrome: `chrome://extensions`) and turn on Developer mode.
3. Choose **Load unpacked** and select the folder that contains `manifest.json`. After updating the files, click the extension's reload button.

## Use

1. Open a finished conversation on `https://chatgpt.com/`, not one that is still generating.
2. Click the toolbar icon. First it scrolls up to the start of the conversation the way you would. It goes a screen at a time, pausing while ChatGPT loads older messages, until it can't go any higher. A long chat can take a minute or more. Then it captures frames from the top down.
3. A small card at the top of the page shows progress, and the toolbar badge shows the frame count. Stay on the tab, and don't scroll, resize or toggle the sidebar until it finishes. To keep working meanwhile, drag the ChatGPT tab into its own window and keep that window at least partly visible. If the window is minimized or completely covered, the browser stops drawing it. The capture then pauses, and the icon shows **WAIT**, until the window is visible again.
4. Click **Stop** on the card, or the toolbar icon, to stop early. Your scroll position and the page's look are restored either way.
5. When it's done, the folder's full path is on the clipboard, replacing whatever was there. Paste it into a file picker (to attach the frames to another chat, say) or a file manager's address bar. This happens for a partial capture too, but not when nothing was saved. You can also click **Show files** on the card, or open `Downloads/ChatGPT-Capture/<title>_<date>_<time>/`.

Each file is saved as soon as it's ready, so every frame shows up in the browser's download list. If your browser is set to ask where to save each file, it may ask for every frame; turn that setting off first.

## What you get

- `0001.png`, `0002.png`, … in reading order, from top to bottom. Each frame repeats about the last 15% of the previous one, so nothing falls between frames. The last frame may overlap more, because the scroll stops at the bottom.
- Images shown in the conversation (your uploads and generated images, at least 48 px on screen) are saved as full-size originals, right after the frame where they first appear: `0001.png`, `0001_image1.jpg`, `0002.png`, … PNG and JPEG are kept as they are, WebP and GIF become PNG, and anything the browser can't decode is kept as it is.
- `manifest.json`:
  - the title, URL and capture time
  - `status`: `complete`, or `partial` with a `reason`
  - each frame's scroll offset, size and `overlapWithPrevious`, the overlap actually measured
  - each saved image, with the frame it follows and whether it came from you or ChatGPT
- `capture-log.txt`: a timestamped log of the run. The same lines appear live in the extension's service worker console.
- `PARTIAL.txt`, only if the capture is partial, saying why. A capture is partial if it didn't reach the bottom: you stopped it, switched tabs, navigated, hit an error or hit the 500-frame limit. It is also partial if a frame may have a gap, or if the first frame isn't the top of the conversation. If nothing was captured, nothing is saved.

## How it works

- **Finding the conversation.** ChatGPT scrolls an inner panel, not the page: `[data-app-action-timeline-scroll]` in the current layout, with the column `[data-rail-chat-transcript]` and turns `[data-turn-key]`. The older `[data-message-author-role]` layout still works. If none of these are found, capture stops with an error instead of guessing.
- **Scrolling up to the start.** ChatGPT loads older messages a batch at a time as you scroll up. It also keeps a chat pinned to the bottom until you scroll up yourself, so jumping straight to the top gets thrown back down. The extension scrolls up like a person instead:
  - It sends the mouse-wheel event a real scroll makes, and takes a small first step.
  - Then it climbs most of a screen every 0.4 s.
  - At the top it keeps nudging until nothing older has loaded for 8 seconds, pausing while the window is hidden.
  - If the page keeps being pulled back down, it stops with a message and saves nothing.
- **Content only.** Each screenshot is cropped to the conversation column plus 24 px on each side, allowing for browser zoom and display scaling. The title bar, message box, fades and scroll button are hidden with `visibility: hidden` during capture, and everything is restored afterwards. If the extension stops talking to the page, the page restores itself after 15 seconds.
- **Staying in place.** ChatGPT only keeps the turns near the screen in the page.
  - Before each frame the extension waits until the visible part is filled in, then checks the page is where it scrolled it. If ChatGPT moved it, it goes back.
  - It measures the real overlap with the previous frame from where each turn's edges moved.
  - It retakes a frame whose pixels didn't change after a scroll, because that means the window wasn't redrawn.
- **Timing.** It waits 850 ms after each scroll, since Chromium allows at most 2 captures per second, plus up to 4 s for turns and images to render. That comes to about 2 seconds per frame.
- **Safety.** The active tab and its URL are checked before and after every screenshot. Capture stops on a tab switch, navigation, tab close or window resize, so another tab is never saved.

## Files

- `manifest.json`: permissions `activeTab`, `scripting`, `downloads`, `offscreen` and `clipboardWrite`.
- `background.js`: toolbar button, capture loop, status and saving.
- `page.js`: runs in the ChatGPT tab. It finds the panel, measures the crop, hides and restores overlays, and draws the progress card.
- `offscreen.html` / `offscreen.js`: a hidden extension page that crops each frame and holds it until its download finishes, and at the end copies the folder path to the clipboard. A service worker can do neither: it can't create the download URLs that larger files need, and it has no clipboard.
- `.github/workflows/release.yml`: on every push to `main`, packages the extension and publishes a GitHub release.

## Testing

**On the real ChatGPT page (Edge 159, Windows, November 2026):**
- **Long chat:** a scheduled-task chat started at 3,132 px. Scrolling up took 61 s and loaded it to 160,563 px. The capture produced 149 frames, from the first message (checked by scrolling up by hand) to the final reply, and was complete. Every seam overlapped by 197 px, and no seam was shifted when compared pixel by pixel. That was version 0.4.6, which saved a ZIP. Versions up to 0.4.5 jumped to the top instead of scrolling up, and saved only the bottom frame of this chat.
- **Other chats:** a 28,360 px chat with 11 uploaded screenshots gave 26 frames and all 11 originals. A 12,676 px chat with code blocks and tables was also complete. Both runs used earlier versions.

**Against a mock chat in headless Edge:** the real extension code ran against a chat that loads older messages on scroll, renders turns only near the screen, and stays pinned to the bottom. Every screenshot was checked line by line. Results:
- Complete captures with no gaps when the page was pinned in several different ways and when batches were slow (6 s each).
- A pause and resume when the window was minimized while scrolling up.
- Recovery when the page was re-pinned mid-capture.
- A clear stop when the page can't be unpinned.
- The expected files for a short chat and for stopping early.

Version 0.5.0, which saves separate files instead of a ZIP, has only been tested against the mock so far.

Version 0.5.1 copies the folder path to the clipboard. It was tested against the mock in headless Edge 159:
- A complete capture and a partial one each left the folder's exact full path on the clipboard.
- A capture stopped before its first frame left the clipboard alone.
- Without the `clipboardWrite` permission, the card said the copy failed and every file was still saved.

**Not tested yet:** Chrome, display scaling, zoom, light mode, very image-heavy chats, and on the real page, recovering after ChatGPT pulls the page back down.

## Limitations

- ChatGPT's page changes over time. The selectors are at the top of `page.js`.
- The start counts as reached once nothing older has loaded for 8 seconds. If a batch takes longer (a slow connection, or ChatGPT failing to load it), the capture starts below the true start and still says `complete`. Check that the first frame is the start you expect.
- If ChatGPT keeps the page pinned to the bottom no matter what, the capture stops with "Could not scroll up to the start of the conversation". Scroll up a little with the mouse wheel, then start again.
- Collapsed content (e.g. "Worked for 16s", "show more") is not expanded.
- A code block's header bar stays pinned at the top of the panel, so it can cover about the first 45 px of a frame. Those lines also appear in full at the bottom of the previous frame.
- Text can be drawn with coloured (ClearType) edges in one frame and plain gray edges in the next. It's the same text in the same place.
- If the browser stops the extension's background worker mid-capture, the frames already saved stay in the folder, but there is no `manifest.json` or log.
- Screenshots may contain personal data; check them before sharing.
