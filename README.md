# Hardsub spike (M0.3)

Bản thử để trả lời: chụp tab rồi OCR phụ đề tiếng Trung trong Chrome có đủ nhanh và đủ đúng không, và Translator API của Chrome dịch Trung sang Việt có dùng được không. Chưa có lớp phủ trên video.

## Chạy

Đã build bằng Node 22.

```bash
npm install     # tự chép file WASM của onnxruntime-web vào public/ort
npm run build   # ra thư mục .output/chrome-mv3
```

Vào `chrome://extensions`, bật **Developer mode**, **Load unpacked** thư mục `.output/chrome-mv3`. Nếu đã nạp bản M0, bấm nút reload của extension sau khi build lại.

## Đo

1. Mở video có phụ đề gắn cứng tiếng Trung và cho phát.
2. Bấm icon extension, bấm **Bắt đầu**. Popup hiện ảnh chụp cả tab.
3. **Kéo chuột trên ảnh** để khoanh vùng phụ đề. Vùng mới có hiệu lực ngay, không cần bấm Bắt đầu lại. Khoanh hẹp vừa đủ, tránh phần mô tả và nút bấm của trang.
4. Mở log: `chrome://extensions` > Hardsub spike > **Inspect views: offscreen.html** > Console.
5. Xem khoảng 5 phút rồi bấm **Dừng**. Bản tổng kết hiện trong popup và trong log.

Mỗi câu in hai dòng: chữ đọc được, rồi bản dịch (nếu tạo được translator).

## Đọc bản tổng kết

- **p50** (trung vị): một nửa số câu nhanh hơn mức này. Đây là trải nghiệm điển hình.
- **p90**: 90% số câu nhanh hơn mức này. Đây là trải nghiệm ở những lúc tệ.
- **Tỉ lệ câu có bản dịch dưới 500 ms**: con số đối chiếu thẳng với tiêu chí xong của v1 (đề xuất 80%).
- **Lượt OCR chữ không đổi / không có chữ**: công sức lãng phí. Số này cao nghĩa là hình nền chuyển động đang kích OCR chạy thừa.
- **Lượt chạy vì hết thời gian chờ**: số lần hình không chịu đứng yên trong mức "Chờ tối đa".

## Quét trước (M0.3)

Câu hỏi của bản thử này: tua nhanh video để thu toàn bộ phụ đề trước khi xem thì có sót câu không, và mất bao lâu.

1. Mở video, bấm **Bắt đầu**, khoanh vùng phụ đề, rồi bấm **Dừng**.
2. Đưa video về đầu đoạn muốn thử. Giữ tab video ở trước mặt.
3. Trong mục **Quét trước**, chọn **1x**, để 180 giây, bấm **Quét**. Đây là lần làm mốc, mất đúng 3 phút.
4. Khi video đã tự quay về chỗ cũ, quét lại đúng đoạn đó ở **4x**, **8x** rồi **16x**. Mỗi lần xong, popup so số câu bắt được với lần chậm nhất.
5. Bấm **Chép kết quả quét** để chép tất cả các lần.
6. Bấm **Đưa sang trang thử dịch** để dịch cả lô các câu vừa quét.

Trong lúc quét video bị tắt tiếng, và popup có thể đóng: mở lại là thấy tiến độ.

Phần quét chưa được chạy thử ở môi trường build, vì nó cần một tab video thật và quyền chụp tab. Riêng chế độ dịch cả lô đã chạy với API thật của Gemini.

## Thử dịch bằng LLM (M0.2)

Bấm **Mở trang thử dịch bằng LLM** trong popup. Trang này dịch lần lượt 99 dòng phụ đề lấy từ log M0.1 (sửa được), mỗi dòng kèm các dòng trước làm ngữ cảnh, rồi hiện bản dịch cạnh câu gốc và bản của Chrome, cùng thời gian và số token thật.

1. Chọn model, dán API key. Key chỉ lưu trong `chrome.storage.local` của máy này.
2. Bấm **Chạy**. Với bậc miễn phí của Gemini, để nguyên "Nghỉ giữa hai lượt" 4500 ms, cả bộ mất khoảng 8 phút.
3. Bấm **Chép kết quả** để chép bản tổng kết và bảng (không gồm key).

Nên thử ít nhất hai lượt: một lượt để trống bảng tên riêng, một lượt điền vài mục (ví dụ `老沈 = Lão Thẩm`, `村主任 = trưởng thôn`) để thấy bảng tên giúp được bao nhiêu.

Ba đường gọi API (Gemini, Anthropic, chuẩn chat/completions của OpenAI) đã chạy được với một máy chủ giả lập theo định dạng tài liệu, chưa chạy với API thật. Giá mặc định lấy từ các trang tổng hợp giá tháng 12/2026, hãy sửa theo trang giá chính thức trước khi tin con số chi phí.

## Thay đổi so với M0

| Vấn đề ở M0 | Cách xử lý |
| --- | --- |
| Stream 3840x2160 làm ảnh đưa vào OCR rộng hơn 3000 px | Giới hạn stream ở 1080p và thu ảnh về tối đa 1280 px chiều rộng (chỉnh được) |
| Chờ hình ổn định có lúc 4 đến 5 giây | Trần 250 ms (chỉnh được), quá thì OCR luôn |
| Watermark bị nối vào câu thoại | Bỏ đoạn chữ đã đứng cạnh 3 câu khác nhau trở lên. Hai câu đầu vẫn dính watermark |
| Không biết các số % ứng với chỗ nào | Kéo chọn vùng trên ảnh chụp tab trong popup |
| Nút Translator khó hiểu | Kết quả viết thành câu. Tool còn tự dịch từng câu phụ đề và in ra log |
| Rác độ tin cậy thấp | Ngưỡng tin cậy mặc định từ 0,6 lên 0,8 |

## Cần báo lại

1. Bản tổng kết sau khoảng 5 phút, kèm dòng "Bắt đầu chụp".
2. Dòng `Translator:` trong popup sau khi bấm Bắt đầu (tạo được trong offscreen document hay không).
3. Nhận xét về các bản dịch trong log: theo được cốt truyện không.
4. Nếu được, thử thêm một lượt với ô "Đo riêng pha phát hiện và pha nhận dạng" bật, để biết pha nào chậm. Chế độ này đi một đường code khác và có thể đọc kém chính xác hơn.

## Đã kiểm tra và chưa kiểm tra

Đã chạy trên Chrome 158 headless: extension nạp được, offscreen document tải không lỗi, WASM biên dịch được, popup nhắn tin tới offscreen document. Bộ lọc watermark đã thử với các câu lấy từ log M0.

Chưa chạy được ở môi trường build: mọi thứ cần video thật và model, gồm thu nhỏ ảnh, trần thời gian chờ, kéo chọn vùng trên ảnh thật, chế độ đo riêng từng pha, và dịch từng câu.

## Giới hạn đã biết

- Vùng chọn tính theo khung hình của tab, không bám theo khung video. Đổi cỡ cửa sổ hoặc fullscreen thì khoanh lại.
- Phát hiện thay đổi vẫn so cả vùng chọn, nên nền chuyển động mạnh sẽ kích OCR chạy thừa. Trần thời gian chờ chỉ chặn độ trễ, chưa chặn việc chạy thừa.
- Bộ lọc watermark giả định watermark và câu thoại được OCR tách thành hai đoạn riêng. Nếu chúng dính sát nhau thành một đoạn thì lọc không được.
- Chỉ giữ đoạn có chữ Hán.
- Thư mục build nặng khoảng 120 MB vì chứa mọi biến thể WASM của onnxruntime-web.
