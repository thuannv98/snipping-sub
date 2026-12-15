# Hardsub subtitle translation (Chrome extension)

Chrome extension (Manifest V3, WXT, TypeScript) that translates subtitles burned into a video into Vietnamese. It fast-forwards the video to scan it, reads every subtitle with on-device OCR along with its timestamp, translates the whole episode with a language model in a few calls, then shows the translation in step with the video clock. Each user brings their own API key. There is no server.

Status: version 0.4.0, the start of M1. Scanning works (tested on Douyin by the author); the translation overlay content script exists but is not wired to the scan yet (A-05), and per-video storage is not built yet. The plan is in `docs/SPEC.md`, the task list in `docs/ISSUES.md`, and the handover notes in `docs/HANDOFF.md`.

## Run

Needs Node 22.15 or later (CI uses Node 24).

```bash
npm install     # postinstall copies the onnxruntime-web WASM files into public/ort (about 88 MB, not in git)
npm run build   # output in .output/chrome-mv3
npm run dev     # or run WXT in dev mode
```

Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick `.output/chrome-mv3`. After rebuilding, press the extension's reload button.

## Use (interim popup)

The popup is a measuring tool from the prototype and will be rewritten in A-08.

1. Open a video with burned-in Chinese subtitles.
2. Click the extension icon, then **Mở khung hình**. The popup shows a capture of the tab.
3. Drag on the image to select the subtitle region, then click **Đóng khung hình**.
4. Move the video to where the scan should start, keep the tab in front, choose a rate and click **Quét**. The video is muted while scanning and returned to its position, rate and sound afterwards. The popup can be closed; reopen it to see progress.
5. **Chép kết quả quét** copies the results. **Đưa sang trang thử dịch** sends the lines to the batch translation bench page.

Logs: `chrome://extensions` > the extension > **Inspect views: offscreen.html** > Console.

## Checks

```bash
npm run typecheck   # tsc (TypeScript 7)
npm run lint        # ESLint + Prettier check (npm run format fixes)
npm test            # Vitest unit tests: tests/unit
npm run test:e2e    # Playwright: tests/e2e, page scripts and the built overlay on mock pages (builds first)
```

`npm run test:e2e` uses Playwright's Chromium. If it is missing, run `npx playwright install chromium`.

`spike-tests/` holds M0 scripts that are not part of the test suites yet: `mock.mjs` (mock LLM server, to become a test fixture in A-04), `bench-test.mjs` and `smoke.mjs` (load the built extension in headless Chromium; run after `npm run build`).

## Layout

| Path                        | Contents                                                                                 |
| --------------------------- | ---------------------------------------------------------------------------------------- |
| `entrypoints/background.ts` | Message routing, tab capture, injecting the page scripts                                 |
| `entrypoints/offscreen/`    | Stream capture, frame queue, OCR; calls the pure modules below                           |
| `entrypoints/popup/`        | Interim popup                                                                            |
| `entrypoints/bench/`        | Translation bench page (tool, not a feature)                                             |
| `lib/page-scan.ts`          | Functions injected into the video page: pick the video, fast-forward, pin the rate, stop |
| `lib/types.ts`              | Shared data contract for M1                                                              |
| `lib/captions.ts`           | Merge OCR readings into subtitle lines (pure)                                            |
| `lib/band.ts`               | Subtitle band filter, run after the scan (pure)                                          |
| `lib/recall.ts`             | Compare a scan against a baseline scan (pure)                                            |
| `lib/similarity.ts`         | Levenshtein similarity                                                                   |
| `lib/llm.ts`                | Gemini, Anthropic and OpenAI-compatible calls                                            |
| `fixtures/`                 | Real scan and translation output from M0                                                 |
| `tests/support/`            | Test helpers: reader for `fixtures/scan-*.txt`, synthetic OCR readings                   |

## Known limits

- The selected region is relative to the tab capture, not the video element. Resizing the window or going fullscreen means selecting again.
- Only text segments containing Chinese characters are kept.
- The build is about 120 MB because it ships every onnxruntime-web WASM variant.
- Model names and prices in `lib/llm.ts` come from aggregator sites and have not been checked against the official pages.
