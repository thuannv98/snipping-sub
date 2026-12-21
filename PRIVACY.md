# Quyền riêng tư

Tool không có máy chủ riêng và không thu thập gì về bạn. Mặc định, mọi việc đọc chữ trên video đều làm ngay trên máy
bạn; chỉ khi bạn tự bật "Đọc chữ bằng AI qua mạng" thì ảnh vùng phụ đề mới được gửi đi (xem dưới). Dưới đây là mọi thứ
tool gửi đi hoặc tải về qua mạng.

## Những gì rời khỏi máy

- **Chữ phụ đề, gửi tới nhà cung cấp dịch mà bạn chọn** (mặc định là Google Gemini; hoặc Anthropic, OpenAI, hay một
  địa chỉ tương thích OpenAI do bạn tự nhập). Chỉ có chữ phụ đề mà tool đọc được. Tool không gửi hình ảnh video (trừ
  khi bạn bật đọc chữ qua mạng, mục dưới), cũng không gửi địa chỉ trang bạn đang xem. Nếu bạn lập bảng thuật ngữ, các mục có chữ gốc xuất hiện trong một lô phụ đề
  được gửi kèm lô đó tới cùng nhà cung cấp.
- **Ảnh vùng phụ đề, khi bạn bật "Đọc chữ bằng AI qua mạng"** (Cài đặt, tắt sẵn; dành cho máy đọc chữ chậm). Tool
  gửi ảnh tới cùng nhà cung cấp và model bạn chọn để dịch, nhờ model đọc chữ thay cho máy bạn. Mỗi ảnh là dải ngang ở
  chân màn hình, đúng vùng phụ đề bạn đã chọn, ghép nhiều khung vào một ảnh; phía sau chữ có thể thấy một phần cảnh phim.
  Tool không gửi âm thanh, không gửi cả khung hình và không gửi địa chỉ trang. Một tập 10 phút gửi khoảng 900 dải như
  vậy, trong vài chục lượt gọi. Lúc bật, tool gửi thêm một ảnh mẫu do tool tự vẽ để kiểm tra model đọc được ảnh.
- **Câu đã dịch, khi bạn chọn một giọng "Speechify ..." để lồng tiếng** (cần bạn tự lưu key Speechify trong Cài đặt;
  không có key thì không gửi gì). Tool gửi từng câu đã dịch sắp đọc tới Speechify (`api.speechify.ai`) bằng key của
  bạn, nhận về tệp âm thanh rồi phát. Chỉ có câu dịch, không có địa chỉ trang hay hình ảnh. Điều khoản và cách Speechify
  dùng dữ liệu là của Speechify.
- **Câu đã dịch, khi bạn bật lồng tiếng và giọng đọc là giọng trực tuyến.** Tool đọc bằng giọng có sẵn của trình
  duyệt. Một số giọng chạy qua mạng, ví dụ các giọng có chữ "Online" hoặc "Natural" trên Edge (của Microsoft) hay giọng
  "Google" trên Chrome: với những giọng này, trình duyệt gửi câu cần đọc tới máy chủ của Microsoft hoặc Google. **Giọng
  mặc định có thể là giọng trực tuyến**: khi bạn chưa chọn giọng, tool ưu tiên giọng có chữ "Natural" hoặc "Online" vì
  giọng tiếng Việt trên máy thường thiếu hoặc đọc kém. Trong mục lồng tiếng, mỗi giọng ghi "trên máy" hoặc "trực tuyến"
  theo trình duyệt báo. Muốn câu không rời máy, chọn một giọng ghi "trên máy".

## Những gì tool tải về

- **Mô hình đọc chữ (khoảng 6 MB), tải từ Hugging Face** (`huggingface.co`) một lần, khi tool đọc chữ lần đầu. Tool
  kiểm tra kích thước và mã băm của từng tệp rồi giữ một bản trên máy, nên các lần quét sau không tải lại và quét được
  cả khi không có mạng. Tool chỉ tải lại khi bản trên máy bị mất hoặc hỏng (ví dụ sau khi xoá dữ liệu duyệt web), hoặc
  khi một phiên bản mới của tool đổi mô hình. Tệp tải về là dữ liệu của mô hình, không phải mã để chạy. Đây chỉ là tải
  tệp về: Hugging Face thấy địa chỉ IP của bạn như với mọi lượt tải tệp, nhưng tool không gửi gì về video hay về bạn
  trong lượt tải này. Vì vậy lần quét đầu tiên cần có mạng.

## API key

- Key (của nhà cung cấp dịch, và key Speechify nếu bạn lưu) chỉ được lưu trên máy này, trong trình duyệt
  (`chrome.storage.local`). Tool không đồng bộ key sang máy khác, không
  ghi key vào nhật ký, và chỉ dùng nó khi gọi nhà cung cấp mà key đó thuộc về.

## Điều khoản của nhà cung cấp

- Với key miễn phí của Google Gemini, Google có thể dùng nội dung bạn gửi lên, ở đây là chữ phụ đề (và ảnh vùng phụ
  đề nếu bạn bật đọc chữ qua mạng), để cải thiện các
  sản phẩm của Google. Nếu bạn bật trả phí cho key thì Google không dùng nội dung đó. Xem điều khoản về dữ liệu trên
  [trang giá của Google](https://aistudio.google.com/docs/pricing).
- Với nhà cung cấp khác, điều khoản của chính nhà cung cấp đó áp dụng.

## Dữ liệu lưu trên máy

Cài đặt, vùng phụ đề và bảng thuật ngữ của từng trang, các tập đã quét và dịch (tối đa 50 tập) và bản mô hình đọc chữ đã tải được lưu
trong trình duyệt trên máy này.
Gỡ tool khỏi trình duyệt là các dữ liệu này bị xoá theo.
