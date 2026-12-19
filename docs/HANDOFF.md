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
| Trang thử dịch | `entrypoints/bench/` | Công cụ dev, giữ tiếng Việt |
| Chế độ thời gian thực, Translator API của Chrome, popup đo đạc | | Đã gỡ |

Sau hai lần chạy trên Douyin:

- Lớp phủ lệch nhịp từ khoảng phút 4:30: mô hình dịch trả bản dịch lệch một số thứ tự, vì giữa các câu thật có nhiều câu chỉ chứa watermark (`人推荐>`). Nguyên nhân: bộ lọc dải phụ đề dựng lại câu từ dữ liệu chưa lọc watermark. Đã sửa, người dùng xác nhận hết trễ.
- Câu dịch nặng Hán Việt: câu lệnh đã dặn dùng trật tự từ tiếng Việt. Người dùng thấy ổn.
- **B-02 đã sửa theo giả thuyết này, chờ người đo lại bằng lượt đối chứng của B-01.** Trước đó: vẫn mất một số câu ngắn 1 đến 2 chữ (`好`, `可以`...). Luật bỏ câu một chữ chỉ đọc một lần đã gỡ, nên nghi chỗ chụp khung: chỉ chụp khi vùng đổi đủ nhiều (trung bình sai khác trên ảnh xám 64x16 lớn hơn 4), chữ ít quá có thể không vượt ngưỡng. Hướng thử: đếm số điểm ảnh đổi thay vì trung bình, hoặc chụp định kỳ dù không đổi. Cần mốc thật của vài câu bị mất để đối chiếu.
- Lần chạy thứ ba (tập 584 giây, Gemini 3.5 Flash-Lite): lớp phủ tắt từ giây 120 đến 460. Quét đủ 187 câu, nhưng lô dịch đầu (150 câu) chỉ trả 46 câu rồi dừng, lượt dịch bù gửi cả 104 câu một lần cũng không trả gì, mà tập vẫn bị lưu là "dịch xong". Chưa rõ vì sao mô hình dừng (cắt vì hết token, hay bị chặn), vì lúc đó chưa ghi lý do dừng. Đã sửa: lô bị cắt được gửi lại theo nửa (tối đa hai lần), dịch bù chia 40 câu một lượt, câu chưa có bản dịch giữ tập ở trạng thái "Dịch tiếp" và lần sau chỉ gửi những câu đó, lý do dừng của từng lô ghi vào dòng chẩn đoán dịch (cạnh dòng quét trong popup).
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
```

`public/ort` (khoảng 88 MB) được sinh ra lúc cài, không đưa vào git.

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

`spike-tests/` chứa các kịch bản thử đã dùng ở M0. Chúng có đường dẫn tuyệt đối của máy cũ và cần sửa lại trước khi chạy:

- `page-test.mjs`, `slow-test.mjs`: thử `pageScan` và `pagePin` trên trang giả lập (video nhiều thẻ, trang tự đặt lại tốc độ, máy chủ tải chậm). Chúng nhập `pagefn.ts`, là bản sao của ba hàm trang cắt ra từ `background.ts` với từ khoá `export`.
- `mock.mjs`, `bench-test.mjs`: máy chủ giả cho ba kiểu API và kịch bản thử trang dịch.
- `smoke.mjs`: nạp extension đã build vào Chrome không giao diện, kiểm service worker, offscreen document và CSP.

## Quy tắc không được phá

1. **API key** chỉ nằm trong `chrome.storage.local`. Không ghi vào log, không đưa vào thông báo lỗi, không đồng bộ, không gửi đi đâu ngoài nhà cung cấp mà người dùng chọn.
2. **Chỉ dùng API chính thức.** Không gọi các lệnh riêng của trang chat (gemini.google.com và tương tự), không dùng phiên đăng nhập của người dùng.
3. **Không tải mã từ ngoài.** Manifest V3 cấm, và CSP hiện tại chỉ cho `'self'` và `'wasm-unsafe-eval'`.
4. **Thứ duy nhất rời khỏi máy** là chữ phụ đề gửi tới nhà cung cấp dịch. Không gửi hình, không gửi địa chỉ trang.
5. **Không xin thêm quyền** nếu việc đang làm không cần. Mỗi quyền mới phải nêu lý do trong PR.
6. **Giữ dòng chẩn đoán của lượt quét** (lý do dừng, tốc độ thật, số lần chờ tải, đoạn mất hình; từ C-02 thêm kích thước luồng chụp, khung nhìn, DPR, vùng cắt theo điểm ảnh luồng, ảnh vào OCR, thời gian OCR p50 và p90, WebGPU hay WASM, hàng đợi OCR dài nhất, hệ điều hành và trình duyệt). Đó là cách duy nhất biết Douyin đổi trình phát.
7. **Trả video về như cũ** sau khi quét hoặc khi dừng: vị trí, tốc độ, tiếng, và gỡ khoá tốc độ. Nếu trang đã tự chuyển sang video khác trong lúc quét (C-10) thì trả tốc độ, tiếng và gỡ khoá, nhưng không tua video mới về vị trí cũ.

## Bẫy đã gặp

- Popup đóng là mọi mã trong popup chết. Việc dài phải nằm ở service worker hoặc offscreen document.
- Mã luồng của `tabCapture` chỉ xin được ngay sau cú bấm của người dùng và hết hạn sau vài giây.
- Chụp tab làm tab mất tiếng. Lúc quét thì không cần tiếng, nên không nối lại; tab có lại tiếng khi luồng chụp được đóng (quét xong hoặc bấm dừng).
- Quét chỉ chụp khung khi vùng phụ đề thay đổi, nên số lần đọc của một câu không phản ánh câu hiện bao lâu. Đừng dựa vào số lần đọc để lọc nhiễu.
- Douyin có nhiều thẻ `<video>` (video tải sẵn). Chọn thẻ nằm dưới vùng phụ đề, không chọn thẻ đầu tiên.
- Douyin tự đặt `playbackRate` về 1. Phải chặn trong thế giới JavaScript của trang (`world: 'MAIN'`).
- Tua nhanh hơn tốc độ tải làm trình phát khựng và mất hình cả khối. Tool đã tự hạ tốc theo vùng đệm.
- Luồng chụp tab mặc định có thể là 4K. Phải giới hạn 1080p và thu ảnh OCR về tối đa 1280 điểm ảnh chiều ngang.
- Không chờ hình đứng yên khi quét: chụp mọi khung có thay đổi so với khung trước (từ B-02: một cụm ô đổi rõ, xem `lib/snap-trigger.ts`), để bỏ phiếu giữa các lần đọc lo phần còn lại.
- `lib/llm.ts`: tên mô hình và giá trong `PRESETS` đã đối chiếu trang chính thức ngày 18/12/2026 (B-10, mục cuối của SPEC). Từ C-07 mặc định là `gemini-3.5-flash-lite`. Người chưa tự chọn mô hình được chuyển theo; cờ `settings.modelChosen` ghi việc tự chọn. Lần sau đổi mặc định thì thêm giá trị cũ vào `PAST_DEFAULT_MODELS` trong `lib/store.ts`.
- Douyin, lần thử M3 đầu tiên (19/12/2026): quét và dịch xong nhưng lúc gửi bản dịch vào trang thì không có video nào đủ điều kiện (`no-video`), vài phút sau bấm "Hiện bản dịch" lại được. Chưa rõ nguyên nhân. Nay lớp phủ giữ bản dịch và chờ video (60 giây khi tab đang hiện, tối đa 10 phút), job vẫn báo sẵn sàng, và dòng chẩn đoán "Overlay: ..." ghi số video, số đang hiện, trong khung nhìn, đã nạp và tab có đang hiện không. Mục Chẩn đoán của popup hiện luôn mã và câu lỗi của job.
- YouTube tự phát nạp video kế vào cùng thẻ `<video>` và đổi URL mà không tải lại trang. Lượt quét nhận ra khi cả nguồn video lẫn địa chỉ trang đổi (C-10), kết thúc ở cuối tập, lưu theo khoá lúc bắt đầu và báo trong popup rằng trang đã sang video khác.

## Hợp đồng dữ liệu dùng chung

Các việc ở M1 chạy song song được là nhờ cùng bám một bộ kiểu. Việc A-01 tạo `lib/types.ts` đúng như dưới đây. Muốn đổi thì đổi trong một PR riêng và báo các việc đang mở. Khối dưới đây là bản gốc của A-01; các kiểu thêm về sau (`Cue.edited`, `Episode.cast` ở M2, `CaptionStyle` và `CaptionFont` ở C-11) xem thẳng trong `lib/types.ts`.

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
