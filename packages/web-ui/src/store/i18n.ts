export const translations = {
  en: {
    // Navigation / Tabs
    board: 'Task Board',
    createTask: 'New Task',
    plan: 'Plan Review',
    activity: 'Activity Feed',
    permission: 'Permissions',
    result: 'Result Review',
    agents: 'Agents',

    // Common
    loading: 'Loading...',
    cancel: 'Cancel',
    save: 'Save',
    approve: 'Approve',
    reject: 'Reject',
    status: 'Status',
    mode: 'Mode',
    branch: 'Branch',
    subtasks: 'Subtasks',
    runs: 'Runs',
    reviews: 'Reviews',
    cost: 'Cost',
    details: 'Details',
    none: '(none)',

    // Task Board
    noTasks: 'No tasks found. Create your first task to get started.',
    createTaskBtn: 'Create Task',

    // Task Create
    titleLabel: 'Title',
    titlePlaceholder: 'Brief task summary (e.g. Add user authentication)',
    descriptionLabel: 'Description',
    descriptionPlaceholder: 'Goals, constraints, and acceptance criteria',
    modeLabel: 'Execution Mode',
    stepModeDesc: 'Step-by-step: requires user approval for the plan before execution',
    autoModeDesc: 'Automatic: automatically approves the plan and executes subtasks',
    scopeLabel: 'Allowed Directory Scopes (optional, one per line)',
    scopePlaceholder: 'src/auth\nsrc/api',
    plannerLabel: 'Planner Agent (optional)',
    submitTask: 'Start Task',

    // Plan Review
    planVersion: 'Plan Version',
    planGoal: 'Goal',
    overlapWarning: 'Warning: Overlapping file scope detected between subtasks!',
    overlapDesc: 'The following subtasks share modified file patterns which may cause merge conflicts:',
    subtaskKey: 'Key',
    subtaskTitle: 'Title',
    subtaskPaths: 'File Scope',
    subtaskDeps: 'Depends On',
    subtaskAgent: 'Preferred Agent',
    subtaskCriteria: 'Acceptance Criteria',
    approvePlanBtn: 'Approve & Start Execution',
    editPlanBtn: 'Edit Plan',

    // Activity Feed
    activeRuns: 'Active & Historical Runs',
    runKind: 'Kind',
    agent: 'Agent',
    terminalOutput: 'Terminal Output',
    noActivity: 'No active runs for this task.',

    // Permissions
    permissionTitle: 'Agent Permission Request',
    permissionPrompt: 'An agent is requesting permission to execute an operation outside its normal sandbox:',
    toolLabel: 'Tool',
    commandLabel: 'Command',
    pathLabel: 'Path',
    allowOnce: 'Allow once',
    allowAlways: 'Allow always (this task)',
    deny: 'Deny',
    countdown: 'Auto-denies in: ',

    // Result Review
    resultTitle: 'Task Review & Verification',
    changedFiles: 'Changed Files',
    viewDiff: 'View Diff',
    openFile: 'Open File',
    testResults: 'Integration Verification Results',
    decisionKeepBranch: 'Keep Branch (Default)',
    decisionRequestChanges: 'Request Changes',
    decisionReject: 'Reject Task',
    feedbackPlaceholder: 'Describe the changes needed by the agents...',

    // Agents
    agentTitle: 'Configured Agents',
    installed: 'Installed',
    authenticated: 'Authenticated',
    ready: 'Ready',
    roles: 'Roles',
    checkAgent: 'Check Health',

    // Core connection banner
    coreConnecting: 'Connecting to Orchestra core...',
    coreCrashing: 'The Orchestra core keeps crashing and is no longer restarted automatically.',

    // Failed Subtasks & Run Actions
    retry: 'Retry',
    skip: 'Skip',
    skipConfirmTitle: 'Skip subtask?',
    skipConfirmMessage: 'Skipping this subtask will mark it as skipped and continue execution. Are you sure?',
    reassign: 'Reassign',
    reassignTo: 'Reassign to',
    stopRun: 'Stop',
    checkAllAgents: 'Check Health',
    budgetWarning: 'Budget Warning',
    budgetExceeded: 'Budget Exceeded',
    permissionRejected: 'Permission Rejected by Policy',
    dismiss: 'Dismiss',

    // Pause / Resume ({current}, {limit}, {reason}, {n} are filled in by TaskControls)
    pauseTask: 'Pause',
    resumeTask: 'Resume',
    pausedBudget: 'Budget exceeded: {current} of {limit}',
    pausedByUser: 'Paused by user',
    pausedOther: 'Paused: {reason}',
    pausedUnknown: 'Paused',
    budgetInputUsd: 'New budget (USD)',
    budgetInputTokens: 'New budget (tokens)',
    budgetInputDuration: 'New time limit (seconds)',
    budgetInputHint: 'Must be more than {current}',
    pauseInfoLoading: 'Loading why the task paused…',
    actionFailed: 'Action failed: {message}',
    unitTokens: '{n} tokens',
    unitSeconds: '{n} s',
  },
  vi: {
    // Navigation / Tabs
    board: 'Bảng task',
    createTask: 'Tạo task',
    plan: 'Duyệt kế hoạch',
    activity: 'Dòng hoạt động',
    permission: 'Duyệt quyền',
    result: 'Duyệt kết quả',
    agents: 'Quản lý Agent',

    // Common
    loading: 'Đang tải...',
    cancel: 'Huỷ bỏ',
    save: 'Lưu',
    approve: 'Duyệt',
    reject: 'Từ chối',
    status: 'Trạng thái',
    mode: 'Chế độ',
    branch: 'Nhánh',
    subtasks: 'Subtask',
    runs: 'Lượt chạy',
    reviews: 'Đánh giá',
    cost: 'Chi phí',
    details: 'Chi tiết',
    none: '(không có)',

    // Task Board
    noTasks: 'Chưa có task nào. Hãy tạo task đầu tiên để bắt đầu.',
    createTaskBtn: 'Tạo Task mới',

    // Task Create
    titleLabel: 'Tiêu đề',
    titlePlaceholder: 'Tóm tắt ngắn gọn công việc (ví dụ: Thêm xác thực người dùng)',
    descriptionLabel: 'Mô tả chi tiết',
    descriptionPlaceholder: 'Mục tiêu, ràng buộc và tiêu chí hoàn thành',
    modeLabel: 'Chế độ thực thi',
    stepModeDesc: 'Từng bước (Step): chờ người dùng duyệt kế hoạch trước khi chạy subtask',
    autoModeDesc: 'Tự động (Auto): tự duyệt kế hoạch và bắt đầu thực hiện ngay',
    scopeLabel: 'Phạm vi thư mục được sửa (tuỳ chọn, mỗi dòng một thư mục)',
    scopePlaceholder: 'src/auth\nsrc/api',
    plannerLabel: 'Agent lập kế hoạch (tuỳ chọn)',
    submitTask: 'Bắt đầu Task',

    // Plan Review
    planVersion: 'Phiên bản kế hoạch',
    planGoal: 'Mục tiêu',
    overlapWarning: 'Cảnh báo: Vùng file scope bị chồng lấn giữa các subtask!',
    overlapDesc: 'Các subtask sau có thể sửa đổi chung file gây ra xung đột khi gộp:',
    subtaskKey: 'Mã',
    subtaskTitle: 'Tiêu đề',
    subtaskPaths: 'Vùng file',
    subtaskDeps: 'Phụ thuộc',
    subtaskAgent: 'Agent ưu tiên',
    subtaskCriteria: 'Tiêu chí nghiệm thu',
    approvePlanBtn: 'Duyệt & Bắt đầu chạy',
    editPlanBtn: 'Sửa kế hoạch',

    // Activity Feed
    activeRuns: 'Các lượt chạy của Agent',
    runKind: 'Loại run',
    agent: 'Agent',
    terminalOutput: 'Đầu ra dòng lệnh',
    noActivity: 'Chưa có hoạt động nào trong task này.',

    // Permissions
    permissionTitle: 'Yêu cầu quyền từ Agent',
    permissionPrompt: 'Một agent đang yêu cầu quyền chạy lệnh hoặc đụng tới file bên ngoài vùng cho phép:',
    toolLabel: 'Công cụ',
    commandLabel: 'Lệnh',
    pathLabel: 'Đường dẫn',
    allowOnce: 'Cho phép 1 lần',
    allowAlways: 'Luôn cho phép (trong task này)',
    deny: 'Từ chối',
    countdown: 'Tự động từ chối sau: ',

    // Result Review
    resultTitle: 'Nghiệm thu & Kết quả kiểm thử',
    changedFiles: 'Danh sách file thay đổi',
    viewDiff: 'Xem Diff',
    openFile: 'Mở file',
    testResults: 'Kết quả kiểm thử tích hợp',
    decisionKeepBranch: 'Giữ nhánh (Mặc định)',
    decisionRequestChanges: 'Yêu cầu sửa đổi',
    decisionReject: 'Từ chối task',
    feedbackPlaceholder: 'Mô tả các điểm cần agent sửa đổi bổ sung...',

    // Agents
    agentTitle: 'Danh sách Agent cấu hình',
    installed: 'Đã cài đặt',
    authenticated: 'Đã đăng nhập',
    ready: 'Sẵn sàng',
    roles: 'Vai trò',
    checkAgent: 'Kiểm tra sức khỏe',

    // Core connection banner
    coreConnecting: 'Đang kết nối lại với Orchestra core...',
    coreCrashing: 'Orchestra core liên tục bị dừng đột ngột nên không được tự khởi động lại nữa.',

    // Failed Subtasks & Run Actions
    retry: 'Thử lại',
    skip: 'Bỏ qua',
    skipConfirmTitle: 'Bỏ qua subtask?',
    skipConfirmMessage: 'Bỏ qua subtask này sẽ đánh dấu là đã bỏ qua và tiếp tục thực hiện. Bạn có chắc không?',
    reassign: 'Giao agent khác',
    reassignTo: 'Giao cho',
    stopRun: 'Dừng',
    checkAllAgents: 'Kiểm tra sức khỏe',
    budgetWarning: 'Cảnh báo ngân sách',
    budgetExceeded: 'Vượt quá ngân sách',
    permissionRejected: 'Quyền bị từ chối bởi chính sách',
    dismiss: 'Đóng',

    // Tạm dừng / Tiếp tục
    pauseTask: 'Tạm dừng',
    resumeTask: 'Tiếp tục',
    pausedBudget: 'Vượt ngân sách: {current} trên {limit}',
    pausedByUser: 'Người dùng đã tạm dừng',
    pausedOther: 'Đã tạm dừng: {reason}',
    pausedUnknown: 'Đã tạm dừng',
    budgetInputUsd: 'Ngân sách mới (USD)',
    budgetInputTokens: 'Ngân sách mới (token)',
    budgetInputDuration: 'Giới hạn thời gian mới (giây)',
    budgetInputHint: 'Phải lớn hơn {current}',
    pauseInfoLoading: 'Đang tải lý do task tạm dừng…',
    actionFailed: 'Thao tác thất bại: {message}',
    unitTokens: '{n} token',
    unitSeconds: '{n} giây',
  },
} as const;

export type TranslationKey = keyof typeof translations.en;
export type TranslationDict = { [K in TranslationKey]: string };
