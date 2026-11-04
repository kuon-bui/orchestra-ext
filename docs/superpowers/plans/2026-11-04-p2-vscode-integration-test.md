# P2.4 — VS Code Integration Test & Cổng G2

## Mục tiêu

Thiết lập runner `@vscode/test-electron` cho `packages/vscode`, viết integration test chạy trên VS Code instance thật, và đạt Cổng G2.

## Tiếp cận

Chỉ một cách hợp lý: `@vscode/test-electron` + `@vscode/test-cli`. Cung cấp
runner script khởi tạo VS Code instance thật, cài extension từ build CJS,
chạy suite Mocha nội bộ.

Các phương án loại:
- **Vitest + mock vscode**: đã có sẵn 21 test, nhưng không kiểm được
  activation thật, webview thật, command palette thật.
- **Playwright + Code Server**: quá nặng, cần web-based VS Code, không
  kiểm được native extension host.

## Phạm vi test

| Ca | Mô tả | Kiểm chứng |
|----|-------|------------|
| I1 | Extension activate | `activate` không throw, commands registered |
| I2 | Command `orchestra.openBoard` | Chạy không throw |
| I3 | Diff provider `orchestra-git:` | `workspace.openTextDocument` trả nội dung hoặc reject đúng lỗi |
| I4 | Status bar item | StatusBar item tồn tại sau activation |

## Các bước

- [x] S1: Cài `@vscode/test-electron`, `@vscode/test-cli`, `mocha`, `@types/mocha` vào devDependencies
- [x] S2: Tạo `packages/vscode/test-integration/run.mjs` — runner script
- [x] S3: Tạo `packages/vscode/test-integration/suite/index.cjs` — Mocha entry
- [x] S4: Tạo `packages/vscode/test-integration/suite/extension.test.cjs` — test cases I1–I4
- [x] S5: Thêm script `test:integration` vào `package.json`
- [x] S6: Build extension + chạy integration test xanh (4/4 pass trên VS Code 1.144.1)
- [x] S7: Cập nhật `handover-p2.md` với kết quả Cổng G2
