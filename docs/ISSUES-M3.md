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

**Trạng thái (20/12/2026):** đã gộp vào `dev_m3`. Chờ tác giả kiểm trên Mac. Nhánh `fix/ocr-startup`: trường WebGPU/WASM nay ghi thứ thật sự chạy. Trước đó mọi máy đều chạy WASM mà dòng chẩn đoán không cho thấy: với tùy chọn mặc định, thư viện OCR xin `cpu` (tức WASM) chứ không tự dò WebGPU, và tệp mô hình `.ort` của thư viện không tạo được phiên WebGPU. Nay tool xin `webgpu,wasm` khi trình duyệt có GPU, dùng bản `.onnx` của cùng mô hình, đọc thử một dòng ngay sau khi khởi động, và khi không dùng được WebGPU thì ghi WASM kèm lý do (`no WebGPU adapter`, `WebGPU device not created`, `WebGPU session failed: ...`, `WebGPU failed its first run: ...`). Dòng chẩn đoán có thêm "OCR start: ...": mô hình lấy từ bản lưu trên máy hay tải về (bao nhiêu MB), mất bao lâu, và thời gian khởi động bộ đọc. Đã kiểm trong Chrome không giao diện trên Mac: có GPU thì chạy WebGPU, tắt GPU thì chạy WASM; chưa kiểm trên Windows. Nhánh `fix/ocr-backend-safety` (20/12/2026): (1) WebGPU lỗi hoặc mất thiết bị giữa lượt quét thì bộ đọc dựng lại trên WASM một lần, đọc lại đúng khung vừa lỗi rồi quét tiếp bằng WASM; dòng chẩn đoán ghi lúc đổi (giây video, giây thứ mấy của lượt quét), lý do, thời gian dựng lại và số lần OCR lỗi ("OCR failures N"). WASM cũng lỗi (hoặc lỗi 3 khung liền) thì lượt quét dừng với mã lỗi `ocr-init`, trả video và đóng luồng chụp như mọi lỗi khác. (2) Cài đặt nâng cao "Đọc chữ bằng": Tự động (WebGPU khi chạy được, mặc định) hoặc Chỉ CPU (WASM), có hiệu lực từ lượt quét sau, ghi trong dòng chẩn đoán ("OCR backend: ..."). Máy nào WebGPU đã lỗi (lúc khởi động hoặc giữa lượt quét) thì nhớ lại trong `chrome.storage.local` (`ocr.gpuFailure`, kèm lý do và phiên bản) và các lượt sau dùng WASM cho tới khi lên phiên bản mới hoặc người dùng bấm "Thử lại WebGPU". (3) Phép thử lúc khởi động nay đọc một ảnh sinh ra trên canvas có một dòng chữ Hán thông dụng và một dòng chữ Latin kèm số (máy không có phông chữ Hán thì bỏ dòng Hán, không coi là lỗi), và WebGPU phải đọc giống WASM đọc cùng ảnh đó. Phiên WASM để so tốn 74 đến 112 ms trên Mac của tác giả (Chrome không giao diện), có ghi trong dòng chẩn đoán ("WASM reference"). (4) "Quét lại": video được gắn dấu quét trước khi mở luồng chụp, nên khung đầu không còn chụp lớp phủ bản dịch; dấu được gỡ trên mọi đường thoát. Tất cả có unit test và e2e trên trang giả lập; chưa chạy được lượt quét thật bằng WebGPU (sandbox không chụp tab được), nên đường đổi giữa lượt quét mới chỉ được kiểm bằng unit test. **Chờ người kiểm:** quét lại một tập Douyin đã biết bằng WebGPU rồi so với lượt WASM trước khi tin WebGPU.
 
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

**Trạng thái (19/12/2026):** đã có mã và test trên nhánh `m3/c-03-04`, **chờ người kiểm** trên Windows ở 100% và 150%. Vùng phụ đề nay tính theo phần trăm khung nhìn; offscreen tính hình chữ nhật nội dung tab trong luồng (co cho vừa, canh giữa, viền dưới 2 điểm ảnh coi như không có) rồi mới cắt (`cropInStream` trong `lib/capture-region.ts`). Khi mở luồng, giới hạn kích thước xin theo đúng tỉ lệ khung nhìn trong 1080p (`streamLimit`); chưa biết Chrome có tôn trọng không. Cùng tỉ lệ thì vùng cắt y hệt trước. Dòng chẩn đoán có thêm "tab content ... stream px"; nhãn vùng cắt đổi thành "Crop (% of tab viewport)". Chưa có số liệu thật của Mac trong tài liệu, nên test cho trường hợp Mac dùng số giả cùng tỉ lệ. Video trong iframe vẫn lệch như trước (đã ghi trên dòng chẩn đoán).
 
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

**Trạng thái (19/12/2026):** đã có mã và test trên nhánh `m3/c-03-04`, **chờ người kiểm** trên Windows (kể cả lượt tắt WebGPU). Logic nằm trong `lib/scan-pace.ts`: cứ 0,5 giây, `lib/scan-driver.ts` hỏi offscreen độ dài hàng đợi, thời gian OCR gần đây và số khung mỗi giây video, rồi đặt trần tốc độ cho trang (`pageScanCap`); trang áp trần như khi vùng đệm mỏng (bước 0,5x, thấp nhất 1x). Hàng đợi dự tính trước 1 giây: từ 1,5 giây việc thì giữ ở tốc độ OCR theo kịp, quá 3 giây thì hạ còn một nửa, dưới 0,75 giây thì tăng lại. Thanh tiến độ tính theo thời gian: đã chạy chia cho đã chạy cộng phần tua còn lại và hàng đợi OCR; tua xong thì ghi "Đã tua xong, đang đọc nốt N khung". OCR chạy bằng WASM thì popup báo máy quét chậm trong lượt quét đầu tiên như vậy trên máy (cờ `slowMachineNoticed`). Ghi chú 20/12/2026: trước nhánh `fix/ocr-startup` OCR luôn chạy WASM (xem C-02), nên máy nào cũng nhận thông báo này; nay thông báo theo backend thật sự chạy. Dòng chẩn đoán có thêm "OCR pace: ..." và số nhịp trang bị hạ vì hàng đợi. Test mô phỏng: OCR chậm gấp 5 lần thì hàng đợi không vượt 3 giây quá 1 giây và lượt quét xong. Giới hạn: OCR chậm đến mức 1x vẫn nhanh hơn sức đọc (chậm gấp 10 lần trong mô phỏng) thì hàng đợi vẫn dài ra, chỉ ngắn hơn nhiều so với không hạ tốc.
 
**Người làm:** Agent, có phần chờ người kiểm.
 
Trên máy Windows, sau khi tua xong tool còn mất 20 đến 30 giây đọc nốt hàng đợi OCR, trong lúc thanh tiến độ đứng ở 94%.
 
- Thanh tiến độ của giai đoạn quét tính cả phần OCR còn lại, và ghi rõ "đang đọc nốt N khung" khi video đã tua xong.
- Khi hàng đợi OCR dài quá một ngưỡng (đề nghị: quá 3 giây thật để đọc hết, theo tốc độ OCR đang đo), tool hạ tốc độ tua giống cách đã làm khi vùng đệm mỏng, rồi tăng lại khi hàng đợi ngắn đi. Con số tạm.
- Không có WebGPU thì OCR chạy bằng WASM: tool vẫn phải chạy, chậm hơn, và báo cho người dùng một lần rằng máy này quét chậm.
 
**Xong khi (máy kiểm):**
 
- Test đơn vị cho phần tính tiến độ và phần quyết định hạ tốc theo hàng đợi, với đồng hồ và tốc độ OCR giả.
- Test: OCR giả chậm gấp 5 lần thì hàng đợi không vượt ngưỡng quá 1 giây, và lượt quét vẫn xong.
 
**Ghi chú 21/12/2026 (nhánh `fix/snap-throttle`):** lượt quét thật trên Windows đã gặp đúng giới hạn trên. Với WebGPU, 101 ms mỗi khung, vùng phụ đề "thay đổi" 10,6 lần mỗi giây video ngay cả ở 1x (6119 khung chụp vì thay đổi), nên hàng đợi lên tới 318,7 giây việc và lượt quét mất 697 giây cho video 577 giây. Khung chụp vì thay đổi trước đây không bao giờ bị bỏ. Nay khi hàng đợi đã quá 3 giây việc, `lib/snap-trigger.ts` hoãn khung chụp vì thay đổi cho tới khi đã qua 1,25 lần thời gian OCR gần đây (tính theo đồng hồ thật) kể từ lần chụp trước. Ảnh mẫu của lần chụp trước được giữ, nên thay đổi vẫn được chụp ngay khi hết thời gian chờ: câu được đọc muộn chứ không mất, trừ câu ngắn hơn khoảng một lần đọc OCR. Test mô phỏng (thay đổi ở mọi nhịp, OCR 101 ms, 1x, 10 phút): không hoãn thì hàng đợi lên 1224 giây việc, có hoãn thì dưới 3,5 giây. Dòng chẩn đoán có thêm "N change stretches put off for a long OCR queue (M ticks)". Chưa rõ vì sao lượt WebGPU thấy thay đổi gấp 3 lần lượt WASM trên cùng video; nếu sau bản sửa vẫn chênh nhiều thì cần đo thêm.

**Ghi chú 21/12/2026 (nhánh `fix/dense-pace`):** lượt thử lại trên Windows sau `fix/snap-throttle`: hàng đợi không còn phình (GPU 697 → 534 giây, CPU 413 → 317 giây), nhưng cả hai lượt đều chụp sát mức trần của phanh, tức vùng phụ đề thay đổi gần như liên tục, và tốc độ vẫn bị giữ quanh 1x (GPU 1,1x). Nay phanh bắt đầu từ 1 giây việc trong hàng đợi (dưới mốc giữ tốc 1,5 giây của bộ hạ tốc). Khi phanh vừa phải hoãn khung trong 3 giây gần nhất, bộ hạ tốc đặt tốc độ theo tốc độ OCR: nhanh nhất mà vẫn còn một khung mỗi 0,5 giây video (0,5 / (1,25 × thời gian OCR)), ví dụ 105 ms ra 3,5x, 167 ms ra 2x. Hàng đợi vẫn quá 3 giây thì vẫn hạ như cũ. Dòng chẩn đoán có thêm "region changing faster than OCR on N/M polls". Test mô phỏng cả vòng (chụp, hàng đợi, bộ hạ tốc), video 577 giây: Windows GPU dưới 193 giây (không có thay đổi này là 288 giây), WASM dưới 321 giây, máy nhanh với vùng phụ đề yên vẫn 8x. Chưa kiểm trên máy thật.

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

**Trạng thái (19/12/2026):** xong phần agent, chờ tác giả. Đã làm: `copy-ort.mjs` chỉ chép cặp `ort-wasm-simd-threaded.jsep.mjs` và `.jsep.wasm` (đo bằng Chrome không giao diện: chạy OCR thật ở cả đường WebGPU và WASM, ghi các tệp `ort/` được xin, và OCR vẫn đọc đúng khi xoá sáu biến thể kia), build không còn bản sao WASM thứ hai trong `assets/`. Gói giải nén 121,50 MB còn 30,31 MB; zip 29,52 MB còn 7,16 MB. `npm run zip`; workflow Release dựng zip khi đẩy tag `v*`, chạy test trên chính zip đã giải nén rồi gắn vào bản phát hành. `spike-tests/smoke.mjs` thành `tests/e2e/extension.spec.ts` (`npm run test:ext`, chạy trong CI). README: trạng thái, mục "Cài cho người không rành", lý do từng quyền. Không đổi quyền nào: các quyền gọi nhà cung cấp dịch là của bước dịch trong service worker, không chỉ của trang thử, nên bỏ trang thử cũng không bớt được quyền. Thêm `PRIVACY.md`, `LICENSE` (giữ mọi quyền) và `THIRD-PARTY-LICENSES.md` (đóng kèm trong gói). Chờ tác giả: chọn số phiên bản (vẫn là 0.4.0) và đẩy tag đầu tiên; cài thật từ zip trên một máy khác, cả Chrome và Edge (H-04); xem lại câu "thứ duy nhất rời khỏi máy" trên trang chào, vì giọng lồng tiếng trực tuyến và lượt tải mô hình cũng đi qua mạng (`PRIVACY.md` đã ghi đủ). Ghi chú 20/12/2026 (nhánh `fix/ocr-startup`): đường "WebGPU" trong lần đo trên thật ra đã lặng lẽ chạy WASM, vì mô hình `.ort` không tạo được phiên WebGPU. Đo lại với mô hình `.onnx` (`tests/e2e/extension.spec.ts`): cả đường WebGPU và WASM đều chạy và đọc đúng dòng thử với đúng hai tệp `ort/` này.
 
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

**Trạng thái (21/12/2026):** tác giả đã thử bản `dev_m3-build` `0d81ad3` (`dev_m3` tại `35ce147`) trên Windows 11, Chrome 159, và báo ổn. Bản này có: phanh chụp khung và tốc độ quét theo tốc độ OCR (C-04, nhánh `fix/snap-throttle` và `fix/dense-pace`); sửa lỗi bản dịch không hiện trên YouTube (`fix/yt-overlay-frame`: video `object-fit: cover` làm khung video thành đối tượng rỗng, chữ và bảng chỉnh kiểu chữ bị đặt ở góc trang); tùy chọn "Đọc chữ bằng AI qua mạng" (`exp/cloud-ocr`, tắt sẵn). Lượt đo trên cùng video YouTube 577 giây trước các bản sửa: CPU 413 giây, GPU 697 giây; sau phanh: CPU 317 giây, GPU 534 giây; đọc chữ qua Gemini: 185 giây. Chưa làm: H-04 cần đường dẫn bản phát hành, tức chờ C-09 (số phiên bản, LICENSE, tag đầu tiên), rồi một người thứ hai tự cài.
 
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
  
---
 
## Đợt cải thiện 20/12/2026 (nhánh `dev_m3_improve`)

Tổng hợp từ `git log --first-parent --oneline dev_m3..dev_m3_improve`, các commit trong từng lần gộp và dòng "Trạng thái" của từng việc ở trên. Cột "Máy đã kiểm" chỉ ghi test đơn vị (unit), test Playwright trên trang giả lập (e2e) và test trên bản dựng của extension trong Chrome không giao diện (`npm run test:ext`). Không mục nào trong đợt này đã được kiểm trên trang thật.

### Đã gộp

| Gộp | Người dùng thấy gì | Máy đã kiểm |
| --- | --- | --- |
| `f9f574e` Xuất, nhập tệp phụ đề | Xuất SRT hoặc WebVTT (bản dịch, chữ gốc hoặc cả hai) từ popup, không thêm quyền. Nhập tệp .srt hoặc .vtt làm bản dịch của video đang mở | Unit (`subtitle-file`, `popup-subtitles`), e2e xuất tệp trong popup đã dựng |
| `05c9b0b` C-03 vùng cắt khi luồng có viền, C-04 nhịp quét theo OCR | Vùng cắt tính theo hình chữ nhật nội dung tab trong luồng chụp. Tốc độ tua hạ khi OCR dồn việc, thanh tiến độ theo thời gian thật, có dòng "Đã tua xong, đang đọc nốt N khung" | Unit (`capture-region`, `scan-pace`, `job`, `scan-diag`), e2e quét trên trang giả lập; mô phỏng OCR chậm gấp 5 lần |
| `d7ff70a` Lời gọi dịch bị treo | Lời gọi mô hình không trả gì sau 60 giây (hoặc 30 giây giữa hai mẩu) thì bỏ; mất mạng thì bỏ sớm hơn; lỗi 429 đầu tiên thử lại một lần. Popup nói vì sao đang chờ | Unit (`llm`, `translate`, `popup-view`) với máy chủ giả |
| `a5ce859` C-09 đóng gói và phát hành | Gói nhỏ hơn (zip 7,16 MB), `npm run zip`, workflow Release theo tag `v*`, README có mục cài cho người không rành, thêm `PRIVACY.md`, `LICENSE` giữ mọi quyền, `THIRD-PARTY-LICENSES.md` | `npm run test:ext` trên bản dựng. Workflow Release chưa chạy lần nào |
| `3f48513` Giữ bản dịch cũ khi Dịch lại | Bản dịch cũ vẫn dùng cho tới khi "Dịch lại" dịch xong; bấm bắt đầu ngay sau khi dừng thì chờ lượt cũ dọn xong | Unit (`job`) |
| `079c04c`, `b6eb245`, `7f5b585` Lượt quét bị kẹt | Trang im lặng 30 giây (đóng tab, tải lại, đi trang khác, mất mạng) hoặc đồng hồ video không tiến 60 giây thì lượt quét dừng với mã `scan-stalled`, video được trả về như cũ trên mọi đường lỗi. Lượt mới lấy khoá theo địa chỉ tab lúc bấm | Unit (`scan-driver` với đồng hồ giả, `popup-view`) |
| `d50e916` Key gắn với máy chủ | Key API chỉ được gửi tới máy chủ mà nó được nhập cho; key cũ được gắn lần đầu đọc tới. Lượt kết thúc thiếu câu thì popup nói còn bao nhiêu câu chưa dịch | Unit (`store`, `job`, `popup`, `popup-view`) |
| `ed7cd74` Ẩn lớp phủ khi quét | Đang quét thì lớp phủ không vẽ và lồng tiếng im. Alt+Shift+T không bị bắt khi đang gõ trong ô nhập. Câu trùng thời gian sửa đúng câu | Unit (`overlay-scan`, `overlay-edit`, `dub-driver`), e2e (`overlay-scan`, `overlay`) |
| `a882650` Khoá tập giữ query | Trang kiểu `/play?vid=1` và `/play?vid=2` không còn chung một tập; tham số nhiễu (`NOISE_PARAMS`) bị bỏ. Mọi lần ghi tập trong service worker đi qua một hàng đợi | Unit (`store`, `episode-race`) |
| `3071030` Trang nhập phụ đề, bản dịch lại còn dở | Nhập phụ đề trên trang riêng (hộp chọn tệp không làm mất việc nhập). Popup nói rõ bản Dịch lại còn dở, có "Hiện bản dịch cũ" và "Bỏ bản dịch dở". Hỏi trước khi Quét lại tập nhập từ tệp. Tập dịch xong mà rỗng thì không mời hiện | Unit (`import-page`, `popup`, `popup-view`, `popup-subtitles`), e2e nhập tệp qua trang nhập trên bản dựng |
| `1c6be32` Khởi động OCR | OCR khởi động trước khi chụp, có trạng thái và lỗi riêng trong popup. Mô hình tải một lần, ghim phiên bản, giữ trong Cache Storage. WebGPU chạy thật khi trình duyệt có GPU; dòng chẩn đoán ghi backend thật sự chạy | Unit (`ocr-model`, `ocr-backend`, `scan-driver`, `job`), `npm run test:ext` ở cả đường WebGPU và WASM trong Chrome không giao diện trên Mac, với ảnh chữ sinh ra |
| `128233c` Kiểm key trước khi quét | Thiếu key, hoặc key của máy chủ khác, thì báo trước khi quét, video không bị đụng tới. Một bản cài đặt cho cả lượt. Bản dịch đã lưu hiện được trên trang chưa chọn vùng (vùng mặc định ở dải dưới khung hình) | Unit (`job`, `timing`) |
| `53de99d` Câu chồng nhau, lớp phủ rời video bị ẩn | Câu chồng thời gian (tệp nhập) hiện xếp chồng, sửa được từng dòng, lồng tiếng đọc lần lượt. Lời sửa mang vị trí câu trong tập. Trang ẩn video cũ và hiện video mới thì lớp phủ chuyển sang video mới | Unit (`cue-edit`, `cue-lookup`, `dub`, `overlay-edit`, `overlay-follow`, `scan-mark`), e2e (`overlay`, `dub`) |
| `3c19642` Bảng thuật ngữ | Mục "Bảng thuật ngữ" trong popup, theo trang hoặc dùng chung, gửi kèm mỗi lời gọi dịch các mục có trong câu; nút kiểm các câu đã dịch, không gọi API | Unit (`glossary`, `glossary-store`, `popup-glossary`, `translate`, `job`) với máy chủ giả cho cả ba kiểu API |
| `ae202c1` WASM dự phòng cho WebGPU | WebGPU lỗi giữa lượt quét thì đọc tiếp bằng WASM và nhớ máy này cho các lượt sau. Cài đặt "Đọc chữ bằng": Tự động hoặc Chỉ CPU (WASM), nút "Thử lại WebGPU". Video được gắn dấu quét trước khi mở luồng chụp | Unit (`ocr-backend`, `scan-driver`, `scan-diag`, `store`, `popup`), e2e (`page-scan`), `npm run test:ext`. Đường đổi sang WASM giữa lượt quét chỉ có unit test: sandbox không chụp được tab |
| `0bf5091` Bắt đầu quét an toàn sau khi OCR khởi động chậm | Mã luồng chụp xin sau khi OCR sẵn sàng; nếu Chrome từ chối vì xin quá muộn (hơn 3 giây sau khi bấm) thì lỗi mới `start-again` bảo bấm lại một lần, bộ đọc vẫn chạy nên lần hai nhanh. Sau lúc chờ OCR, trang được dò lại và vùng cắt tính theo khung mới; trang đã sang tập khác thì dừng trước khi đụng tới video. Popup thôi đứng ở "Đang tải mô hình 100%" khi bộ đọc đang khởi động | Unit (`scan-driver`, `scan-generation`, `job`, `popup-view`). Chrome có từ chối lời xin muộn hay không thì chưa ai biết: dòng chẩn đoán ghi lúc xin và có bị từ chối không |

### Chờ người kiểm

Theo thứ tự quan trọng. Mỗi mục kèm cách kiểm; chép dòng chẩn đoán của lượt quét hoặc lượt dịch vào ghi chú khi kiểm.

1. **WebGPU chưa từng chạy trước đợt này.** Mọi số đo của M1 và M2 (tốc độ quét, thời gian OCR, số câu) là số đo trên WASM. Quét lại một tập Douyin đã biết bằng WebGPU (dòng chẩn đoán phải ghi WebGPU), so số câu, câu thiếu và câu sai với lượt WASM của M2. Làm trên Mac và trên Windows. Lệch nhiều thì để "Đọc chữ bằng: Chỉ CPU (WASM)" làm mặc định cho tới khi rõ.
2. **Lượt quét đầu trên hồ sơ Chrome mới, mạng chậm.** Mã luồng chụp nay chỉ được xin sau khi tải xong mô hình OCR, có khi vài phút sau cú bấm; Chrome có chấp nhận lời xin muộn như vậy không thì chưa biết. Tạo hồ sơ mới, giới hạn mạng (DevTools, Slow 4G, hoặc giới hạn ở mức máy), bấm "Quét và dịch": popup phải hiện tiến độ tải mô hình, rồi "Đã tải xong mô hình, đang khởi động bộ đọc chữ...", rồi quét. Nếu ra lỗi `start-again` thì bấm lại một lần phải quét được. Chép dòng chẩn đoán (thời điểm xin mã luồng, có bị từ chối không) để quyết có cần đổi cách làm.
3. **Đóng hoặc tải lại tab giữa lượt quét.** Trong lúc quét, đóng tab; lần khác, tải lại trang; lần khác, chuyển sang trang khác. Popup phải về lỗi `scan-stalled` hoặc sẵn sàng quét lại, không đứng ở "Đang quét" mãi; video (nếu còn) về đúng tốc độ, tiếng và vị trí.
4. **Giới hạn im lặng 30 giây khi tab chạy nền.** Bắt đầu quét một tập dài, chuyển sang tab khác hoặc thu nhỏ cửa sổ vài phút. Lượt quét không được dừng vì `scan-stalled` khi trang vẫn chạy; nếu dừng, ghi dòng chẩn đoán.
5. **C-03 trên Windows ở 100% và 150%.** Ở mỗi mức thu phóng của Windows, quét một đoạn 3 phút, bấm "Lưu ảnh vùng cắt" trong Chẩn đoán: ảnh phải nằm đúng phụ đề, số câu ngang với Mac trên cùng đoạn.
6. **C-04 trên Windows, và khi tắt WebGPU.** Trên máy Windows, theo dõi thanh tiến độ cả lượt: không đứng yên quá 5 giây. Chạy thêm một lượt với WebGPU tắt (cờ trình duyệt hoặc "Chỉ CPU (WASM)"), ghi tốc độ quét thật vào SPEC.
7. **Key gắn với máy chủ, cho người đang dùng openai-compatible.** Trên một hồ sơ có key OpenAI-compatible lưu từ trước đợt này (ví dụ Groq): mở popup, kiểm key, chạy một lượt dịch. Phải dịch được như trước; đổi sang nhà cung cấp khác rồi đổi lại thì địa chỉ máy chủ còn nguyên và key vẫn dùng được; xoá địa chỉ máy chủ thì key không được gửi tới api.openai.com (popup báo key của máy chủ khác).
8. **Trang nhập phụ đề, và tệp nhập vào trang chưa chọn vùng.** Trên Chrome thật (macOS, Windows): bấm "Nhập phụ đề", chọn tệp ở trang mới, quay lại tab video, bấm "Hiện bản dịch". Trên một trang chưa từng chọn vùng phụ đề, xem câu hiện ở đâu (vùng mặc định là dải dưới khung hình) và có đúng video không.
9. **Danh sách tham số nhiễu của khoá tập** (`NOISE_PARAMS` trong `lib/store.ts`). Đọc lại danh sách: tham số nào trên các trang hay xem thật ra là mã video thì phải bỏ khỏi danh sách (thêm nhầm là gộp hai video thành một tập). Thử một trang kiểu `?vid=` với hai video khác nhau: mỗi video một tập.
10. **Bảng thuật ngữ có làm bản dịch nhất quán hơn không.** Một tập dài (nhiều lô) và hai tập liền nhau của cùng bộ phim, Dịch lại có và không có bảng khoảng mười tên hay gặp. Xem tên có giống nhau giữa các lô và giữa hai tập, có câu gượng vì bị ép tên không, và số câu thiếu trong dòng chẩn đoán dịch có khớp câu sai thật không.
11. **Nhịp lồng tiếng khi câu chồng nhau.** Nhập một tệp .srt có câu chồng thời gian (hai người nói), bật lồng tiếng: câu sau chờ câu trước đọc xong, không cắt ngang, và không trễ dồn quá xa so với hình.
12. **Cài từ zip trên máy khác, và workflow Release chưa chạy lần nào.** Đẩy một tag thử, xem workflow dựng zip, chạy test trên zip đã giải nén và gắn vào bản phát hành. Tải zip đó về một máy khác, cài bằng "Tải tiện ích đã giải nén" trên cả Chrome và Edge, quét và dịch một tập.
13. **Quyết định chờ tác giả.**
    - Câu "Thứ duy nhất rời khỏi máy..." trên trang chào không còn đúng hẳn: giọng lồng tiếng trực tuyến gửi câu đã dịch tới Microsoft (Edge) hoặc Google (Chrome), và mô hình OCR được tải từ Hugging Face. `PRIVACY.md` đã ghi đủ; chọn sửa câu trên trang chào hay giữ.
    - Kho mã công khai nhưng `LICENSE` giữ mọi quyền và không cho ai quyền cài hay dùng. Chọn: thêm một câu cho phép cài và dùng cá nhân, đổi giấy phép, hay để kho riêng tư.
    - Số phiên bản (vẫn là 0.4.0) và tag đầu tiên để chạy workflow Release.

## Đợt cải thiện thứ hai, đêm 20 rạng 21/12/2026 (vẫn nhánh `dev_m3_improve`)

Cả hai đợt vào `dev_m3` ngày 21/12/2026 bằng một commit squash (`f0d154d`). Lịch sử từng nhánh (các mã commit trong hai bảng) vẫn nằm trên `dev_m3_improve`: giữ nhánh đó, và tách việc mới từ `dev_m3`.

Làm tiếp ngay sau đợt trên, cùng cách: mỗi việc một nhánh riêng, gộp bằng `git merge --no-ff`, chưa push. Bốn lượt rà chỉ đọc (dịch và lưu trữ, bảo mật, giao diện và lời văn, phần quét) và một lượt rà chỗ các nhánh đá nhau đã sinh ra phần lớn việc sửa. **Không có gì trong đợt này được chạy trên Douyin, YouTube, Windows hay với API thật.** "Đã kiểm" ở đây nghĩa là typecheck, lint, test đơn vị, test trên trang giả và test trên extension đã build với máy chủ LLM giả.

### Đã gộp

| Nhánh | Thay đổi |
| --- | --- |
| `fix/start-again-visible` | Lỗi giữa chừng (`start-again`, `scan-stalled`, `interrupted`...) hiện ở popup cả khi trang đã sang video khác (`JobStatus.movedTo`). |
| `feat/iframe-video` | Lượt quét cắt đúng vùng khi video nằm trong iframe, kể cả lồng nhau và khác nguồn (`lib/frame-offset.ts`). |
| `fix/srt-and-dub` | SRT/VTT thiếu dòng trống giữa hai câu không còn bị dồn thành một câu. Sau khi tua, lồng tiếng đọc câu vừa hiện; đổi tốc độ phát không đọc lại câu từ đầu. |
| `fix/store-single-writer` | Service worker là nơi duy nhất ghi tập: nhập, xoá, bỏ bản dịch lại đang dở đi qua thông điệp (`lib/episode-write.ts`). Xoá khi đang quét hoặc dịch bị từ chối kèm lời nhắc bấm Dừng. |
| `fix/security-bench-welcome` | Trang bench chỉ nhận https và coi lời xin quyền bị lỗi là bị từ chối; key cũ của bench bị xoá; lời gọi nhà cung cấp không theo chuyển hướng (`redirect: 'error'`); trang chào thử key trên đúng máy chủ key gắn với; giọng lồng tiếng ghi "trên máy" hoặc "trực tuyến". |
| `fix/translate-stream` | Câu cuối bị cắt giữa chừng được gửi lại; sự kiện lỗi nằm trong luồng 200 thành lỗi máy chủ và được thử lại có chờ; giới hạn im lặng 30 giây chỉ tính từ khi có chữ đầu tiên; câu trả lời xuống dòng được nối lại. |
| `feat/commands-shortcuts` | Phím tắt đi qua `chrome.commands`, đổi được ở `chrome://extensions/shortcuts`; popup có mục "Phím tắt". **Phím bật tắt bản dịch đổi từ Alt+Shift+T sang Alt+Shift+V.** |
| `feat/timing-offset` | Lệch thời gian phụ đề theo từng video (`Episode.offsetMs`), chỉnh trong popup, lớp phủ và lồng tiếng đổi ngay, tệp xuất có tính độ lệch. |
| `fix/sender-checks` | Bảng ai được gửi thông điệp nào (`lib/sender-policy.ts`): content script không chạy hay dừng được job, không đọc được ảnh chụp và chữ OCR từ offscreen; đồng hồ quét chỉ nhận từ đúng thẻ và khung đang quét. |
| `test/coverage-gaps` + `fix/coverage-followup` | 141 test độc lập. Sửa theo đó: câu trả lời đảo thứ tự vẫn khớp đúng câu; thuật ngữ riêng của trang được ưu tiên khi bảng chung đầy; vùng cắt không tràn ra ngoài luồng; SRT/VTT xuất rồi nhập lại không đổi chữ; câu nhập có độ dài 0 hiện 500 ms. |
| `fix/overlay-edit-and-welcome` | Câu đang sửa dở được lưu khi lớp phủ đóng vì bất kỳ lý do gì trừ Esc, và lưu về đúng video nó thuộc về. Trang chào nói đúng những gì rời máy. Bỏ hai chuỗi không dùng. |
| `fix/storage-quota-access` | Đầy 10 MB thì xoá video cũ nhất để lấy chỗ (không xoá video đang chạy); không đủ thì lỗi `storage-full` và lượt quét vừa xong được giữ lại. Công cụ chọn vùng không còn mở storage; storage khoá cho ngữ cảnh tin cậy (`setAccessLevel`). |
| `fix/popup-ux` | Popup soát lại lỗi cũ theo trạng thái hiện tại; lời lỗi nêu đúng nút đang hiện; hỏi lại trước khi xoá; gợi ý chi phí Dịch lại hiện thành chữ; tên cho trình đọc màn hình; thống nhất từ ngữ ("tiện ích", "video", "bản dịch lại đang dở"). |
| `test/full-flow` | 13 hành trình trên extension đã build với máy chủ LLM giả: nhập, sửa, xuất; Dịch lại có và không lỗi; 429; câu bị cắt; lỗi giữa luồng; key của máy chủ A không tới máy chủ B. |
| `fix/overlay-focus-trust` | Tab hoặc bấm ra ngoài ô sửa câu thì lưu như Enter; bảng kiểu chữ nhận tiêu điểm và có tên; sự kiện do trang tự phát bị bỏ qua. Shadow root vẫn mở (đóng thì test trên extension thật không đọc được lớp phủ). |
| `fix/scan-lifecycle` | Trả tiếng và nhả luồng chụp ngay khi tua xong; từ chối video trực tiếp (`live-video`); đồng hồ nhảy lùi ở cùng địa chỉ thì trả video về chỗ cũ; ghi đoạn đã quét (`scanStart`, `scanEnd`, `duration`) và báo khi quét thiếu; hàng đợi OCR tối đa 3000 khung; WebGPU đọc rỗng liên tiếp thì tự kiểm lại và rơi về WASM. |
| `fix/interaction-review` | Chỉ lý do cắt đã biết (`length`, `max_tokens`, bộ lọc, luồng đứt) mới khiến câu cuối bị gửi lại; lý do lạ như `eos_token` là kết thúc bình thường. Lượt quét giữ lại khi đầy bộ nhớ nằm trong `chrome.storage.session`, còn cho tới khi đóng trình duyệt. Đầy bộ nhớ lúc đang dịch có mã riêng `storage-full-translate`. |
| `feat/episode-title` | Danh sách "Video đã lưu" hiện tên trang (`Episode.title`, lấy từ tên thẻ lúc bấm, không gửi đi đâu). Cài đặt lồng tiếng (`dub.v1`) và danh sách Tự hiện nay chỉ service worker ghi. |
| `docs/consistency` | `docs/HANDOFF.md` và `README.md` khớp lại với mã: bảng thông điệp, danh sách mã lỗi, hợp đồng dữ liệu, chính sách người gửi, các bộ test. Quy tắc số 4 giữ nguyên, thêm một ghi chú bên dưới. |

Ba chỗ các nhánh đá nhau đã bắt và sửa: chính sách người gửi từ chối lượt lưu câu sửa dở của video trước (cùng trang web thì nay được nhận); nó từ chối mọi lệnh của popup khi popup mở trong thẻ; và bản sửa "gửi lại câu cuối bị cắt" làm mất câu cuối với máy chủ báo kết thúc bằng tên lạ.

### Nhánh không gộp

- `feat/iframe-overlay`: lớp phủ được tiêm vào mọi khung và chỉ khung giữ video vẽ và lồng tiếng; công cụ chọn vùng thấy video trong iframe. Đã gộp, qua đủ test (kể cả 5 test trên extension đã build), rồi **hoàn lại** vì lượt rà cuối chỉ ra rủi ro cho mọi trang thường, chưa thử được trên trang thật: (1) Tự hiện có thể giao lớp phủ cho một khung phụ có video quảng cáo hay xem trước, khung trên cùng bị từ chối và không hỏi lại, các video sau trên thẻ đó không còn tự hiện; (2) các khung khác bị gỡ lớp phủ trước khi khung được chọn nhận xong, nếu lượt gửi đó hỏng thì không còn gì trên màn hình; (3) lượt hỏi các khung không có giới hạn thời gian và nằm trên mọi đường (hiện câu, phím tắt, lồng tiếng), một khung con tải chậm làm chậm tất cả; (4) khung con khác nguồn mà tiện ích có quyền (ví dụ `*.hf.co`) sửa được tập, kiểu chữ và vùng của trang trên cùng; (5) ở khung con, khi trang trên cùng sang video khác mà iframe giữ nguyên, câu của video cũ vẫn hiện. Cả năm điểm đã được sửa trên chính nhánh đó sau khi hoàn (bốn commit, `ea18527` tới `d4e3398`; 1401 test đơn vị và 5 hành trình iframe qua, bộ e2e đầy đủ chưa chạy lại), nhưng nhánh tách từ nền cũ hơn: 12 hành trình popup đỏ trên nhánh đó là lỗi đã sửa ở `dev_m3_improve`. `dev_m3` nhận hai đợt cải thiện dưới dạng một commit squash (`f0d154d`), không chứa lần gộp hay lần hoàn này, nên **đừng merge cả nhánh** (nhánh tách từ `dev_m3_improve`, merge sẽ kéo theo lịch sử cũ và xung đột với commit squash). Để gộp lại: tạo nhánh mới từ `dev_m3`, cherry-pick sáu commit của nhánh theo thứ tự (`7e5f436`, `eb246a3`, rồi `ea18527`, `176ca4d`, `9060b0c`, `d4e3398`), chạy đủ bộ test, rồi thử trên Douyin và YouTube.
- `exp/caption-builder`: ba thay đổi cách dựng câu (chữ hiện dần và karaoke, một khung đọc hỏng làm đứt câu, hai câu gần giống liền kề). Trên 7 lượt quét thật trong `fixtures/` không đổi dòng nào; trên dữ liệu giả lập bớt dòng thừa nhưng mất 1 dòng ở 3 lượt. Cần so với mốc M2 trên video thật rồi mới quyết. Thay đổi thứ ba chính người viết cũng khuyên không nhận.

### Biết mà chưa sửa

- **Mốc thời gian của câu có thể trễ theo tốc độ quét.** Khung hình được vẽ ra sớm hơn thời điểm nó được gắn giờ một khoảng bằng độ trễ chụp; ước tính từ mã (chưa đo) khoảng 0,6 đến 1,2 giây ở 8x, và đổi theo tốc độ trong cùng một lượt nên `cueLeadSeconds` cố định không bù được. Sửa đúng cần `requestVideoFrameCallback` ở cả hai đầu và phải đo trên video thật.
- Iframe khác nguồn trên trang thật: không quét và không hiện bản dịch được, vì cú bấm chỉ cấp quyền cho nguồn của khung trên cùng. Cần một bước xin quyền trong popup; chưa làm.
- Sửa câu trong 0,5 giây ngay sau khi trang đổi video (trước nhịp kiểm của lớp phủ) vẫn có thể bị từ chối lặng lẽ.

### Chờ người kiểm (thêm vào danh sách của đợt trước)

1. **YouTube chuyển video không tải lại trang.** Việc tìm bản dịch cho lớp phủ nay dựa vào địa chỉ trang do Chrome khai cho người gửi, không lấy từ nội dung thông điệp. Mở một video đã dịch, bấm sang video đã dịch khác: lớp phủ phải hiện bản dịch của video mới. Đây là rủi ro lớn nhất của đợt.
2. **Storage đã khoá.** Chọn vùng, mở lại công cụ chọn vùng (vùng cũ phải hiện), tự hiện bản dịch trên trang đã cấp quyền, đổi và lưu kiểu chữ. Trong DevTools, ở ngữ cảnh content script của tiện ích, `chrome.storage.local` phải không đọc được.
3. **Gõ tiếng Việt trong ô sửa câu** bằng Telex và VNI: gõ dở một từ rồi bấm Tab, bấm ra ngoài, bấm vào video. Xem chữ có được lưu đủ không, video có tự chạy rồi dừng lại không.
4. **Alt+Shift+V** (Option+Shift+V trên Mac) bật tắt bản dịch, cả khi toàn màn hình; đổi phím ở `chrome://extensions/shortcuts`; bản cài cũ có nhận hai lệnh mới sau khi cập nhật không.
5. **Sau khi tua xong**, thẻ có tiếng lại và dấu đang chụp tắt ngay, không đợi OCR đọc hết.
6. **Video có quảng cáo giữa chừng, và một buổi phát trực tiếp.** Lượt quét phải dừng và trả video về chỗ cũ; phát trực tiếp phải báo lỗi `live-video` trước khi đụng tới video.
7. **Lệch thời gian phụ đề** trên video thật: câu dịch chuyển ngay khi bấm, lồng tiếng theo kịp, tệp xuất khớp trong một trình phát khác. Hàng nút có vừa bề ngang popup không.
8. **Sau khi tua trong tệp có câu chồng nhau**, lồng tiếng nay đọc câu vừa hiện chứ không phải câu sớm nhất còn trên màn hình. Hành vi cũ có test khẳng định riêng; xác nhận đổi như vậy là đúng ý.
9. **Một lượt dịch thật với mỗi nhà cung cấp** (Gemini, Anthropic, một máy chủ openai-compatible): chạy hết, không gửi lại câu cuối vô cớ, không mất câu cuối.
10. **Quyết định chờ tác giả:** lời văn mới của trang chào; key cũ của trang bench bị xoá; khi model trả hai dòng cùng số thì dòng lặp đúng kiểu danh sách thay dòng cũ, còn lại coi là phần nối; ngưỡng báo "quét thiếu" (bắt đầu sau 5 giây, hoặc kết thúc sớm hơn 5% độ dài).
