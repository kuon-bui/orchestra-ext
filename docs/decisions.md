# Decisions

Một dòng mỗi quyết định nằm ngoài đặc tả: `- <quyết định> — <lý do>`.

- Dev runtime là Node 25.9 (máy dev); `engines.node >=24`, CI dùng Node 24 LTS — đặc tả chỉ ghi "Node.js LTS"; Node 24 đã có `node:sqlite` và type stripping.
- Không có bước build khi phát triển: Node chạy trực tiếp `.ts` (erasable syntax only); esbuild chỉ dùng khi đóng gói SEA — bớt một lớp tooling cho dự án một người.
- Code và comment viết tiếng Anh; tài liệu trong `docs/` có thể viết tiếng Việt.
- Làm trực tiếp trên nhánh `main` của repo mới (chưa có remote), mỗi task là commit có mã task — theo handover đã thống nhất.
- `tsc -b` chạy với `composite` + `noEmit` (TS >=5.6 cho phép, chỉ ghi `*.tsbuildinfo`, đã gitignore) và `rewriteRelativeImportExtensions` chỉ có tác dụng khi emit — giữ đủ cờ của conventions; TypeScript ghim `^6.0` vì `typescript-eslint@8` khai báo peer `typescript <6.1` (TS 7 không tương thích).
- `@orchestra/protocol` dùng ajv 8.20.0 (ghim chính xác), lớp `Ajv` mặc định (draft-07) với `allErrors: true`; không dùng `ajv-formats` vì schema §8/§12 không có `format` — schema §8 không có `$schema` và không cần tính năng 2020-12.
- Schema giữ ở `packages/protocol/src/schemas/*.json` (một nguồn duy nhất), nạp bằng `import x from './x.json' with { type: 'json' }` — chạy được trong Node 25 (không build), Vitest và `tsc` (`resolveJsonModule` đặt trong tsconfig của package protocol); không cần phương án `.ts`.
- `PROTOCOL_VERSION` là số nguyên `1` (đặc tả §9: `protocolVersion` là số nguyên), thay cho chuỗi `'0.0.0'` của khung P0.1; hai test đang kiểm chuỗi cũ (core, e2e) được cập nhật theo.
- `config.v1.json`: `additionalProperties: false` ở cấp cao nhất và mọi mục con đã biết (bắt lỗi gõ sai khóa); chỉ `version` bắt buộc ở gốc (file cá nhân/repo là lớp một phần), mỗi agent bắt buộc `transport` và `command`; thêm `agents.<id>.hardTimeoutSec` cạnh `idleTimeoutSec` vì §5 nhắc cả hai.
- `SubtaskState` thêm `blocked`, `skipped`, `cancelled`, `failed` (không có `paused` cấp subtask — tạm dừng là cấp task).
- `tasks` thêm cột `client_request_id TEXT` + `UNIQUE INDEX idx_tasks_client_request_id` ngay trong `001_init.sql` — §13 yêu cầu `task.create` idempotent theo `clientRequestId`; SQLite cho phép nhiều NULL trong unique index nên task không có khoá vẫn tạo bình thường.
- `Db.transaction()` từ chối lồng nhau (ném lỗi) thay vì dùng savepoint, và từ chối callback async (rollback rồi ném `TypeError`) — đơn giản, dễ kiểm thử; chưa có nơi gọi nào cần lồng. `events.append` không tự mở giao dịch: nơi gọi bọc "đổi state + append" trong một `transaction()`.
- File migration là `.sql` thật, đọc lúc chạy bằng `fs` theo `import.meta.url` (core chỉ chạy Node); khi đóng gói SEA sẽ nhúng chuỗi SQL sau. `migrate()` yêu cầu đánh số liên tục 1..n, mỗi file chạy trong một giao dịch cùng với `PRAGMA user_version`.
- `events.task_id` là `NOT NULL` (§6) nhưng `CoreEvent.taskId` có thể `null` (sự kiện toàn cục như `agent.health_changed`): lưu `''` và đọc lại thành `null`; `since(seq, taskId)` lọc đúng theo task nên không trả sự kiện toàn cục.
- `EventStore.lastSeq()` đọc `sqlite_sequence` thay vì `MAX(seq)` — con trỏ không bao giờ lùi kể cả khi dọn các sự kiện mới nhất theo chính sách lưu 30 ngày.
- Repo `store/repos.ts` dùng kiểu bản ghi của `@orchestra/protocol` cộng hai phần mở rộng ở tầng lưu: `TaskRow.clientRequestId` và `RunRow.pid` (protocol không lộ hai trường này qua RPC); `PermissionRequestRecord` định nghĩa tại store vì protocol chưa có. `subtasks.addDependency` tách khỏi `insert` vì phụ thuộc có thể trỏ tới subtask được chèn sau.
- `repoHash` chuẩn hoá bằng `realpath.native` (đường dẫn chưa tồn tại thì dùng `path.resolve`), đổi `\` thành `/`, bỏ dấu `/` cuối và hạ chữ cái ổ đĩa.
- Transcript và log lọc bí mật theo từng giá trị chuỗi (`stringifyRedacted` = `JSON.stringify` với replacer) thay vì lọc cả dòng đã serialise — khối PEM không đóng được che tới hết chuỗi, nếu lọc trên văn bản JSON thì sẽ nuốt luôn dấu đóng và làm hỏng dòng JSONL. Khoá (key) của object không bị lọc.
- Logger: ngày của file `core-YYYY-MM-DD.log` tính theo UTC; "giữ 7 ngày" = xoá file có ngày cũ hơn 7 ngày so với hôm nay (theo tên file, không theo mtime), chạy lúc mở logger và khi sang ngày mới; lỗi ghi log bị nuốt (logger không được làm sập core).
- `readTranscript(repoPath, runId, offset, limit)` đếm theo dòng, bỏ qua dòng cuối bị cắt dở (crash giữa lần append); `runId` chỉ nhận `[A-Za-z0-9_-]` vì nó thành tên file.
