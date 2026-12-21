# Bàn giao: extension dịch phụ đề hardsub

Tài liệu này dành cho agent hoặc người nhận việc mà chưa từng thấy cuộc trao đổi trước đó. Đọc theo thứ tự: tệp này, rồi `docs/SPEC.md`, rồi `docs/ISSUES.md`.

## Sản phẩm trong một đoạn

Extension Chrome (Manifest V3, WXT, TypeScript) dịch phụ đề in cứng trên video sang tiếng Việt. Cách làm: tua nhanh video để quét, OCR toàn bộ phụ đề kèm mốc thời gian, dịch cả tập bằng mô hình ngôn ngữ trong vài lần gọi, rồi hiện bản dịch theo đồng hồ video. Mỗi người dùng tự nhập API key. Không có máy chủ.

## Trạng thái mã nguồn

Mã M1 (phiên bản 0.4.0) nằm trên nhánh `dev_m1`. M1 đã nghiệm thu ngày 18/12/2026: tác giả xem trọn ba tập của ba phim trên Douyin ở 8x, kết quả ở mục "Kết quả đo đến nay" của `docs/SPEC.md`. Các lỗi gặp trước nghiệm thu và những việc còn theo dõi ở cuối bảng.

Mã M2 nằm trên nhánh `dev_m2`, chia việc theo `docs/ISSUES-M2.md`. Các việc B-01 đến B-08, B-10 và B-11 đã có mã và test trên trang giả lập. **M2 đã chốt ngày 19/12/2026**: tác giả kiểm trên Douyin và nghiệm thu (kết quả ở mục "Kiểm tra của người cho M2" của `docs/SPEC.md`). Bảng nhân vật (B-05) mặc định tắt. Phần tiếng Anh của B-09 chuyển sang M3. Việc để sau nằm trong mục TODO cuối `docs/ISSUES-M2.md`.

Mã M3 nằm trên nhánh `dev_m3`, chia việc theo `docs/ISSUES-M3.md`. Ngày 19/12/2026 đã gộp C-02, C-05, C-06, C-07, C-08, C-10 (phần chuyển tập) và C-11, có test trên trang giả lập, **chờ người kiểm** trên Douyin, YouTube và Windows. C-03, C-04 chờ số liệu của C-01; C-09 chờ C-03, C-04. Mã, chú thích và commit viết bằng tiếng Anh; chữ hiện cho người dùng là tiếng Việt, nằm trong `public/_locales/vi/messages.json`.

| Phần | Tệp | Trạng thái |
| --- | --- | --- |
| Chụp tab, OCR | `entrypoints/offscreen/main.ts` | Chạy được trên Douyin |
| Gộp câu, lọc dải phụ đề, lọc nhiễu | `lib/captions.ts`, `lib/band.ts`, `lib/denoise.ts` | Logic thuần, có test trên `fixtures/` |
| Chọn thẻ video, tua nhanh, khoá tốc độ, tự hạ tốc, phát hiện đoạn mất hình | `lib/page-scan.ts` | Chạy được trên Douyin, có e2e trên trang giả lập |
| Điều phối quét, dịch, sẵn sàng | `lib/job.ts`, `entrypoints/background.ts` | Chạy được trên Douyin |
| Dịch cả lô, xử lý lỗi key và hạn mức | `lib/translate.ts`, `lib/llm.ts` | Chạy được với API thật. M2: chịu được 503 và luồng đứt (B-03), bắt câu ra tiếng Anh (B-04) |
| Bảng nhân vật trước khi dịch | `lib/cast.ts` | B-05, thử nghiệm, mặc định tắt sau khi tác giả so bật và tắt: không hơn rõ |
| Chụp khung khi quét | `lib/snap-trigger.ts` | B-02: chụp khi có cụm ô đổi rõ, và ít nhất mỗi 0,5 giây video. Đạt: không sót câu thật nào so với lượt đối chứng |
| Đo thời gian, quét đối chứng | `lib/timing.ts`, `lib/control-scan.ts`, `lib/recall.ts` | B-01. Lượt đối chứng đã chạy; trong lượt này, logo phải ở trên màn hình từ 10 giây mới bị lọc |
| Sửa câu trên lớp phủ | `lib/overlay.ts`, `lib/cue-edit.ts` | B-06, có e2e. Tác giả kiểm trên Douyin: đạt |
| Tự hiện sau khi tải lại | `lib/autoshow.ts` | B-07, có e2e. Tác giả kiểm trên Douyin: đạt |
| Lưu kết quả theo video, cài đặt, key | `lib/store.ts` | Có test |
| Chọn vùng phụ đề trên trang | `entrypoints/region.content/`, `lib/region-picker.ts` | Chạy được trên Douyin |
| Lớp phủ bản dịch | `entrypoints/overlay.content/`, `lib/overlay.ts`, `lib/overlay-follow.ts`, `lib/overlay-host.ts` | Đúng nhịp trên Douyin, theo URL khi trang đổi video không tải lại. Toàn màn hình (B-08) mới có e2e trên trang giả lập |
| Dòng chẩn đoán về luồng chụp và máy, ảnh vùng cắt | `lib/scan-diag.ts` | C-02. Ảnh OCR đọc gần nhất lưu trong `chrome.storage.session` (khoá `scanCrop`), xoá khi bắt đầu lượt quét mới |
| Chọn giọng lồng tiếng, tốc độ theo giọng | `lib/dub-voice.ts` | C-06. Mặc định: giọng có "Natural" hoặc "Online" trong tên, không thì giọng tiếng Việt đầu tiên |
| Trang chào, hướng dẫn lấy key | `entrypoints/welcome/`, `lib/welcome.ts` | C-08. Mở một lần khi cài (cờ `welcome.shown`), mở lại từ Cài đặt |
| Vị trí và kiểu chữ của bản dịch | `lib/caption-layout.ts`, `lib/overlay.ts` | C-11. Lưu theo origin (`captionStyle:<origin>`). Chế độ chỉnh kiểu bật từ popup hoặc Alt+Shift+C |
| Popup và cài đặt | `entrypoints/popup/` | Có Hiện bản dịch, Dịch tiếp, Dịch lại, Quét lại |
| Phím tắt | `lib/commands.ts`, `commands` trong `wxt.config.ts` | Phím do Chrome giữ (`chrome.commands`), người dùng đổi ở chrome://extensions/shortcuts. Phím gợi ý: Alt+Shift+V hiện hoặc ẩn bản dịch (chưa có bản dịch trên trang thì hiện bản đã lưu, như "Hiện bản dịch cũ"), Alt+Shift+D lồng tiếng, Alt+Shift+R chọn vùng, Alt+Shift+C kiểu chữ. Mở popup (`_execute_action`) không có phím gợi ý vì Chrome chỉ nhận tối đa 4. Trên Mac, Alt là Option. Alt+Shift+T cũ đã bỏ: đó là phím của chính Chrome trên Windows và Linux (đưa con trỏ lên thanh công cụ), và lớp phủ không còn tự nghe phím này, nên một lần bấm chỉ bật hoặc tắt một lần. Cài đặt trong popup liệt kê phím hiện tại, phím trống thì báo có thể trùng với extension khác và có nút mở trang đổi phím. Bấm phím thật chưa kiểm được bằng Playwright, cần người kiểm trên Chrome thật |
| Xuất, nhập tệp phụ đề | `lib/subtitle-file.ts`, mục "Tệp phụ đề" trong popup | Xuất SRT hoặc WebVTT (bản dịch, chữ gốc, hoặc cả hai) bằng liên kết tải Blob, không thêm quyền. Nhập tệp .srt hoặc .vtt làm bản dịch của video đang mở (nhà cung cấp `import`, chữ gốc để trống), hỏi trước nếu sẽ thay câu đã lưu; tập nhập vào không có Dịch lại. Từ nhánh `fix/popup-followups`, việc nhập diễn ra trên trang riêng (xem dòng "Trang nhập phụ đề"). Có unit test và e2e cho phần xuất trên trang giả lập. **Chờ người kiểm** trên trang thật: tải tệp từ popup. Nhập vào trang chưa chọn vùng phụ đề vẫn hiện được: lớp phủ nhận `DEFAULT_REGION` (dải dưới khung hình, `lib/job.ts`) |
| Trang nhập phụ đề | `entrypoints/import/`, `lib/subtitle-import.ts` | Nút "Nhập phụ đề" trong popup mở trang này ở tab mới (khoá video, địa chỉ, tiêu đề và mã tab nằm trong query), vì trên vài nền tảng hộp chọn tệp làm popup đóng và việc nhập mất. Trang đọc tệp, hỏi trước khi thay tập đã lưu, không nhập khi đang có lượt quét hoặc dịch (hỏi `job-get`), lưu, rồi bảo người dùng quay lại video và bấm "Hiện bản dịch" (có nút chuyển về tab video). Không thêm quyền. Có unit test và e2e trên bản dựng. **Chờ người kiểm** trên Chrome thật (macOS, Windows): chọn tệp, quay lại video, Hiện bản dịch |
| Bản dịch lại còn dở | `lib/popup-view.ts`, `entrypoints/popup/` | Khi "Dịch lại" dừng giữa chừng, popup nói rõ bản mới dịch được bao nhiêu câu và bản cũ vẫn đang dùng. "Hiện bản dịch cũ" hiện bản cũ lên video mà không gọi API (thông điệp `overlay-show-saved`: service worker tiêm lớp phủ nếu cần, gửi các câu đang dùng của tập đã lưu, không gửi bản nháp, rồi trả lời có tìm thấy video hay không). "Bỏ bản dịch dở" xoá bản nháp sau khi hỏi lại. Có unit test. **Chờ người kiểm** trên Douyin: tải lại trang, bấm "Hiện bản dịch cũ" |
| Cảnh báo Quét lại, bản dịch rỗng | `lib/popup-view.ts`, `entrypoints/popup/` | "Quét lại" trên tập nhập từ tệp giờ hỏi trước, nói phụ đề đã nhập sẽ bị thay. Tập đã dịch xong mà không câu nào có chữ (mọi câu bị coi là không phải lời thoại) không còn hiện "Hiện bản dịch": nút chính tắt, popup nói không có gì để hiện và gợi ý chọn lại vùng rồi Quét lại. Có unit test. **Chờ người kiểm** |
| Bảng thuật ngữ | `lib/glossary.ts`, `lib/glossary-view.ts`, mục "Bảng thuật ngữ" trong popup | Người dùng tự đặt cách dịch cố định cho tên và thuật ngữ (`云梦 = Vân Mộng # ghi chú`), để các lô và các tập của cùng một bộ phim dịch giống nhau. Lưu theo origin (`glossary:<origin>`) và một bảng chung (`glossary.shared`); khi dịch, bảng của trang đè lên bảng chung. Tối đa 300 mục, 20.000 ký tự mỗi bảng, 50 trang có bảng riêng (trang thứ 51 bị từ chối, không tự xoá bảng nào). Mỗi lời gọi dịch (lô, nửa lô, lượt cuối, lượt sửa) chỉ kèm các mục có chữ gốc trong các câu nó dịch (tối đa 60), đặt sau bảng nhân vật và nói rõ là thắng bảng nhân vật; áp dụng cho Quét và dịch, Dịch tiếp, Dịch lại và bản nháp của nó. Câu có thuật ngữ mà bản dịch thiếu cách dịch chỉ được đếm trong dòng chẩn đoán dịch (`glossary: ... missing a rendering`), không gửi lại: phép so là so chuỗi nên có báo nhầm (câu gọi bằng đại từ), gửi lại tốn thêm lượt gọi mà chưa chắc tốt hơn. Nút "Kiểm tra các câu đã dịch" so bản dịch đã lưu với bảng, không gọi API, không đổi câu nào, bỏ qua câu sửa tay, rồi gợi ý Dịch lại; chưa có đường dịch lại từng câu. Sửa tay trên lớp phủ không tự thêm vào bảng. Trang thử dịch dùng cùng cách gửi ở chế độ cả lô. Có unit test (máy chủ giả cho cả ba kiểu API). **Chờ người kiểm**: chưa ai đo bảng có làm bản dịch thật nhất quán hơn không. Cách so: một tập dài (nhiều lô) và hai tập liền nhau của cùng một bộ phim, Dịch lại có và không có bảng khoảng mười tên hay gặp; xem tên có giống nhau giữa các lô và giữa hai tập không, có câu nào gượng vì bị ép tên không, và số câu thiếu trong dòng chẩn đoán có khớp với câu sai thật không |
| Trang thử dịch | `entrypoints/bench/` | Công cụ dev, giữ tiếng Việt |
| Chế độ thời gian thực, Translator API của Chrome, popup đo đạc | | Đã gỡ |

Sau hai lần chạy trên Douyin:

- Lớp phủ lệch nhịp từ khoảng phút 4:30: mô hình dịch trả bản dịch lệch một số thứ tự, vì giữa các câu thật có nhiều câu chỉ chứa watermark (`人推荐>`). Nguyên nhân: bộ lọc dải phụ đề dựng lại câu từ dữ liệu chưa lọc watermark. Đã sửa, người dùng xác nhận hết trễ.
- Câu dịch nặng Hán Việt: câu lệnh đã dặn dùng trật tự từ tiếng Việt. Người dùng thấy ổn.
- **B-02 đã sửa theo giả thuyết này, chờ người đo lại bằng lượt đối chứng của B-01.** Trước đó: vẫn mất một số câu ngắn 1 đến 2 chữ (`好`, `可以`...). Luật bỏ câu một chữ chỉ đọc một lần đã gỡ, nên nghi chỗ chụp khung: chỉ chụp khi vùng đổi đủ nhiều (trung bình sai khác trên ảnh xám 64x16 lớn hơn 4), chữ ít quá có thể không vượt ngưỡng. Hướng thử: đếm số điểm ảnh đổi thay vì trung bình, hoặc chụp định kỳ dù không đổi. Cần mốc thật của vài câu bị mất để đối chiếu.
- Lần chạy thứ ba (tập 584 giây, Gemini 3.5 Flash-Lite): lớp phủ tắt từ giây 120 đến 460. Quét đủ 187 câu, nhưng lô dịch đầu (150 câu) chỉ trả 46 câu rồi dừng, lượt dịch bù gửi cả 104 câu một lần cũng không trả gì, mà tập vẫn bị lưu là "dịch xong". Chưa rõ vì sao mô hình dừng (cắt vì hết token, hay bị chặn), vì lúc đó chưa ghi lý do dừng. Đã sửa: lô bị cắt được gửi lại theo nửa (tối đa hai lần), dịch bù chia 40 câu một lượt, câu chưa có bản dịch giữ tập ở trạng thái "Dịch tiếp" và lần sau chỉ gửi những câu đó, lý do dừng của từng lô ghi vào dòng chẩn đoán dịch (cạnh dòng quét trong popup). Câu cuối của lời trả lời bị coi là thiếu và gửi lại chỉ khi luồng đứt hoặc lý do dừng nằm trong danh sách lý do cắt đã biết (`isCutFinish` trong `lib/llm.ts`: hết token, bộ lọc, từ chối...). Lý do lạ được coi là dừng bình thường. Lời gọi chỉ có một câu thì giữ câu đó.
- **Đang theo dõi:** lần "Dịch tiếp" sau đó, luồng trả lời của Gemini 3.5 Flash-Lite đứt giữa chừng không kèm lý do (65/104 câu), lô gửi lại bị HTTP 503 cả ba lần nên lượt dịch dừng ở 148/187. Nghi phía máy chủ quá tải, không phải nội dung hay hết token. B-03 đã làm: thử lại sau 2, 6, 15, 30 giây, cỡ lô mặc định 80 (cài đặt nâng cao), lô hỏng hẳn được làm lại ở lượt cuối, dòng chẩn đoán ghi kết quả của từng lời gọi. Chờ gặp 503 thật để xác nhận.
- `两日后` ra tiếng Anh ("Two days later"). B-04 đã thêm lý do `english` vào bộ kiểm đầu ra; dòng bị bắt đi theo đường gửi lại.
- Trước đây lớp phủ không biết trang đã đổi video (Douyin đổi video không tải lại trang): bản dịch cũ chạy tiếp trên video mới, quay lại tập đã dịch thì không hiện, và nút popup kẹt ở "Đã sẵn sàng" nên không làm lại được. Đã sửa: lớp phủ theo URL, nút chính thành "Hiện bản dịch", thêm "Dịch lại" và "Quét lại". Người dùng đã kiểm.
- Sau khi tải lại trang, bản dịch không tự hiện: phải bấm "Hiện bản dịch". B-07 thêm lựa chọn "Tự hiện bản dịch trên trang này" trong popup: xin quyền cho đúng origin đó khi người dùng bấm, rồi đăng ký lớp phủ cho origin ấy (`lib/autoshow.ts`). Gỡ trong Cài đặt. Tác giả kiểm trên Douyin: đạt.
- Trước đây lớp phủ biến mất khi xem toàn màn hình. B-08: khi trình phát vào toàn màn hình, lớp phủ chuyển vào bên trong phần tử toàn màn hình, thoát thì chuyển về (`lib/overlay-host.ts`); sửa câu vẫn dùng được, ô sửa đang mở thì đi theo. Giới hạn: nếu trang cho chính thẻ `<video>` toàn màn hình (nút toàn màn hình của trình phát mặc định) thì không vẽ được gì lên trên, lớp phủ hiện lại khi thoát. Phím F11 của trình duyệt và "toàn màn hình trong trang" chỉ đổi cỡ, lớp phủ theo được. Tác giả kiểm trên Douyin: đạt.
- "Quét lại" quét từ chỗ đang xem đến hết video, như lần quét đầu. Bản cũ chỉ bị thay khi quét xong.
- Lồng tiếng bản đầu (B-11): bật bằng ô "Lồng tiếng" trong popup hoặc phím Alt+Shift+D, mặc định tắt. Content script lớp phủ đọc bản dịch bằng `speechSynthesis` của trang với giọng tiếng Việt (ưu tiên Linh), theo bộ lập lịch `lib/dub.ts`; phần nối với video, giọng và âm lượng ở `lib/dub-driver.ts`. Hạ tiếng video trong lúc đọc (hệ số trong Cài đặt, mặc định 0,25), trả đúng âm lượng cũ ngay khi tắt, gỡ lớp phủ hoặc đổi video. Dòng chẩn đoán "Dub: ..." nằm cùng các dòng chẩn đoán khác. Chrome chặn `speechSynthesis.speak` trên trang chưa có cú bấm hay phím nào của người dùng (lỗi `not-allowed`, trừ khi trang được phép tự phát có tiếng): khi đó lớp phủ báo "bấm vào video một lần" và đọc tiếp sau cú bấm. Không dùng `chrome.tts`, không xin quyền mới. Lần nghe thử đầu tiên: câu bị đọc bằng giọng mặc định Samantha (tiếng Anh) thay cho Linh. Nguyên nhân nhiều khả năng là tool giữ đối tượng giọng lấy lúc bật, trong khi Chrome thay đối tượng giọng khi nạp lại danh sách, và câu có giọng không còn trong danh sách thì bị đọc bằng giọng mặc định. Đã sửa: tool nhớ giọng theo `voiceURI` và tên, tìm lại ngay trước mỗi câu và khi có `voiceschanged`; mất Linh thì chọn giọng Việt khác, không còn giọng Việt nào thì tắt và báo trên lớp phủ. Tốc độ: có ô "Tốc độ đọc" trong Cài đặt (0,8 đến 2, mặc định 1,65 theo lần nghe thử thứ hai ngày 18/12/2026; tùy chọn đã lưu mà chưa có tốc độ cũng đọc là 1,65). Câu dài được tăng thêm tối đa 1,6 lần trên tốc độ đó, tổng không quá 2,5, nên với 1,65 thực tế chỉ tăng được khoảng 1,5 lần. Câu sau một câu nhanh chỉ chậm lại 0,1 mỗi câu, trừ khi có khoảng lặng từ 1,5 giây trở lên. Tool tự đo tốc độ thật của giọng (số âm tiết mỗi giây ở tốc độ 1, bắt đầu từ 4,5) trên các câu đọc trọn từ 3 âm tiết trở lên, rồi dùng số đo đó để ước thời gian đọc. Dấu ba chấm và chuỗi dấu câu được rút còn một dấu trước khi đọc để giọng không ngừng lâu. Dòng chẩn đoán có thêm giọng đã dùng, tốc độ nền, tốc độ trung bình, thấp nhất, cao nhất và số âm tiết mỗi giây đo được. Lần nghe thử thứ hai: giọng Việt hay đọc xong trước khi câu gốc hết, tiếng gốc bật lên to ngay, nghe giật. Đã sửa (`lib/duck.ts`): đọc xong mà câu còn trên màn hình thì tiếng gốc lên dần tới mức giữa (hệ số + (1 − hệ số) × 0,4, tức 0,55 với 0,25) và giữ ở đó; câu sau tới trong vòng 1 giây (giờ video) thì giữ mức giữa qua khoảng hở; câu hết mà không có câu sau gần đó thì lên dần về âm lượng người dùng trong 0,6 giây. Câu mới tới giữa lúc đang lên thì hạ ngay. Tạm dừng, tua cũng lên dần như vậy. Dòng chẩn đoán có thêm số câu đọc xong trước khi câu gốc hết, trung bình và lâu nhất (giây video). Mọi con số là tạm, chỉnh sau khi nghe. Tác giả đã nghe thử trên Douyin và cho đạt (ngày 19/12/2026).

## Chạy

```
npm install        # postinstall chép các tệp WASM của onnxruntime vào public/ort
npm run dev        # hoặc: npm run build, rồi nạp .output/chrome-mv3 ở chrome://extensions
npm run typecheck
npm test           # Vitest: tests/unit
npm run test:e2e   # Playwright: mọi tệp trong tests/e2e, trên trang giả lập (dựng extension trước)
npm run test:ext   # Playwright: chỉ tests/e2e/extension*.spec.ts, nạp extension đã dựng (dựng trước)
```

`npm run test:ext` nạp bản dựng trong `.output/chrome-mv3` (hoặc thư mục trong `EXT_DIR`, ví dụ zip đã giải nén) vào Chromium không giao diện. `extension.spec.ts` kiểm service worker, offscreen document, OCR, CSP và các trang; các tệp `extension-*.spec.ts` đi trọn đường người dùng (nhập phụ đề, sửa câu, Dịch lại, lỗi của nhà cung cấp, key gắn máy chủ) với một máy chủ LLM giả (`tests/e2e/ext-harness.ts`). CI và workflow Release chạy lệnh này. Đừng ghi số test vào tài liệu: số đổi theo từng nhánh.

`public/ort` (hai tệp, khoảng 30 MB, từ C-09) được sinh ra lúc cài, không đưa vào git. `npm run zip` ra tệp zip cài được trong `.output/`; đẩy tag `v<phiên bản>` thì CI dựng zip và gắn vào bản phát hành trên GitHub (xem mục Release trong README).

## Những gì đã đo được

Chi tiết ở mục "Kết quả đo đến nay" của `docs/SPEC.md`. Dữ liệu gốc nằm trong `fixtures/`:

- `scan-0.3.7-4x-8x-16x.txt`: ba lượt quét cùng một đoạn 180 giây. Lượt 4x (55 câu) là mốc đúng.
- `scan-0.3.6-1x-4x-8x-16x.txt`: bản trước, có lượt 1x. Lượt 8x và 16x trong tệp này bị mất khối vì video khựng, dùng làm ca xấu.
- `batch-translate-55-lines.txt`: kết quả dịch cả lô 55 câu. Lưu ý cột "Gốc" lẫn cả mốc thời gian, đó là lỗi của nút chuyển dữ liệu.

Mọi số đo là một hoặc hai tập phim trên một máy (MacBook M5 Pro). Đừng coi là đã kiểm chứng rộng.

## Điều agent không tự kiểm được

Sandbox thường không có: quyền chụp tab thật, WebGPU, mạng tới Hugging Face (nơi tải mô hình OCR), API thật của nhà cung cấp, và trang Douyin. Vì vậy:

- Việc nào chỉ kiểm được trên Douyin thật thì ghi rõ là **chờ người kiểm**, không tự đánh dấu xong.
- Không viết "đã chạy trên Douyin" nếu chưa chạy.
- Thử được gì thì thử: logic thuần bằng unit test, kịch bản trang bằng Playwright với trang giả lập, lời gọi mô hình bằng máy chủ giả.

`spike-tests/` chứa các kịch bản thử chạy tay, không thuộc bộ test:

- `mock.mjs`, `bench-test.mjs`: máy chủ giả cho ba kiểu API và kịch bản thử trang dịch (chạy sau `npm run build`).
- `tts-trial/run.mjs`: lần nghe thử giọng Gemini TTS cho mười câu đã dịch (sau B-11), cần `GEMINI_API_KEY`.

`page-test.mjs`, `slow-test.mjs` và `pagefn.ts` của M0 không có trong repo; phần thử `pageScan` và `pagePin` nay là e2e trong `tests/e2e/page-scan.spec.ts`.

Kịch bản `smoke.mjs` cũ đã thành test thật ở C-09: `tests/e2e/extension.spec.ts` (chạy bằng `npm run test:ext`, xem mục Chạy).

## Quy tắc không được phá

1. **API key** chỉ nằm trong `chrome.storage.local`. Không ghi vào log, không đưa vào thông báo lỗi, không đồng bộ, không gửi đi đâu ngoài nhà cung cấp mà người dùng chọn. Từ nhánh `fix/storage-quota-access` service worker khoá `storage.local` cho ngữ cảnh tin cậy lúc khởi động (`setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })`, `lockStorage` trong `entrypoints/background.ts`), nên content script (chạy trong tiến trình của trang web) không đọc được key. Content script không bao giờ gọi `chrome.storage`: cần gì thì gửi tin nhắn cho service worker, và service worker lấy trang từ `sender`, không lấy từ tin nhắn. `npm run test:ext` hỏng nếu bản build của content script chứa `apiKey:` hay `.storage.local`, `.storage.session`, `.storage.sync`, `.storage.onChanged`.
2. **Chỉ dùng API chính thức.** Không gọi các lệnh riêng của trang chat (gemini.google.com và tương tự), không dùng phiên đăng nhập của người dùng.
3. **Không tải mã từ ngoài.** Manifest V3 cấm, và CSP hiện tại chỉ cho `'self'` và `'wasm-unsafe-eval'`.
4. **Thứ duy nhất rời khỏi máy** là chữ phụ đề gửi tới nhà cung cấp dịch. Không gửi hình, không gửi địa chỉ trang.
   - Ghi chú: có hai thứ nằm ngoài quy tắc này theo thiết kế, và `PRIVACY.md` nói rõ cả hai. Giọng lồng tiếng trực tuyến gửi câu đã dịch tới nhà cung cấp giọng (Microsoft hoặc Google). Mô hình OCR được tải một lần từ Hugging Face.
5. **Không xin thêm quyền** nếu việc đang làm không cần. Mỗi quyền mới phải nêu lý do trong PR.
6. **Giữ dòng chẩn đoán của lượt quét** (lý do dừng, tốc độ thật, số lần chờ tải, đoạn mất hình; từ C-02 thêm kích thước luồng chụp, khung nhìn, DPR, vùng cắt theo điểm ảnh luồng, ảnh vào OCR, thời gian OCR p50 và p90, WebGPU hay WASM, hàng đợi OCR dài nhất, hệ điều hành và trình duyệt; từ `fix/ocr-backend-safety` thêm cài đặt "Đọc chữ bằng", kết quả phép thử WebGPU lúc khởi động, lần đổi sang WASM giữa lượt quét và số lần OCR lỗi). Đó là cách duy nhất biết Douyin đổi trình phát.
7. **Trả video về như cũ** sau khi quét hoặc khi dừng: vị trí, tốc độ, tiếng, và gỡ khoá tốc độ. Nếu trang đã tự chuyển sang video khác trong lúc quét (C-10) thì trả tốc độ, tiếng và gỡ khoá, nhưng không tua video mới về vị trí cũ.

## Bẫy đã gặp

- Popup đóng là mọi mã trong popup chết. Việc dài phải nằm ở service worker hoặc offscreen document.
- Mã luồng của `tabCapture`: điều đã biết là mã hết hạn vài giây sau khi được cấp, nên tool dùng ngay (giao cho offscreen document trong cùng lượt). Từ nhánh `fix/ocr-startup` mã chỉ được xin sau khi OCR sẵn sàng, tức là có thể vài phút sau cú bấm ở lần quét đầu (tải mô hình) và vài giây ở lần quét đầu của mỗi phiên trình duyệt (khởi động bộ đọc chữ). Chrome có từ chối mã xin muộn như vậy không thì **chưa kiểm**, chờ người kiểm trên một hồ sơ Chrome mới với mạng bị bóp chậm (DevTools, Network throttling) để lần tải mô hình kéo dài. Mã đã an toàn cho cả hai khả năng: dòng chẩn đoán quét ghi `Stream ID asked N ms after the scan began` và `refused` nếu bị từ chối; bị từ chối sau hơn 3 giây (`SLOW_START_MS` trong `lib/scan-driver.ts`) là lỗi `start-again`, popup nói bộ đọc chữ đã sẵn sàng và bảo bấm lần nữa, bộ đọc chữ vẫn chạy sẵn trong offscreen document nên lần bấm thứ hai xin mã ngay. Sau lúc chờ OCR, lượt quét hỏi lại trang: vùng cắt tính theo khung và hộp video lúc đó, và nếu địa chỉ trang đã cho khoá tập khác với lúc bấm (trang tự chuyển video trong lúc tải mô hình) thì cũng là `start-again`, trước khi đụng tới trang. Lỗi xảy ra sau khi tab đã sang video khác (`start-again` như trên, `scan-stalled` sau khi trang chuyển đi) ghi khoá tập của video mới vào `JobStatus.movedTo`, nên popup hiện lỗi trên cả video đó.
- Chụp tab làm tab mất tiếng. Lúc quét thì không cần tiếng, nên không nối lại; tab có lại tiếng khi luồng chụp được đóng. Từ nhánh `fix/scan-lifecycle` luồng được đóng ngay khi video tua xong (`scanFinish` trong offscreen document), không chờ OCR đọc hết hàng đợi, vì khung trong hàng đợi đã là ảnh; bấm dừng cũng đóng như trước.
- Quét chỉ chụp khung khi vùng phụ đề thay đổi, nên số lần đọc của một câu không phản ánh câu hiện bao lâu. Đừng dựa vào số lần đọc để lọc nhiễu.
- Douyin có nhiều thẻ `<video>` (video tải sẵn). Chọn thẻ nằm dưới vùng phụ đề, không chọn thẻ đầu tiên.
- Douyin tự đặt `playbackRate` về 1. Phải chặn trong thế giới JavaScript của trang (`world: 'MAIN'`).
- Tua nhanh hơn tốc độ tải làm trình phát khựng và mất hình cả khối. Tool đã tự hạ tốc theo vùng đệm.
- Luồng chụp tab mặc định có thể là 4K. Phải giới hạn 1080p và thu ảnh OCR về tối đa 1280 điểm ảnh chiều ngang.
- Không chờ hình đứng yên khi quét: chụp mọi khung có thay đổi so với khung trước (từ B-02: một cụm ô đổi rõ, xem `lib/snap-trigger.ts`), để bỏ phiếu giữa các lần đọc lo phần còn lại.
- `lib/llm.ts`: tên mô hình và giá trong `PRESETS` đã đối chiếu trang chính thức ngày 18/12/2026 (B-10, mục cuối của SPEC). Từ C-07 mặc định là `gemini-3.5-flash-lite`. Người chưa tự chọn mô hình được chuyển theo; cờ `settings.modelChosen` ghi việc tự chọn. Lần sau đổi mặc định thì thêm giá trị cũ vào `PAST_DEFAULT_MODELS` trong `lib/store.ts`.
- Douyin, lần thử M3 đầu tiên (19/12/2026): quét và dịch xong nhưng lúc gửi bản dịch vào trang thì không có video nào đủ điều kiện (`no-video`), vài phút sau bấm "Hiện bản dịch" lại được. Chưa rõ nguyên nhân. Nay lớp phủ giữ bản dịch và chờ video (60 giây khi tab đang hiện, tối đa 10 phút), job vẫn báo sẵn sàng, và dòng chẩn đoán "Overlay: ..." ghi số video, số đang hiện, trong khung nhìn, đã nạp và tab có đang hiện không. Mục Chẩn đoán của popup hiện luôn mã và câu lỗi của job.
- YouTube tự phát nạp video kế vào cùng thẻ `<video>` và đổi URL mà không tải lại trang. Lượt quét nhận ra khi cả nguồn video lẫn địa chỉ trang đổi (C-10), kết thúc ở cuối tập, lưu theo khoá lúc bắt đầu và báo trong popup rằng trang đã sang video khác.
- Khoá tập (`episodeKey` trong `lib/store.ts`) của trang không phải Douyin hay YouTube (và trang Douyin không có `modal_id` hay `/video/<id>`) trước đây là origin + đường dẫn, bỏ cả query. Trên trang kiểu `/play?vid=1` và `/play?vid=2` mọi video chung một tập: video thứ hai hiện bản dịch của video đầu, "Quét lại" ghi đè tập của video kia. Từ 20/12/2026 khoá giữ query, bỏ tham số theo dõi, chia sẻ, phiên và mốc thời gian (`utm_*`, `share_*`, `fbclid`, `gclid`, `spm`, `from`, `ref`, `t`, `start`..., danh sách `NOISE_PARAMS`), xếp tham số theo tên nên thứ tự không quan trọng. Luật Douyin và YouTube giữ nguyên. Tập đã lưu theo khoá cũ vẫn tìm được: khi khoá mới không có tập, `getEpisode` thử khoá cũ và chỉ nhận nếu `url` lưu trong tập đó cho ra đúng khoá mới (tập quét ở `/play?vid=1` hiện lại ở `/play?vid=1`, không bao giờ ở `vid=2`). Tập quét ở URL không có query có nghĩa là không rõ của video nào nên không hiện ở video nào có query (vẫn nằm trong danh sách, xoá được). Lần ghi đầu tiên chuyển tập sang khoá mới và xoá mục cũ. Không có phép kiểm thứ hai theo độ dài video: tập không lưu độ dài, và lời hỏi của lớp phủ chỉ mang URL. Thêm tham số vào `NOISE_PARAMS` thì cẩn thận: thêm nhầm là gộp hai video làm một lần nữa.
- Video nằm trong iframe. **Chỉ phần quét đã sửa (nhánh `feat/iframe-video`, 20/12/2026), mới chạy trên trang giả lập, chưa thử trên trang thật.**
  - Đã làm: lượt quét hỏi mọi khung như trước, nhưng hộp video trong iframe nay được chuyển sang toạ độ khung nhìn của tab trước khi tính vùng cắt (`lib/frame-offset.ts`). Khung có video tự tính chỗ của nó: khung cha cùng origin thì đọc thẳng qua `frameElement` (cộng viền và padding của thẻ iframe), khung cha khác origin thì hỏi bằng `postMessage`; khung cha trả lời bằng bản hàm đã được tiêm sẵn vào mọi khung, nên iframe lồng nhiều tầng cộng dồn được. Dòng chẩn đoán quét ghi "video in an iframe at X, Y of the tab viewport, N level(s), M cross-origin"; không tính được (khung cha không trả lời trong 1,5 giây) thì giữ vùng cắt cũ và ghi "its place in the tab is unknown: ...; the crop may be off". Gợi ý vùng phụ đề (đặt lên hộp của từng video) nay chấm điểm được cả video trong iframe (`pageScan` và `findVideoTarget`, giữ giống nhau), nên video chính trong iframe không còn thua một video nhỏ ở khung trên cùng. Tua, khoá tốc độ, tắt tiếng, dấu `data-hardsub-scan` và trả video về (quy tắc 7) vẫn chạy đúng trong khung có video như trước. Có unit test cho phép cộng toạ độ và cho driver, e2e trên trang giả lập (`tests/e2e/iframe.spec.ts`): iframe cùng origin có viền, padding và trang đã cuộn; iframe lồng hai tầng; iframe khác origin (khác cổng và tên máy); và khung cha không trả lời. E2e chạy hàm trong thế giới JavaScript của trang, không phải thế giới riêng của extension: chưa kiểm `postMessage` và so `contentWindow` từ thế giới riêng.
  - Quyền: không thêm quyền. Hệ quả (theo tài liệu Chrome, chưa kiểm): iframe khác origin với trang thường **không quét được**, vì `activeTab` chỉ cho origin của khung trên cùng, service worker không tiêm được vào iframe khác origin nên lượt quét không thấy video trong đó. Về lý thuyết chỉ chạy khi người dùng đã cấp quyền cho origin của iframe (ví dụ từng bật Tự hiện cho origin đó); đường này mới chạy trên trang giả lập. Muốn hỗ trợ hẳn phải xin quyền tuỳ chọn cho origin của iframe (đã có `optional_host_permissions: https://*/*`), cần thêm bước hỏi trong popup; chưa làm.
  - Chưa làm: (1) lớp phủ vẫn chỉ chạy ở khung trên cùng (tiêm không có `allFrames`, Tự hiện đăng ký `allFrames: false`), nên trang chỉ có video trong iframe vẫn không hiện bản dịch, dòng chẩn đoán "Overlay: ..." ghi "0 video elements". Muốn làm phải tiêm vào khung có video (`frameId` lấy từ kết quả `executeScript`), gửi câu tới đúng khung, và cho lớp phủ trong iframe dùng URL của tab (service worker đọc `sender.tab.url`) thay cho `location.href` của iframe khi tra tập, sửa câu và lưu kiểu chữ, để khoá tập vẫn là URL của tab. (2) Công cụ chọn vùng chạy ở khung trên cùng, không thấy video trong iframe, nên trang chỉ có video trong iframe vẫn chưa chọn được vùng; vùng đã lưu từ trước thì quét được. (3) Trang có video ở khung trên cùng và trình phát chính trong iframe: lớp phủ gắn vào video ở khung trên cùng, dấu quét nằm trong iframe nên lớp phủ **không ẩn khi quét** và lồng tiếng không dừng, như trước. (4) CSS `transform` hay `zoom` trên iframe hoặc khung cha làm vùng cắt lệch; phần video bị iframe cắt mất vẫn bị tính vào vùng cắt.
  - **Chờ người kiểm** trên một trang thật nhúng trình phát bằng iframe cùng origin: chọn vùng (nếu được), quét, xem ảnh vùng cắt trong Chẩn đoán có đúng dải phụ đề không, và video có trở về đúng chỗ, tốc độ, tiếng sau khi quét xong và khi bấm dừng.
- Tệp phụ đề nhập vào có thể có câu chồng nhau (hai người nói, biển chữ và lời thoại). Từ 20/12/2026 lớp phủ hiện mọi câu đang có trên màn hình, xếp chồng trong một khối (câu bắt đầu trước ở trên), vẫn theo vị trí và kiểu chữ đã chỉnh. Bấm vào dòng nào thì sửa dòng đó, phím E sửa dòng trên cùng; trong lúc sửa chỉ còn ô sửa. Lồng tiếng đọc các câu chồng nhau theo thứ tự bắt đầu, câu sau chờ câu trước đọc xong, không cắt ngang (trừ khi câu trước đọc quá ước tính hơn 1 giây). Tập quét không bao giờ có câu chồng nhau nên hiện, sửa và đọc như cũ; unit test so bộ lập lịch lồng tiếng mới với bản cũ trên dữ liệu ngẫu nhiên không chồng nhau. Lời sửa câu mang thêm `index` (vị trí của câu trong `episode.cues`), kiểm lại bằng start, end, source; tin nhắn cũ không có `index` vẫn được nhận và tìm câu như trước. Nhờ vậy hai câu cùng start, end và source (tệp nhập có source rỗng) sửa được riêng từng câu.
- Trang thêm thẻ `<video>` mới và chỉ ẩn thẻ cũ (không gỡ): trước đây lớp phủ bám thẻ cũ đã ẩn đến khi URL đổi. Nay mỗi nhịp theo dõi (0,5 giây) lớp phủ xem thẻ của mình còn hiện không (cùng luật "shown" của `lib/video-target.ts`: đủ lớn, không `display: none`, `visibility: hidden` hay trong suốt); nếu đã ẩn hai nhịp liền mà có video khác đủ điều kiện thì chuyển sang video đó. Cuộn ra khỏi khung nhìn không tính là ẩn, và khi hai video cùng hiện thì không chuyển, nên không nhảy qua lại. Giới hạn đã biết (có từ trước): video đổi chỗ trên trang mà không đổi cỡ và không có cuộn (ví dụ phần tử phía trên nó hiện lại) thì lớp phủ chỉ đặt lại vị trí khi đổi câu hoặc có sự kiện cuộn, đổi cỡ.
- **WebGPU chưa từng chạy trước nhánh `fix/ocr-startup` (20/12/2026).** Một giá trị mặc định của thư viện OCR ép mọi máy chạy WASM, kể cả mọi lần tác giả nghiệm thu. Vì vậy mọi số đo nghiệm thu của M1 và M2 (tốc độ quét, thời gian OCR, số câu đọc được) là số đo trên WASM. Nay OCR chạy WebGPU khi trình duyệt có GPU, nhưng mới chỉ kiểm trong Chrome không giao diện trên một máy Mac, với một ảnh chữ sinh ra. Trước khi tin WebGPU phải quét lại một tập Douyin đã biết bằng WebGPU và so với lượt WASM cũ (số câu, câu thiếu, câu sai) (**chờ người kiểm**). Trong lúc chờ, "Đọc chữ bằng: Chỉ CPU (WASM)" trong cài đặt nâng cao là đường đã kiểm; WebGPU lỗi giữa lượt quét thì tool tự chuyển sang WASM và ghi lại trong dòng chẩn đoán.
- Mọi lần ghi tập trong service worker (lô dịch, bản nháp Dịch lại và lúc thay, sửa tay, Quét lại) đi qua `store.updateEpisode`: đọc lại, đổi, ghi trong một hàng đợi, nên câu sửa tay giữa lượt dịch không bị ghi đè. Hàng đợi đó chỉ có trong một ngữ cảnh JavaScript, nên service worker là nơi duy nhất ghi tập: trang nhập phụ đề (nhập tệp) và popup (xoá tập, bỏ bản dịch dở) không ghi thẳng mà gửi tin nhắn `episode-import`, `episode-delete`, `episode-discard-draft` (`lib/episode-write.ts`), service worker áp vào trong hàng đợi của nó, việc xoá bớt tập cũ khi quá `MAX_EPISODES` cũng nằm trong hàng đợi đó. Popup và trang nhập chỉ có kiểu store không có hàm ghi tập, nên viết nhầm là lỗi kiểu. Xoá tập (hoặc bỏ bản dịch dở) đang được quét hay dịch thì bị từ chối, popup báo bấm Dừng rồi xoá; không tự dừng lượt chạy. Nhập tệp bị từ chối khi có bất kỳ lượt nào đang chạy, như trước. Lượt dịch vẫn giữ phép kiểm cũ: thấy tập đã bị xoá hoặc bị thay (khác `scannedAt`) thì không ghi gì. Từ nhánh `feat/episode-title`, `dub.v1` và danh sách tự hiện cũng chỉ service worker ghi: popup gửi `dub-options`, `dub-rate` (`lib/popup-write.ts`) và `autoshow-grant`, `autoshow-revoke` (popup vẫn tự xin quyền trong cú bấm, `createAutoshowClient` trong `lib/autoshow.ts`), service worker áp vào trong hàng đợi ghi `dub.v1` của store và hàng đợi của `reconcile`, nên không lần ghi nào của hai bên bị mất. Cài đặt và bảng thuật ngữ chỉ popup ghi; key do popup, trang chào và trang thử dịch ghi; vùng phụ đề do service worker ghi (`region-put`).
- Bộ nhớ đầy (nhánh `fix/storage-quota-access`, 20/12/2026). Manifest không có `unlimitedStorage` nên `chrome.storage.local` chỉ có 10 MB; không xin thêm quyền. Một tập 45 phút cỡ 150 đến 250 KB, bản nháp Dịch lại gấp đôi, nên 50 tập dài có thể vượt 10 MB. Trước đây lần ghi bị Chrome từ chối (`QUOTA_BYTES`) trước khi kịp xoá bớt tập cũ, không bao giờ có chỗ trống, và lượt quét 45 phút bị bỏ với lỗi `internal`. Nay `updateEpisode` (`setWithRoom` trong `lib/store.ts`) bắt lỗi quota, xoá các tập khác ghi lâu nhất (không bao giờ xoá tập đang ghi hay tập một lượt quét hoặc dịch đang dùng), mỗi vòng xoá ít nhất bằng cỡ tập mới, thử lại tối đa `QUOTA_RETRIES` (5) vòng. Vẫn không vừa thì báo lỗi `storage-full`: popup bảo xoá bớt tập cũ trong "Tập đã lưu" rồi bấm lại. Kết quả quét chưa lưu được giữ trong `chrome.storage.session` (`JobDeps.unsavedScan`, khoá `job.unsavedScan`), nên vẫn còn khi Chrome dừng service worker rảnh sau khoảng 30 giây, và chỉ mất khi đóng trình duyệt (hoặc khi bản quét không vừa hạn mức khoảng 10 MB của `storage.session`, lúc đó chỉ giữ trong bộ nhớ của service worker như trước); lần bấm kế trên cùng video (không phải Quét lại) lưu nó rồi dịch tiếp, không quét lại, và mục trong `storage.session` bị xoá khi đã lưu, khi Quét lại hoặc khi đã có tập mới hơn của video đó. Lô dịch gặp bộ nhớ đầy thì dừng lượt dịch với lỗi riêng `storage-full-translate` (không trả tiền cho câu không lưu được), bản quét và câu đã lưu vẫn còn, lần bấm sau dịch tiếp. Nhập tệp phụ đề gặp bộ nhớ đầy thì trang nhập báo riêng. Không có chỗ nào liệt kê tập bị xoá, nên số tập bị xoá vì bộ nhớ đầy được ghi vào cuối dòng chẩn đoán quét ("Storage full: evicted N ..."). Có unit test với vùng nhớ giả có giới hạn byte (`tests/unit/store-quota.test.ts`). **Chưa kiểm trong Chrome thật** với bộ nhớ đầy thật.
- Content script không chạm `chrome.storage` (nhánh `fix/storage-quota-access`, 20/12/2026). Trước đây công cụ chọn vùng (`entrypoints/region.content`) gói cả `lib/store.ts` và đọc, ghi `storage.local` trực tiếp, nên mọi content script (chạy trong tiến trình của trang) đều đọc được `apiKey:*` và sửa được cài đặt. Nay công cụ chọn vùng hỏi service worker bằng `region-get` và `region-put` (`lib/region-protocol.ts`), chỉ nhận vùng của site mình. Lớp phủ vốn đã đi qua tin nhắn (tra tập, sửa câu, lưu kiểu chữ; kiểu chữ và lồng tiếng đến cùng `overlay-cues`); nay `overlay-lookup` và `caption-style-put` dùng trang của `sender` (URL khung trên cùng, không có thì `sender.tab.url`), bỏ qua `url` trong tin nhắn. `overlay-edit` vẫn nhận `episodeKey` hoặc `url` từ tin nhắn (ô sửa còn mở được lưu sau khi trang đã sang video khác), nhưng `url` phải cùng origin với trang gửi và `episodeKey` phải đúng khoá của `url` đó (xem dòng "Ai được gửi thông điệp nào" bên dưới). Vì vậy một trang bị chiếm chỉ sửa được chữ của tập khác trên cùng site; không lộ key. Không có content script nào nghe `storage.onChanged`, các hàm tiêm bằng `chrome.scripting` (`lib/page-scan.ts`, `lib/frame-offset.ts`) không đọc storage. Bản build của `region.js` vẫn có mã thư viện `@wxt-dev/storage` do WXT gói vào, không ai gọi tới; nếu sau này có gì gọi nó thì sẽ hỏng vì vùng đã khoá. **Chờ người kiểm trong Chrome thật:** chọn vùng (lưu và mở lại thấy vùng cũ), Tự hiện trên một site đã cấp quyền, đổi video trên YouTube không tải lại trang (lớp phủ tra tập mới), chỉnh và lưu kiểu chữ; và trong DevTools của trang, ở ngữ cảnh content script của tiện ích, `chrome.storage.local` không đọc được.
- Lượt chạy (`lib/job.ts`) đọc cài đặt một lần lúc bắt đầu và dùng đúng bản đó cho cả việc lấy key (`getKey` với `resolveBaseUrl` của bản đó) lẫn lời gọi dịch, nên key không bao giờ được lấy cho máy chủ này rồi gửi tới máy chủ khác khi người dùng đổi cài đặt giữa chừng. Lượt nào sẽ phải dịch thì kiểm key ngay lúc bắt đầu: không có key, hoặc key gắn với máy chủ khác, là lỗi `no-key` trước khi quét, video không bị đụng tới. Hiện bản dịch đã xong và quét đối chứng không cần key. Chỉ lượt có quét mới cần vùng phụ đề; tập nhập từ tệp phụ đề hay tập đã quét sẵn hiện được trên trang chưa chọn vùng, lớp phủ nhận `DEFAULT_REGION` (dải dưới khung hình, chữ nằm giữa phía dưới). Service worker khởi động lại giữa lúc dịch thì chạy tiếp trên đúng tab và khoá tập cũ, đọc lại cài đặt (một bản cho cả key và lời gọi), và không bao giờ tự quét.
- Ai được gửi thông điệp nào (rà soát bảo mật 20/12/2026, `lib/sender-policy.ts`). `runtime.sendMessage` tới mọi ngữ cảnh của extension, kể cả content script chạy trong trang web, nên một trang bị chiếm quyền gửi được mọi thứ content script gửi được. Bảng `BG_POLICY` ghi cho từng loại thông điệp của service worker: `popup` (`job-start`, `job-stop`, `dub-set`, `caption-style-mode`, `overlay-show-saved`), `extension` (`job-get`, `episode-import`, `episode-delete`, `episode-discard-draft`, `episode-offset`) và `own-tab` (content script, chỉ về tab của chính nó: các thông điệp của lớp phủ, `region-picked`, `region-get`, `region-put`, `vt`). Từ 20/12/2026 `popup` và `extension` xét giống nhau: mọi trang của extension đều được gửi, kể cả trang mở trong tab (trang nhập phụ đề, popup mở như một tab), chỉ content script bị từ chối; trang web không giả được origin của extension. Service worker không còn chặn riêng người gửi có `sender.tab` cho các thông điệp `popup`. Người gửi được xét theo `sender.id` và `sender.url` do trình duyệt điền, trang không giả được. Thông điệp `own-tab` có `url` hay `episodeKey` thì phải chỉ đúng trang đang gửi: `overlay-lookup` xét theo khoá tập; `overlay-edit` và `caption-style-put` xét theo origin, và `episodeKey` phải là khoá của `url` trong tin nhắn. Nhờ vậy câu đang sửa vẫn lưu được vào tập của video trước trên cùng site sau khi trang đã sang video khác, còn trang này không đọc hay sửa được tập của site khác. Nhịp đồng hồ `vt` chỉ được nhận từ đúng tab và khung đang quét, và chỉ nhịp đó mới chuyển tới offscreen document. Offscreen document chỉ trả lời ngữ cảnh của extension không nằm trong tab (thực tế là service worker); popup chỉ nhận `job-state` từ extension. Thông điệp không gửi cho mình thì bỏ qua, không trả lời. Loại thông điệp chưa có trong bảng: trang của extension gửi thì nhận, content script gửi thì bỏ. Thêm loại mới thì thêm một dòng vào bảng; unit test dò mọi `to: 'bg'` trong mã và báo lỗi khi thiếu dòng.
- Ô sửa câu trên lớp phủ (B-06): chỉ Esc bỏ chữ đang gõ. Mọi cách đóng khác đều lưu như bấm Enter: trang chuyển sang video khác (SPA), lượt quét bắt đầu (ô sửa không quay lại sau lượt quét), lớp phủ bị gỡ, trang ẩn video cũ, ẩn bản dịch, mở chế độ kiểu chữ, video tự vào toàn màn hình, `pagehide` (đóng tab hoặc rời trang). Địa chỉ trang và khoá tập được lấy lúc mở ô sửa (`editScope` trong `lib/overlay.ts`), nên câu luôn được lưu vào đúng tập của nó, không vào video mới. Bản dịch của tập khác tới trước nhịp theo dõi thì lớp phủ cũ bị gỡ trước (`show` trong `lib/overlay-follow.ts`), không mang lời sửa sang.
- Shadow root của lớp phủ để **mở** (`attachShadow({ mode: 'open' })` trong `lib/overlay.ts`). Đã thử root đóng rồi bỏ, vì các test trên bản dựng (`tests/e2e/extension-*.spec.ts`) đọc câu trên lớp phủ từ trang qua `host.shadowRoot`. Bù lại, mọi handler có ghi (lưu câu sửa, đổi kiểu chữ) hoặc mở ô sửa đều bỏ qua sự kiện không do người dùng tạo (`isTrusted` false), nên script của trang không điều khiển được lớp phủ để lưu chữ.

- Vòng đời lượt quét (nhánh `fix/scan-lifecycle`, 20/12/2026). **Chỉ chạy trên unit test và trang giả lập, chưa thử trên trang thật nào.**
  - Video không có độ dài cố định (phát trực tiếp, hoặc trình phát báo độ dài vô hạn hay chưa biết: `pageScan` gửi -1) bị từ chối bằng lỗi mới `live-video` ngay ở lần dò đầu và lần dò lại sau khi OCR sẵn sàng, trước khi gắn dấu, mở luồng chụp hay đụng tới video. Quét đối chứng có độ dài cố định nên vẫn chạy.
  - Đồng hồ video lùi lại mà địa chỉ trang không đổi (quảng cáo giữa video, trình phát dựng lại MediaSource) không còn tính là "trang sang video khác": lượt quét kết thúc như khi video lặp lại và video được tua về chỗ người dùng đang xem (quy tắc 7). Đổi địa chỉ trang thì vẫn là sang video khác như C-10.
  - Lượt quét ghi `scanStart`, `scanEnd` (từ nhịp đồng hồ đầu tới cuối) và `duration` vào `Episode` (xem "Hợp đồng dữ liệu dùng chung"); không cần chuyển đổi dữ liệu cũ. Lượt quét bắt đầu sau giây thứ 5 hoặc dừng sớm hơn cuối video quá max(2 giây, 5% độ dài) thì kết thúc `ready` với `partialScan`, popup hiện một dòng nhắc (`noticePartialScan`) trên đúng video đó.
  - Service worker khởi động lại giữa lúc gắn dấu quét và lúc trang bắt đầu quét: `cleanup` nay gỡ cả dấu (`pageScanUnmark`), lớp phủ không còn bị ẩn tới khi tải lại trang. Bấm dừng trong lúc offscreen document đang mở luồng chụp hoặc khởi động OCR không còn bị `scan-start` vượt qua: luồng mở muộn bị đóng ngay.
  - Hàng đợi OCR có trần 3000 khung (`MAX_OCR_QUEUE` trong `lib/scan-pace.ts`). Đầy thì bỏ khung chụp theo nhịp tối thiểu (không có thay đổi) cũ nhất trước, rồi mới tới khung có thay đổi cũ nhất. Dòng chẩn đoán thêm "N dropped at the cap" sau "longest queue".
  - WebGPU lỗi bên trong thư viện OCR thì thư viện nuốt lỗi và trả về không chữ nào, nên trước đây không bao giờ chuyển sang WASM. Nay 8 lần đọc rỗng liền trên khung có thay đổi thì đọc lại ảnh thử lúc khởi động (so với chữ mong đợi, không so với WASM); hỏng thì chuyển sang WASM như khi có lỗi ném ra và đọc lại các khung vừa giữ. **Chờ người kiểm**: trên máy có font lạ, ảnh thử so với chữ mong đợi có thể trượt dù GPU vẫn tốt, khi đó lượt quét chuyển WASM không cần thiết (chậm hơn nhưng vẫn đúng); dòng chẩn đoán ghi lần đổi.

## Hợp đồng dữ liệu dùng chung

Các việc ở M1 chạy song song được là nhờ cùng bám một bộ kiểu. Việc A-01 tạo `lib/types.ts` đúng như dưới đây. Muốn đổi thì đổi trong một PR riêng và báo các việc đang mở. Khối dưới đây là bản của A-01 cộng các trường thêm về sau: `Cue.edited`, `Episode.cast` (M2), `Episode.retranslation`, `Episode.offsetMs`, `Episode.scanStart`, `Episode.scanEnd`, `Episode.duration` (M3). `CaptionStyle` và `CaptionFont` (C-11) xem thẳng trong `lib/types.ts`. Job lưu và phát `JobStatus` (`lib/job-protocol.ts`), là `JobState` cộng các trường chỉ job và popup đọc, trong đó có `movedTo` và `partialScan`.

`Episode.offsetMs` (nhánh `feat/timing-offset`, 20/12/2026) là độ lệch thời gian của từng tập, tính bằng mili giây. Số dương làm mọi câu hiện muộn hơn theo đồng hồ video, số âm làm hiện sớm hơn; không có trường này nghĩa là 0, nên dữ liệu đã lưu không cần chuyển đổi. Mốc thời gian của các câu trong kho giữ nguyên: độ lệch được trừ vào `cueLeadSeconds` của tin `overlay-cues` (`leadWithOffset` trong `lib/timing-offset.ts`), nên lớp phủ và lồng tiếng cùng dùng, và được cộng vào mốc của tệp SRT/VTT khi xuất (mốc âm thành 0, câu kết thúc trước 0 bị bỏ). Người dùng chỉnh trong popup bằng nút "Sớm hơn" và "Muộn hơn" (0,1 s và 0,5 s) cùng nút đặt lại. Popup gửi tin `episode-offset` cho service worker; service worker ghi qua `store.updateEpisode` (chỉ hàm `setEpisodeOffset` ghi trường này) rồi gửi lại câu cho lớp phủ trong tab, nên đổi là thấy ngay, không cần tải lại trang. Quét lại hoặc nhập tệp mới thay cả tập, nên độ lệch về 0.

`Episode.title` (nhánh `feat/episode-title`, 20/12/2026) là tên trang lúc quét hoặc nhập phụ đề, lấy từ `tab.title` qua cùng quyền activeTab cho địa chỉ tab, đã cắt khoảng trắng, bỏ đuôi tên trang (" - YouTube", " - 抖音") và giới hạn 120 ký tự (`lib/episode-title.ts`); danh sách Video đã lưu hiện tên này kèm địa chỉ bên dưới, không có thì hiện địa chỉ như cũ, và tên không bao giờ rời khỏi máy (không vào lời nhắc gửi mô hình, tệp xuất hay dòng chẩn đoán).

```ts
/** Một câu phụ đề. Thời gian tính bằng giây theo đồng hồ của video (currentTime). */
export interface Cue {
  start: number;
  end: number;
  source: string;       // chữ gốc do OCR đọc
  text?: string;        // bản dịch, chưa có khi mới quét xong
  edited?: boolean;     // người dùng đã sửa tay `text` (B-06); dịch lại vẫn giữ
}

/** Nhân vật trong tập, do mô hình đoán từ chữ gốc trước khi dịch (B-05). */
export interface CastMember {
  name: string;         // như trong chữ gốc
  gender?: 'male' | 'female' | 'unknown';
  role?: string;        // vai vế
}

/** Cách `from` xưng với `to` bằng tiếng Việt. */
export interface CastAddress {
  from: string;
  to: string;
  relation?: string;
  self: string;         // `from` tự xưng
  other: string;        // `from` gọi `to`
}

/** Bảng nhân vật sinh trước khi dịch, gửi kèm mọi lô (B-05). */
export interface Cast { members: CastMember[]; address: CastAddress[] }

/** Vùng phụ đề, tính theo tỉ lệ 0..1 của khung thẻ video (không phải của cửa sổ). */
export interface RegionFrac { x: number; y: number; w: number; h: number }

export interface Episode {
  key: string;                    // sinh từ địa chỉ video, xem A-03
  url: string;
  site: string;                   // origin, ví dụ https://www.douyin.com
  scannedAt: number;              // ms
  videoSeconds: number;           // quãng video đã quét
  scanRate: number;               // tốc độ thật đo được
  holes: Array<[number, number]>; // các đoạn không được vẽ lên màn hình
  cues: Cue[];
  translation?: { provider: string; model: string; at: number; complete: boolean };
  cast?: Cast;                    // bảng nhân vật của lượt dịch gần nhất (B-05)
  /** Bản nháp của lượt "Dịch lại"; chỉ thay cues, translation, cast khi đã dịch đủ. */
  retranslation?: { cues: Cue[]; translation?: Episode['translation']; cast?: Cast };
  offsetMs?: number;              // độ lệch thời gian, ms; không có nghĩa là 0 (xem dưới)
  scanStart?: number;             // giây video lượt quét bắt đầu và kết thúc,
  scanEnd?: number;               // không có ở tập cũ và tập nhập từ tệp
  duration?: number;              // độ dài video lúc quét
}

export type JobPhase = 'idle' | 'scanning' | 'translating' | 'ready' | 'error';

export interface JobState {
  phase: JobPhase;
  tabId?: number;
  episodeKey?: string;
  progress: number;               // 0..1 trong giai đoạn hiện tại
  error?: { code: string; message: string };
}

export interface Settings {
  provider: 'gemini' | 'anthropic' | 'openai-compatible';
  model: string;
  baseUrl?: string;
  scanRate: 4 | 8;                // mặc định 8
  sourceLang: 'zh-Hans' | 'en';
  targetLang: 'vi';
  cueLeadSeconds: number;         // hiện sớm hơn mốc quét, mặc định 0.2
}
```

Bản thử hiện lưu vùng phụ đề theo phần trăm của khung chụp tab. M1 đổi sang tỉ lệ của thẻ video, nên nơi cắt ảnh trong offscreen cần quy đổi qua vị trí của thẻ video trong cửa sổ.

### Bảng thông điệp

Mọi loại thông điệp `runtime.sendMessage` và `tabs.sendMessage` có trong mã. Ai được gửi tới service worker thì xem `BG_POLICY` trong `lib/sender-policy.ts` (dòng "Ai được gửi thông điệp nào" ở mục Bẫy đã gặp).

| Thông điệp | Gửi từ → tới | Khai báo |
| --- | --- | --- |
| `job-start`, `job-stop`, `job-get` | Popup → service worker (`job-get` cả từ trang nhập phụ đề) | `lib/job-protocol.ts` |
| `job-state` | Service worker → mọi trang của extension, mỗi lần job đổi trạng thái | `lib/job-protocol.ts` |
| `episode-import`, `episode-delete`, `episode-discard-draft` | Popup, trang nhập phụ đề → service worker | `lib/episode-write.ts` |
| `episode-offset` | Popup → service worker | `lib/timing-offset.ts` |
| `dub-options`, `dub-rate` | Popup → service worker | `lib/popup-write.ts` |
| `autoshow-grant`, `autoshow-revoke` | Popup → service worker | `lib/popup-write.ts`, `lib/autoshow.ts` |
| `dub-set`, `caption-style-mode`, `overlay-show-saved` | Popup → service worker | `lib/overlay-protocol.ts` |
| `overlay-cues`, `overlay-dub`, `overlay-style`, `overlay-toggle` | Service worker → lớp phủ trong tab | `lib/overlay-protocol.ts` |
| `overlay-remove` | Lớp phủ tự gửi cho mình (`lib/overlay-follow.ts`); service worker hiện không gửi | `lib/overlay-protocol.ts` |
| `overlay-lookup`, `overlay-edit`, `caption-style-put`, `overlay-diag`, `dub-diag`, `dub-voice-told` | Lớp phủ → service worker | `lib/overlay-protocol.ts` |
| `region-pick`, `region-cancel` | Service worker (phím tắt) hoặc popup → công cụ chọn vùng trong tab (`lib/region-picker.ts`). `region-cancel` có hàm gửi (`cancelRegionPick`) nhưng hiện chưa nơi nào gọi | `lib/region-protocol.ts` |
| `region-picked`, `region-get`, `region-put` | Công cụ chọn vùng → service worker | `lib/region-protocol.ts` |
| `ocr-init`, `ocr-state`, `scan-start`, `scan-state`, `stop`, `last-ocr-image` | Service worker → offscreen document | `lib/messages.ts` |
| `vt` | Hàm quét trong trang → service worker → offscreen document | `lib/messages.ts` |

Mã lỗi của job (`JobErrorCode` trong `lib/job-protocol.ts`, chú thích từng mã ở đó): `bad-url`, `no-region`, `no-video`, `region-off-screen`, `live-video`, `capture`, `ocr-model`, `ocr-init`, `start-again`, `scan`, `scan-stalled`, `no-cues`, `interrupted`, `overlay`, `storage-full`, `storage-full-translate`, các mã của bước dịch (`no-key`, `bad-key`, `quota`, `network`, `server`, `provider`, khai báo trong `lib/translate.ts`) và `internal`.
