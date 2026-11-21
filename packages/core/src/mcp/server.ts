import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ErrorCodes, OrchestraError, RUN_KINDS, TASK_STATES } from '@orchestra/protocol';
import type {
  AgentInfo,
  DiffEntry,
  PlanForecast,
  PlanV1,
  ReviewRecord,
  TaskState,
  UiView,
} from '@orchestra/protocol';
import { CORE_VERSION } from '../index.ts';
import { connectOrSpawn } from '../rpc/client.ts';
import type { RpcClient } from '../rpc/client.ts';
import {
  formatAgentsSummary,
  formatPlanSummary,
  formatResultSummary,
  formatReviewSummary,
  formatStatusSummary,
} from './formatters.ts';

export type CreateOrchestraMcpServerOptions = {
  repoPath: string;
  client?: RpcClient;
};

export async function createOrchestraMcpServer(
  options: CreateOrchestraMcpServerOptions,
): Promise<McpServer> {
  const { repoPath } = options;

  let rpcClient = options.client;
  async function getClient(): Promise<RpcClient> {
    if (!rpcClient) {
      rpcClient = await connectOrSpawn(repoPath, { clientName: 'mcp' });
      rpcClient.onClose(() => {
        rpcClient = undefined;
      });
    }
    return rpcClient;
  }

  const server = new McpServer(
    { name: 'orchestra', version: CORE_VERSION },
    { capabilities: { tools: {} } },
  );

  // 1. orchestra_create_task
  server.registerTool(
    'orchestra_create_task',
    {
      description:
        'Giao một việc nhiều bước cho Orchestra để nhiều agent lập kế hoạch, thực thi và review chéo. Dùng khi việc cần nhiều file, nhiều bước hoặc cần review độc lập.',
      inputSchema: {
        title: z.string().max(120).describe('Tiêu đề ngắn gọn của task'),
        description: z.string().describe('Mục tiêu, ràng buộc, tiêu chí hoàn thành'),
        mode: z.enum(['step', 'auto']).default('step').describe('Chế độ chạy: step (chờ duyệt plan) hoặc auto'),
        scope: z.array(z.string()).optional().describe('Thư mục được phép sửa'),
        plannerAgent: z.string().optional().describe('Tên agent lập kế hoạch (tuỳ chọn)'),
        models: z
          .partialRecord(
            z.enum([...RUN_KINDS, 'all']),
            z.object({ agent: z.string().optional(), model: z.string() }),
          )
          .optional()
          .describe('Ghim model theo loại run (plan, implement, review, fix, integrate_fix, all)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      try {
        const client = await getClient();
        const models = args.models
          ? Object.fromEntries(Object.entries(args.models).filter(([, v]) => v !== undefined))
          : undefined;
        const res = await client.call('task.create', {
          title: args.title,
          description: args.description,
          mode: args.mode,
          scope: args.scope,
          plannerAgent: args.plannerAgent,
          models,
        });
        const text = `Created task ${res.taskId} (${args.title}) in mode "${args.mode ?? 'step'}".`;
        return {
          content: [{ type: 'text', text }],
          structuredContent: { taskId: res.taskId, title: args.title, mode: args.mode },
        };
      } catch (err: unknown) {
        return handleRpcError(err, repoPath);
      }
    },
  );

  // 2. orchestra_list_tasks
  server.registerTool(
    'orchestra_list_tasks',
    {
      description: 'Liệt kê các task gần đây cùng trạng thái.',
      inputSchema: {
        state: z
          .enum(TASK_STATES)
          .optional()
          .describe('Lọc theo trạng thái task'),
        limit: z.number().int().positive().optional().default(20).describe('Số lượng task tối đa cần lấy'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const client = await getClient();
        const res = await client.call('task.list', {
          state: args.state as TaskState | undefined,
          limit: args.limit,
        });

        if (res.items.length === 0) {
          return { content: [{ type: 'text', text: 'No tasks found.' }] };
        }

        const lines = res.items.map((t) => `${t.id} [${t.state}] ${t.title}`);
        return {
          content: [{ type: 'text', text: lines.join('\n') }],
          structuredContent: { tasks: res.items },
        };
      } catch (err: unknown) {
        return handleRpcError(err, repoPath);
      }
    },
  );

  // 3. orchestra_get_status
  server.registerTool(
    'orchestra_get_status',
    {
      description: 'Xem trạng thái chi tiết của một task: tiến độ subtask, run đang chạy và chi phí.',
      inputSchema: {
        taskId: z.string().describe('ID của task cần kiểm tra'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const client = await getClient();
        const detail = await client.call('task.get', { taskId: args.taskId });
        const summary = formatStatusSummary(detail);
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: {
            task: detail.task,
            subtasks: detail.subtasks,
            runs: detail.runs,
          },
        };
      } catch (err: unknown) {
        return handleRpcError(err, repoPath);
      }
    },
  );

  // 4. orchestra_get_plan
  server.registerTool(
    'orchestra_get_plan',
    {
      description: 'Lấy kế hoạch phân rã công việc (plan.v1) và số phiên bản hiện tại của task.',
      inputSchema: {
        taskId: z.string().describe('ID của task'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const client = await getClient();
        const detail = await client.call('task.get', { taskId: args.taskId });
        const latestPlan = detail.plans.length > 0 ? detail.plans[detail.plans.length - 1] : undefined;

        if (!latestPlan) {
          return {
            content: [{ type: 'text', text: `No plan generated yet for task ${args.taskId}.` }],
          };
        }

        let forecast: PlanForecast[] | undefined;
        let forecastError: string | undefined;
        try {
          forecast = await client.call('plan.forecast', {
            taskId: args.taskId,
            version: latestPlan.version,
          });
        } catch (err) {
          forecastError = err instanceof Error ? err.message : String(err);
        }

        const summary = formatPlanSummary(latestPlan.version, latestPlan.body, forecast, forecastError);
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: {
            version: latestPlan.version,
            plan: latestPlan.body,
            ...(forecast ? { forecast } : {}),
          },
        };
      } catch (err: unknown) {
        return handleRpcError(err, repoPath);
      }
    },
  );

  // 5. orchestra_submit_plan
  server.registerTool(
    'orchestra_submit_plan',
    {
      description:
        'Gửi bản kế hoạch đã sửa (plan.v1) cho task, cần truyền kèm baseVersion để tránh ghi đè xung đột.',
      inputSchema: {
        taskId: z.string().describe('ID của task'),
        baseVersion: z
          .number()
          .int()
          .min(0)
          .optional()
          .default(0)
          .describe('Phiên bản cơ sở của kế hoạch (mặc định 0 khi tạo mới)'),
        plan: z
          .object({
            summary: z.string().describe('Tóm tắt kế hoạch'),
            assumptions: z.array(z.string()).optional().describe('Các giả định'),
            subtasks: z
              .array(
                z.object({
                  key: z.string().regex(/^S[0-9]+$/).describe('Mã subtask (S1, S2, ...)'),
                  title: z.string().max(120).describe('Tiêu đề subtask'),
                  description: z.string().describe('Mô tả chi tiết subtask'),
                  paths: z.array(z.string()).describe('Danh sách file/thư mục được sửa'),
                  acceptance: z.array(z.string()).min(1).describe('Tiêu chí nghiệm thu'),
                  dependsOn: z.array(z.string()).describe('Các subtask phụ thuộc'),
                  preferredAgent: z.string().optional().describe('Agent được ưu tiên giao việc'),
                  size: z.enum(['S', 'M', 'L']).optional().describe('Độ lớn ước tính của subtask'),
                }),
              )
              .min(1)
              .max(12)
              .describe('Danh sách subtask'),
            verify: z.array(z.string()).optional().describe('Lệnh kiểm thử tích hợp'),
          })
          .passthrough()
          .describe('Nội dung kế hoạch plan.v1'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      try {
        const client = await getClient();
        const res = await client.call('plan.update', {
          taskId: args.taskId,
          baseVersion: args.baseVersion,
          body: args.plan as unknown as PlanV1,
        });
        return {
          content: [{ type: 'text', text: `Plan updated successfully. New version: ${res.version}.` }],
          structuredContent: { version: res.version },
        };
      } catch (err: unknown) {
        return handleRpcError(err, repoPath);
      }
    },
  );

  // 6. orchestra_approve_plan
  server.registerTool(
    'orchestra_approve_plan',
    {
      description: 'Duyệt kế hoạch của task để chuyển sang giai đoạn thực thi subtask.',
      inputSchema: {
        taskId: z.string().describe('ID của task'),
        version: z.number().int().min(1).describe('Phiên bản kế hoạch cần duyệt'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      try {
        const client = await getClient();
        await client.call('plan.approve', {
          taskId: args.taskId,
          version: args.version,
        });
        return {
          content: [{ type: 'text', text: `Plan version ${args.version} for task ${args.taskId} approved.` }],
        };
      } catch (err: unknown) {
        return handleRpcError(err);
      }
    },
  );

  // 7. orchestra_get_review
  server.registerTool(
    'orchestra_get_review',
    {
      description: 'Xem kết quả review (review.v1) mới nhất của một subtask.',
      inputSchema: {
        subtaskId: z.string().describe('ID hoặc key của subtask (ví dụ: S1 hoặc UUID)'),
        taskId: z.string().optional().describe('ID của task chứa subtask (tuỳ chọn, giúp tìm kiếm nhanh hơn)'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const client = await getClient();
        let matchedReview: ReviewRecord | undefined;
        const tasksToCheck: string[] = args.taskId
          ? [args.taskId]
          : (await client.call('task.list', { limit: 100 })).items.map((t) => t.id);

        for (const taskId of tasksToCheck) {
          const detail = await client.call('task.get', { taskId });
          const targetSubtask = detail.subtasks.find(
            (s) => s.id === args.subtaskId || s.key === args.subtaskId,
          );
          if (targetSubtask) {
            const reviewsForSubtask = detail.reviews.filter(
              (r) => r.subtaskId === targetSubtask.id,
            );
            if (reviewsForSubtask.length > 0) {
              matchedReview = reviewsForSubtask[reviewsForSubtask.length - 1];
            }
            break;
          }
        }

        const summary = formatReviewSummary(args.subtaskId, matchedReview);
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: matchedReview ? { review: matchedReview } : undefined,
        };
      } catch (err: unknown) {
        return handleRpcError(err, repoPath);
      }
    },
  );

  // 8. orchestra_get_result
  server.registerTool(
    'orchestra_get_result',
    {
      description:
        'Xem kết quả hoàn thành task: danh sách file thay đổi (diff), kết quả kiểm thử và trạng thái subtask.',
      inputSchema: {
        taskId: z.string().describe('ID của task'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const client = await getClient();
        const detail = await client.call('task.get', { taskId: args.taskId });
        let diffs: DiffEntry[] = [];
        try {
          diffs = await client.call('diff.list', { taskId: args.taskId });
        } catch {
          // Diff might not exist if integration branch hasn't been created yet
        }

        const summary = formatResultSummary(args.taskId, detail, diffs);
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: {
            taskState: detail.task.state,
            diffs,
            runs: detail.runs,
            subtasks: detail.subtasks,
          },
        };
      } catch (err: unknown) {
        return handleRpcError(err, repoPath);
      }
    },
  );

  // 9. orchestra_decide (accepts only keep_branch | request_changes | reject - NO merge!)
  server.registerTool(
    'orchestra_decide',
    {
      description:
        "Quyết định sau khi xem xét kết quả task: giữ nhánh ('keep_branch'), yêu cầu sửa đổi ('request_changes'), hoặc từ chối ('reject'). Lựa chọn 'merge' không được hỗ trợ qua MCP.",
      inputSchema: {
        taskId: z.string().describe('ID của task'),
        decision: z
          .enum(['keep_branch', 'request_changes', 'reject'])
          .describe("Lựa chọn quyết định: 'keep_branch', 'request_changes', hoặc 'reject'"),
        feedback: z.string().optional().describe('Phản hồi bổ sung khi yêu cầu sửa đổi (request_changes)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      try {
        const client = await getClient();
        await client.call('review.decide', {
          taskId: args.taskId,
          decision: args.decision,
          feedback: args.feedback,
        });
        return {
          content: [
            {
              type: 'text',
              text: `Review decision "${args.decision}" applied for task ${args.taskId}.`,
            },
          ],
        };
      } catch (err: unknown) {
        return handleRpcError(err, repoPath);
      }
    },
  );

  // 10. orchestra_control
  server.registerTool(
    'orchestra_control',
    {
      description:
        'Điều khiển tiến trình task: tạm dừng (pause), tiếp tục (resume), huỷ bỏ (cancel), hoặc chạy tiếp một task đã thất bại từ chỗ nó dừng (continue). Nếu continue báo repo chính đã bị sửa, hãy cho người dùng xem danh sách file thay đổi rồi mới gọi lại với confirmMainRepo: true.',
      inputSchema: {
        taskId: z.string().describe('ID của task'),
        action: z
          .enum(['pause', 'resume', 'cancel', 'continue'])
          .describe("Hành động: 'pause', 'resume', 'cancel', hoặc 'continue' (chạy tiếp task đã thất bại)"),
        confirmMainRepo: z
          .boolean()
          .optional()
          .describe(
            "Chỉ dùng với 'continue': xác nhận lấy trạng thái hiện tại của repo chính làm mốc mới sau khi task thất bại vì repo chính bị sửa",
          ),
        clearModels: z
          .array(z.enum(RUN_KINDS))
          .optional()
          .describe(
            "Chỉ dùng với 'continue': các loại run (plan, implement, review, fix, integrate_fix) cần bỏ ghim model của task, để chúng dùng lại model mặc định; loại không có ghim thì bỏ qua",
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      try {
        const client = await getClient();
        if (args.action === 'pause') {
          await client.call('task.pause', { taskId: args.taskId });
        } else if (args.action === 'resume') {
          await client.call('task.resume', { taskId: args.taskId });
        } else if (args.action === 'cancel') {
          await client.call('task.cancel', { taskId: args.taskId });
        } else if (args.action === 'continue') {
          await client.call('task.continue', {
            taskId: args.taskId,
            ...(args.confirmMainRepo !== undefined ? { confirmMainRepo: args.confirmMainRepo } : {}),
            ...(args.clearModels !== undefined ? { clearModels: args.clearModels } : {}),
          });
        }
        const actionPast =
          args.action === 'pause'
            ? 'paused'
            : args.action === 'resume'
              ? 'resumed'
              : args.action === 'continue'
                ? 'continued'
                : 'cancelled';
        return {
          content: [{ type: 'text', text: `Task ${args.taskId} ${actionPast} successfully.` }],
        };
      } catch (err: unknown) {
        if (args.action === 'continue') {
          const explained = explainContinueError(err, args.taskId);
          if (explained) return explained;
        }
        return handleRpcError(err, repoPath);
      }
    },
  );

  // 11. orchestra_open_in_board
  server.registerTool(
    'orchestra_open_in_board',
    {
      description: 'Mở giao diện trực quan của task trên bảng IDE (VS Code hoặc IntelliJ).',
      inputSchema: {
        taskId: z.string().describe('ID của task'),
        view: z.enum(['board', 'plan', 'timeline', 'diff']).optional().default('board').describe('Màn hình hiển thị'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      try {
        const client = await getClient();
        await client.call('ui.reveal', {
          taskId: args.taskId,
          view: args.view as UiView,
        });
        return {
          content: [
            {
              type: 'text',
              text: `Revealed view "${args.view ?? 'board'}" for task ${args.taskId} in IDE.`,
            },
          ],
        };
      } catch (err: unknown) {
        if (err instanceof OrchestraError && err.code === ErrorCodes.NoIdeClient) {
          return {
            content: [
              {
                type: 'text',
                text: 'Không có IDE client nào đang kết nối. Vui lòng mở IDE (VS Code hoặc IntelliJ có cài Orchestra extension) để xem bảng task trực quan.',
              },
            ],
          };
        }
        return handleRpcError(err, repoPath);
      }
    },
  );

  // 12. orchestra_list_agents
  server.registerTool(
    'orchestra_list_agents',
    {
      description:
        'Liệt kê danh sách các agent đã cấu hình, vai trò, trạng thái sẵn sàng và các model hỗ trợ.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const client = await getClient();
        const agents = (await client.call('agents.list', {})) as AgentInfo[];
        const summary = formatAgentsSummary(agents);
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: { agents },
        };
      } catch (err: unknown) {
        return handleRpcError(err, repoPath);
      }
    },
  );

  return server;
}

/** Turns the refusals of `task.continue` into a text the chat assistant can act on; undefined for any other error. */
function explainContinueError(
  err: unknown,
  taskId: string,
): { isError?: true; content: [{ type: 'text'; text: string }] } | undefined {
  if (!(err instanceof OrchestraError)) return undefined;
  const data = (err.data ?? {}) as Record<string, unknown>;
  const text = (t: string, isError: boolean) => ({
    ...(isError ? { isError: true as const } : {}),
    content: [{ type: 'text' as const, text: t }] as [{ type: 'text'; text: string }],
  });
  if (err.message === 'confirm_main_repo') {
    const files = Array.isArray(data['changedFiles']) ? (data['changedFiles'] as string[]) : [];
    const listing =
      data['changedFilesUnknown'] === true || files.length === 0
        ? 'Các file đã thay đổi không liệt kê được.'
        : `Các file đã thay đổi:\n${files.join('\n')}`;
    return text(
      `Task ${taskId} đã thất bại vì repo chính bị thay đổi trong lúc task chạy.\n${listing}\n` +
        'Hãy cho người dùng xem lý do và danh sách này. Nếu họ đồng ý, gọi lại với confirmMainRepo: true để lấy trạng thái hiện tại của repo chính làm mốc mới.',
      false,
    );
  }
  if (err.message === 'budget_exceeded') {
    return text(
      `Không thể tiếp tục task ${taskId}: đã đạt giới hạn ngân sách (${String(data['metric'])}: hiện tại ${String(data['current'])}, giới hạn ${String(data['limit'])}).\n` +
        'Tool này không nhận tham số ngân sách: hãy nhờ người dùng nâng giới hạn trong hộp thoại Chạy tiếp của task trên bảng IDE (VS Code hoặc IntelliJ); task sẽ chạy tiếp từ đó.',
      true,
    );
  }
  if (err.message === 'missing_branches') {
    const branches = Array.isArray(data['branches']) ? (data['branches'] as string[]) : [];
    return text(
      `Không thể tiếp tục task ${taskId}: các nhánh sau không còn tồn tại:\n${branches.join('\n')}\n` +
        'Orchestra không tự làm lại phần đã mất. Khôi phục các nhánh này (ví dụ từ `git reflog`) rồi gọi lại continue, hoặc tạo task mới.',
      true,
    );
  }
  return undefined;
}

function handleRpcError(
  err: unknown,
  repoPath?: string,
): { isError: true; content: [{ type: 'text'; text: string }] } {
  if (err instanceof OrchestraError) {
    if (
      err.code === ErrorCodes.NotFound &&
      typeof err.message === 'string' &&
      err.message.includes('No running Orchestra core found')
    ) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Cannot connect to Orchestra core for repository "${repoPath ?? ''}". Verify path or start core: orchestra serve --repo "${repoPath ?? ''}"`,
          },
        ],
      };
    }
    const details =
      err.data !== undefined ? `\nDetails: ${JSON.stringify(err.data, null, 2)}` : '';
    return {
      isError: true,
      content: [{ type: 'text', text: `Orchestra error [${err.code}]: ${err.message}${details}` }],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
  };
}
