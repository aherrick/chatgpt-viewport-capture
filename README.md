# ChatGPT Viewport Capture

A small, dependency-free Manifest V3 extension for Chrome and Microsoft Edge. It scrolls a ChatGPT conversation from the top to the bottom and screenshots each screenful, cropped to the conversation column. The screenshots, the full-size images shown in the conversation and the files the chat created, such as an `index.html` it built, are saved together in one ZIP in your Downloads. Screenshots and images are numbered in reading order, so the ZIP is ready to hand to another LLM. Screenshots are not stitched into one giant image.

Everything runs locally: no telemetry, API keys or third-party libraries. The only network requests go to ChatGPT itself, for the full-size images and the files in the conversation, the same requests the page makes when you open or download them. It has no host permissions. It only runs on chatgpt.com, when you click it.

## Install

1. Download the latest `chatgpt-viewport-capture-*.zip` from [Releases](../../releases) and unzip it. Or clone this repo.
2. Open `edge://extensions` (Chrome: `chrome://extensions`) and turn on Developer mode.
3. Choose **Load unpacked** and select the folder that contains `manifest.json`. After updating the files, click the extension's reload button.

## Use

1. Open a finished conversation on `https://chatgpt.com/`, not one that is still generating.
2. Click the toolbar icon. First it scrolls up to the start of the conversation the way you would. It goes a screen at a time, pausing while ChatGPT loads older messages, until it can't go any higher. A long chat can take a minute or more. Then it takes screenshots from the top down.
3. A small card at the top of the page shows progress, and the toolbar badge shows how many screenshots it has taken. Stay on the tab, and don't scroll, resize or toggle the sidebar until it finishes. To keep working meanwhile, drag the ChatGPT tab into its own window and keep that window at least partly visible. If the window is minimized or completely covered, the browser stops drawing it. The capture then pauses, and the icon shows **WAIT**, until the window is visible again.
4. Click **Stop** on the card, or the toolbar icon, to stop early. Your scroll position and the page's look are restored either way.
5. After the last screenshot it adds the files the chat created, which takes a few seconds. Once the screenshots are done you can switch tabs; this step carries on without the screen. Then it saves the ZIP.
6. When it's done, the ZIP's full path is on the clipboard, replacing whatever was there. Paste it into a file picker to attach the ZIP to another chat, say. This happens for a partial capture too, but not when nothing was saved. You can also click **Show ZIP** on the card, or open `Downloads/ChatGPT-Capture/`.

Nothing is saved until the end. Everything is held in memory and saved as one ZIP, so the browser's download list shows a single download. If your browser is set to ask where to save each file, it asks once, for the ZIP. The path is copied only if you choose a place within 5 seconds.

## What you get

One ZIP, `Downloads/ChatGPT-Capture/<title>_<date>_<time>.zip`, or `…_PARTIAL.zip` if the capture is partial. It contains:

- Screenshots and images, numbered together in reading order from top to bottom, so sorting by name puts them in order: `01-screenshot.png`, `02-image.jpg`, `03-screenshot.png`, … An image comes right after the screenshot where it first appears. Numbers have two digits, or more when a long chat needs them (`001` once there are over 99).
  - **Screenshots** of the conversation. Each one repeats about the last 15% of the previous one, so nothing falls between them. The last one may overlap more, because the scroll stops at the bottom.
  - **Images** shown in the conversation (your uploads and generated images, at least 48 px on screen), as full-size originals. PNG and JPEG are kept as they are, WebP and GIF become PNG, and anything the browser can't decode is kept as it is.
- `files/`: the files the chat created and linked in its replies, byte for byte, with their own names. These are files ChatGPT's code tool wrote, for example `index.html`, a CSV, a ZIP or a chart it saved. A reply shows them as links and file cards, such as "Open or download index.html". Folders are kept: `/mnt/data/site/style.css` becomes `files/site/style.css`, so files that refer to each other still work. If several replies link different versions of the same file, the newest keeps the name and older ones are saved as `index (version 1).html` and so on. A partial capture saves only the files linked from the replies it captured. If you stop a capture yourself, it saves none.
- `manifest.json`:
  - the title, URL and capture time
  - `status`: `complete`, or `partial` with a `reason`
  - each screenshot's scroll offset, size and `overlapWithPrevious`, the overlap actually measured
  - each image, with the screenshot it follows (`after`) and whether it came from you or ChatGPT
  - each file the chat created, with its original path, type and size, and the replies that link it: the link text and the first and last screenshot showing each reply (just one when a single screenshot shows it). `fileErrors` lists any that could not be saved, and why.
- `capture-log.txt`: a timestamped log of the run. Screenshots and images appear as `#1`, `#2`, …, the numbers in their file names. The same lines appear live in the extension's service worker console.
- `PARTIAL.txt`, only if the capture is partial, saying why. A capture is partial if it didn't reach the bottom: you stopped it, switched tabs, navigated, hit an error or hit the limit of 500 screenshots or 1 GiB. It is also partial if a screenshot may have a gap, or if the first screenshot isn't the top of the conversation. If nothing was captured, nothing is saved.

## How it works

- **Finding the conversation.** ChatGPT scrolls an inner panel, not the page: `[data-app-action-timeline-scroll]` in the current layout, with the column `[data-rail-chat-transcript]` and turns `[data-turn-key]`. The older `[data-message-author-role]` layout still works. If none of these are found, capture stops with an error instead of guessing.
- **Scrolling up to the start.** ChatGPT loads older messages a batch at a time as you scroll up. It also keeps a chat pinned to the bottom until you scroll up yourself, so jumping straight to the top gets thrown back down. The extension scrolls up like a person instead:
  - It sends the mouse-wheel event a real scroll makes, and takes a small first step.
  - Then it climbs most of a screen every 0.4 s.
  - At the top it keeps nudging until nothing older has loaded for 8 seconds, pausing while the window is hidden.
  - If the page keeps being pulled back down, it stops with a message and saves nothing.
- **Content only.** Each screenshot is cropped to the conversation column plus 24 px on each side, allowing for browser zoom and display scaling. The title bar, message box, fades and scroll button are hidden with `visibility: hidden` during capture, and everything is restored afterwards. If the extension stops talking to the page, the page restores itself after 15 seconds.
- **Staying in place.** ChatGPT only keeps the turns near the screen in the page.
  - Before each screenshot the extension waits until the visible part is filled in, then checks the page is where it scrolled it. If ChatGPT moved it, it goes back.
  - It measures the real overlap with the previous screenshot from where each turn's edges moved.
  - It retakes a screenshot whose pixels didn't change after a scroll, because that means the window wasn't redrawn.
- **Numbering.** Each screenshot and each image gets the next number as it is captured, so an image follows the screenshot it first appears in. The file names are given at the end, once the count, and so the number of digits, is known.
- **Files the chat created.** ChatGPT's code tool writes files to `/mnt/data` in its sandbox, and a reply links each one as `sandbox:/mnt/data/<name>`. On the page these links and file cards carry no address. So after the last screenshot the extension asks ChatGPT's own API, as the page's Download button does:
  - It reads the conversation's messages (`/backend-api/conversations/<id>/messages`, or the older `/backend-api/conversation/<id>`) and collects the sandbox links in the replies.
  - For each link it asks `/backend-api/conversation/<id>/interpreter/download` for a signed download link on chatgpt.com. It downloads the file from that link inside the ChatGPT tab, with the page's cookies as the page's Download button does. If ChatGPT refuses, it tries once more with your session's access token. Then it passes the file on in 8 MB pieces to go into the ZIP. If a file can't be downloaded, `fileErrors` gives the status and ChatGPT's reason.
  - ChatGPT's API needs your session's access token. The extension reads it inside the page from `chatgpt.com/api/auth/session`, the page's own session endpoint, and sends it only to chatgpt.com. It is never stored or saved.
  - To tie each file to its screenshots, it notes which replies each screenshot shows, from the message IDs on the page.
- **One ZIP.** A hidden extension page holds the screenshots, images and files until the end, then builds the ZIP. Entries are stored without compression (PNG and JPEG are already compressed) and their names are marked as UTF-8, so a file named `résumé.txt` unzips as written. A capture stops at 500 screenshots or 1 GiB, well under the ZIP format's 4 GiB limit.
- **Timing.** It waits 850 ms after each scroll, since Chromium allows at most 2 captures per second, plus up to 4 s for turns and images to render. That comes to about 2 seconds per screenshot.
- **Safety.** The active tab and its URL are checked before and after every screenshot. Capture stops on a tab switch, navigation, tab close or window resize, so another tab is never saved.

## Files

- `manifest.json`: permissions `activeTab`, `scripting`, `downloads`, `offscreen` and `clipboardWrite`.
- `background.js`: toolbar button, capture loop, numbering, status and saving.
- `page.js`: runs in the ChatGPT tab. It finds the panel, measures the crop, hides and restores overlays, and draws the progress card.
- `files.js`: runs in the ChatGPT tab. It finds the files the chat created, gets their download links through ChatGPT's API and downloads them. It also picks each file's name in the ZIP.
- `offscreen.html` / `offscreen.js`: a hidden extension page that crops each screenshot, holds everything for the ZIP and builds it, holds the ZIP until its download finishes, and copies its path to the clipboard. A service worker can do none of this: it can't create the download URLs that larger files need, and it has no clipboard.
- `zip.js`: a minimal ZIP writer.
- `.github/workflows/release.yml`: when a push to `main` brings a new version in `manifest.json`, packages the extension and publishes a GitHub release tagged with it, such as `v1.0.0`. A push that leaves the version unchanged publishes nothing.

## Testing

**On the real ChatGPT page (Edge 159, Windows, November 2026):**
- **Long chat:** a scheduled-task chat started at 3,132 px. Scrolling up took 61 s and loaded it to 160,563 px. The capture produced 149 screenshots, from the first message (checked by scrolling up by hand) to the final reply, and was complete. Every seam overlapped by 197 px, and no seam was shifted when compared pixel by pixel. That was version 0.4.6. Versions up to 0.4.5 jumped to the top instead of scrolling up, and saved only the bottom screenshot of this chat.
- **Other chats:** a 28,360 px chat with 11 uploaded screenshots gave 26 screenshots and all 11 originals. A 12,676 px chat with code blocks and tables was also complete. Both runs used earlier versions.

**Against a mock chat in headless Edge:** the real extension code ran against a chat that loads older messages on scroll, renders turns only near the screen, and stays pinned to the bottom. Every screenshot was checked line by line. Results:
- Complete captures with no gaps when the page was pinned in several different ways and when batches were slow (6 s each).
- A pause and resume when the window was minimized while scrolling up.
- Recovery when the page was re-pinned mid-capture.
- A clear stop when the page can't be unpinned.
- The expected files for a short chat and for stopping early.

Versions 0.5.0 to 0.6.0 saved separate files to a folder instead of a ZIP. Version 0.5.1 added copying the path to the clipboard, tested against the mock: a complete and a partial capture each left the exact full path on the clipboard, a capture stopped before its first screenshot left the clipboard alone, and without the `clipboardWrite` permission the card said the copy failed.

Version 0.6.0 added the files the chat created. It was tested on the real ChatGPT page (Edge 159, Windows, December 2026) with a 22,964 px chat. In that chat ChatGPT built a landing page and linked five files from two replies: `index.html` and four PNGs.
- The capture was complete: 21 screenshots, 8 generated images and all five files with their own names. `index.html` was byte for byte the file ChatGPT's own Download button saves. The manifest tied each file to the screenshots showing the reply that links it.
- Switching tabs after screenshot 19 gave a partial capture with only the one file linked from the reply in screenshot 19.
- Stopping after screenshot 3 saved no files, and the log says why.
- These runs kept the test window drawing while covered (`--disable-backgrounding-occluded-windows`) and started the capture through a test hook instead of a toolbar click.
- Unit tests of `files.js` used ChatGPT's real API responses for that chat, served by a mock. They covered paging, the older endpoint, partial captures, link formats, versions and unsafe file names.

Version 0.7.0 saves one ZIP again, with screenshots and images numbered in one sequence. It was tested in headless Edge 159 against a new mock chat that also serves the ChatGPT API endpoints used for the chat's files:
- **Complete capture:** 10 screenshots and 3 images, numbered `01` to `13` with each image right after the screenshot showing it. The PNG and JPEG were byte for byte the originals, a WebP became PNG, and a 16 px icon was skipped.
- **Files the chat created:** all were byte for byte the originals, including a 20 MB file passed on in three pieces and `résumé.txt`. A missing file was listed in `fileErrors`, and a file linked from two replies listed both.
- **Clipboard:** it held the ZIP's full path.
- **Stopping after screenshot 3** gave `…_PARTIAL.zip` with `PARTIAL.txt` and no files.
- **Switching tabs after screenshot 7** gave a partial ZIP that still had the files linked from the reply it captured.
- **The ZIP itself:** Python's `zipfile` and .NET's `ZipFile` read it, names included.

On the real ChatGPT page, version 0.7.0 captured an 11,607 px chat completely: 11 screenshots numbered `01` to `11`. But downloading the `index.html` the chat had created failed with HTTP 403. Version 0.7.0 downloaded the files the chat created without cookies, and the same request had worked in a test window on Dec 7. Version 0.7.1 sends the page's cookies, retries once with the session token, and records why a file was refused. The mock now refuses one file until the token is sent, and another however it is asked. The first was saved on the retry, and the second was listed with ChatGPT's reason. On the real page, 0.7.1 then saved that chat's `index.html` in the ZIP, with no file errors. In a second chat, it saved a photo uploaded to the chat at full size as `02-image.jpg`, right after `01-screenshot.png`, which shows it, and a 428,926-byte `index.html`. That file's entry listed `03-screenshot.png` twice, because the reply fit in one screenshot; it is now listed once.

**Not tested yet:** Chrome, display scaling, zoom, light mode, very image-heavy chats, and on the real page, recovering after ChatGPT pulls the page back down.

## Limitations

- ChatGPT's page changes over time. The selectors are at the top of `page.js`.
- The start counts as reached once nothing older has loaded for 8 seconds. If a batch takes longer (a slow connection, or ChatGPT failing to load it), the capture starts below the true start and still says `complete`. Check that the first screenshot is the start you expect.
- If ChatGPT keeps the page pinned to the bottom no matter what, the capture stops with "Could not scroll up to the start of the conversation". Scroll up a little with the mouse wheel, then start again.
- Collapsed content (e.g. "Worked for 16s", "show more") is not expanded.
- Only files linked with `sandbox:` links in replies are saved as files. Canvas documents, files you uploaded (other than images) and code in code blocks are not; code blocks are in the screenshots.
- Saving the chat's files depends on ChatGPT's private API, which can change without notice. If it fails, the screenshots and images are still saved, and `fileErrors` in `manifest.json` says what went wrong. ChatGPT may also no longer have a file from an old chat; that is listed there too.
- Photos from web image results, served from `images.openai.com`, can't be saved as full-size originals, because that site doesn't let other pages read them. They are in the screenshots, and the card counts them as images that could not be saved.
- A code block's header bar stays pinned at the top of the panel, so it can cover about the first 45 px of a screenshot. Those lines also appear in full at the bottom of the previous screenshot.
- Text can be drawn with coloured (ClearType) edges in one screenshot and plain gray edges in the next. It's the same text in the same place.
- Everything is held in memory until the ZIP is saved at the end. If the browser stops the extension's background worker mid-capture, or the browser closes, nothing is saved.
- Screenshots may contain personal data; check them before sharing.
