# Hardsub subtitle translation (Chrome extension)

Chrome extension (Manifest V3, WXT, TypeScript) that translates Chinese subtitles burned into a video into
Vietnamese. It fast-forwards the video once to scan it, reads every subtitle with on-device OCR along with its
timestamp, translates the whole episode with a language model in a few batched calls, then shows the translation
over the video in step with its clock. Each user brings their own API key. There is no server. What goes over the
network is listed in [PRIVACY.md](PRIVACY.md): the subtitle text sent to the provider the user chose, the OCR model
downloaded from Hugging Face when OCR first starts, and, with dubbing on and an online voice, the translated lines the
browser sends to that voice's vendor (Microsoft or Google).

Status: version 0.4.0. M2 is closed; M3 (Windows and Edge, the first-run guide, packaging and release) is in progress
and waits for acceptance by someone installing it on their own machine. Releases are zips on GitHub, not the Chrome
Web Store. The user interface is in Vietnamese (Chrome i18n); the code is in English. The spec, task lists and handover
notes are in `docs/` (in Vietnamese): `docs/HANDOFF.md`, `docs/SPEC.md`, `docs/ISSUES-M3.md`.

Not open source: all rights reserved, see [LICENSE](LICENSE). Bundled libraries keep their own licenses, see
[THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).

## Cài cho người không rành

Tool chưa có trên Chrome Web Store, nên cài bằng tay từ một tệp zip. Làm một lần, mất khoảng năm phút. Cách này dùng
được cho cả Google Chrome và Microsoft Edge.

**1. Tải và giải nén**

1. Mở trang [Releases](https://github.com/thuannv98/snipping-sub/releases) của tool, chọn bản mới nhất, bấm vào tệp
   có tên dạng `hardsub-translate-...-chrome.zip` để tải về. (Tệp này dùng cho cả Edge.)
2. Giải nén tệp zip: trên Windows, bấm chuột phải vào tệp, chọn **Extract All** (Giải nén tất cả); trên Mac, bấm đúp
   vào tệp.
3. Chuyển thư mục vừa giải nén tới một chỗ cố định, ví dụ `Documents\hardsub-translate`. Đừng xoá hay đổi tên thư
   mục này sau khi cài: trình duyệt chạy tool thẳng từ thư mục đó.

Mở thư mục ra kiểm tra: phải thấy tệp `manifest.json` nằm ngay bên trong. Nếu chỉ thấy một thư mục con, thì thư mục
con đó mới là thư mục cần chọn ở bước sau.

**2. Nạp vào Chrome**

1. Gõ `chrome://extensions` vào thanh địa chỉ rồi nhấn Enter.
2. Bật công tắc **Developer mode** (Chế độ dành cho nhà phát triển) ở góc trên bên phải.
3. Bấm **Load unpacked** (Tải tiện ích đã giải nén), chọn thư mục ở bước 1, bấm **Select Folder** (Chọn thư mục).
4. Bấm biểu tượng mảnh ghép trên thanh công cụ rồi bấm hình ghim cạnh tên tool, để biểu tượng của tool luôn hiện ra.

**2. Hoặc nạp vào Edge**

1. Gõ `edge://extensions` vào thanh địa chỉ rồi nhấn Enter.
2. Bật công tắc **Developer mode** (Chế độ nhà phát triển). Công tắc nằm ở cột bên trái; nếu cửa sổ hẹp, bấm nút ba
   gạch ở góc trên bên trái để thấy cột này.
3. Bấm **Load unpacked** (Tải mục đã giải nén), chọn thư mục ở bước 1.
4. Bấm biểu tượng mảnh ghép trên thanh công cụ rồi bấm hình con mắt cạnh tên tool để hiện nó trên thanh công cụ.

Tên nút trên trình duyệt có thể khác đôi chút tuỳ phiên bản và ngôn ngữ. Nếu không thấy đúng chữ như trên, tìm chữ
"Developer mode" và "Load unpacked".

**3. Bắt đầu dùng**

Lần đầu cài, tool tự mở trang "Hướng dẫn bắt đầu": làm theo đó để lấy API key miễn phí của Google Gemini và dán vào.
Lần đầu quét, tool tải mô hình đọc chữ (vài MB) từ Hugging Face nên cần có mạng.

**Lưu ý**

- Edge có thể hỏi có muốn tắt các tiện ích ở chế độ nhà phát triển không, mỗi khi mở trình duyệt. Chọn giữ lại; nếu
  lỡ tắt, vào lại `edge://extensions` bật tool lên.
- **Cập nhật bản mới:** tải zip mới, giải nén đè vào đúng thư mục cũ (thay các tệp cũ), rồi vào trang tiện ích bấm nút
  tải lại (mũi tên vòng tròn) trên thẻ của tool. Giữ đúng thư mục cũ thì key và các tập đã dịch vẫn còn; nạp từ một
  thư mục khác thì trình duyệt coi đó là một tool mới, phải dán key lại.
- **Gỡ:** vào trang tiện ích, bấm **Remove** (Xoá) trên thẻ của tool, rồi xoá thư mục. Key và các tập đã lưu bị xoá
  theo.

## Build and load

Needs Node 22.15 or later (CI uses Node 24).

```bash
npm install     # postinstall copies the onnxruntime-web WASM files into public/ort (not in git) and runs wxt prepare
npm run build   # output in .output/chrome-mv3
npm run zip     # build, then pack it into .output/hardsub-translate-<version>-chrome.zip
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
4. **Alt+Shift+V** shows or hides the translation overlay. With no translation on the page yet, it shows the saved
   one for the video, like **Hiện bản dịch cũ**.

Keyboard shortcuts are Chrome extension commands, so Chrome owns them: change or clear them at
`chrome://extensions/shortcuts` (the popup's settings list the current keys, with a button to that page).

| Command                      | Suggested key | Does                                                    |
| ---------------------------- | ------------- | ------------------------------------------------------- |
| Show or hide the translation | Alt+Shift+V   | Toggle the overlay; with none, show the saved one       |
| Dubbing on or off            | Alt+Shift+D   | Read the translation aloud, or stop                     |
| Pick the subtitle region     | Alt+Shift+R   | Start the region picker on the tab                      |
| Caption style mode           | Alt+Shift+C   | Move and restyle the translation on the video           |
| Open the popup               | none          | Chrome allows 4 suggested keys; bind one if you want it |

On a Mac, Alt is Option. A key another extension already uses is left empty at install; the popup then says so.
The old Alt+Shift+T is gone: Chrome itself uses it on Windows and Linux (focus the toolbar).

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
npm run test:e2e    # Playwright: everything in tests/e2e, on mock pages (builds first)
npm run test:ext    # Playwright: only tests/e2e/extension*.spec.ts, against the built extension (builds first)
npm run build       # production build in .output/chrome-mv3
npm run zip         # installable zip in .output/
```

`npm run test:e2e` uses Playwright's Chromium. If it is missing, run `npx playwright install chromium`.

`npm run test:ext` loads the built extension in headless Chromium. `extension.spec.ts` checks that the service worker
starts, the offscreen document is created and answers, the ORT files load under the extension CSP, the pages open, and
no error or CSP violation is logged. The `extension-*.spec.ts` files run user journeys (import and edit, retranslate,
provider errors, key safety) against a fake LLM server (`tests/e2e/ext-harness.ts`). `EXT_DIR=<folder>` points it at
another folder, such as an unzipped release zip.

`spike-tests/` holds manual scripts from M0 that are not part of the test suites: `bench-test.mjs` loads the built
extension in headless Chromium (run after `npm run build`), `mock.mjs` is a mock LLM server.

## Release

1. Set the version in `package.json` (the manifest and the zip name take it from there) and commit.
2. Push a tag `v<version>`, e.g. `v1.0.0`. The **Release** workflow (`.github/workflows/release.yml`) checks the tag
   matches `package.json`, runs typecheck, lint and unit tests, builds the zip, runs the smoke test on the unzipped
   zip, and creates a GitHub release with the zip attached.

Package size (C-09, measured 19/12/2026): the build shipped every onnxruntime-web WASM variant (eight files) plus a
second, hashed copy of one of them in `assets/`. It now ships only the two files ORT loads,
`ort-wasm-simd-threaded.jsep.mjs` and `.jsep.wasm`, which serve both the WebGPU and the WASM execution provider. This
was checked in headless Chromium by running OCR on each path and recording the files requested; see
`scripts/copy-ort.mjs`.

|                                        | Before    | After    |
| -------------------------------------- | --------- | -------- |
| Unpacked folder (`.output/chrome-mv3`) | 121.50 MB | 30.31 MB |
| Zip                                    | 29.52 MB  | 7.16 MB  |

## Permissions

| Permission                                                                                               | Why                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tabCapture`                                                                                             | The scan reads the video's frames from a capture stream of the tab (`lib/scan-driver.ts`).                                                                                                                                                       |
| `offscreen`                                                                                              | The capture stream and the OCR run in an offscreen document, which outlives the popup.                                                                                                                                                           |
| `activeTab`                                                                                              | Access to the tab only after the user clicks the icon or presses a shortcut: inject the scan, region picker and overlay scripts, and capture the tab. No standing access to any site.                                                            |
| `scripting`                                                                                              | Inject those scripts into the active tab, and register the overlay script for sites where the user turned on auto-show.                                                                                                                          |
| `storage`                                                                                                | Settings, API keys, saved regions and episodes in `chrome.storage.local`; the running job's state in `chrome.storage.session`. Nothing is synced.                                                                                                |
| `https://huggingface.co/*`, `https://*.huggingface.co/*`, `https://*.hf.co/*`                            | The offscreen document downloads the OCR model from Hugging Face on first run; the download redirects to Hugging Face's file hosts under `hf.co`.                                                                                                |
| `https://generativelanguage.googleapis.com/*`, `https://api.anthropic.com/*`, `https://api.openai.com/*` | The translation providers. The service worker's translate step and the key test (popup, welcome page) call them with the user's key (`lib/llm.ts`); with "Đọc chữ bằng AI qua mạng" on, also to read subtitle images (`lib/cloud-ocr.ts`).       |
| `https://api.speechify.ai/*`                                                                             | Speechify voices for dubbing, only when the user saved a Speechify key and picked a "Speechify" voice. The service worker sends each translated line to be read (`lib/speechify.ts`); the cloud OCR option uses the translation providers above. |
| `https://*/*` (optional)                                                                                 | Not granted at install. Asked for one origin at a time, when the user saves a custom OpenAI-compatible base URL or turns on auto-show for a site.                                                                                                |

The service worker locks `chrome.storage.local` to trusted contexts at start-up, so content scripts (which run in the
web page's process) cannot read the API keys; they ask the service worker for what they need. A scan that did not fit
in a full `chrome.storage.local` is kept in `chrome.storage.session` until it can be saved or the browser closes.

Keyboard shortcuts (`commands`) need no permission.

The bench page (`entrypoints/bench/`) is a developer tool, still in the release build and opened from **Chẩn đoán**.
It needs no permission of its own: it calls the same provider APIs as the translate step and asks for a custom base
URL's origin the same way as the popup (https only; if the request is refused or fails, nothing is sent). Dropping it
would not remove any permission, so it stays.

## Layout

| Path                           | Contents                                                                                 |
| ------------------------------ | ---------------------------------------------------------------------------------------- |
| `entrypoints/background.ts`    | Service worker: runs the job, routes messages and keyboard commands (`lib/commands.ts`)  |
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
| `lib/ad-cue.ts`                | The "[Quảng cáo]" note for ad lines: model answer, stored text, not dubbed (pure)        |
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
| `lib/region-protocol.ts`       | Region picker messages, and `region-get`/`region-put` (its region, via the worker)       |
| `lib/sender-policy.ts`         | Which context may send which message to the service worker and the offscreen document    |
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
- A video inside an iframe: the scan maps it to the tab, but the overlay and the region picker only run in the top
  frame, and a cross-origin iframe is not scanned without a permission for its origin (see `docs/HANDOFF.md`).
- The OCR model is downloaded from Hugging Face on first use, so the first scan needs a network connection.
- Model names and prices in `lib/llm.ts` were checked against the providers' official pages on 18/12/2026 and may
  have changed since.
