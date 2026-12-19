# Chia việc M3
 
Mục tiêu M3: một người khác tự cài trên máy của họ và xem được một tập mà không cần tác giả hỗ trợ. Đọc `docs/HANDOFF.md`, mục "Kiểm tra của người cho M2" của `docs/SPEC.md`, và mục TODO cuối `docs/ISSUES-M2.md` trước.
 
Cách đọc mỗi việc giống `docs/ISSUES.md`: **Người làm**, **Xong khi**, **Chờ người kiểm**, **Không làm**.
 
## Căn cứ xếp thứ tự
 
M1 và M2 chỉ chạy trên Mac của tác giả. Lần thử duy nhất trên máy khác (Windows 11, màn 1920x1080 ở tỉ lệ 150%, ngày 19/12/2026) hỏng ngay ở bước quét. Vì vậy phần nặng nhất của M3 là làm cho tool chạy đúng trên máy không phải của tác giả, rồi mới tới đóng gói và hướng dẫn.
 
| Đã gặp | Mức ảnh hưởng | Việc |
| --- | --- | --- |
| Windows: luồng chụp có viền đen, vùng cắt lệch khỏi phụ đề, OCR chỉ đọc được 1 đến 2 câu | Không dùng được | C-01, C-02, C-03 |
| Windows: tiến độ đứng ở 94% suốt 20 đến 30 giây chờ OCR đọc nốt | Người dùng tưởng treo | C-04 |
| Lỗi trên Edge chưa được ghi lại cụ thể | Chưa biết | C-01 |
| Mảnh logo một chữ (`说`) lọt thành câu thoại "Nói." | Thấp, nhưng người mới sẽ thấy ngay | C-05 |
| Tác giả thích giọng HoaiMy và NamMinh của Edge hơn Linh; bản ưu tiên giọng đã bị revert | Chất lượng lồng tiếng | C-06 |
| Mô hình mặc định `gemini-3.1-flash-lite` có ngày ngừng sớm nhất 07/05/2027 | Người mới cài sẽ gãy sau ngày đó | C-07 |
| README còn ghi "milestone M1", chưa có hướng dẫn lấy key cho người không rành | Không tự cài được | C-08, C-09 |
| Gói kèm khoảng 88 MB tệp WASM | Gói nặng | C-09 |
| YouTube tự chuyển tập khi đang quét; tiếng Anh chưa làm | Ngoài Douyin | C-10 |
| Tác giả muốn chỉnh vị trí và kiểu chữ của bản dịch | Tính năng mới, nhỏ | C-11 |
 
## Thứ tự và phụ thuộc
 
| Việc | Tên | Người làm | Cần xong trước | Chạy song song với |
| --- | --- | --- | --- | --- |
| C-01 | Ghi lại từng lỗi trên Windows và Edge | Người | C-02 | |
| C-02 | Dòng chẩn đoán về luồng chụp và máy | Agent | | C-05, C-06, C-07, C-08 |
| C-03 | Vùng cắt đúng khi luồng chụp có viền | Agent + Người | C-01 | C-05 đến C-08 |
| C-04 | Máy chậm: tiến độ thật và không để OCR dồn | Agent + Người | C-01 | C-05 đến C-08 |
| C-05 | Mảnh logo một chữ, và phép so bỏ logo | Agent | | mọi việc |
| C-06 | Chọn giọng lồng tiếng | Agent + Người | | mọi việc |
| C-07 | Đổi mô hình mặc định | Agent | quyết định của tác giả | mọi việc |
| C-08 | Màn hình chào và hướng dẫn lấy key | Agent | C-07 | C-03, C-04, C-05, C-06 |
| C-09 | Đóng gói và phát hành | Agent | C-03, C-04, C-08 | C-10 |
| C-10 | YouTube chuyển tập, và tiếng Anh | Agent + Người | | C-09 |
| C-11 | Chỉnh vị trí và kiểu chữ của bản dịch | Agent + Người | | C-02 đến C-08 |
| H-04 | Nghiệm thu M3: người khác tự cài | Người | C-09 | |
 
Điểm dễ xung đột: C-03 và C-04 cùng đụng `entrypoints/offscreen/main.ts`, làm nối tiếp, C-03 trước. C-02 phải gộp trước khi tác giả làm C-01, vì C-01 cần dòng chẩn đoán mới. C-11 đổi `lib/types.ts` và `lib/overlay.ts`: PR đổi kiểu gộp trước, và không chạy cùng lúc với việc nào khác đang sửa `lib/overlay.ts`.
 
---
 
## C-02. Dòng chẩn đoán về luồng chụp và máy

**Trạng thái (19/12/2026):** đã gộp vào `dev_m3`. Chờ tác giả kiểm trên Mac. Trường WebGPU/WASM ghi theo thứ OCR xin dùng (kèm danh sách `providers`), chưa chắc là thứ thật sự chạy.
 
**Người làm:** Agent.
 
Phần chẩn đoán của commit `d5e97d2` (đã revert) là thứ cần có để tìm nguyên nhân gốc. Đưa lại riêng phần đó, không kèm phần ưu tiên giọng.
 
- Dòng chẩn đoán của lượt quét ghi thêm: kích thước luồng chụp, kích thước khung nhìn của tab, tỉ lệ điểm ảnh của màn hình (`devicePixelRatio`), vùng cắt tính ra theo điểm ảnh của luồng, kích thước ảnh đưa vào OCR, thời gian OCR mỗi khung (giữa và mức 90%), OCR chạy bằng WebGPU hay WASM, độ dài hàng đợi OCR lớn nhất, hệ điều hành và trình duyệt.
- Trong mục Chẩn đoán có nút "Lưu ảnh vùng cắt": lưu đúng tấm ảnh vừa đưa vào OCR ở khung gần nhất, để người kiểm nhìn thấy tool đang đọc chỗ nào. Ảnh chỉ lưu xuống máy, không gửi đi đâu.
 
**Xong khi:**
 
- Test đơn vị cho phần dựng dòng chẩn đoán.
- Trên Mac của tác giả, dòng chẩn đoán có đủ các trường trên và lượt quét không đổi hành vi.
 
**Không làm:** chưa sửa gì ở vùng cắt.
 
---
 
## C-01. Ghi lại từng lỗi trên Windows và Edge
 
**Người làm:** Người. Làm sau khi C-02 đã gộp.
 
Chạy bản mới trên máy Windows, lần lượt Chrome rồi Edge, mỗi trình duyệt một tập Douyin. Với mỗi lỗi ghi:
 
| Mục | Ghi gì |
| --- | --- |
| Trình duyệt và phiên bản | |
| Bước đang làm | Chọn vùng, quét, dịch, xem, lồng tiếng, toàn màn hình |
| Điều thấy | Và điều lẽ ra phải thấy |
| Dòng chẩn đoán | Chép nguyên văn |
| Ảnh vùng cắt | Từ nút "Lưu ảnh vùng cắt" |
 
Thử thêm ở tỉ lệ màn hình 100% trên cùng máy, để biết lỗi viền đen có gắn với tỉ lệ 150% hay không.
 
**Xong khi:** danh sách lỗi nằm trong `docs/SPEC.md`, mỗi lỗi đủ các mục trên. C-03 và C-04 được cập nhật theo danh sách này trước khi agent bắt đầu; lỗi nào không thuộc hai việc đó thì thành việc mới.
 
---
 
## C-03. Vùng cắt đúng khi luồng chụp có viền
 
**Người làm:** Agent, có phần chờ người kiểm.
 
Điều đã biết: trên Windows ở tỉ lệ 150%, luồng chụp là 1920x1080 cho khung nhìn 1272x554. Hai tỉ lệ khung khác nhau (1,78 so với 2,30) nên hình của tab được đặt vào giữa luồng với viền đen, còn tool đang coi luồng phủ kín khung nhìn. Chưa rõ vì sao trên Mac không có viền.
 
- Sửa ở gốc trong `lib/capture-region.ts`: từ kích thước luồng và kích thước khung nhìn, tính ra hình chữ nhật mà nội dung tab thật sự chiếm trong luồng (co cho vừa, canh giữa), rồi mới quy đổi vùng phụ đề. Không dò viền bằng cách tìm điểm ảnh đen.
- Thử xin luồng đúng tỉ lệ khung nhìn ngay từ đầu (ràng buộc kích thước khi mở luồng). Nếu Chrome tôn trọng thì không còn viền; phép tính ở trên vẫn giữ làm lưới an toàn.
- Nếu ảnh vùng cắt của C-01 cho thấy phép tính co-cho-vừa không khớp thực tế thì dừng, ghi lại số liệu, không đoán tiếp.
 
**Xong khi (máy kiểm):**
 
- Test đơn vị: luồng 1920x1080 với khung nhìn 1272x554 cho vùng nội dung có viền trên dưới đúng bằng phép tính; luồng và khung nhìn cùng tỉ lệ cho vùng nội dung phủ kín; khung nhìn cao hơn luồng cho viền hai bên.
- Trường hợp của Mac (số liệu lấy từ dòng chẩn đoán của tác giả) cho đúng vùng cắt như hiện nay.
 
**Chờ người kiểm:** trên Windows ở cả 100% và 150%, ảnh vùng cắt nằm đúng phụ đề, và lượt quét một đoạn 3 phút ra số câu ngang với Mac trên cùng đoạn.
 
---
 
## C-04. Máy chậm: tiến độ thật và không để OCR dồn
 
**Người làm:** Agent, có phần chờ người kiểm.
 
Trên máy Windows, sau khi tua xong tool còn mất 20 đến 30 giây đọc nốt hàng đợi OCR, trong lúc thanh tiến độ đứng ở 94%.
 
- Thanh tiến độ của giai đoạn quét tính cả phần OCR còn lại, và ghi rõ "đang đọc nốt N khung" khi video đã tua xong.
- Khi hàng đợi OCR dài quá một ngưỡng (đề nghị: quá 3 giây thật để đọc hết, theo tốc độ OCR đang đo), tool hạ tốc độ tua giống cách đã làm khi vùng đệm mỏng, rồi tăng lại khi hàng đợi ngắn đi. Con số tạm.
- Không có WebGPU thì OCR chạy bằng WASM: tool vẫn phải chạy, chậm hơn, và báo cho người dùng một lần rằng máy này quét chậm.
 
**Xong khi (máy kiểm):**
 
- Test đơn vị cho phần tính tiến độ và phần quyết định hạ tốc theo hàng đợi, với đồng hồ và tốc độ OCR giả.
- Test: OCR giả chậm gấp 5 lần thì hàng đợi không vượt ngưỡng quá 1 giây, và lượt quét vẫn xong.
 
**Chờ người kiểm:** trên máy Windows, thanh tiến độ không đứng yên quá 5 giây ở bất kỳ đâu. Chạy thêm một lượt với WebGPU bị tắt (cờ của trình duyệt) và ghi tốc độ quét thật vào SPEC.
 
---
 
## C-05. Mảnh logo một chữ, và phép so bỏ logo

**Trạng thái (19/12/2026):** đã gộp, kể cả dòng nối logo trong `entrypoints/offscreen/main.ts`. Lưu ý: câu thoại thật một chữ trùng chữ trong logo và đứng riêng từ hai lần cũng bị bỏ. Câu đối chứng chỉ có logo không còn tính vào tổng.
 
**Người làm:** Agent.
 
- Mảnh một chữ nằm trong logo đã nhận ra của tập, và đứng riêng thành câu từ hai lần trở lên trong tập, thì coi là logo và bỏ.
- Phép so của lượt đối chứng (`lib/recall.ts`) bỏ phần logo khỏi câu đối chứng trước khi so.
 
**Xong khi:**
 
- Test: tập có logo `抖音原创：云梦说` và ba câu chỉ có `说` thì cả ba bị bỏ. Câu `好` và `走` trong cùng tập không bị bỏ. Câu `说` trong một tập không có logo chứa chữ đó không bị bỏ.
- Test: câu đối chứng `抖音原创：云梦说今日来此` khớp với câu quét `今日来此`.
- Các test trên `fixtures/` vẫn qua.
 
---
 
## C-06. Chọn giọng lồng tiếng

**Trạng thái (19/12/2026):** đã gộp. Chờ người kiểm như dưới. Tốc độ cũ (một con số) dùng làm tốc độ cho giọng chưa có tốc độ riêng. Giọng đã chọn bị thiếu thì khi bật lồng tiếng tool chờ tối đa 2 giây xem giọng có nạp muộn không.
 
**Người làm:** Agent, có phần chờ người kiểm.
 
Tác giả thích giọng HoaiMy và NamMinh (giọng trực tuyến của Edge) hơn Linh và Microsoft An. Bản tự ưu tiên giọng đã bị revert, nên lần này làm thành lựa chọn rõ ràng của người dùng.
 
- Cài đặt có danh sách các giọng tiếng Việt mà trình duyệt đang có, kèm nút nghe thử một câu mẫu.
- Mặc định khi chưa chọn: giọng có chữ "Natural" hoặc "Online" trong tên nếu có, không thì giọng tiếng Việt đầu tiên. Lựa chọn của người dùng luôn thắng mặc định.
- Giọng đã chọn không còn trên máy (đổi trình duyệt, gỡ giọng) thì quay về mặc định và báo một lần.
- Tốc độ đọc nền lưu theo từng giọng, vì 1,65 là con số tác giả chọn cho Linh và chưa chắc hợp với giọng khác.
 
**Xong khi (máy kiểm):** test với danh sách giọng giả cho đúng mặc định ở ba trường hợp (có giọng Natural, chỉ có giọng thường, không có giọng tiếng Việt), và giữ đúng lựa chọn sau khi nạp lại cài đặt.
 
**Chờ người kiểm:** trên Edge chọn HoaiMy, trên Chrome chọn Linh, mỗi bên nghe một tập và ghi tốc độ đọc nền thấy hợp.
 
**Không làm:** không gọi API giọng nói trong M3. Các phương án đám mây ghi ở TODO của `ISSUES-M2.md` để sau: gói miễn phí của Gemini TTS theo ghi chú ở đó chỉ khoảng 10 lượt mỗi ngày, và việc đăng ký Azure có cần thẻ hay không thì chưa kiểm.
 
---
 
## C-07. Đổi mô hình mặc định

**Trạng thái (19/12/2026):** tác giả đã duyệt, đã gộp. Người cố ý chọn lại 3.1 trước bản này cũng bị chuyển sang 3.5, vì kho lưu cũ không phân biệt được.
 
**Người làm:** Agent. Chờ tác giả quyết.
 
Mặc định hiện là `gemini-3.1-flash-lite`, có ngày ngừng sớm nhất 07/05/2027 theo mục B-10 của SPEC. Mọi lần nghiệm thu M1 và M2 đều chạy bằng `gemini-3.5-flash-lite`, tức mặc định hiện tại là mô hình ít được kiểm hơn.
 
- Đổi mặc định trong `lib/store.ts` sang `gemini-3.5-flash-lite`.
- Người đã cài và chưa từng tự chọn mô hình thì chuyển theo mặc định mới. Người đã tự chọn thì giữ nguyên.
 
**Xong khi:** test kho lưu cho hai trường hợp trên.
 
---
 
## C-08. Màn hình chào và hướng dẫn lấy key

**Trạng thái (19/12/2026):** đã gộp. Chờ tác giả đối chiếu các bước với trang AI Studio thật và thử một key mới tạo (xem mục B-10 của SPEC). Câu "thứ duy nhất rời khỏi máy" chưa nhắc lần tải mô hình OCR từ Hugging Face; chờ tác giả quyết có thêm không.
 
**Người làm:** Agent.
 
Bước khó nhất với người không rành kỹ thuật là lấy API key.
 
- Lần đầu cài, mở một trang chào bằng tiếng Việt, ba bước: lấy key miễn phí ở Google AI Studio (kèm đường dẫn và mô tả từng cú bấm), dán key và bấm thử, rồi cách dùng trong bốn dòng (mở video, khoanh vùng phụ đề, bấm Quét và dịch, chờ rồi xem).
- Nói rõ, bằng câu thường, ba điều về dữ liệu: thứ duy nhất rời khỏi máy là chữ phụ đề; key chỉ nằm trên máy này; và với key miễn phí của Gemini, Google có thể dùng nội dung gửi lên để cải thiện sản phẩm (theo mục B-10 của SPEC).
- Nói rõ hạn mức miễn phí có giới hạn theo ngày và tool sẽ báo khi hết. Không ghi con số, vì con số chưa xác minh.
- Trang chào mở lại được từ popup.
 
**Xong khi:**
 
- Test: cài lần đầu thì trang chào mở đúng một lần; cập nhật phiên bản thì không mở lại.
- Mọi chuỗi nằm trong `public/_locales/vi/messages.json`.
- Trang không tải tài nguyên từ ngoài.
 
**Không làm:** không tự tạo key thay người dùng, không nhúng key dùng chung.
 
---
 
## C-09. Đóng gói và phát hành
 
**Người làm:** Agent.
 
- `scripts/copy-ort.mjs` chỉ chép các biến thể WASM mà tool thật sự nạp (kiểm bằng cách xem các yêu cầu tệp khi chạy cả hai đường WebGPU và WASM). Ghi kích thước gói trước và sau vào PR.
- `npm run zip` ra một tệp zip cài được. CI dựng zip cho mỗi tag và gắn vào bản phát hành trên GitHub.
- Phiên bản lên 1.0.0. README cập nhật trạng thái, thêm mục "Cài cho người không rành": tải zip, giải nén, bật chế độ nhà phát triển, nạp thư mục, cho cả Chrome và Edge.
- Rà từng quyền trong manifest, ghi lý do của mỗi quyền vào README. Quyền chỉ phục vụ trang thử dịch thì chuyển sang xin khi dùng, hoặc bỏ trang thử khỏi bản phát hành.
- Thêm `PRIVACY.md` ngắn, cùng nội dung với trang chào.
- Thêm tệp giấy phép cho repo theo lựa chọn của tác giả, và liệt kê giấy phép của các thư viện đóng gói kèm.
 
**Xong khi:**
 
- Zip dựng từ CI nạp được vào Chrome không giao diện (chuyển `spike-tests/smoke.mjs` thành test), service worker và offscreen document khởi động không lỗi CSP.
- Kích thước gói giảm so với trước và con số nằm trong PR.
- README không còn chữ "M1" ở phần trạng thái.
 
**Không làm:** chưa đưa lên Chrome Web Store. Phát hành bằng zip trên GitHub đủ cho vài người quen; lên cửa hàng cần tài khoản nhà phát triển có phí đăng ký và qua khâu duyệt, để sau khi H-04 đạt.
 
---
 
## C-10. YouTube chuyển tập, và tiếng Anh

**Trạng thái (19/12/2026):** phần chuyển tập đã gộp. Chọn báo rõ trang đã sang video khác thay vì tự quay về (quay về trên YouTube dễ hỏng). Chờ tác giả kiểm trên YouTube. Phần tiếng Anh chưa làm.
 
**Người làm:** Agent, có phần chờ người kiểm. Không chặn H-04.
 
- YouTube tự chuyển sang tập kế tiếp khi đang quét: quét dừng đúng lúc nhưng kết quả gắn với tập cũ và không báo sẵn sàng. Sửa để lượt quét kết thúc sạch ở cuối tập, lưu đúng tập, báo sẵn sàng, và đưa trang về tập vừa quét hoặc nói rõ trang đã sang tập khác.
- Tiếng Anh (phần còn lại của B-09): cắt thành việc cụ thể sau khi tác giả chạy thử bản hiện tại trên hai video có phụ đề tiếng Anh in cứng và chép dòng chẩn đoán. Những chỗ đã biết sẽ khác: mô hình OCR, so độ giống theo từ, câu lệnh dịch, bộ kiểm "còn chữ Hán".
 
**Xong khi (phần chuyển tập):** e2e trên trang giả lập mô phỏng việc trang đổi video ở cuối lượt quét: tập được lưu với đúng khoá của video đã quét và trạng thái về sẵn sàng.
 
---
 
## C-11. Chỉnh vị trí và kiểu chữ của bản dịch

**Trạng thái (19/12/2026):** đã gộp (commit kiểu trước). Phím tắt Alt+Shift+C. Vị trí lưu là điểm giữa cạnh dưới của khối chữ. "Mặc định chung" hiểu là mặc định có sẵn, chưa có mặc định do người dùng đặt. Ở toàn màn hình chữ to hơn trước (4,5% chiều cao hình, khoảng 49 px ở 1080p, trước giới hạn 32 px).
 
**Người làm:** Agent, có phần chờ người kiểm.
 
Hiện bản dịch luôn nằm cạnh vùng phụ đề, chữ trắng trên nền đen mờ.
 
- Kiểu mới `CaptionStyle` trong `lib/types.ts` (PR riêng, gộp trước): vị trí theo tỉ lệ của khung video (điểm neo ngang và dọc), bề rộng tối đa, cỡ chữ theo tỉ lệ chiều cao video, phông (danh sách phông hệ thống, không tải phông từ ngoài), đậm, màu chữ, màu và độ đậm của viền chữ, màu và độ mờ của nền, canh lề. Lưu theo trang web như vùng phụ đề, có mặc định chung.
- Mọi kích thước tính theo khung video, không theo điểm ảnh của màn hình, để cửa sổ nhỏ, toàn màn hình và (về sau) tệp xuất ra đều cho cùng một bố cục.
- Chế độ "Chỉnh kiểu chữ", bật từ popup hoặc phím tắt: hiện một câu mẫu, kéo để đổi vị trí, kéo mép để đổi bề rộng, một bảng nhỏ để chỉnh các thuộc tính còn lại, xem ngay trên video. Có nút về mặc định.
- Chế độ này tách khỏi chế độ sửa câu (B-06): khi đang chỉnh kiểu thì bấm vào chữ là kéo, không mở ô sửa.
- Tách phần tính bố cục ra một mô-đun thuần (`lib/caption-layout.ts`): nhận kiểu chữ, kích thước khung và câu chữ, trả về vị trí và kích thước từng dòng. Lớp phủ dùng nó để đặt chữ. Mô-đun này là chỗ để phần xuất video về sau vẽ lại y hệt.
- Chữ phải đọc được trên nền bất kỳ: nếu người dùng tắt cả nền lẫn viền thì cảnh báo một lần.
 
**Xong khi (máy kiểm):**
 
- Test đơn vị cho `lib/caption-layout.ts`: cùng kiểu chữ cho cùng bố cục theo tỉ lệ ở khung 640x360 và 1920x1080; câu dài xuống dòng trong bề rộng tối đa; vị trí sát mép không làm chữ tràn khỏi khung.
- Playwright: kéo câu mẫu tới một điểm biết trước thì giá trị lưu khớp tỉ lệ mong đợi (sai số dưới 1%); nạp lại trang thì chữ ở đúng chỗ đó; vào toàn màn hình thì vẫn đúng tỉ lệ; về mặc định thì trở lại như cũ.
- Sửa câu (B-06) và lồng tiếng (B-11) vẫn qua các test sẵn có.
 
**Chờ người kiểm:** trên Douyin, kéo thả có nhận chuột không khi trang có lớp điều khiển riêng, và kiểu chữ có giữ nguyên khi chuyển sang tập khác.
 
**Không làm:** không tải phông từ ngoài, không hiệu ứng chuyển động, chưa có logo hay băng chữ (thuộc phần xuất video, xem M4).
 
---
 
## H-04. Nghiệm thu M3
 
**Người làm:** Người, cùng một người thứ hai.
 
Đưa cho một người chưa từng thấy tool đường dẫn bản phát hành, không giải thích gì thêm. Họ dùng máy của họ, tốt nhất là Windows. Tác giả ngồi cạnh, không giúp, chỉ ghi:
 
| Mục | Ghi gì |
| --- | --- |
| Máy và trình duyệt | Kèm dòng chẩn đoán của lượt quét đầu |
| Thời gian từ lúc mở đường dẫn tới lúc thấy câu dịch đầu tiên | |
| Chỗ bị kẹt | Bước nào, kẹt bao lâu, tự gỡ được hay phải hỏi |
| Câu hỏi họ hỏi | Chép nguyên văn |
| Điều họ không hiểu trên màn hình | Chữ nào, nút nào |
 
**Xong khi:** người đó xem được một tập mà không phải hỏi tác giả câu nào. Mỗi chỗ kẹt thành một việc sửa, làm xong thì thử lại với một người khác.
 