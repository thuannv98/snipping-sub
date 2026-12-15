# Hardsub subtitle translation (Chrome extension)

Chrome extension (Manifest V3, WXT, TypeScript) that translates Chinese subtitles burned into a video into
Vietnamese. It fast-forwards the video once to scan it, reads every subtitle with on-device OCR along with its
timestamp, translates the whole episode with a language model in a few batched calls, then shows the translation
over the video in step with its clock. Each user brings their own API key. There is no server: the only data that
leaves the machine is the subtitle text sent to the provider the user chose.

Status: version 0.4.0, milestone M1. The user interface is in Vietnamese (Chrome i18n); the code is in English. The
spec, task list and handover notes are in `docs/` (in Vietnamese): `docs/HANDOFF.md`, `docs/SPEC.md`,
`docs/ISSUES.md`.

## Build and load

Needs Node 22.15 or later (CI uses Node 24).

```bash
npm install     # postinstall copies the onnxruntime-web WASM files into public/ort (not in git) and runs wxt prepare
npm run build   # output in .output/chrome-mv3
npm run dev     # or run WXT in dev mode
```

Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick `.output/chrome-mv3`. After
rebuilding, press the extension's reload button.

## Use

1. Open a video with burned-in Chinese subtitles and move it to where the scan should start.
2. Pick the subtitle region: click the extension icon, then **Chọn vùng phụ đề**, or press **Alt+Shift+R** on the
   page. Drag a rectangle around the subtitles, Enter accepts, Esc cancels. The region is saved per site, as a
   fraction of the video element, so resizing the window does not invalidate it. **Chọn lại vùng phụ đề** in the
   settings changes it.
3. Open the popup and click **Quét và dịch**. The extension scans from the current position to the end of the video
   (muted and fast-forwarded), translates, and shows the overlay. Keep the tab in front while it scans. The popup can
   be closed: the run lives in the service worker, and reopening the popup shows its progress. **Dừng** stops it, and
   the video is put back where it was (position, rate, sound).
4. **Alt+Shift+T** on the page shows or hides the translation overlay.

Scanned and translated episodes are saved, so starting again on the same video reuses them (up to 50 episodes).

### Settings (in the popup)

- Provider (Gemini, Anthropic, or an OpenAI-compatible API with an optional base URL) and model.
- API key, with **Kiểm tra key** to make one small test call. Keys are stored in `chrome.storage.local` only, one per
  provider, never synced, logged or sent anywhere but that provider.
- Scan rate (4x or 8x).
- **Chẩn đoán** (diagnostics): the last scan's diagnostic line in English (why the scan stopped, the real rate, buffer
  waits, unpainted spans), to copy and send to the developer, and a button that opens the translation bench page
  (a developer tool).

Logs: `chrome://extensions` > the extension > **Inspect views** > service worker or `offscreen.html` > Console.

## Scripts

```bash
npm run typecheck   # tsc
npm run lint        # ESLint + Prettier check (npm run format fixes)
npm test            # Vitest unit tests: tests/unit
npm run test:e2e    # Playwright: tests/e2e, page scripts and the built content scripts on mock pages (builds first)
npm run build       # production build in .output/chrome-mv3
```

`npm run test:e2e` uses Playwright's Chromium. If it is missing, run `npx playwright install chromium`.

`spike-tests/` holds manual scripts from M0 that are not part of the test suites: `smoke.mjs` and `bench-test.mjs`
load the built extension in headless Chromium (run after `npm run build`), `mock.mjs` is a mock LLM server.

## Layout

| Path                           | Contents                                                                                 |
| ------------------------------ | ---------------------------------------------------------------------------------------- |
| `entrypoints/background.ts`    | Service worker: runs the job, routes messages, Alt+Shift+R command                       |
| `entrypoints/offscreen/`       | Tab capture stream, frame queue, OCR (PaddleOCR on onnxruntime-web)                      |
| `entrypoints/popup/`           | Popup: main button, progress, settings, diagnostics                                      |
| `entrypoints/region.content/`  | Content script for picking the subtitle region, injected on demand                       |
| `entrypoints/overlay.content/` | Content script that draws the translation over the video, injected on demand             |
| `entrypoints/bench/`           | Translation bench page (developer tool, not a feature)                                   |
| `lib/job.ts`                   | The one-click job state machine: scan, translate, ready (pure, deps injected)            |
| `lib/job-protocol.ts`          | Popup to service worker messages, job error codes, storage keys                          |
| `lib/scan-driver.ts`           | Chrome side of the scan: probe the page, open the capture, poll OCR, write the diag line |
| `lib/page-scan.ts`             | Functions injected into the video page: pick the video, fast-forward, pin the rate, stop |
| `lib/messages.ts`              | Background to offscreen messages, video clock message, OCR scan settings and result      |
| `lib/capture-region.ts`        | Map the region on the video box to a crop of the capture frame (pure)                    |
| `lib/captions.ts`              | Merge OCR readings into subtitle lines (pure)                                            |
| `lib/band.ts`                  | Subtitle band filter, run after the scan (pure)                                          |
| `lib/denoise.ts`               | Drop broken and stray lines from the finished line list (pure)                           |
| `lib/watermark.ts`             | Watermark filter for text repeated across many lines (pure)                              |
| `lib/translate.ts`             | Batch translation of an episode, retries, error classification                           |
| `lib/llm.ts`                   | Gemini, Anthropic and OpenAI-compatible calls, presets, prompts, output parsing          |
| `lib/key-test.ts`              | The popup's "test key" call                                                              |
| `lib/store.ts`                 | `chrome.storage.local` store: episodes, regions per site, settings, API keys             |
| `lib/overlay.ts`               | Overlay controller used by the overlay content script                                    |
| `lib/overlay-protocol.ts`      | Service worker to overlay messages                                                       |
| `lib/cue-lookup.ts`            | Find the cue for a video time (pure)                                                     |
| `lib/video-target.ts`          | Pick the video element being watched, for content scripts                                |
| `lib/region-ui.ts`             | Region picker controller used by the region content script                               |
| `lib/region-picker.ts`         | `pickRegion(tabId)`: inject the region picker and ask it to pick                         |
| `lib/region-protocol.ts`       | Region picker messages                                                                   |
| `lib/popup-view.ts`            | What the popup shows for a job state (pure)                                              |
| `lib/i18n.ts`                  | `t()`: user-facing text from `public/_locales/vi/messages.json`                          |
| `lib/types.ts`                 | Shared data contract for M1                                                              |
| `lib/recall.ts`                | Compare a scan against a baseline scan (pure, used by tests)                             |
| `lib/similarity.ts`            | Levenshtein similarity                                                                   |
| `lib/dataset.ts`               | Sample OCR lines for the bench page                                                      |
| `public/_locales/vi/`          | All user-facing strings (Vietnamese)                                                     |
| `fixtures/`                    | Real scan and translation output from M0                                                 |
| `tests/unit/`, `tests/e2e/`    | Vitest unit tests, Playwright tests on mock pages                                        |
| `tests/support/`               | Test helpers: reader for `fixtures/scan-*.txt`, synthetic OCR readings                   |
| `docs/`                        | Spec, task list and handover notes (Vietnamese)                                          |

## Known limits

- Only text segments containing Chinese characters are kept.
- Inside an iframe the video box is relative to the iframe, so the crop may be off (flagged in the diagnostic line).
- The build is about 120 MB because it ships every onnxruntime-web WASM variant. The OCR model is downloaded from
  Hugging Face on first use.
- Model names and prices in `lib/llm.ts` come from aggregator sites and have not been checked against the official
  pages.
