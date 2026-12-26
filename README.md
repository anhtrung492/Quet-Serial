# Quét Serial — Ứng dụng Quét & Lưu Serial Hàng Hóa (PWA)

Ứng dụng web di động (PWA) hoàn toàn miễn phí, không cần server, chạy trực tiếp trên **GitHub Pages** để quét mã vạch, chụp ảnh tự nhận diện số Serial và lưu trữ hình ảnh hàng hóa ngay trên điện thoại.

## Tính năng nổi bật

- **Nhập liệu gọn nhẹ theo Khách hàng & Hàng hóa:** Chỉ cần nhập **Tên khách hàng** và **Tên hàng hóa**, kèm 2 nút thao tác nhanh **Hàng hóa mới** (giữ nguyên tên khách hàng) và **Khách hàng mới**.
- **Danh sách nhóm gọn theo Khách hàng → Tên hàng hóa → Serial tổng:** Tự động gộp tất cả số Serial của cùng hàng hóa thành một chuỗi cách nhau bởi dấu `;`, danh sách gọn sạch không hiện ảnh — bấm **Chi tiết** mới hiển thị toàn bộ hình ảnh đính kèm.
- **Chế độ Quét & Chụp Liên Tục (Continuous Mode):**
  - **Quét mã liên tục:** Camera luôn mở — vừa đưa mã vạch vào là tự bíp, tự chụp ảnh tem, tự lưu ngay và chống trùng mã trong cùng đơn; bấm **`+ Chụp ảnh hàng`** ngay trên camera để gắn thêm ảnh thùng/hàng hóa mà không cần tắt camera.
  - **Chụp OCR liên tục:** Giữ camera mở để chụp nhiều ảnh hàng hóa (`Chụp hàng`) và tem Serial liên tiếp, hỗ trợ tùy chọn **Tự lưu** ngay khi OCR nhận diện xong.
- **Đóng dấu bằng chứng xuất kho (Watermark):** Tùy chọn tự in *Tên khách hàng | Ngày* lên góc dưới mỗi tấm ảnh.
- **Chia sẻ nhanh từ Danh sách:** Nút chia sẻ ngay trên từng mặt hàng, nhiều mục đã chọn hoặc cả danh sách để gửi ảnh & số Serial sang Zalo, Messenger, Telegram hoặc ứng dụng khác.
- **Tự động thêm dấu `;` cho Serial:** Khi nhập tay nhấn Enter hoặc khi quét mã vạch/OCR đều tự động thêm dấu `;` để dễ nhập nhiều Serial và sao chép sang phần mềm bán hàng/Excel.
- **Lưu ảnh & đồng bộ lên Cloud tự động (không cần server):**
  - **Google Drive + Google Sheets** (qua Google Apps Script miễn phí, dùng vĩnh viễn): Tự động tạo thư mục `QuetSerial_XuatKho / YYYY-MM / MaDonHang /` chứa ảnh và ghi nhật ký Serial + link ảnh vào Google Sheets.
  - **Telegram Bot:** Tự động gửi album ảnh tem + ảnh hàng hóa kèm thông tin đơn hàng vào nhóm kho Telegram (có nút **Tự tìm Chat ID** không cần dò thủ công).
  - Tự động lưu cục bộ trước (IndexedDB) và tự đồng bộ lại khi điện thoại có mạng trở lại.
- **3 cách lấy số Serial linh hoạt:**
  1. **Quét Mã vạch / QR Code siêu nhanh** (Native `BarcodeDetector` + ZXing-C++ WebAssembly, hỗ trợ phóng to 1x/1.5x/2x & lấy nét tự động liên tục cho Code128, Code39, EAN-13, UPC, QR, DataMatrix...) kèm tùy chọn **tự động chụp ảnh tem** ngay khi quét xong.
  2. **Chụp ảnh tự nhận diện chữ (OCR):**
     - **OCR Tại Máy (Tesseract.js):** Miễn phí 100%, không cần API Key, hoạt động cả khi offline sau lần tải đầu tiên, tự lọc gợi ý mã Serial (`S/N`, `IMEI`, `P/N`, mã chữ+số).
     - **AI Gemini Vision (tùy chọn):** Siêu chính xác ngay cả khi tem mờ, bóng sáng hoặc có nhiều dòng chữ; tự động tách đúng số Serial và tên sản phẩm.
  3. **Nhập tay thủ công** (nhấn Enter tự thêm dấu `;`) kèm gợi ý tự động điền tên hàng đã từng nhập.
- **Lưu nhiều ảnh cho mỗi sản phẩm:** Phân loại rõ **Ảnh Tem Serial** và **Ảnh Hàng Hóa** (hỗ trợ chụp trực tiếp bằng camera gốc của điện thoại để lấy nét cận cảnh rõ nhất, hoặc chọn nhiều ảnh từ thư viện).
- **Cảnh báo trùng Serial tự động:** Thông báo ngay khi số Serial đã tồn tại trong danh sách.
- **Lưu trữ bền vững trên điện thoại (IndexedDB):** Ảnh được nén thông minh (~150–250KB/ảnh) giúp lưu được hàng nghìn mặt hàng mà không nặng máy.
- **Xuất dữ liệu & Sao lưu chuyên nghiệp:**
  - Xuất **Excel (`.xlsx`)** giữ nguyên số `0` ở đầu Serial (không bị biến dạng sang `1.23E+15`).
  - Xuất **CSV (UTF-8)** mở đẹp tiếng Việt.
  - Xuất **Gói ZIP đầy đủ** gồm file Excel + CSV + trang báo cáo hình ảnh HTML + thư mục `photos/` chứa toàn bộ ảnh được đặt tên tự động theo số Serial.
  - **Sao lưu & Khôi phục (`.json`)** để chuyển toàn bộ dữ liệu + ảnh sang máy khác.

---

## Hướng dẫn đưa lên GitHub và dùng trên điện thoại (5 phút)

Ứng dụng viết bằng HTML/CSS/JS thuần **không cần build**, bạn chỉ cần tải nguyên thư mục lên GitHub là chạy ngay!

### Bước 1: Tạo kho lưu trữ (Repository) trên GitHub
1. Truy cập [github.com/new](https://github.com/new) và đăng nhập tài khoản GitHub.
2. Đặt tên Repository (ví dụ: `serial-scanner`), chọn chế độ **Public** (hoặc Private nếu dùng gói GitHub Pro), sau đó bấm **Create repository**.

### Bước 2: Tải toàn bộ code lên GitHub
- **Cách dễ nhất (không cần cài Git):**
  1. Trong trang repository vừa tạo, bấm dòng **uploading an existing file**.
  2. Mở thư mục `e:\serial` trên máy tính, kéo thả toàn bộ các file và thư mục (`index.html`, `manifest.json`, `sw.js`, `.nojekyll`, `README.md`, `css/`, `js/`, `assets/`) vào trình duyệt.
  3. Kéo xuống dưới và bấm **Commit changes**.

### Bước 3: Bật GitHub Pages (tự động có HTTPS cho Camera điện thoại)
1. Vào tab **Settings** của repository -> chọn mục **Pages** ở cột bên trái.
2. Ở mục **Build and deployment** -> **Source**, chọn **Deploy from a branch**.
3. Chọn Branch là **`main`** và thư mục **`/ (root)`**, sau đó bấm **Save**.
4. Chờ khoảng 1–2 phút và tải lại trang: GitHub sẽ hiển thị đường link ứng dụng của bạn dạng:
   ```
   https://<ten-tai-khoan>.github.io/<ten-repo>/
   ```

### Bước 4: Mở trên điện thoại và cài như App thật
- **Trên iPhone (Safari):** Mở link GitHub Pages bằng Safari -> bấm nút **Chia sẻ (Share)** ở thanh dưới -> chọn **Thêm vào MH chính (Add to Home Screen)**.
- **Trên Android (Chrome):** Mở link GitHub Pages bằng Chrome -> bấm nút **Cài App** trên góc phải ứng dụng (hoặc menu `⋮` -> **Cài đặt ứng dụng**).

### Bước 5 (Tùy chọn): Bật AI Gemini OCR siêu chính xác (Miễn phí)
Nếu bạn thường chụp tem chữ nhỏ, in mờ hoặc có nhiều mã khác nhau trên cùng 1 tem:
1. Vào [Google AI Studio (aistudio.google.com/apikey)](https://aistudio.google.com/apikey) bằng tài khoản Gmail -> bấm **Create API key**.
2. Mở ứng dụng Quét Serial trên điện thoại -> vào tab **Cài đặt** -> dán API Key vào mục **AI Gemini Vision OCR** -> bấm **Lưu Key** và **Kiểm tra**.
3. API Key chỉ được lưu trực tiếp trên trình duyệt điện thoại của bạn (`localStorage`), hoàn toàn không nằm trong mã nguồn GitHub.

---

## Cấu trúc thư mục

```text
├── index.html          # Giao diện ứng dụng PWA
├── manifest.json       # Cấu hình cài đặt app lên màn hình chính
├── sw.js               # Service Worker hỗ trợ hoạt động offline
├── .nojekyll           # Giúp GitHub Pages phục vụ file tĩnh trực tiếp
├── assets/             # Biểu tượng ứng dụng (SVG & PNG)
├── css/
│   └── styles.css      # Giao diện mobile-first (hỗ trợ Light & Dark Mode)
└── js/
    ├── app.js          # Bộ điều khiển chính (phiên đơn hàng, quét liên tục, hàng đợi sync)
    ├── cloud-sync.js   # Đồng bộ Google Drive (Apps Script) & Telegram Bot API
    ├── db.js           # Cơ sở dữ liệu cục bộ IndexedDB (items + photos)
    ├── scanner.js      # Camera trực tiếp & quét mã vạch/QR siêu nhanh (BarcodeDetector + ZXing-WASM)
    ├── ocr.js          # Nhận diện chữ tại máy (Tesseract.js) & lọc số Serial
    ├── gemini.js       # Nhận diện tem bằng AI Gemini Vision API
    ├── image-utils.js  # Nén ảnh, watermark xuất kho, tạo thumbnail & tăng nét OCR
    ├── export.js       # Xuất Excel (.xlsx), CSV, ZIP phân thư mục đơn hàng & JSON backup
    └── ui.js           # Thông báo toast, âm thanh bíp/cảnh báo/đủ đơn & hộp thoại
└── google-apps-script/
    └── Code.gs         # Mã Google Apps Script dán vào script.google.com để nối Google Drive
```
