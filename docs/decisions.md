# Decisions

Một dòng mỗi quyết định nằm ngoài đặc tả: `- <quyết định> — <lý do>`.

- Dev runtime là Node 25.9 (máy dev); `engines.node >=24`, CI dùng Node 24 LTS — đặc tả chỉ ghi "Node.js LTS"; Node 24 đã có `node:sqlite` và type stripping.
- Không có bước build khi phát triển: Node chạy trực tiếp `.ts` (erasable syntax only); esbuild chỉ dùng khi đóng gói SEA — bớt một lớp tooling cho dự án một người.
- Code và comment viết tiếng Anh; tài liệu trong `docs/` có thể viết tiếng Việt.
- Làm trực tiếp trên nhánh `main` của repo mới (chưa có remote), mỗi task là commit có mã task — theo handover đã thống nhất.
- `tsc -b` chạy với `composite` + `noEmit` (TS >=5.6 cho phép, chỉ ghi `*.tsbuildinfo`, đã gitignore) và `rewriteRelativeImportExtensions` chỉ có tác dụng khi emit — giữ đủ cờ của conventions; TypeScript ghim `^6.0` vì `typescript-eslint@8` khai báo peer `typescript <6.1` (TS 7 không tương thích).
