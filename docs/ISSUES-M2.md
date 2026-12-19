# Chia việc M2

Mục tiêu M2: trên Douyin, một tập bất kỳ chạy trọn mà không phải bấm lại lần nào, kể cả khi xem toàn màn hình; tỉ lệ câu sót, câu dịch hỏng có con số đo được; và có bản lồng tiếng đầu tiên để đánh giá. Đọc `docs/HANDOFF.md` và mục "Nghiệm thu M1" của `docs/SPEC.md` trước.

Cách đọc mỗi việc giống `docs/ISSUES.md`: **Người làm**, **Xong khi**, **Chờ người kiểm**, **Không làm**.

## Căn cứ xếp thứ tự

Thứ tự dựa trên những gì đã gặp ở năm tập của M1, không dựa trên danh sách dự kiến viết trước đó.

| Đã gặp | Mức ảnh hưởng | Việc |
| --- | --- | --- |
| Gemini cắt luồng hoặc trả 503, có lần lượt dịch dừng ở 148/187 và phải bấm Dịch tiếp | Phải làm tay | B-03 |
| Tải lại trang thì phải bấm Hiện bản dịch | Phải làm tay, mỗi lần xem lại | B-07 |
| Sót câu ngắn 1 đến 2 chữ, chưa đếm | Thấp nhưng chưa có số | B-01, B-02 |
| Đại từ nhân xưng chưa hợp vai | Chấp nhận được, là lỗi dịch nhìn thấy nhiều nhất | B-05, B-06 |
| Một câu ra tiếng Anh | Hiếm | B-04 |
| Chưa đo thời gian dịch và tổng thời gian chờ | Thiếu số liệu | B-01 |
| Tác giả xem toàn màn hình, lúc đó lớp phủ bị ẩn | Mất bản dịch khi phóng to | B-08 |
| Tác giả muốn lồng tiếng, trước đây làm tay bằng CapCut | Tính năng mới, giúp ích nhiều | B-11 |

Hai việc trong danh sách dự kiến cũ bị hạ xuống:

- **Quét bù đoạn mất hình.** Cả năm tập không có đoạn nào mất hình kể từ khi tool tự hạ tốc. Giữ dòng chẩn đoán, chỉ làm khi gặp lại.
- **YouTube và tiếng Anh.** Vẫn làm trong M2 nhưng sau cùng (B-09), khi chất lượng trên Douyin đã có số đo.

## Thứ tự và phụ thuộc

| Việc | Tên | Người làm | Cần xong trước | Chạy song song với |
| --- | --- | --- | --- | --- |
| B-01 | Đo thời gian chờ và đo câu sót bằng lượt quét đối chứng | Agent + Người | | B-03, B-06, B-07, B-10 |
| B-02 | Sửa việc sót câu ngắn | Agent + Người | B-01 | B-03 đến B-08 |
| B-03 | Dịch chịu được 503 và luồng bị cắt | Agent | | B-01, B-06, B-07, B-10 |
| B-04 | Bắt câu dịch ra tiếng Anh | Agent | B-03 | B-01, B-02, B-06, B-07 |
| B-05 | Bảng nhân vật tự sinh để xưng hô đúng vai | Agent + Người | B-04 | B-02, B-06, B-07 |
| B-06 | Người dùng sửa bản dịch từng câu | Agent + Người | | B-01 đến B-05, B-07 |
| B-07 | Tự hiện bản dịch sau khi tải lại trang | Agent + Người | | mọi việc trừ B-08 |
| B-08 | Chế độ toàn màn hình | Agent + Người | B-06, B-07 | B-01 đến B-05 |
| B-11 | Lồng tiếng bản đầu | Agent + Người | B-08 | B-01 đến B-05, B-10 |
| B-09 | YouTube và tiếng Anh | Agent + Người | B-02, B-05 | |
| B-10 | Đối chiếu API, tên mô hình và giá với trang chính thức | Agent | | mọi việc |
| H-03 | Nghiệm thu M2 | Người | tất cả | |

Điểm dễ xung đột: B-03, B-04, B-05 cùng sửa `lib/translate.ts` và `lib/llm.ts`, nên làm nối tiếp. B-06, B-07, B-08, B-11 cùng đụng lớp phủ: B-06 sở hữu `lib/overlay.ts`, B-07 sở hữu phần đăng ký content script trong `entrypoints/background.ts`, B-08 làm sau cả hai, B-11 làm sau B-08 và để logic riêng trong `lib/dub.ts`. B-06 đổi `lib/types.ts`, phải là PR riêng gộp trước.

---

## B-01. Đo thời gian chờ và đo câu sót

**Người làm:** Agent, có phần chờ người kiểm.

Hai con số M1 chưa có: người dùng chờ bao lâu, và sót bao nhiêu câu.

- Dòng chẩn đoán của mỗi lượt ghi thêm thời gian thật của từng giai đoạn: quét, chờ OCR xong, dịch, và tổng từ lúc bấm tới lúc sẵn sàng.
- Thêm chế độ **quét đối chứng**, chỉ mở từ mục Chẩn đoán: quét ở 1x và chụp khung theo nhịp cố định (mỗi 100 ms), không xét vùng có đổi hay không. Kết quả lưu riêng, không ghi đè tập đang dùng và không gửi đi dịch.
- Nút "So với lượt đối chứng" dùng `lib/recall.ts` để in tỉ lệ bắt được, danh sách câu sót kèm mốc thời gian, và số câu sót có độ dài 1 đến 2 chữ.

**Xong khi:**

- Test đơn vị cho phần ghi thời gian và phần so khớp (dùng `fixtures/`).
- Lượt đối chứng không làm thay đổi tập đã lưu của cùng video (test kho lưu).
- Chế độ thường không đổi hành vi.

**Chờ người kiểm:** chạy lượt đối chứng trên một tập đã xem (chọn đoạn 3 đến 5 phút có nhiều câu ngắn), chép kết quả so khớp vào `docs/SPEC.md`. Đây là con số gốc để B-02 so sánh.

**Không làm:** chưa sửa gì ở cách chụp khung.

---

## B-02. Sửa việc sót câu ngắn

**Người làm:** Agent, có phần chờ người kiểm.

Giả thuyết hiện có (chưa kiểm chứng): tool chỉ chụp khung khi sai khác trung bình trên ảnh xám 64x16 vượt 4 (`DIFF_THRESHOLD` trong `entrypoints/offscreen/main.ts`). Câu một hai chữ chỉ đổi một phần nhỏ của vùng nên trung bình không vượt ngưỡng.

- Tách phần quyết định chụp ra `lib/snap-trigger.ts`, thuần, nhận hai ảnh xám và trả có chụp hay không.
- Đổi tiêu chí: tính sai khác theo từng cột (hoặc từng ô) và chụp khi có một cụm ô liền nhau đổi rõ, thay vì lấy trung bình cả vùng.
- Thêm nhịp chụp tối thiểu: không quá 0,5 giây video giữa hai lần chụp, kể cả khi không thấy đổi. Con số tạm, chỉnh theo kết quả đo.
- Theo dõi số khung đưa vào OCR. Ở tốc độ thật 8x, hàng đợi OCR không được dồn quá 2 giây thật khi quét xong.

**Xong khi:**

- Test đơn vị trên ảnh tự dựng: thêm một cụm nhỏ cỡ hai chữ vào vùng trống thì chụp; hai ảnh giống nhau cộng nhiễu nhẹ thì không chụp; đổi cả dòng thì chụp.
- Các test trên `fixtures/` vẫn qua.

**Chờ người kiểm:** quét lại đúng đoạn của B-01 ở 8x, so với lượt đối chứng. Đạt khi số câu ngắn bị sót giảm rõ so với con số gốc và tổng tỉ lệ bắt được không giảm. Nếu không cải thiện thì giả thuyết sai: ghi lại, lấy mốc thời gian của ba câu bị sót và xem ảnh OCR ở đúng các mốc đó trước khi thử hướng khác.

**Không làm:** không lọc theo số lần đọc (xem "Bẫy đã gặp" trong HANDOFF).

---

## B-03. Dịch chịu được 503 và luồng bị cắt

**Người làm:** Agent.

Đã gặp bốn lần qua các lượt chạy M1. Ba lần tool tự gửi lại được, một lần lượt dịch dừng vì 503 liên tiếp.

- Thử lại 5xx và mất mạng theo nhịp 2, 6, 15, 30 giây (hiện là 2 và 6).
- Cỡ lô mặc định xuống 80 câu (hiện 150), và là một cài đặt nâng cao. Con số tạm: lô 99 và 108 câu đã chạy trọn, lô 150 câu đã bị cắt hai lần.
- Ghi lý do kết thúc của mỗi lời gọi vào dòng chẩn đoán (kết thúc bình thường, hết token, bị chặn, luồng đứt không lý do, mã HTTP).
- Khi một lô thất bại sau hết các lần thử, lưu phần đã có và đi tiếp các lô sau, rồi quay lại lô hỏng một lượt cuối. Chỉ báo lỗi khi lượt cuối vẫn hỏng.
- Trong lúc chờ thử lại, trạng thái hiện cho người dùng nói rõ đang chờ máy chủ, còn bao nhiêu giây.

**Xong khi (máy chủ giả):**

- 503 ba lần rồi thành công ở lần thứ tư: lượt dịch xong, không báo lỗi.
- Luồng đứt giữa chừng ở lô thứ hai của ba lô: cả ba lô cuối cùng đủ câu.
- Một lô hỏng hẳn: các lô khác vẫn được dịch và lưu, lỗi báo đúng số câu còn thiếu, Dịch tiếp chỉ gửi những câu đó.
- Dòng chẩn đoán có lý do kết thúc của từng lời gọi.
- Test dùng đồng hồ giả, không ngủ thật.

**Không làm:** không thêm mô hình dự phòng. Nếu sau việc này 503 vẫn làm dừng lượt dịch thì mới bàn.

---

## B-04. Bắt câu dịch ra tiếng Anh

**Người làm:** Agent.

`两日后` đã ra "Two days later" và bộ kiểm `badOutput` không bắt được.

- Thêm lý do `english`: dòng có từ hai từ trở lên, không có ký tự tiếng Việt có dấu nào, và chứa ít nhất một từ trong danh sách từ chức năng tiếng Anh (the, and, later, you, is, are, of, to...).
- Dòng bị bắt đi theo đường gửi lại sẵn có.

**Xong khi:**

- Test: "Two days later", "What are you doing" bị bắt. "Anh ta", "Sao", "Ok", "Thiên Cơ Ẩm", "Ha ha ha" không bị bắt.
- Chạy bộ kiểm trên cột LLM của `fixtures/batch-translate-55-lines.txt`: không dòng nào bị bắt nhầm.

---

## B-05. Bảng nhân vật tự sinh

**Người làm:** Agent, có phần chờ người kiểm. Đây là thử nghiệm: chỉ giữ lại nếu người kiểm thấy tốt hơn.

Đại từ nhân xưng sai vai vì mô hình không biết ai là ai. Người dùng không nên phải nhập bảng tên bằng tay.

- Trước khi dịch, gọi mô hình một lần với toàn bộ chữ gốc của tập, yêu cầu trả về bảng nhân vật ngắn dạng JSON: tên, giới tính đoán được, vai vế, quan hệ với nhân vật khác, cách xưng hô tiếng Việt đề nghị giữa từng cặp.
- Đính bảng đó vào đầu mỗi lô dịch.
- Lưu bảng vào tập phim (trường mới `cast`, tuỳ chọn). Đổi `lib/types.ts` trong cùng PR đổi kiểu của B-06 nếu B-06 chưa gộp, nếu rồi thì PR riêng.
- Lời gọi sinh bảng hỏng hoặc trả JSON không đọc được thì bỏ qua và dịch như cũ, ghi vào dòng chẩn đoán.
- Có công tắc trong cài đặt nâng cao, mặc định bật.

**Xong khi (máy chủ giả):**

- Đúng một lời gọi sinh bảng cho mỗi lượt dịch, và bảng có mặt trong thân của mọi lô.
- Lời gọi sinh bảng hỏng không làm hỏng lượt dịch.
- Tắt công tắc thì không có lời gọi sinh bảng.
- Câu lệnh mới không chứa ví dụ lấy từ một bộ phim cụ thể.

**Chờ người kiểm:** lấy một tập đã xem, bấm Dịch lại với công tắc tắt rồi bật, đọc so hai bản ở 30 câu có xưng hô. Ghi số câu xưng hô đúng vai của mỗi bản vào SPEC. Bản bật không hơn rõ thì đặt mặc định về tắt và ghi lại.

**Không làm:** chưa dùng lại bảng nhân vật giữa các tập của cùng một bộ phim (cần nhận ra bộ phim, để sau v1).

---

## B-06. Người dùng sửa bản dịch từng câu

**Người làm:** Agent, có phần chờ người kiểm.

Dịch luôn có thể sai. Cho sửa tại chỗ là lối thoát rẻ nhất.

- `Cue` thêm trường tuỳ chọn `edited?: boolean`. PR riêng cho `lib/types.ts`, gộp trước.
- Trên lớp phủ: phím tắt (đề nghị `E`) hoặc bấm vào dòng chữ thì tạm dừng video và biến dòng đang hiện thành ô nhập. Enter lưu, Esc huỷ, sau đó video phát tiếp nếu trước đó đang phát.
- Lưu vào tập phim qua `lib/store.ts`, đánh dấu `edited`.
- "Dịch tiếp" và "Dịch lại" giữ nguyên các câu đã sửa. "Quét lại" thay cả tập nên phải hỏi trước nếu tập có câu đã sửa.
- Phím tắt không được nuốt phím khi người dùng đang gõ ở ô nhập khác của trang.

**Xong khi (Playwright trên trang giả lập):**

- Sửa một câu, tua đi rồi tua lại: hiện chữ đã sửa.
- Nạp lại danh sách câu từ kho: chữ đã sửa còn đó.
- Dịch lại với máy chủ giả: câu đã sửa không đổi, các câu khác đổi.
- Esc không lưu gì. Gõ `E` trong một ô nhập của trang không mở chế độ sửa.

**Chờ người kiểm:** trên Douyin, ô nhập có nhận được bàn phím không (trang có thể chặn phím), gõ tiếng Việt có dấu bằng bộ gõ có ổn không.

**Không làm:** chưa làm màn hình danh sách cả tập để sửa hàng loạt, chưa sửa chữ gốc hay mốc thời gian.

---

## B-07. Tự hiện bản dịch sau khi tải lại trang

**Người làm:** Agent, có phần chờ người kiểm.

Hiện phải bấm "Hiện bản dịch" sau mỗi lần tải lại, vì extension chỉ có quyền trên tab khi người dùng bấm.

- Trong popup, khi tập đã sẵn sàng, hiện một lựa chọn "Tự hiện bản dịch trên trang này". Bấm thì xin quyền cho đúng origin đó qua `chrome.permissions.request` (manifest đã có `optional_host_permissions`).
- Được cấp thì đăng ký content script lớp phủ cho origin đó bằng `chrome.scripting.registerContentScripts`. Lớp phủ tự tra kho theo địa chỉ trang và hiện nếu có bản dịch.
- Cài đặt có danh sách các trang đã cấp quyền và nút gỡ (gỡ cả quyền lẫn đăng ký).
- Không xin quyền cho mọi trang, không xin lúc cài đặt. Nêu lý do xin quyền trong PR (quy tắc 5 của HANDOFF).

**Xong khi:**

- Test đơn vị cho luồng cấp và gỡ quyền với `chrome.permissions` và `chrome.scripting` giả: cấp thì có đúng một đăng ký cho origin, gỡ thì hết, từ chối thì không đăng ký gì và không báo lỗi.
- Trang chưa có bản dịch thì content script không vẽ gì và không gọi mạng.

**Chờ người kiểm:** trên Douyin, cấp quyền, tải lại trang một tập đã dịch: bản dịch tự hiện. Chuyển sang tập chưa dịch: không hiện gì.

---

## B-08. Chế độ toàn màn hình

**Người làm:** Agent, có phần chờ người kiểm.

- Khi trang vào toàn màn hình, chuyển lớp phủ vào bên trong phần tử đang toàn màn hình, thoát thì chuyển về.
- Vùng phụ đề lưu theo tỉ lệ của thẻ video nên không cần chọn lại.
- Chế độ sửa câu (B-06) vẫn dùng được khi toàn màn hình.
- Tác giả xem toàn màn hình thường xuyên, nên đây là việc bắt buộc của M2, không phải tuỳ chọn.

**Xong khi (Playwright):** vào và ra toàn màn hình trên trang giả lập, lớp phủ luôn nằm trong khung video và hiện đúng câu; không còn phần tử sót lại sau khi gỡ.

**Chờ người kiểm:** trên Douyin, cả nút toàn màn hình của trang lẫn phím tắt.

**Không làm:** chưa hỗ trợ quét khi đang toàn màn hình.

---

## B-09. YouTube và tiếng Anh

**Người làm:** Agent, có phần chờ người kiểm. Làm sau cùng. Cắt thành việc nhỏ hơn khi bắt đầu, vì chưa có lần thử nào trên YouTube.

Những điểm đã biết là khác Douyin:

- Trình phát khác: cần kiểm việc chọn thẻ video, khoá tốc độ, và quảng cáo chen giữa (đồng hồ video nhảy, phải nhận ra và không quét quảng cáo).
- Tiếng Anh: mô hình OCR khác, so độ giống theo từ thay vì theo chữ, câu lệnh dịch riêng, bộ kiểm "còn chữ Hán" không áp dụng.
- Video có phụ đề của nền tảng thì không cần OCR. Việc này chỉ lo phụ đề in cứng; phụ đề nền tảng vẫn để sau v1.

**Bước đầu tiên (Người):** chạy bản hiện tại trên hai video YouTube có phụ đề tiếng Trung in cứng, chép dòng chẩn đoán. Kết quả quyết định việc cần cắt.

**Quyết định ngày 19/12/2026:** tác giả đã chạy YouTube có phụ đề tiếng Trung trên Mac và Chrome, kết quả ổn. Phần YouTube coi như đạt cho M2. Lỗi trên Windows là do khung nhìn lệch tỉ lệ với khung hình chụp, xem mục lượt sửa Windows trong TODO. **Phần tiếng Anh chuyển sang M3.** Bản hiện tại bỏ mọi dòng OCR không có chữ Hán (`entrypoints/offscreen/main.ts`), và câu lệnh dịch chỉ viết cho tiếng Trung.

---

## B-10. Đối chiếu với trang chính thức

**Người làm:** Agent có truy cập web.

- Kiểm lệnh gọi Gemini đang dùng (`streamGenerateContent`) còn được hỗ trợ không, có lịch ngừng không.
- Đối chiếu tên mô hình và giá trong `PRESETS` của `lib/llm.ts` với trang giá chính thức của từng nhà cung cấp.
- Kiểm hạn mức bậc miễn phí của Gemini cho mô hình mặc định: số lời gọi mỗi phút và mỗi ngày. Từ đó tính một ngày xem được bao nhiêu tập với cỡ lô của B-03.
- Cho bước sau của lồng tiếng: Gemini TTS có hỗ trợ tiếng Việt không, có bậc miễn phí không, hạn mức bao nhiêu, và một lời gọi đọc được nhiều câu rồi tách lại theo câu được không. Chỉ tra cứu và ghi lại, chưa viết mã.

**Xong khi:** `docs/SPEC.md` có một mục ngắn ghi từng điểm, mỗi điểm kèm đường dẫn trang chính thức và ngày xem. Điểm nào không tìm thấy nguồn chính thức thì ghi rõ là chưa xác minh. Mã chỉ đổi khi có tên mô hình hoặc giá sai.

---

## B-11. Lồng tiếng bản đầu

**Người làm:** Agent, có phần chờ người kiểm. Đây là bản thử để trả lời câu hỏi "nghe có dùng được không", chưa phải bản cuối.

Đọc bản dịch thành tiếng Việt theo nhịp video và hạ tiếng gốc trong lúc đọc. Dùng giọng đọc có sẵn của máy (máy tác giả có giọng Linh), không gọi API, không cần key.

- `lib/dub.ts`, thuần: nhận danh sách câu, thời điểm hiện tại và tốc độ phát, trả về câu cần đọc và tốc độ đọc. Ước thời lượng đọc theo số tiếng của câu. Khoảng cho phép của một câu là từ lúc nó bắt đầu tới lúc câu sau bắt đầu. Ước lượng dài hơn khoảng cho phép thì tăng tốc độ đọc, tối đa 1,6 lần. Các con số là tạm.
- Câu chưa đọc xong mà câu sau đã tới: nếu ước còn dưới 0,7 giây thì đọc nốt rồi đọc câu sau, còn lại thì cắt. Ghi số lần cắt và số lần phải tăng tốc vào dòng chẩn đoán.
- Đọc bằng `speechSynthesis` trong content script, chọn giọng có ngôn ngữ `vi`. **Cần kiểm trước khi viết nhiều:** Chrome có thể chặn `speechSynthesis.speak` khi trang chưa có thao tác của người dùng. Nếu bị chặn trên Douyin thì chuyển sang `chrome.tts` gọi từ service worker, và nêu lý do xin quyền `tts` trong PR (quy tắc 5).
- Tua, tạm dừng, đổi video: dừng đọc ngay. Phát tiếp thì đọc từ câu đang hiện. Tốc độ đọc nhân theo tốc độ phát của video.
- Hạ tiếng: trong lúc đang đọc, nhân âm lượng video với một hệ số (mặc định 0,25, chỉnh được trong cài đặt), đọc xong thì trả lại sau 0,3 giây. Nhớ âm lượng người dùng đang đặt và trả đúng về đó khi tắt lồng tiếng hoặc gỡ lớp phủ. Nếu trang tự đặt lại âm lượng như đã làm với tốc độ thì ghi nhận trong dòng chẩn đoán, chưa cần chặn.
- Bật tắt bằng một nút trong popup và một phím tắt. Mặc định tắt. Có thể bật lồng tiếng mà vẫn giữ hoặc ẩn chữ.
- Máy không có giọng tiếng Việt: nút bật báo rõ và chỉ cách cài giọng, không im lặng.
- Chạy được ở toàn màn hình (B-08) và không đọc khi người dùng đang sửa câu (B-06).

**Xong khi (máy kiểm):**

- Test đơn vị cho `lib/dub.ts`: câu vừa khoảng thì tốc độ 1; câu dài thì tốc độ tăng nhưng không quá 1,6; hai câu sát nhau cho đúng quyết định đọc nốt hoặc cắt; tua giữa chừng trả về đúng câu của thời điểm mới; video phát 2x thì tốc độ đọc nhân đôi.
- Playwright trên trang giả lập với `speechSynthesis` giả: mỗi câu được đọc đúng một lần khi phát liền mạch; tạm dừng thì có lệnh huỷ; âm lượng video hạ trong lúc đọc và về đúng giá trị ban đầu sau khi tắt.
- Tắt lồng tiếng thì không còn lời gọi đọc nào và âm lượng không bị đụng tới.

**Chờ người kiểm:** xem một tập trên Douyin với lồng tiếng bật, ghi vào SPEC:

| Mục | Ghi gì |
| --- | --- |
| Có nghe được không | Theo được nội dung mà không cần nhìn chữ, hay vẫn phải đọc |
| Nhịp | Số lần cắt và số lần tăng tốc từ dòng chẩn đoán, so với tổng số câu |
| Mức hạ tiếng | Hệ số bạn thấy dễ nghe nhất |
| Giọng | Giọng Linh có chấp nhận được cho cả tập không |
| Lỗi | Tiếng còn đọc sau khi dừng, đọc lặp, âm lượng không về như cũ |

Kết quả quyết định bước sau: giữ nguyên, dặn mô hình dịch gọn hơn khi bật lồng tiếng, hay chuyển sang giọng API (xem phần tra cứu ở B-10).

**Không làm:** không tách giọng khỏi nhạc và tiếng động, không gọi API giọng nói, không chọn giọng theo nhân vật, không tạo tệp âm thanh để tải về.

---

## H-03. Nghiệm thu M2

**Người làm:** Người.

Xem năm tập trên Douyin, trong đó một tập trên 15 phút, có tải lại trang giữa chừng ở ít nhất hai tập, xem toàn màn hình ở ít nhất hai tập, và bật lồng tiếng ở ít nhất một tập.

| Mục | Ghi gì |
| --- | --- |
| Thời gian chờ | Lấy từ dòng chẩn đoán: quét, dịch, tổng |
| Số lần phải bấm lại | Dịch tiếp, Hiện bản dịch, hoặc bất cứ nút nào ngoài lần bấm đầu |
| Câu sót | Tỉ lệ từ lượt đối chứng trên một đoạn của mỗi tập |
| Câu đã tự sửa | Số câu phải dùng chức năng sửa, kèm lý do (xưng hô, sai nghĩa, thiếu chữ) |
| Lỗi dịch | Dòng chẩn đoán của lượt dịch nếu có lô bị cắt hoặc 503 |

**Xong khi:** cả năm tập không phải bấm lại lần nào ngoài lần bấm đầu, và bảng trên được chép vào `docs/SPEC.md`.

---

## TODO, chưa xếp lịch

- **Đổi mô hình mặc định.** `gemini-3.1-flash-lite` (mặc định trong `lib/store.ts`) có thể bị ngừng sớm nhất ngày 7/5/2027; Google nêu `gemini-3.5-flash-lite` là bản thay thế (xem mục B-10 của `docs/SPEC.md`). Tác giả hoãn quyết định ngày 18/12/2026.
- **Lượt sửa hoàn chỉnh cho Windows và Edge (làm sau khi chốt M2).** Lần thử đầu trên Windows 11, màn 1920x1080 ở tỉ lệ 150%, ngày 19/12/2026, gặp nhiều lỗi. Hai bản sửa tạm dưới đây đã được revert ngày 19/12/2026 (`4c9080a`, `272190c`) theo quyết định của tác giả. Chúng chỉ còn là ghi chú để kiểm tra lại:
  - `642c787`: tab capture trả khung 1920x1080 có viền đen cho khung nhìn 1272x554, vùng cắt lệch xuống dưới phụ đề. Trước khi sửa OCR đọc được 1–2 câu, sau khi sửa đọc được 79–84 câu. Chưa rõ vì sao Chrome thêm viền trên Windows mà không thêm trên Mac. Hướng sửa gốc có thể là xin luồng đúng tỉ lệ khung nhìn ngay từ đầu, thay vì dò viền đen.
  - `d5e97d2`: dòng chẩn đoán có thêm kích thước luồng chụp, kích thước ảnh đưa vào OCR và thời gian OCR. Dub ưu tiên giọng "Natural" (HoaiMy và NamMinh Online trên Edge). Sau khi revert, Edge trên Windows lại chọn Microsoft An.
  - Các lỗi tác giả gặp trên Edge chưa được ghi lại cụ thể. Cần chạy lại, ghi từng lỗi kèm dòng chẩn đoán, và tìm nguyên nhân gốc trước khi sửa.
  - YouTube tự chuyển sang tập kế tiếp khi đang quét: quét dừng đúng lúc, nhưng kết quả gắn với tập cũ và không báo sẵn sàng. Xếp chung với B-09.
- **Giọng dub mức giữa.** Tác giả thích giọng HoaiMy và NamMinh Online của Edge hơn Linh và Microsoft An, và chọn dùng vì miễn phí. Chrome không có các giọng này. Nếu cần chúng trên Chrome thì phương án là Azure AI Speech (miễn phí 0,5 triệu ký tự mỗi tháng, có thẻ đặt thời lượng câu). Gemini TTS để làm mức diễn cảm tuỳ chọn, vì gói miễn phí chỉ có khoảng 10 lượt mỗi ngày.
- **Tiến độ đứng ở khoảng 94% khi chờ OCR đọc nốt hàng đợi.** Có cả trên Mac nhưng ngắn, nên khó thấy. Trên Windows mất 20–30 giây. Thanh tiến độ nên tính cả phần chờ này, hoặc ghi rõ là đang đọc nốt.
- **Phép so của lượt đối chứng nên bỏ logo trước khi so.** Trong khoảng 10 giây đầu, lượt đối chứng chưa nhận ra logo, nên câu của nó dính logo ("抖音原创：云梦说今日来此") và bị tính là sót, dù lượt quét thường đã bắt được câu đó. Lần đo ngày 19/12/2026 ra 31/38 câu, nhưng thực tế không sót câu thật nào.
- **Mảnh logo một chữ lọt thành câu thoại.** Trong một tập, ba câu có chữ gốc chỉ là "说" (giây 44.4, 46.6, 193.0), chữ cuối của logo "抖音原创：云梦说", và được dịch thành "Nói." chen giữa đoạn thoại. `isWatermark` cố ý không xét mảnh dưới 2 chữ để khỏi bỏ nhầm lời thoại thật. Hướng sửa: mảnh 1 chữ nằm trong logo đã biết, đứng riêng thành câu từ 2 lần trở lên trong tập, thì coi là logo. Cần test với các câu một chữ thật ("好", "走").
- **Chữ lạ OCR dính vào cuối câu.** "跟我一起消亡吧昂" được dịch thành "Cùng ta tiêu vong đi, Ngang.": chữ 昂 bị hiểu thành tên riêng. Không có quy tắc chung nào để bỏ chữ này. Chức năng sửa câu (B-06) là lối thoát hiện có.

