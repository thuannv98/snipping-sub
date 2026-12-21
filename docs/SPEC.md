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
3. Bấm Quét và dịch. Tool tắt tiếng, tua nhanh video từ vị trí hiện tại tới hết, hiện tiến độ.
4. Quét xong, tool gửi toàn bộ câu thoại đi dịch và hiện tiến độ dịch.
5. Dịch xong, tool đưa video về vị trí ban đầu và trả lại tiếng. Người dùng bấm phát.
6. Bản dịch hiện cạnh vùng phụ đề, đổi theo từng câu.

**Khi mở lại video đã quét.** Tool nhận ra video qua địa chỉ trang. Nếu trang đổi video mà không tải lại (Douyin), lớp phủ tự ẩn bản dịch cũ và hiện bản đã lưu của video mới. Sau khi tải lại trang, người dùng bấm Hiện bản dịch, không quét lại. Muốn làm lại thì có Dịch lại (giữ câu đã quét) và Quét lại.

**Khi có lỗi.** Thiếu key, key sai, hết hạn mức hoặc mất mạng: tool nói rõ lỗi gì và cách sửa, giữ lại kết quả quét và các câu đã dịch. Nút chính thành Dịch tiếp, chỉ gửi những câu còn thiếu.

**Trong lúc quét.** Nên để tab đang hiển thị (chưa thử quét khi tab nằm ở nền), và người dùng chưa xem được video. Bấm Dừng thì tool trả video về chỗ cũ.

## Kiến trúc

Extension theo chuẩn Manifest V3, gồm năm phần, không có máy chủ riêng.

| Thành phần | Việc | Ghi chú |
| --- | --- | --- |
| Popup | Nút bấm, tiến độ, cài đặt | Đóng bất cứ lúc nào mà không làm hỏng lượt quét |
| Service worker | Điều phối: xin quyền chụp tab, khởi động quét, gọi API dịch | Mọi việc dài phải nằm ở đây hoặc ở offscreen, vì popup đóng là mất |
| Offscreen document | Nhận luồng hình của tab, cắt vùng phụ đề, chạy OCR, gộp thành câu | Nơi duy nhất giữ được luồng hình và WebGPU lâu dài |
| Script điều khiển video | Chọn đúng thẻ video, tua nhanh, báo đồng hồ, khoá tốc độ | Chạy trong trang. Phần khoá tốc độ phải chạy trong thế giới JavaScript của chính trang |
| Content script lớp phủ | Vẽ bản dịch lên trang theo đồng hồ video, chọn vùng phụ đề | Làm ở M1. Lớp phủ theo địa chỉ trang khi trang đổi video không tải lại |

**Ràng buộc đã gặp và đã xử lý ở M0**

- Quyền chụp tab chỉ xin được ngay sau cú bấm của người dùng, và mã luồng hết hạn sau vài giây.
- Chụp tab làm tab mất tiếng. Lúc quét không cần tiếng nên không nối lại; tab có lại tiếng khi luồng chụp đóng.
- Manifest V3 cấm tải mã từ ngoài, nên các tệp WASM của bộ chạy OCR phải đóng gói kèm (khoảng 88 MB trước khi cắt bớt).
- Mô hình OCR tải từ Hugging Face ở lần chạy đầu.
- Trang Douyin có nhiều thẻ video và tự đặt lại tốc độ về 1x. Tool chọn thẻ nằm dưới vùng phụ đề và chặn lệnh đổi tốc độ của trang trong lúc quét.

## Pipeline

Ba giai đoạn nối tiếp: quét, dịch, phát. Mỗi giai đoạn lưu kết quả riêng, nên lỗi ở giai đoạn sau không bắt làm lại giai đoạn trước.

**Quét**

1. Tua video ở tốc độ đã chọn, tối đa 8x. Khi phần video đã tải phía trước còn dưới khoảng 1,5 giây thật, tool hạ tốc độ cho vừa sức mạng.
2. Cứ 33 ms lấy một khung của vùng phụ đề. Khung có một cụm ô đổi rõ so với khung vừa chụp thì đưa vào hàng đợi OCR, kèm thời điểm theo đồng hồ video. Không thấy đổi thì vẫn chụp ít nhất mỗi 0,5 giây video, trừ khi hàng đợi OCR đang dồn (B-02).
3. OCR đọc từng khung. Chữ lặp lại cạnh nhiều câu khác nhau (watermark như `人推荐>`, `抖音原创`) bị loại trước, rồi chữ nằm ngoài dải ngang của phụ đề (chữ trong cảnh) bị loại.
4. Các lần đọc giống nhau từ 70% trở lên được gộp thành một câu. Chữ của câu lấy theo đa số, thời điểm đầu và cuối lấy theo lần đọc đầu và cuối.
5. Câu một chữ tồn tại dưới 0,4 giây bị bỏ. Không lọc theo số lần đọc: tool chỉ chụp khi vùng phụ đề đổi, nên số lần đọc không nói câu hiện bao lâu.
6. Tool theo dõi từng khung hình trình phát thật sự vẽ ra. Đoạn nào không được vẽ thì ghi lại để quét bù (quét bù chưa làm).

**Dịch**

1. Trước khi dịch, gọi mô hình một lần với toàn bộ chữ gốc để lập bảng nhân vật và cách xưng hô (B-05, tắt được trong cài đặt). Lời gọi này hỏng thì bỏ qua.
2. Đánh số các câu, gửi theo lô 80 câu (cài đặt nâng cao), lô sau kèm 5 câu cuối của lô trước làm ngữ cảnh, và bảng nhân vật ở đầu mỗi lô.
3. Mô hình trả về các dòng có cùng số thứ tự.
4. Lô trả thiếu (luồng bị cắt, hoặc thiếu từ 5 câu) được gửi lại phần thiếu theo từng nửa, tối đa hai lần.
5. Kiểm tra đầu ra: thiếu số nào, dòng nào còn chữ Hán, dòng nào rỗng, dòng nào ra tiếng Anh (B-04). Dòng hỏng được gửi lại, tối đa 40 dòng một lần gọi.
6. Lỗi máy chủ hoặc mạng thì thử lại sau 2, 6, 15 và 30 giây; trong lúc chờ, popup đếm ngược. Lô vẫn hỏng thì giữ phần đã có, dịch tiếp các lô sau, rồi quay lại lô hỏng một lượt cuối. Lỗi do key hoặc hạn mức thì dừng và báo. Câu người dùng đã sửa tay không bao giờ được gửi lại (B-06).
7. Tập chỉ được coi là dịch xong khi mọi câu có bản dịch. Mỗi lượt dịch ghi một dòng chẩn đoán: số lần gọi, lô nào bị cắt và lý do, số câu còn thiếu.

**Phát**

1. Content script đọc đồng hồ của video mỗi khung hình và hiện câu có khoảng thời gian chứa thời điểm đó.
2. Vì hiện theo đồng hồ video nên tua, dừng, đổi tốc độ đều tự khớp.
3. Mốc thời gian quét ở tốc độ cao trễ 0,1 đến 0,5 giây so với quét 1x. Tool hiện mỗi câu sớm hơn 0,2 giây.

## Dữ liệu và setting

Mọi dữ liệu nằm trên máy người dùng. Thứ duy nhất rời khỏi máy là chữ phụ đề đã đọc được, gửi tới API của nhà cung cấp mà người dùng chọn.

| Dữ liệu | Lưu theo | Ghi chú |
| --- | --- | --- |
| API key | Máy này | Nằm trong bộ nhớ cục bộ của extension, không đồng bộ giữa các máy, chỉ gửi kèm lệnh gọi tới đúng nhà cung cấp |
| Vùng phụ đề | Trang web | Douyin và YouTube mỗi nơi một vùng |
| Câu thoại đã quét kèm mốc thời gian | Địa chỉ video | Giữ lại để dịch lại mà không phải quét lại |
| Bản dịch | Địa chỉ video, mô hình | Mở lại video là dùng ngay |
| Bảng thuật ngữ | Trang web, cộng một bảng chung | Người dùng tự nhập; mục nào có chữ gốc trong lô thì gửi kèm lô đó tới nhà cung cấp dịch |
| Cài đặt | Máy này | Nhà cung cấp, mô hình, tốc độ quét (mặc định 8x), ngôn ngữ nguồn và đích |

Giữ tối đa 50 video, xoá cái quét lâu nhất. Con số tạm, tác giả chưa chốt.

## Kết quả đo đến nay

**Nghiệm thu M1 (18/12/2026, Douyin, quét 8x, Gemini 3.5 Flash-Lite).** Ba tập của ba phim khác nhau, xem trọn cả ba. Tác giả đánh giá trải nghiệm ổn.

| Tập | Câu quét được | Tốc độ thật | Quét mất khoảng | Dịch | Ghi chú |
| --- | --- | --- | --- | --- | --- |
| 1042 giây | 515 | 5,1x, chờ tải 3 lần | 204 giây | 515/515, 5 lần gọi | Lô 301–450 bị cắt giữa chừng (thiếu 75 câu), tool tự gửi lại và đủ |
| 480 giây | 108 | 4,9x, chờ tải 3 lần | 98 giây | 108/108, 1 lần gọi | |
| 579 giây | 99 | 8,0x | 72 giây | 99/99, 1 lần gọi | |

- Thời gian quét ước bằng độ dài tập chia tốc độ thật. Thời gian dịch và tổng thời gian chờ chưa đo.
- Không đoạn nào bị mất hình. Hai tập đầu bị mạng giới hạn ở khoảng 5x.
- Câu sót: tác giả thấy còn mất một số câu, tỉ lệ rất thấp, chưa đếm. Chủ yếu là câu ngắn 1 đến 2 chữ.
- Câu dịch: nội dung đúng, đại từ nhân xưng chưa hợp vai ở nhiều chỗ, do mô hình thiếu ngữ cảnh về nhân vật. Tác giả chấp nhận ở mức hiện tại.
- Lệch thời gian: không ghi nhận sau khi sửa lỗi lệch dòng ở lần chạy đầu.

**Các lần chạy trước nghiệm thu** (tập 625 giây và 584 giây, quét 4x) lộ ra bốn lỗi, đều đã sửa trước khi nghiệm thu. Thứ nhất, bản dịch lệch một dòng từ phút 4:30, do dòng chỉ có watermark lọt vào bước dịch. Thứ hai, lớp phủ không theo khi trang đổi video. Thứ ba, không có cách làm lại. Thứ tư, mất 104 câu khi Gemini trả thiếu mà tập vẫn bị coi là dịch xong. Chi tiết ở `docs/HANDOFF.md`.

**Nghe thử lồng tiếng lần hai (18/12/2026, giọng Linh).** Tác giả chọn tốc độ đọc nền 1,65. Giọng Việt hay đọc xong trước câu gốc, tiếng gốc bật to lại ngay nên nghe giật. Đã xử lý bằng cách giữ tiếng gốc ở mức giữa tới hết câu và lên dần về âm lượng cũ; chờ nghe lại.

**Số đo của M0**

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

- Thời gian dịch và tổng thời gian chờ của một tập.
- Số câu sót và câu dịch sai, đếm cụ thể.
- Máy yếu hơn, máy không có WebGPU.

**Kiểm tra của người cho M2 (Mac, Chrome, Douyin, 19/12/2026)**

| Mục | Kết quả |
| --- | --- |
| B-01 Lượt đối chứng | Lần chạy đầu hỏng: chỉ ra 1 dòng, là logo "抖音原创：云梦说". Chụp mỗi 100 ms làm mỗi câu thoại đứng cạnh nhiều mảnh logo chạy chữ, nên bộ lọc logo coi chính câu thoại là logo. Đã sửa: trong lượt đối chứng, chữ phải ở trên màn hình trải dài từ 10 giây video trở lên mới bị coi là logo. Chạy lại cùng đoạn 2:31–4:31 ra 38 câu, dùng làm con số gốc. |
| B-02 Bớt sót câu ngắn | Đạt. Con số thô là bắt được 31/38 (81,6%). Cả 7 câu "sót" đều là câu đối chứng có dính logo, trong khoảng 10 giây đầu khi lượt đối chứng chưa nhận ra logo, hoặc chỉ có logo. Mỗi câu đều có câu tương ứng đã bỏ logo bên lượt quét thường ("今日来此", "几道邪愿的小娃娃吧怎么"...). Không sót câu thoại thật nào, kể cả câu 1–2 chữ. Lượt quét thường lọt một mảnh logo ("云罗说"). Việc còn lại: phép so nên bỏ logo khỏi câu đối chứng trước khi so. |
| B-03 503 thật | Bỏ qua, không gặp. |
| B-05 Bảng nhân vật | Không hơn rõ: có chỗ chọn đại từ sai trong khi bản không có bảng đúng, có chỗ làm tốt hơn. Chỉ có lời thoại, nhiều câu không gọi tên, nên mô hình không biết ai nói với ai. **Mặc định đổi sang tắt**, người dùng tự bật trong phần nâng cao. |
| B-06 Sửa câu | Đạt |
| B-07 Tự hiện sau khi tải lại trang | Đạt |
| B-08 Toàn màn hình | Đạt |
| B-09 YouTube | Phụ đề tiếng Trung trên YouTube chạy ổn. Phần tiếng Anh chuyển sang M3. |
| B-11 Lồng tiếng | Đạt. Một tập với Linh, tốc độ cơ bản 1,65: đọc 134 lượt cho 122 câu, 27 lần đọc xong trước khi câu hết (trung bình 0,77 giây). |
| H-03 Nghiệm thu | Tác giả xem nhiều tập trên Douyin, kết quả tạm ổn. Không có bảng số liệu từng tập, tác giả tóm tắt lại. Thời gian chờ ngoài phần quét (8x theo thời lượng video) gồm phần OCR cuối và dịch, tổng không quá 7 giây. Không phải bấm lại lần nào. Không thấy câu sót. Có câu phải sửa. "Nói." chen vào ba chỗ: chữ gốc là "说", mảnh cuối của logo bị lọt. "Cùng ta tiêu vong đi, Ngang.": OCR đọc ra "跟我一起消亡吧昂", có chữ 昂 thừa ở cuối. Cả hai được ghi vào TODO của ISSUES-M2. |

## Rủi ro và ẩn số

Rủi ro lớn nhất còn lại là mọi số đo mới chỉ đến từ năm tập phim trên một máy. Việc phải chờ quét trước khi xem đã được tác giả chấp nhận.

| Rủi ro | Mức | Cách xử lý |
| --- | --- | --- |
| Người dùng khác muốn bấm là xem ngay | Cao | Tác giả đã xác nhận chờ là chấp nhận được. Xem ngay để sau v1, cần một trình phát ẩn chạy trước, chưa thử |
| Mọi số đo mới chỉ trên một máy | Cao | M1 đã thử năm tập, dài nhất 17 phút. Máy khác để M3 |
| Douyin đổi trình phát làm hỏng việc chọn video hoặc khoá tốc độ | Trung bình | Tool tự báo lý do dừng và tốc độ thật, để biết ngay khi hỏng |
| Mạng chậm làm quét chậm | Trung bình | Tool tự hạ tốc. Trường hợp xấu nhất là quét ở 1x |
| Video khựng làm mất một đoạn hình | Trung bình | Đã ghi lại được đoạn mất. Quét bù ở M2 |
| Bậc miễn phí của Gemini bị cắt hoặc đổi hạn mức | Trung bình | Giữ sẵn đường nối cho nhà cung cấp khác. Người dùng không có thẻ thì ít lựa chọn trả tiền |
| Gemini cắt luồng trả lời giữa chừng hoặc trả 503 | Trung bình | Đã gặp ba lần qua các lần chạy M1. Tool gửi lại phần thiếu; 503 kéo dài vẫn làm dừng lượt dịch, người dùng bấm Dịch tiếp. Đang theo dõi |
| OCR đọc sai có hệ thống (ví dụ 死 thành 三) | Trung bình | Mô hình dịch chỉ gỡ được một nửa: không dịch thành "ba" nhưng làm mất nghĩa "chết". Có thể phụ đề cố ý dùng chữ thay thế để né kiểm duyệt (chưa xác minh trên hình). M1 thêm lời dặn về chữ thay thế vào câu lệnh dịch rồi đo lại |
| Câu ngắn 1 đến 2 chữ bị sót | Thấp | Còn gặp ở nghiệm thu, tỉ lệ thấp. Nghi chữ quá ít nên không làm vùng đổi đủ để chụp khung. Để M2 |
| Phụ đề hai dòng, phụ đề đổi vị trí, chữ nhiều màu | Chưa biết | Chưa gặp trong hai phim đã thử |
| Trang có bảo vệ nội dung trả về hình đen khi chụp tab | Chưa biết | Ngoài phạm vi v1 nếu gặp |
| Gói cài nặng vì kèm các tệp WASM | Thấp | Chỉ giữ biến thể đang dùng, làm ở M3 |

## Kế hoạch

M0 và M1 đã xong. Mỗi mốc kết thúc bằng một bản chạy được và một lần đo.

| Mốc | Kết quả | Xong khi |
| --- | --- | --- |
| M0, đã xong | Bản thử: OCR, so sánh các cách dịch, quét trước trên Douyin | Quét 8x bắt đủ câu, dịch cả lô chạy được trên key miễn phí |
| M1, đã xong (18/12/2026) | Chọn vùng ngay trên trang, quét, dịch cả lô, lớp phủ theo đồng hồ video, lưu theo video, màn hình nhập key | Tác giả xem trọn ba tập phim khác nhau trên Douyin mà không cần mở công cụ nào khác |
| M2, bền | Quét bù đoạn mất hình, lọc nhiễu, kiểm tra và gửi lại dòng dịch hỏng, toàn màn hình, YouTube, tiếng Anh | Một tập dài chạy trọn không cần can thiệp. Tỉ lệ câu sót và câu dịch hỏng được đo và ghi lại |
| M3, chia sẻ được | Hướng dẫn lấy key, gói cài gọn, thử trên một máy yếu hơn | Một người khác tự cài và xem được một tập mà không cần tác giả hỗ trợ |

**Việc đầu tiên của M1**

- [x] Tạo repo và chuyển mã bản thử sang
- [x] Content script: chọn vùng và lớp phủ theo đồng hồ video
- [x] Thêm lời dặn về chữ thay thế vào câu lệnh dịch (chưa đo lại riêng trên tập có 死)
- [x] Sửa nút chuyển kết quả quét sang bước dịch: chỉ gửi chữ, không gửi mốc thời gian

**Ứng viên cho M2, từ nghiệm thu M1** (chưa xếp thứ tự)

- Câu ngắn 1 đến 2 chữ bị sót.
- Gemini cắt luồng và trả 503: thử lại lâu hơn, lô nhỏ hơn.
- Đại từ nhân xưng chưa hợp vai: cho mô hình biết về nhân vật (bảng nhân vật theo phim, xem mục Sau v1).
- Cho người dùng sửa bản dịch của từng câu. Dịch luôn có thể sai, nên đây là lối thoát rẻ nhất.
- Bộ kiểm đầu ra bắt câu dịch ra tiếng Anh (`两日后` thành "Two days later").

## Sau v1

Các hướng dưới đây chưa có cam kết, xếp theo mức gần với v1.

1. Bảng tên riêng và trí nhớ theo từng bộ phim, để tên nhân vật và cách xưng hô nhất quán giữa các tập.
2. Phụ đề do nền tảng cung cấp: bỏ qua bước OCR, dùng chung bước dịch và phát.
3. Quét trong lúc xem bằng một trình phát ẩn chạy trước, để không phải chờ.
4. Thêm ngôn ngữ nguồn và đích.
5. Người dùng không biết API key là gì: cần một cách dùng không phải tự lấy key. Chưa có lời giải, vì khi đó phải có người trả tiền.
6. Dịch lời thoại từ âm thanh.
7. Lồng tiếng: đọc bản dịch thành giọng nói và hạ lời thoại gốc, giữ nhạc và tiếng động. Tác giả từng làm tay bằng CapCut. Phần khó là tách giọng ngay lúc phim đang phát, cần thử nghiệm trước khi đưa vào kế hoạch.
8. Điện thoại và ứng dụng ngoài Chrome, là sản phẩm riêng.

## Đối chiếu API, mô hình và giá (B-10)

Xem ngày 18/12/2026. Các trang của Google không ghi ngày cập nhật. Trang `ai.google.dev/gemini-api/docs/...` nay chuyển hướng sang `aistudio.google.com/docs/...`, nên đường dẫn dưới đây là trang đích.

**Lệnh gọi Gemini `streamGenerateContent`**

- Tool gọi `POST /v1beta/models/{model}:streamGenerateContent?alt=sse`. Trang tham chiếu API vẫn liệt kê đúng lệnh này ở `v1beta`, không có thông báo ngừng. [Nguồn](https://aistudio.google.com/docs/api/generate-content)
- Google nay coi `generateContent` là API cũ (legacy) nhưng vẫn "hỗ trợ đầy đủ", và khuyên dùng Interactions API cho dự án mới. Không thấy ngày ngừng. [Nguồn](https://aistudio.google.com/docs/interactions-overview), [hướng dẫn chuyển](https://aistudio.google.com/docs/migrate-to-interactions)
- Trang phiên bản API không báo ngừng `v1beta`. Từ các bản SDK tháng 11/2026, SDK mặc định dùng `v1`. Tool gọi thẳng REST nên không bị ảnh hưởng. [Nguồn](https://aistudio.google.com/docs/api-versions)
- Kết luận: chưa phải đổi. Nên theo dõi trang ngừng hỗ trợ, vì đã có API thay thế.

**Tên mô hình và giá trong `PRESETS`** (USD cho một triệu token, giá trả tiền chuẩn)

| Preset | Trang chính thức | Khớp mã? |
| --- | --- | --- |
| `gemini-3.1-flash-lite` | Vào 0,25, ra 1,50. Có bậc miễn phí | Khớp |
| `gemini-3.5-flash-lite` | Vào 0,30, ra 2,50. Có bậc miễn phí | Khớp |
| `claude-haiku-5-5` | Vào 0,10, ra 0,50 với câu lệnh đến 100.000 token. Trên mức đó là 0,50 và 2,50 | Khớp. Lô dịch của tool nhỏ hơn nhiều so với 100.000 token |
| `openai-compatible` | Không có mô hình cố định, giá 0,1 và 0,5 là số giữ chỗ | Không đối chiếu được |

- Giá Gemini: [Nguồn](https://aistudio.google.com/docs/pricing). Giá Claude: [Nguồn](https://platform.claude.com/docs/en/about-claude/pricing), mã mô hình: [Nguồn](https://platform.claude.com/docs/en/about-claude/models/overview).
- Không sửa mã. Dòng chú thích "taken from price aggregator sites" trong `lib/llm.ts` nay đã có trang chính thức xác nhận, có thể sửa lời khi đụng tới tệp này.
- Mô hình mặc định `gemini-3.1-flash-lite` có ngày ngừng sớm nhất là 07/05/2027, mô hình thay thế là `gemini-3.5-flash-lite`. Bản 3.5 chưa có ngày ngừng. [Nguồn](https://aistudio.google.com/docs/deprecations)
- Claude Haiku 5.5 ngừng không sớm hơn 07/10/2027. Claude API không có bậc miễn phí, nạp tối thiểu 5 USD. [Nguồn](https://platform.claude.com/docs/en/about-claude/pricing)
- Bậc miễn phí của Gemini: dữ liệu gửi lên được Google dùng để cải thiện sản phẩm. Bậc trả tiền thì không. [Nguồn](https://aistudio.google.com/docs/pricing)
- Lấy API key (dùng cho trang chào C-08): trang key là `aistudio.google.com/apikey`; AI Studio tự tạo project và key mặc định sau khi người dùng đồng ý điều khoản, trừ người đã dùng Google Cloud. Từ tháng 5/2026 key mới là loại "auth key". **Chưa xác minh** trên trang thật: các bước bấm, và key mới tạo có chạy với lệnh gọi của tool không. Xem ngày 19/12/2026. [Nguồn](https://aistudio.google.com/docs/api-key)

**Hạn mức bậc miễn phí của Gemini**

- Trang hạn mức chính thức không ghi số cho các mô hình Flash-Lite. Trang chỉ nói hạn mức "xem trong Google AI Studio" và "không được bảo đảm". Hạn mức tính theo project, không theo key. Số lời gọi mỗi ngày đặt lại lúc nửa đêm giờ Thái Bình Dương (15:00 giờ Việt Nam khi không có giờ mùa hè, 14:00 khi có). [Nguồn](https://aistudio.google.com/docs/rate-limits)
- Con số 15 lời gọi mỗi phút, 250.000 token vào mỗi phút, 500 lời gọi mỗi ngày (cũng là số trong ghi chú của `PRESETS`) chỉ thấy trong bài đăng của người dùng trên diễn đàn Google, không phải tài liệu. **Chưa xác minh.** Cách kiểm: mở trang hạn mức trong AI Studio bằng project của tác giả.

**Ước tính số tập mỗi ngày** (ước tính, không phải số đo)

Giả định: tập khoảng 10 phút có 187 câu như lần chạy M1, lô 80 câu (B-03), một lời gọi sinh bảng nhân vật (B-05), và hạn mức 500 lời gọi mỗi ngày (chưa xác minh).

- Mỗi tập cần 3 lô dịch cộng 1 lời gọi bảng nhân vật, tức 4 lời gọi khi không có lỗi.
- Nếu tính thêm khoảng 4 lời gọi thử lại hoặc gửi bù mỗi tập (giả định, chưa đo), là 8 lời gọi. Chưa rõ lời gọi bị 503 có bị tính vào hạn mức không.
- Như vậy khoảng 60 đến 125 tập mỗi ngày. Tập 17 phút có 515 câu cần 7 lô, tức khoảng 8 đến 12 lời gọi, còn khoảng 40 đến 60 tập.
- Token mỗi phút không phải giới hạn: lô 99 câu ở M0 dùng 1.481 token vào. Lời gọi mỗi phút cũng không, vì tool đã chờ 4,5 giây giữa hai lời gọi.
- Kết luận tạm: nếu hạn mức thật gần 500 lời gọi mỗi ngày thì lô 80 câu vẫn dư nhiều cho một người xem. Nếu hạn mức thật thấp hơn nhiều (ví dụ vài chục) thì phải tính lại.

**Gemini TTS, cho bước lồng tiếng sau này** (chỉ ghi lại, chưa viết mã)

- Mô hình hiện tại: `gemini-3.8-flash-tts` và `gemini-3.8-flash-lite-tts`, ra mắt 22/09/2026, chưa có ngày ngừng. Các bản preview cũ (`gemini-2.5-flash-preview-tts`, `gemini-3.1-flash-tts-preview`...) ngừng sớm nhất 30/01/2027. [Nguồn](https://aistudio.google.com/docs/deprecations)
- Tiếng Việt: có, cả hai mô hình. Mô hình tự nhận ngôn ngữ từ chữ đầu vào. [Nguồn](https://aistudio.google.com/docs/speech-generation)
- Bậc miễn phí: có, cả hai mô hình ghi "Free of charge". Giá trả tiền đến 31/12/2026: Flash TTS vào 0,50, ra 9,00 (âm thanh). Flash-Lite TTS vào 0,50, ra 6,00. Từ 01/01/2027 giá tăng gấp đôi. [Nguồn](https://aistudio.google.com/docs/pricing)
- Hạn mức bậc miễn phí của TTS: trang hạn mức không ghi. **Chưa xác minh.**
- Một lời gọi đọc nhiều câu: trang không nói gì về mốc thời gian, căn chỉnh theo chữ hay SSML. Tách lại theo câu không có cách chính thức. Có thẻ `<short pause>` và `<long pause>` chèn vào kịch bản. Ý tưởng chèn khoảng lặng giữa các câu rồi cắt theo khoảng lặng chỉ là đề xuất, **chưa kiểm chứng**.
- Nhiều giọng: tối đa 2 người nói trong một lời gọi, dùng giọng có sẵn. [Nguồn](https://aistudio.google.com/docs/speech-generation)
- Có trả âm thanh dạng luồng (PCM 16 bit, 24 kHz, mono). Trang mô tả cấu hình theo trường `speech_config`. Chưa rõ trường này dùng với `streamGenerateContent` hay chỉ với Interactions API. **Chưa xác minh.**
- Giới hạn token vào và độ dài âm thanh tối đa: trang không ghi. **Chưa xác minh.**

## Nguồn

- [Translator API, tài liệu Chrome](https://developer.chrome.com/docs/ai/translator-api): ngôn ngữ hỗ trợ, user activation, xử lý tuần tự, chỉ có trên desktop. Trang ghi lần cập nhật gần nhất là 20/05/2025.
- [chrome.tabCapture, tài liệu Chrome](https://developer.chrome.com/docs/extensions/reference/api/tabCapture): điều kiện gọi, stream ID, tiếng của tab, offscreen document.
- [ppu-paddle-ocr](https://github.com/PT-Perkasa-Pilar-Utama/ppu-paddle-ocr): PaddleOCR cho JavaScript, chạy trong extension, giấy phép MIT, số đo trên Apple M1.

Việc chọn WXT dựa trên các bài so sánh framework extension năm 2026 đọc qua kết quả tìm kiếm, chưa mở trang gốc để kiểm chứng.
