# A/B Testing cho Shopify

Script chạy trực tiếp trong theme + collector nhỏ + dashboard so sánh, có gắn tag sang **Microsoft Clarity** và **GA4**.

```
Storefront (theme)                 Checkout                    Collector + Dashboard
ab-testing.js  ── exposure/ATC/goal ──────────────────────────▶ POST /collect  (SQLite)
   │  └─ GA4 (ab_exposure) + Clarity (tag ab_<exp>)                   │
   └─ cart attributes ──▶ pixel/ab-pixel.js ── checkout/purchase ───▶ │
                                                      GET /  ◀── dashboard (z-test, Bayes, SRM)
```

## Loại experiment

| Loại | Cấu hình | Dùng cho |
|---|---|---|
| **content** | `changes: [{selector, text/html/attr/addClass/hide/...}]`, `css` | Nội dung trang sản phẩm: tiêu đề, CTA, ảnh, bố cục |
| **redirect** | `redirect: '/pages/landing-b'` | Split URL giữa hai landing page |
| **flow** | `flow: 'direct_checkout'` | Luồng mua: bỏ qua giỏ hàng, "Thêm vào giỏ" đi thẳng `/checkout` |

Biến thể gắn class `ab-<exp>-<variant>` và attribute `data-ab-<exp>` lên `<html>`, nên bạn cũng có thể đổi giao diện chỉ bằng CSS, hoặc rẽ nhánh trong Liquid/JS qua `AB.variant('exp_id')`.

> **Giới hạn của "flow checkout":** Shopify không cho chạy script của theme bên trong trang checkout. Script này test được mọi thứ **trước** checkout (trang sản phẩm → giỏ → vào checkout) và **đo** kết quả trong checkout bằng pixel. Muốn đổi giao diện chính trang checkout phải dùng Checkout UI Extensions (một số tùy biến chỉ có ở Shopify Plus).

## Cài đặt

### 1. Chạy collector + dashboard
Cần Node >= 22.13 (dùng `node:sqlite`, không cần cài thư viện).

```bash
cd ab-testing/server
DASHBOARD_TOKEN="chuoi-ngau-nhien-dai" ALLOWED_ORIGINS="https://ten-store.com,https://ten-store.myshopify.com" npm start
```

Deploy ở bất kỳ nơi nào chạy Node và có ổ đĩa bền (Fly.io, Railway, VPS...), bắt buộc HTTPS. Đặt `DB_PATH` trỏ vào volume để không mất dữ liệu. Dashboard: mở URL gốc và nhập token.

### 2. Cài script vào theme
1. Copy `theme/assets/ab-testing.js` vào `assets/` của theme.
2. Copy `theme/snippets/ab-testing.liquid` vào `snippets/`, sửa `endpoint` và danh sách experiment.
3. Trong `layout/theme.liquid`, đặt dòng này càng gần đầu `<head>` càng tốt:
   ```liquid
   {% render 'ab-testing' %}
   ```

### 3. Đo checkout và doanh thu
Shopify admin → **Settings → Customer events → Add custom pixel**, dán `pixel/ab-pixel.js` (sửa `ENDPOINT`), Save → Connect. Pixel gửi `checkout_started` và `purchase` (kèm doanh thu), gắn theo biến thể lưu trong cart attributes (`ab_vid`, `ab_x_<id>`).

### 4. Tích hợp Clarity và GA4
- **Microsoft Clarity**: cài Clarity bình thường (Shopify app hoặc snippet). Script tự gọi `clarity('set', 'ab_<exp>', '<variant>')`. Trong Clarity, lọc Recordings/Heatmaps theo **Custom tag** `ab_<exp>` để xem hành vi từng biến thể (heatmap control vs b).
- **GA4**: script đẩy event `ab_exposure`, `ab_add_to_cart`, `ab_goal` (qua `gtag`, hoặc `dataLayer` nếu dùng GTM) và user property `ab_<exp>`. Vào GA4 → Admin → Custom definitions, tạo custom dimension (event-scoped: `experiment_id`, `variant_id`; user-scoped: `ab_<exp>`) để dùng trong Explore.

Dashboard là nguồn quyết định thắng/thua; Clarity và GA4 dùng để hiểu **vì sao**.

## QA trước khi bật

- Mở `?ab_force=<exp_id>:<variant_id>` để xem một biến thể cụ thể. Chế độ này **không ghi nhận dữ liệu**, và giữ nguyên trong phiên trình duyệt.
- Kiểm tra: không thấy nháy nội dung gốc (anti-flicker), form thêm giỏ vẫn chạy, đơn thử xuất hiện trong dashboard sau khi thanh toán.
- Bật `enabled: true` cho từng experiment; để `enabled: false` để dừng ngay (visitor quay về giao diện gốc).

## Cách đọc kết quả

- **Conv. rate** = visitor có đơn / visitor được phân nhóm. Kiểm định z hai phía so với control; **P(thắng)** là xác suất Bayes biến thể vượt control.
- **Cảnh báo SRM**: tỷ lệ visitor lệch khỏi chia đều bất thường, thường do redirect lỗi hoặc script bị chặn. Đừng tin kết quả khi có cảnh báo này.
- Dashboard cho biết cỡ mẫu cần thiết (phát hiện +10% tương đối, power 80%). Không dừng test sớm chỉ vì thấy p < 0.05 một lần.
- Doanh thu/visitor (RPV) hiển thị để tham khảo, chưa có kiểm định riêng.

## Thiết kế và lưu ý

- Chia nhóm xác định (hash `visitor_id + experiment_id`), lưu trong cookie, nên visitor luôn thấy cùng một biến thể.
- Khi một visitor bị redirect, chỉ experiment redirect được tính exposure (tránh exposure ảo ở experiment khác trên cùng trang).
- Bot và trình duyệt tự động bị loại. Đặt `requireConsent: true` để chỉ tracking khi khách đồng ý cookie analytics.
- Visitor id chỉ là chuỗi ngẫu nhiên, không chứa thông tin cá nhân. Hãy cập nhật chính sách quyền riêng tư của store.
- Ad-blocker hoặc Safari ITP có thể làm mất một phần exposure/event; collector dùng domain riêng của bạn nên ít bị chặn hơn công cụ bên thứ ba.

## Test

```bash
cd ab-testing/server && npm test
```
