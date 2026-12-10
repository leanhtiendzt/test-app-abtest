# Báo cáo & Hướng dẫn triển khai: Đồng bộ Shipping Cutoff (Google Sheets → GitHub Actions → Theme Git Commit)

**Phương án áp dụng:** Cách 2 — **Không cần tạo Shopify Custom App, không cần Shopify Admin Token, không cần tạo Metafield/Metaobject**.  
GitHub Actions nhận dữ liệu từ Google Sheets và commit trực tiếp file snippet vào repo theme (`snippets/cutoff-data-prod.liquid` / `snippets/cutoff-data-staging.liquid`), Shopify GitHub Integration sẽ tự động đồng bộ lên store.

---

## 1. Kiến trúc luồng chạy

```text
[Google Sheets: 2 tab (Campaign + Cutoff_Dates)]
   │  BA bấm menu: "Shipping Cutoff -> Sync to Staging / Production"
   ▼
[Google Apps Script]
   │  Validate cơ bản -> đóng gói JSON (< 15 KB / 64 KB max)
   │  Gọi GitHub REST API: POST /repos/{owner}/{repo}/dispatches
   ▼
[GitHub Actions (.github/workflows/sync-cutoff.yml)]
   │  Chạy scripts/sync-cutoff.mjs -> validate & xuất file snippet Liquid
   │  Tự động git commit & push vào nhánh main [skip ci]
   ▼
[Shopify GitHub Integration]
   │  Tự động kéo commit mới về Theme
   ▼
[snippets/include-flags-country.liquid]
   └─ Đọc JSON từ {% render 'cutoff-data-prod' %} / {% render 'cutoff-data-staging' %}
```

---

## 2. Danh sách file đã chuẩn bị trong `test-app-abtest`

| File | Vai trò |
|---|---|
| `.github/workflows/sync-cutoff.yml` | Workflow nhận dispatch từ Google Sheets, chạy script và tự động `git commit` + `git push` |
| `scripts/sync-cutoff.mjs` | Validate dữ liệu và ghi file `snippets/cutoff-data-prod.liquid` hoặc `snippets/cutoff-data-staging.liquid` |
| `scripts/apps-script-cutoff.gs` | Code Google Apps Script gắn vào Google Sheet để tạo menu Sync |
| `scripts/campaign-seed.csv` | File CSV chuẩn để import vào tab **`Campaign`** trên Google Sheet |
| `scripts/cutoff-seed.csv` | File CSV chuẩn (104 dòng product lines + dòng `Other`) để import vào tab **`Cutoff_Dates`** |
| `snippets/cutoff-data-prod.liquid` | Snippet chứa dữ liệu JSON Production (auto-generated) |
| `snippets/cutoff-data-staging.liquid` | Snippet chứa dữ liệu JSON Staging (auto-generated) |
| `snippets/include-flags-country.liquid` | Script hiển thị cutoff đọc từ 2 snippet trên, hỗ trợ `?preview-cutoff=staging` và `?country=US\|GB\|AU\|CA\|DE` |
| `layout/theme.liquid` & `sections/main-product.liquid` | Đã gắn `{% render 'include-flags-country' %}` và box hiển thị `.box-cut-off` để test trên theme |

---

## 3. Các bước cài đặt để test trên `test-app-abtest` (Không cần tạo Shopify App)

### Bước 1: Push code `test-app-abtest` lên GitHub & nối Theme
1. Commit và push toàn bộ file trong `test-app-abtest` lên repo `leanhtiendzt/test-app-abtest` (nhánh `main`).
2. Vào **Shopify Admin → Online Store → Themes → Add theme → Connect from GitHub**, chọn repo `leanhtiendzt/test-app-abtest` (nhánh `main`).
3. *(Tuỳ chọn)* Nếu muốn nhận thông báo vào nhóm Lark khi sync, vào GitHub Repo **Settings → Secrets and variables → Actions** thêm secret `LARK_WEBHOOK_URL`.

### Bước 2: Tạo Fine-grained PAT trên GitHub (cho Google Sheet gọi sang)
1. Vào GitHub **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. **Repository access:** chọn `Only select repositories` → chọn `leanhtiendzt/test-app-abtest`.
3. **Repository permissions:**
   - **Contents:** `Read and write` *(bắt buộc cho endpoint `/dispatches`)*.
   - **Metadata:** `Read-only` (tự động chọn).
4. Generate và copy token (`github_pat_...`).

### Bước 3: Import 2 file CSV chuẩn vào Google Sheet
1. Mở Google Sheet mới (hoặc file `cutoff-seed` đang mở):
   - Tạo tab tên **`Campaign`** → **File → Import → Upload** file `scripts/campaign-seed.csv` (chọn *Replace current sheet*).
   - Tạo tab tên **`Cutoff_Dates`** → **File → Import → Upload** file `scripts/cutoff-seed.csv` (chọn *Replace current sheet*).
   - *(Khuyên dùng)* Chọn cột `B:F` của tab `Cutoff_Dates` → **Data → Data validation → Is valid date** để tránh nhập sai ngày.
2. Vào **Extensions → Apps Script**:
   - Dán toàn bộ nội dung `scripts/apps-script-cutoff.gs` vào và bấm Save.
   - Vào **Project Settings (bánh răng) → Script Properties**, thêm 3 biến:
     - `GITHUB_TOKEN`: `github_pat_...` (từ Bước 2)
     - `GITHUB_OWNER`: `leanhtiendzt`
     - `GITHUB_REPO`: `test-app-abtest`
3. Reload lại Google Sheet → thấy menu **Shipping Cutoff** trên thanh công cụ.

---

## 4. Kịch bản Test nhanh
1. Trên Google Sheet, bấm **Shipping Cutoff → Sync to Staging (Preview)**.
2. Vào tab **Actions** trên GitHub `leanhtiendzt/test-app-abtest` xem workflow chạy xanh và tự tạo commit `chore(cutoff): sync shipping cutoff data [skip ci]`.
3. Mở **Preview** của theme vừa nối GitHub trên Shopify, vào 1 trang sản phẩm bất kỳ và thêm vào URL:
   - `?preview-cutoff=staging&country=US`
   - Thử đổi `&country=GB` hoặc `&country=DE` và mở DevTools Console xem log `[Cutoff Test]`.
4. Thử sửa 1 ngày trên Google Sheet → bấm Sync Staging lại → chờ ~20–30s cho Shopify pull commit → F5 trang để xác nhận ngày tự cập nhật.
5. OK hết → bấm **Shipping Cutoff → Sync to Production (Live)** và test bỏ `?preview-cutoff=staging`.
