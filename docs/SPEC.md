# Spec v1: Extension dịch phụ đề hardsub

Dec 14, 2026 · @thuann

## Tổng quan

V1 là một extension Chrome trên máy tính, dịch phụ đề cứng (chữ in thẳng vào hình) sang tiếng Việt bằng cách quét trước video rồi mới phát. Tool tua nhanh video, đọc toàn bộ phụ đề bằng OCR, gửi cả tập cho một mô hình ngôn ngữ dịch trong vài lần gọi, sau đó hiện bản dịch theo đúng đồng hồ của video.

**Vấn đề.** Nhiều phim ngắn trên Douyin và YouTube chỉ có phụ đề tiếng Trung in cứng trên hình, không có phụ đề của nền tảng để dịch. Người không đọc được tiếng Trung thì không xem được.

**Người dùng.** Trước mắt là chính tác giả và vài người quen. Mỗi người tự nhập API key của mình. Tool miễn phí và chia sẻ tự do.

**Vì sao quét trước.** Bản thử đầu tiên dịch từng câu ngay lúc câu hiện ra. Cách đó buộc phải chọn giữa bản dịch nhanh mà sai nghĩa (dịch trên máy) và bản dịch đúng mà trễ, tốn tiền (gọi mô hình cho từng câu). Quét trước bỏ được lựa chọn đó: mô hình thấy cả tập nên dịch đúng ngữ cảnh, số lần gọi đủ ít để dùng bậc miễn phí, và lúc xem không còn độ trễ.

**Cái giá.** Người dùng phải chờ quét xong mới xem được. Với tập 3 phút, lần đo gần nhất mất khoảng 32 giây để quét, cộng thời gian dịch.

## Quyết định đã chốt

Các quyết định dưới đây đều dựa trên bản thử M0 chạy trên máy của tác giả. Số liệu nằm ở mục Kết quả đo.

| Quyết định | Lý do |
| --- | --- |
| Quét trước rồi phát, không dịch theo thời gian thực | Dịch từng câu qua API có độ trễ thất thường và tốn khoảng 48.000 token đầu vào cho 99 câu. Dịch cả lô dùng khoảng 1.500 token cho cùng 99 câu. |
| Dịch bằng mô hình ngôn ngữ qua API, cả tập trong vài lần gọi | Chất lượng tốt nhất trong các cách đã thử, không cần bảng tên riêng. |
| Không dùng Translator API có sẵn của Chrome | Nhanh (khoảng 9 ms mỗi câu) nhưng dịch từng câu rời rạc, sai nghĩa khoảng một nửa theo đánh giá của tác giả. |
| Mỗi người dùng tự nhập API key | Không có máy chủ, không ai phải trả tiền thay người khác. Key miễn phí của Gemini đủ cho cách dịch cả lô. |
| Nhà cung cấp mặc định là Gemini (dòng Flash-Lite) | Chạy được trên key miễn phí, và tác giả không có thẻ để đăng ký các bậc trả tiền. Tool vẫn giữ đường nối cho Anthropic và các API tương thích OpenAI. |
| OCR chạy trên máy bằng PaddleOCR qua WebGPU | Đọc đúng phần lớn câu, khoảng 28 ms mỗi khung với vùng phụ đề khoanh sát. |
| Tốc độ quét trần là 8x, tool tự hạ theo tốc độ tải | Ở 8x bắt đủ câu. Ở 16x còn sót câu. Tua nhanh hơn tốc độ tải làm trình phát khựng và mất hình. |
| Không giả lập các lệnh gọi riêng của trang chat Gemini | Rủi ro vi phạm điều khoản với tài khoản Google của người dùng, và dễ gãy. Đường chính thức là API. |
| Khung làm việc là WXT với TypeScript | Chốt từ đầu, bản thử đã chạy ổn trên đó. |

## Phạm vi

V1 chỉ làm một việc: phụ đề cứng tiếng Trung giản thể trên Douyin, dịch sang tiếng Việt, trên Chrome máy tính.

**Trong v1**

- Chọn vùng phụ đề bằng cách kéo chuột ngay trên trang, tool nhớ vùng theo trang web.
- Quét trước video đang mở, có thanh tiến độ và nút dừng.
- Dịch cả tập bằng API key của người dùng.
- Hiện bản dịch cạnh vùng phụ đề, khớp theo đồng hồ video, kể cả khi tua, dừng hoặc đổi tốc độ.
- Lưu kết quả theo từng video để lần xem lại không phải quét và dịch nữa.
- Màn hình cài đặt: nhập key, chọn mô hình, chọn tốc độ quét.

**Ngoài v1**

| Việc | Khi nào |
| --- | --- |
| YouTube và tiếng Anh | Ngay sau v1, cùng pipeline |
| Phụ đề do nền tảng cung cấp | Sau v1. YouTube đã tự dịch được phần này |
| Dịch lời thoại từ âm thanh | Chưa có kế hoạch |
| Bảng tên riêng và trí nhớ theo từng bộ phim | Sau v1 |
| Điện thoại và ứng dụng ngoài Chrome | Sản phẩm riêng, sau này |
| Xem ngay không cần chờ quét | Chưa có cách làm, xem mục Rủi ro |

## Luồng sử dụng

Người dùng bấm một lần, chờ quét và dịch xong, rồi xem như bình thường.

1. Mở video, bấm biểu tượng extension.
2. Lần đầu trên một trang web: kéo chuột khoanh vùng phụ đề. Khoanh sát dòng chữ, chừa một dòng trống trên và dưới.
3. Bấm Quét. Tool tắt tiếng, tua nhanh video từ vị trí hiện tại tới hết, hiện tiến độ.
4. Quét xong, tool gửi toàn bộ câu thoại đi dịch và hiện tiến độ dịch.
5. Dịch xong, tool đưa video về vị trí ban đầu và trả lại tiếng. Người dùng bấm phát.
6. Bản dịch hiện cạnh vùng phụ đề, đổi theo từng câu.

**Khi mở lại video đã quét.** Tool nhận ra video qua địa chỉ trang, nạp bản dịch đã lưu và hiện ngay, không quét lại.

**Khi có lỗi.** Thiếu key, key sai, hết hạn mức hoặc mất mạng: tool nói rõ lỗi gì và cách sửa, giữ lại kết quả quét để chỉ cần dịch lại.

**Trong lúc quét.** Nên để tab đang hiển thị (chưa thử quét khi tab nằm ở nền), và người dùng chưa xem được video. Bấm Dừng thì tool trả video về chỗ cũ.

## Kiến trúc

Extension theo chuẩn Manifest V3, gồm năm phần, không có máy chủ riêng.

| Thành phần | Việc | Ghi chú |
| --- | --- | --- |
| Popup | Nút bấm, tiến độ, cài đặt | Đóng bất cứ lúc nào mà không làm hỏng lượt quét |
| Service worker | Điều phối: xin quyền chụp tab, khởi động quét, gọi API dịch | Mọi việc dài phải nằm ở đây hoặc ở offscreen, vì popup đóng là mất |
| Offscreen document | Nhận luồng hình của tab, cắt vùng phụ đề, chạy OCR, gộp thành câu | Nơi duy nhất giữ được luồng hình và WebGPU lâu dài |
| Script điều khiển video | Chọn đúng thẻ video, tua nhanh, báo đồng hồ, khoá tốc độ | Chạy trong trang. Phần khoá tốc độ phải chạy trong thế giới JavaScript của chính trang |
| Content script lớp phủ | Vẽ bản dịch lên trang theo đồng hồ video, chọn vùng phụ đề | Chưa làm, là việc chính của M1 |

**Ràng buộc đã gặp và đã xử lý ở M0**

- Quyền chụp tab chỉ xin được ngay sau cú bấm của người dùng, và mã luồng hết hạn sau vài giây.
- Chụp tab làm tab mất tiếng, phải tự nối tiếng lại.
- Manifest V3 cấm tải mã từ ngoài, nên các tệp WASM của bộ chạy OCR phải đóng gói kèm (khoảng 88 MB trước khi cắt bớt).
- Mô hình OCR tải từ Hugging Face ở lần chạy đầu.
- Trang Douyin có nhiều thẻ video và tự đặt lại tốc độ về 1x. Tool chọn thẻ nằm dưới vùng phụ đề và chặn lệnh đổi tốc độ của trang trong lúc quét.

## Pipeline

Ba giai đoạn nối tiếp: quét, dịch, phát. Mỗi giai đoạn lưu kết quả riêng, nên lỗi ở giai đoạn sau không bắt làm lại giai đoạn trước.

**Quét**

1. Tua video ở tốc độ đã chọn, tối đa 8x. Khi phần video đã tải phía trước còn dưới khoảng 1,5 giây thật, tool hạ tốc độ cho vừa sức mạng.
2. Cứ 33 ms lấy một khung của vùng phụ đề. Khung nào khác khung vừa chụp thì đưa vào hàng đợi OCR, kèm thời điểm theo đồng hồ video.
3. OCR đọc từng khung. Chữ nằm ngoài dải ngang của phụ đề (watermark, chữ trong cảnh) bị loại.
4. Các lần đọc giống nhau từ 70% trở lên được gộp thành một câu. Chữ của câu lấy theo đa số, thời điểm đầu và cuối lấy theo lần đọc đầu và cuối.
5. Câu một chữ tồn tại dưới 0,4 giây bị bỏ.
6. Tool theo dõi từng khung hình trình phát thật sự vẽ ra. Đoạn nào không được vẽ thì ghi lại để quét bù (quét bù chưa làm).

**Dịch**

1. Đánh số các câu, gửi cả tập trong một lần gọi. Tập dài thì chia lô theo số câu.
2. Mô hình trả về các dòng có cùng số thứ tự.
3. Kiểm tra đầu ra: thiếu số nào, dòng nào còn chữ Hán, dòng nào rỗng. Dòng hỏng được gửi lại riêng.
4. Lỗi máy chủ hoặc mạng thì thử lại sau 2 giây và 6 giây. Lỗi do key hoặc hạn mức thì dừng và báo.

**Phát**

1. Content script đọc đồng hồ của video mỗi khung hình và hiện câu có khoảng thời gian chứa thời điểm đó.
2. Vì hiện theo đồng hồ video nên tua, dừng, đổi tốc độ đều tự khớp.
3. Mốc thời gian quét ở tốc độ cao trễ 0,1 đến 0,5 giây so với quét 1x. Tool hiện mỗi câu sớm hơn một khoảng cố định, con số cụ thể chỉnh ở M1.

## Dữ liệu và setting

Mọi dữ liệu nằm trên máy người dùng. Thứ duy nhất rời khỏi máy là chữ phụ đề đã đọc được, gửi tới API của nhà cung cấp mà người dùng chọn.

| Dữ liệu | Lưu theo | Ghi chú |
| --- | --- | --- |
| API key | Máy này | Nằm trong bộ nhớ cục bộ của extension, không đồng bộ giữa các máy, chỉ gửi kèm lệnh gọi tới đúng nhà cung cấp |
| Vùng phụ đề | Trang web | Douyin và YouTube mỗi nơi một vùng |
| Câu thoại đã quét kèm mốc thời gian | Địa chỉ video | Giữ lại để dịch lại mà không phải quét lại |
| Bản dịch | Địa chỉ video, mô hình | Mở lại video là dùng ngay |
| Cài đặt | Máy này | Nhà cung cấp, mô hình, tốc độ quét (mặc định 8x), ngôn ngữ nguồn và đích |

Câu hỏi mở: giữ bao nhiêu video trong bộ nhớ và xoá cái cũ theo quy tắc nào.

## Kết quả đo đến nay

Quét ở 8x bắt đủ 55/55 câu của một đoạn 180 giây trong 32 giây, và dịch cả lô 99 câu xong trong một lần gọi. Mọi số đo đều trên MacBook M5 Pro của tác giả, mỗi phép thử một tập phim, chưa lặp lại.

**Quét (bản 0.3.7, Douyin, đoạn 180 giây, video chưa tải sẵn)**

| Tốc độ yêu cầu | Tốc độ thật | Thời gian | Số câu bắt được |
| --- | --- | --- | --- |
| 4x | 4,0x | 46 giây | 55, dùng làm mốc. Ở bản trước, 4x khớp 100% với lần quét 1x |
| 8x | 5,9x | 32 giây | 55/55, thêm một dòng nhiễu một chữ |
| 16x | 9,4x | 20 giây | 53/55 |

- OCR mỗi khung: giữa 28 ms, 90% dưới 39 ms, với vùng khoanh 540x135 điểm ảnh.
- Khi video đã tải sẵn, 8x chạy đủ 8,0x. Khi chưa tải sẵn, tốc độ thật do mạng quyết định.
- Không lần nào có đoạn video bị mất hình sau khi tool biết tự hạ tốc.

**Dịch (99 câu của một tập phim khác)**

| Cách dịch | Tốc độ | Nhận xét |
| --- | --- | --- |
| Translator API của Chrome, từng câu | Khoảng 9 ms mỗi câu | Sai nghĩa khoảng một nửa, đã loại |
| Gemini 3.5 Flash-Lite, từng câu, key miễn phí | Giữa 781 ms, 90% dưới 3,8 giây | Dịch tốt nhưng trễ thất thường |
| Qwen 3.8 27B trên Groq, từng câu, có bảng tên riêng | Giữa khoảng 279 ms | Nhanh, khoảng 5% dòng hỏng |
| Gemini 3.5 Flash-Lite, cả lô | 12,1 giây cho cả 99 câu | 1.481 token vào, 1.413 token ra, không thiếu dòng, chất lượng tốt nhất |
| Gemini 3.1 Flash-Lite, cả lô | 5,4 giây cho cả 99 câu | Không thiếu dòng |

Ước tính chi phí dịch cả lô nếu trả tiền: khoảng 0,025 đến 0,04 USD cho 1.000 câu. Đây là ước tính từ bảng giá đọc trên các trang tổng hợp, chưa đối chiếu với trang giá chính thức của Google.

**Quét rồi dịch trên cùng một tập.** 55 câu quét được ở 4x được dịch trong một lần gọi Gemini 3.5 Flash-Lite: 4,1 giây, 1.832 token vào, 738 token ra, không thiếu dòng. Cộng với 32 giây quét ở 8x, một tập 3 phút sẵn sàng sau khoảng 36 giây. Bản dịch đọc hiểu được trọn tập. Lỗi còn lại: hai câu có chữ 死 bị đọc thành 三 mất nghĩa "chết", xưng hô và giới tính nhân vật chưa nhất quán ở vài câu.

**Chưa đo**

- Bước phát (lớp phủ theo đồng hồ video) chưa có, nên chưa lần nào chạy đủ cả ba bước trên cùng một tập.
- Chưa thử tập dài hơn 3 phút, phim khác, hay máy yếu hơn không có WebGPU.

## Rủi ro và ẩn số

Rủi ro lớn nhất còn lại là mọi số đo mới chỉ đến từ hai tập phim trên một máy. Việc phải chờ quét trước khi xem đã được tác giả chấp nhận.

| Rủi ro | Mức | Cách xử lý |
| --- | --- | --- |
| Người dùng khác muốn bấm là xem ngay | Cao | Tác giả đã xác nhận chờ là chấp nhận được. Xem ngay để sau v1, cần một trình phát ẩn chạy trước, chưa thử |
| Mọi số đo mới chỉ trên một tập phim và một máy | Cao | M1 thử thêm ít nhất ba phim và một tập dài |
| Douyin đổi trình phát làm hỏng việc chọn video hoặc khoá tốc độ | Trung bình | Tool tự báo lý do dừng và tốc độ thật, để biết ngay khi hỏng |
| Mạng chậm làm quét chậm | Trung bình | Tool tự hạ tốc. Trường hợp xấu nhất là quét ở 1x |
| Video khựng làm mất một đoạn hình | Trung bình | Đã ghi lại được đoạn mất. Quét bù ở M2 |
| Bậc miễn phí của Gemini bị cắt hoặc đổi hạn mức | Trung bình | Giữ sẵn đường nối cho nhà cung cấp khác. Người dùng không có thẻ thì ít lựa chọn trả tiền |
| OCR đọc sai có hệ thống (ví dụ 死 thành 三) | Trung bình | Mô hình dịch chỉ gỡ được một nửa: không dịch thành "ba" nhưng làm mất nghĩa "chết". Có thể phụ đề cố ý dùng chữ thay thế để né kiểm duyệt (chưa xác minh trên hình). M1 thêm lời dặn về chữ thay thế vào câu lệnh dịch rồi đo lại |
| Dòng nhiễu một chữ, câu ngắn nối sát bị gộp ở tốc độ cao | Thấp | Bỏ câu một chữ chỉ đọc được một lần. Giữ trần 8x |
| Phụ đề hai dòng, phụ đề đổi vị trí, chữ nhiều màu | Chưa biết | Chưa gặp trong hai phim đã thử |
| Trang có bảo vệ nội dung trả về hình đen khi chụp tab | Chưa biết | Ngoài phạm vi v1 nếu gặp |
| Gói cài nặng vì kèm các tệp WASM | Thấp | Chỉ giữ biến thể đang dùng, làm ở M3 |

## Kế hoạch

M0 đã xong. Còn ba mốc, mỗi mốc kết thúc bằng một bản chạy được và một lần đo.

| Mốc | Kết quả | Xong khi |
| --- | --- | --- |
| M0, đã xong | Bản thử: OCR, so sánh các cách dịch, quét trước trên Douyin | Quét 8x bắt đủ câu, dịch cả lô chạy được trên key miễn phí |
| M1, dùng được cho chính mình | Chọn vùng ngay trên trang, quét, dịch cả lô, lớp phủ theo đồng hồ video, lưu theo video, màn hình nhập key | Tác giả xem trọn ba tập phim khác nhau trên Douyin mà không cần mở công cụ nào khác |
| M2, bền | Quét bù đoạn mất hình, lọc nhiễu, kiểm tra và gửi lại dòng dịch hỏng, toàn màn hình, YouTube, tiếng Anh | Một tập dài chạy trọn không cần can thiệp. Tỉ lệ câu sót và câu dịch hỏng được đo và ghi lại |
| M3, chia sẻ được | Hướng dẫn lấy key, gói cài gọn, thử trên một máy yếu hơn | Một người khác tự cài và xem được một tập mà không cần tác giả hỗ trợ |

**Việc đầu tiên của M1**

- [ ] Tạo repo và chuyển mã bản thử sang
- [ ] Content script: chọn vùng và lớp phủ theo đồng hồ video
- [ ] Thêm lời dặn về chữ thay thế vào câu lệnh dịch, đo lại trên tập đã quét
- [ ] Sửa nút chuyển kết quả quét sang bước dịch: chỉ gửi chữ, không gửi mốc thời gian

## Sau v1

Các hướng dưới đây chưa có cam kết, xếp theo mức gần với v1.

1. Bảng tên riêng và trí nhớ theo từng bộ phim, để tên nhân vật và cách xưng hô nhất quán giữa các tập.
2. Phụ đề do nền tảng cung cấp: bỏ qua bước OCR, dùng chung bước dịch và phát.
3. Quét trong lúc xem bằng một trình phát ẩn chạy trước, để không phải chờ.
4. Thêm ngôn ngữ nguồn và đích.
5. Người dùng không biết API key là gì: cần một cách dùng không phải tự lấy key. Chưa có lời giải, vì khi đó phải có người trả tiền.
6. Dịch lời thoại từ âm thanh.
7. Điện thoại và ứng dụng ngoài Chrome, là sản phẩm riêng.

## Nguồn

- [Translator API, tài liệu Chrome](https://developer.chrome.com/docs/ai/translator-api): ngôn ngữ hỗ trợ, user activation, xử lý tuần tự, chỉ có trên desktop. Trang ghi lần cập nhật gần nhất là 20/05/2025.
- [chrome.tabCapture, tài liệu Chrome](https://developer.chrome.com/docs/extensions/reference/api/tabCapture): điều kiện gọi, stream ID, tiếng của tab, offscreen document.
- [ppu-paddle-ocr](https://github.com/PT-Perkasa-Pilar-Utama/ppu-paddle-ocr): PaddleOCR cho JavaScript, chạy trong extension, giấy phép MIT, số đo trên Apple M1.

Việc chọn WXT dựa trên các bài so sánh framework extension năm 2026 đọc qua kết quả tìm kiếm, chưa mở trang gốc để kiểm chứng.
