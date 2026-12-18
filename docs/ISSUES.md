# Chia việc M1

Mục tiêu M1: tác giả xem trọn ba tập phim khác nhau trên Douyin mà không cần mở công cụ nào khác. Đọc `docs/HANDOFF.md` trước.

**Trạng thái:** mọi việc đã xong, H-02 nghiệm thu ngày 18/12/2026. Kết quả ở `docs/SPEC.md`, mục "Kết quả đo đến nay"; ứng viên cho M2 ở mục "Kế hoạch" của cùng tệp.

## Cách đọc mỗi việc

- **Người làm.** `Agent` nếu mọi điều kiện xong đều kiểm được bằng máy (test, build, typecheck). `Người` nếu phải nhìn trên Douyin thật. Việc có cả hai phần thì agent làm tới hết phần máy kiểm rồi dừng, ghi rõ phần chờ người kiểm.
- **Xong khi.** Danh sách kiểm được. Không đạt hết thì chưa xong.
- **Không làm.** Ranh giới, để hai agent chạy song song không giẫm lên nhau.

## Thứ tự và phụ thuộc

| Việc | Tên | Người làm | Cần xong trước | Chạy song song với |
| --- | --- | --- | --- | --- |
| H-01 | Tạo repo, đưa mã bản thử vào | Người | | |
| A-01 | Nền móng: kiểu dùng chung, test, CI, gỡ mã đã loại | Agent | H-01 | |
| A-02 | Tách logic gộp câu ra khỏi offscreen, viết test từ dữ liệu thật | Agent | A-01 | A-03, A-06, A-07 |
| A-03 | Kho lưu trữ: tập phim, vùng, cài đặt | Agent | A-01 | A-02, A-06, A-07 |
| A-04 | Dịch vụ dịch cả lô | Agent | A-03 | A-02, A-06, A-07 |
| A-05 | Điều phối một mạch: quét, dịch, sẵn sàng | Agent + Người | A-02, A-03, A-04 | A-06, A-07 |
| A-06 | Lớp phủ bản dịch theo đồng hồ video | Agent + Người | A-01 | A-02, A-03, A-04, A-07 |
| A-07 | Chọn vùng phụ đề ngay trên trang | Agent + Người | A-01 | A-02, A-03, A-04, A-06 |
| A-08 | Popup và màn hình cài đặt | Agent | A-05 | A-09 |
| A-09 | Lọc nhiễu sau quét | Agent | A-02 | A-08 |
| H-02 | Nghiệm thu M1 trên ba tập phim | Người | tất cả | |

Điểm dễ xung đột: A-02 và A-05 cùng sửa `entrypoints/offscreen/main.ts`, nên A-05 chỉ bắt đầu sau khi A-02 đã gộp. A-06 và A-07 đều tạo content script: A-06 sở hữu `entrypoints/overlay.content/`, A-07 sở hữu `entrypoints/region.content/`, phần dùng chung để ở `lib/video-target.ts` do việc nào tới trước tạo.

---

## H-01. Tạo repo, đưa mã bản thử vào

**Người làm:** Người.

- Tạo repo, giải nén gói bàn giao vào, commit đầu tiên giữ nguyên trạng.
- Thêm `.gitignore`: `node_modules`, `.output`, `.wxt`, `public/ort`.
- Giữ một key Gemini trên máy để nghiệm thu. Không đưa key vào repo hay vào biến môi trường của CI.

**Xong khi:** `npm install && npm run build` chạy được trên máy tác giả từ bản clone mới.

---

## A-01. Nền móng

**Người làm:** Agent.

- Tạo `lib/types.ts` đúng theo mục "Hợp đồng dữ liệu dùng chung" của `HANDOFF.md`.
- Thêm Vitest, ESLint, Prettier. Script `npm test`, `npm run lint`.
- CI (GitHub Actions): typecheck, lint, test, build. Không cần `public/ort` để test.
- Gỡ chế độ thời gian thực và mọi thứ dính Translator API của Chrome: vòng `tick`/`runOcr`, hàng đợi dịch từng câu, các nút thử Translator, các hàm `createZhViTranslator`, `probeTranslator`, `describeReport`, `SAMPLE_ZH`.
- Đổi tên gói và tên extension khỏi "spike". Phiên bản 0.4.0.
- Chuyển `spike-tests/page-test.mjs` và `slow-test.mjs` thành test Playwright chạy được bằng `npm run test:e2e`, bỏ đường dẫn tuyệt đối. Tách `pageScan`, `pagePin`, `pageScanStop` ra `lib/page-scan.ts` để test nhập thẳng, không cần bản sao `pagefn.ts`. Ba hàm này phải vẫn tự chứa (không tham chiếu gì bên ngoài thân hàm) vì chúng được tiêm vào trang.

**Xong khi:**

- CI xanh trên nhánh chính.
- `npm run test:e2e` chạy lại được ba ca đã có: trang tự đặt lại tốc độ (không khoá thì 1x, có khoá thì đủ tốc độ yêu cầu), video được trả về vị trí và tốc độ ban đầu, máy chủ tải chậm thì tool tự hạ tốc và không có đoạn mất hình.
- Tìm trong mã không còn chữ `Translator`.
- Lượt quét (nút Quét trong popup cũ) vẫn build và chạy như trước.

**Không làm:** không đổi hành vi quét, không viết lại popup.

---

## A-02. Tách logic gộp câu, viết test từ dữ liệu thật

**Người làm:** Agent.

Logic biến các lần đọc OCR thành danh sách câu đang nằm lẫn trong `entrypoints/offscreen/main.ts`. Tách thành mô-đun thuần, không đụng tới DOM hay `chrome`.

- `lib/captions.ts`: `sameCaption`, `feedReading`, `closeCaption`, và một lớp hoặc hàm nhận dòng `{ vt, text }` rồi trả `Cue[]`.
- `lib/band.ts`: `refineByBand`.
- `lib/similarity.ts`: `similarity` (đang ở `lib/messages.ts`).
- `lib/llm.ts` giữ nguyên, thêm test cho `parseBatch`, `badOutput`, `buildBatchMessage`.
- Viết trình đọc cho định dạng trong `fixtures/` (mỗi dòng: bắt đầu, kết thúc, số lần đọc, chữ) để dùng trong test.

**Xong khi:**

- `offscreen/main.ts` chỉ còn chụp hình, hàng đợi, gọi OCR và gọi các mô-đun trên.
- Test đơn vị cho từng hàm, gồm các ca thật: hai lần đọc giống nhau 0,92 thì gộp, giống 0,22 thì tách, hai câu cùng độ dài khác một chữ thì gộp, câu một chữ dưới 0,4 giây bị bỏ.
- Test so khớp trên fixtures: lấy lượt 4x trong `scan-0.3.7-4x-8x-16x.txt` làm mốc, hàm so khớp (chuyển từ `describeScan` trong `entrypoints/popup/main.ts` sang `lib/recall.ts`) cho lượt 8x kết quả 55/55 và lượt 16x 53/55, đúng như số đã đo.
- Không đổi hành vi: cùng đầu vào cho cùng đầu ra với mã cũ.

**Không làm:** không thêm bộ lọc mới (đó là A-09).

---

## A-03. Kho lưu trữ

**Người làm:** Agent.

`lib/store.ts`, bọc `chrome.storage.local`, nhận một giao diện lưu trữ để test bằng bản giả.

- `episodeKey(url)`: Douyin lấy mã video từ đường dẫn `/video/<id>` hoặc tham số `modal_id`; YouTube lấy tham số `v`; trang khác lấy origin cộng đường dẫn, bỏ tham số và phần sau dấu thăng.
- Tập phim: `getEpisode`, `putEpisode`, `listEpisodes`, `deleteEpisode`. Giữ tối đa 50 tập, xoá tập cũ nhất theo `scannedAt` khi vượt. Con số 50 là mặc định tạm, tác giả chưa chốt.
- Vùng phụ đề theo origin: `getRegion`, `putRegion`.
- Cài đặt: `getSettings` (có mặc định), `putSettings`.
- API key: `getKey(provider)`, `putKey(provider, key)`, lưu riêng khỏi cài đặt. Không hàm nào khác trả key ra.

**Xong khi:**

- Test đơn vị cho `episodeKey` với ít nhất: hai dạng địa chỉ Douyin, YouTube dạng `watch?v=` và `youtu.be/`, một trang lạ, cùng một video với tham số theo dõi khác nhau cho cùng khoá.
- Test xoá tập cũ khi vượt giới hạn.
- Test xác nhận `getSettings` và `listEpisodes` không chứa key.

**Không làm:** không dùng `storage.sync`, không xin quyền `unlimitedStorage`.

---

## A-04. Dịch vụ dịch cả lô

**Người làm:** Agent.

`lib/translate.ts`, chạy trong service worker, dựa trên `callLlm` và chế độ cả lô đã có ở trang thử.

- Đầu vào: `Cue[]` và cài đặt. Đầu ra: `Cue[]` đã điền `text`, cùng danh sách lỗi theo dòng.
- **Chỉ gửi chữ gốc.** Không gửi mốc thời gian hay số lần đọc (bản thử đã gửi nhầm, xem `fixtures/batch-translate-55-lines.txt`).
- Chia lô theo số câu (mặc định 150 câu một lô). Lô sau kèm 5 câu cuối của lô trước làm ngữ cảnh, đánh dấu rõ là không cần dịch lại.
- Kiểm tra đầu ra bằng `parseBatch` và `badOutput`. Dòng thiếu hoặc hỏng thì gom lại gửi một lượt nữa, kèm các câu lân cận làm ngữ cảnh. Sau lượt đó vẫn hỏng thì để trống `text` và báo trong danh sách lỗi.
- Lỗi 5xx hoặc mất mạng: thử lại sau 2 giây và 6 giây. Lỗi 4xx: dừng ngay. Phân loại thành mã lỗi: `no-key`, `bad-key`, `quota`, `network`, `provider`.
- Sửa câu lệnh hệ thống `BATCH_SYSTEM`: thêm lời dặn rằng phụ đề có thể chứa chữ bị đọc sai hoặc chữ thay thế để né kiểm duyệt, và phải dịch theo nghĩa hợp ngữ cảnh. Không nêu ví dụ lấy từ một bộ phim cụ thể.
- Báo tiến độ qua một hàm gọi lại (số lô xong trên tổng số lô).

**Xong khi:**

- Test với máy chủ giả (chuyển từ `spike-tests/mock.mjs`): dịch đủ 55 câu trong một lần gọi; 200 câu thì đúng hai lần gọi; máy chủ trả thiếu một dòng thì có đúng một lần gọi bù và dòng đó được điền; 503 hai lần rồi thành công; 401 thì dừng với mã `bad-key`; 429 thì `quota`.
- Test xác nhận thân lời gọi không chứa chuỗi dạng `0:01.2`.
- Test xác nhận thông báo lỗi và log không chứa key.

**Chờ người kiểm:** chạy trên 55 câu thật bằng key Gemini, đọc xem hai câu có chữ `三` (`慧娘就三了是你`, `咒三了慧娘`) đã ra nghĩa "chết" chưa.

**Không làm:** không thêm bảng tên riêng, không gọi từng câu.

---

## A-05. Điều phối một mạch

**Người làm:** Agent, có phần chờ người kiểm.

Hiện lượt quét dừng ở danh sách câu trong popup. Việc này nối thành một mạch do service worker điều khiển.

- Máy trạng thái `JobState`: `idle` → `scanning` → `translating` → `ready`, hoặc `error` từ bất kỳ bước nào. Lưu trong `storage.session` để service worker ngủ rồi thức dậy vẫn biết đang ở đâu.
- Bắt đầu: tính `episodeKey`. Đã có tập đủ bản dịch thì nhảy thẳng tới `ready`. Có câu quét mà chưa dịch xong thì nhảy tới `translating`.
- Quét từ vị trí hiện tại tới hết video (bản thử quét theo số giây cố định). Lấy vùng phụ đề từ kho, quy đổi từ tỉ lệ của thẻ video sang toạ độ khung chụp.
- Quét xong thì lưu tập phim (kèm `holes` và `scanRate`) trước khi dịch, để lỗi dịch không bắt quét lại.
- Dịch bằng A-04, lưu sau mỗi lô.
- Xong thì gửi danh sách câu cho content script của tab đó (A-06).
- Dừng giữa chừng: trả video về như cũ, về `idle`, giữ lại phần đã lưu.
- Đóng popup bất cứ lúc nào cũng không ảnh hưởng.

**Xong khi (máy kiểm):**

- Test đơn vị cho máy trạng thái: đủ các chuyển tiếp, kể cả ba đường tắt khi đã có dữ liệu và đường lỗi ở từng bước.
- Test xác nhận lỗi ở bước dịch vẫn để lại tập phim có câu quét trong kho.
- Build và typecheck xanh.

**Chờ người kiểm:** trên Douyin, bấm một lần, đóng popup, mở lại thấy tiến độ, cuối cùng về `ready`. Tải lại trang rồi bấm lại thì sẵn sàng ngay, không quét lại.

**Không làm:** không quét bù đoạn mất hình (M2), không làm giao diện ngoài việc phát thông điệp trạng thái.

---

## A-06. Lớp phủ bản dịch

**Người làm:** Agent, có phần chờ người kiểm.

Content script nhận `Cue[]` và vẽ bản dịch lên trang theo đồng hồ video.

- Tìm đúng thẻ video bằng cùng quy tắc với `pageScan` (thẻ nằm dưới vùng phụ đề). Đưa quy tắc đó ra `lib/video-target.ts` dùng chung.
- Mỗi khung hình (`requestVideoFrameCallback`, không có thì `requestAnimationFrame`) lấy `currentTime`, cộng `cueLeadSeconds`, tìm câu chứa thời điểm đó bằng tìm nhị phân, chỉ đụng DOM khi câu đổi.
- Đặt ngay trên hoặc dưới vùng phụ đề, không che chữ gốc. Chữ trắng trên nền đen mờ. Dùng Shadow DOM để CSS của trang không ảnh hưởng.
- Bám theo thẻ video khi cửa sổ đổi cỡ hoặc trang cuộn.
- Phím tắt bật tắt lớp phủ.
- Nhận danh sách câu mới (sau khi dịch xong) mà không cần tải lại trang.

**Xong khi (máy kiểm, Playwright trên trang giả lập với video thử và danh sách câu giả):**

- Ở các thời điểm chọn trước, chữ hiện ra đúng câu, và không hiện gì ở khoảng trống giữa hai câu.
- Tua tới một điểm bất kỳ thì trong vòng 100 ms hiện đúng câu của điểm đó.
- Đổi tốc độ phát sang 2x vẫn đúng câu.
- Tạm dừng thì chữ giữ nguyên.
- Đổi cỡ cửa sổ thì lớp phủ vẫn nằm trong khung thẻ video.
- Gỡ lớp phủ thì không còn phần tử hay hàm lắng nghe nào sót lại.

**Chờ người kiểm:** trên Douyin, chữ có khớp lời thoại không, `cueLeadSeconds` 0,2 đã vừa chưa, lớp phủ có bị giao diện của Douyin che không.

**Không làm:** chưa cần chế độ toàn màn hình (M2).

---

## A-07. Chọn vùng phụ đề trên trang

**Người làm:** Agent, có phần chờ người kiểm.

Thay cách kéo trên ảnh thu nhỏ trong popup.

- Lệnh từ popup hoặc phím tắt bật chế độ chọn: phủ mờ trang, người dùng kéo một hình chữ nhật, Enter để nhận, Esc để huỷ.
- Lưu thành `RegionFrac` theo khung thẻ video, theo origin (A-03).
- Lần sau vào cùng trang thì dùng lại, có nút chọn lại.
- Hiện viền vùng đã chọn trong vài giây sau khi nhận.

**Xong khi (máy kiểm, Playwright):**

- Kéo một hình chữ nhật biết trước trên trang giả lập thì giá trị lưu khớp tỉ lệ mong đợi, sai số dưới 1%.
- Đổi cỡ cửa sổ rồi đọc lại vùng thì vẫn trùng cùng chỗ trên video.
- Esc không lưu gì và gỡ sạch lớp chọn.
- Vùng nằm ngoài thẻ video thì bị từ chối kèm thông báo.

**Chờ người kiểm:** trên Douyin, lớp chọn có nhận được chuột không (trang có thể chặn sự kiện), và vùng lưu có cho ảnh OCR đúng chỗ không.

---

## A-08. Popup và màn hình cài đặt

**Người làm:** Agent.

Viết lại popup từ đầu, bỏ giao diện đo đạc.

- Một nút chính đổi theo trạng thái: "Quét và dịch", "Dừng", "Đã sẵn sàng".
- Thanh tiến độ cho từng giai đoạn, lấy từ `JobState`.
- Lỗi hiện bằng câu thường, nói rõ việc cần làm. Ví dụ `no-key`: "Chưa có API key. Mở Cài đặt để nhập."
- Cài đặt: nhà cung cấp, mô hình, key (ô dạng mật khẩu, có nút thử key), tốc độ quét (4x hoặc 8x), nút chọn lại vùng, danh sách tập đã lưu kèm nút xoá.
- Một mục gấp lại "Chẩn đoán" hiện dòng ghi chú của lượt quét gần nhất và nút chép.
- Trang thử dịch (`entrypoints/bench`) giữ lại làm công cụ phát triển, chỉ mở được từ mục Chẩn đoán.

**Xong khi:**

- Test thành phần: mỗi `JobPhase` cho đúng nhãn nút và trạng thái bật tắt; mỗi mã lỗi cho đúng thông báo.
- Sau khi lưu, key không hiện lại dưới dạng chữ thường ở bất kỳ đâu.
- Không còn ô nhập phần trăm vùng, không còn nút thử Translator.

---

## A-09. Lọc nhiễu sau quét

**Người làm:** Agent.

- Bỏ câu một chữ chỉ được đọc một lần.
- Khi hai lần đọc của cùng một câu khác độ dài, ưu tiên lần đọc xuất hiện nhiều hơn; hoà thì lấy lần ngắn hơn nếu bỏ bớt chữ ở lần dài sẽ ra đúng lần ngắn (ca thật: `拦住她` và `拦佳住她`).
- Gộp hai câu liền nhau có cùng chữ khi khoảng hở giữa chúng dưới 0,3 giây.

**Xong khi:**

- Trên lượt 8x của `scan-0.3.7-4x-8x-16x.txt`, dòng `元` biến mất và vẫn còn đủ 55 câu khớp mốc.
- Test đơn vị với các lần đọc tự dựng: ba lần đọc `拦住她`, `拦佳住她`, `拦住她` cho ra `拦住她`; một lần `拦住她` và một lần `拦佳住她` cũng cho ra `拦住她`. Fixtures chỉ có chữ sau khi bỏ phiếu nên không dùng được cho ca này.
- Không câu nào trong lượt 4x bị bỏ nhầm.
- Trên lượt 1x của `scan-0.3.6-1x-4x-8x-16x.txt`, hai câu `怎么` liền nhau (60,4 và 60,9 giây) được gộp làm một.

---

## H-02. Nghiệm thu M1

**Người làm:** Người.

Xem trọn ba tập phim khác nhau trên Douyin, trong đó một tập dài trên 5 phút. Ghi cho mỗi tập:

| Mục | Ghi gì |
| --- | --- |
| Thời gian chờ | Từ lúc bấm tới lúc sẵn sàng, và độ dài tập |
| Dòng chẩn đoán | Chép nguyên văn |
| Câu sót | Số câu thấy trên hình mà không có bản dịch |
| Câu dịch sai | Số câu phải đoán nghĩa, kèm vài ví dụ |
| Lệch thời gian | Chữ hiện sớm hay trễ, ước chừng bao nhiêu |
| Việc phải làm tay | Bất cứ lúc nào phải mở công cụ khác hoặc tải lại trang |

**Xong khi:** cả ba tập xem hết mà không phải làm tay bước nào. Số liệu được chép vào mục "Kết quả đo" của `docs/SPEC.md`.

---

## Sau M1 (chưa cắt việc)

Cắt thành việc cụ thể sau khi có kết quả H-02, vì thứ tự ưu tiên phụ thuộc vào lỗi nào gặp nhiều nhất.

- **M2, bền:** quét bù các đoạn trong `holes`; chế độ toàn màn hình; YouTube và tiếng Anh; phụ đề hai dòng; kiểm lại API của Gemini đang dùng có bị thay thế không; đối chiếu tên mô hình và giá với trang chính thức.
- **M3, chia sẻ:** hướng dẫn lấy key; chỉ đóng gói biến thể WASM đang dùng; thử trên một máy không có WebGPU; trang giới thiệu và quyền riêng tư.
