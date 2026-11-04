import type * as vscode from 'vscode';
import type { CoreManager } from './core-manager.ts';

export type CopilotParticipantOptions = {
  vscode?: typeof vscode;
  coreManager: CoreManager;
};

export function registerCopilotParticipant(
  options: CopilotParticipantOptions,
): vscode.Disposable | undefined {
  const vsc = options.vscode ?? (globalThis as unknown as { vscode: typeof vscode }).vscode;

  // Safe feature detection: chat API only exists in environments with Copilot Chat
  if (
    !vsc ||
    typeof (vsc as unknown as { chat?: { createChatParticipant?: unknown } }).chat
      ?.createChatParticipant !== 'function'
  ) {
    return undefined;
  }

  const chat = (
    vsc as unknown as {
      chat: {
        createChatParticipant: (
          id: string,
          handler: (
            request: { command?: string; prompt: string },
            context: unknown,
            response: { markdown: (text: string) => void },
            token: unknown,
          ) => Promise<void> | void,
        ) => vscode.Disposable;
      };
    }
  ).chat;

  return chat.createChatParticipant('orchestra', async (request, _context, response, token) => {
    const cmd = request.command;
    const prompt = request.prompt.trim();

    try {
      if (cmd === 'new') {
        const res = await options.coreManager.call('task.create', {
          title: prompt.slice(0, 100),
          description: prompt,
          mode: 'step',
        });
        response.markdown(`Đã tạo task **${res.taskId}**: "${prompt}". Xem trên bảng Orchestra.`);
      } else if (cmd === 'status') {
        if (!prompt) {
          const list = await options.coreManager.call('task.list', { limit: 10 });
          if (list.items.length === 0) {
            response.markdown('Không có task nào gần đây.');
          } else {
            const lines = list.items.map((t) => `- **${t.id}** [${t.state}] ${t.title}`);
            response.markdown(`### Danh sách task gần đây\n${lines.join('\n')}`);
          }
        } else {
          const detail = await options.coreManager.call('task.get', { taskId: prompt });
          response.markdown(
            `### Task: ${detail.task.title} (${detail.task.id})\n- Trạng thái: **${detail.task.state}**\n- Nhánh: \`${detail.task.integrationBranch}\`\n- Subtasks: ${detail.subtasks.length}`,
          );
        }
      } else if (cmd === 'plan') {
        const detail = await options.coreManager.call('task.get', { taskId: prompt });
        const plan = detail.plans.at(-1);
        if (!plan) {
          response.markdown(`Chưa có kế hoạch cho task ${prompt}.`);
        } else {
          const subtaskLines = plan.body.subtasks.map((s) => `- **${s.key}**: ${s.title}`);
          response.markdown(
            `### Kế hoạch v${plan.version}\n**Tóm tắt**: ${plan.body.summary}\n${subtaskLines.join('\n')}`,
          );
        }
      } else if (cmd === 'watch') {
        if (!prompt) {
          response.markdown('Vui lòng cung cấp taskId để theo dõi: `/watch <taskId>`');
          return;
        }
        const taskId = prompt;
        const detail = await options.coreManager.call('task.get', { taskId });
        const initialStatus = `### Đang theo dõi task: **${detail.task.title}** (\`${taskId}\`)\n- Trạng thái hiện tại: **${detail.task.state}**\n- Nhánh: \`${detail.task.integrationBranch}\`\n\n[Mở bảng Orchestra](command:orchestra.openBoard)`;
        response.markdown(initialStatus);

        const terminalStates = ['completed', 'failed', 'cancelled', 'awaiting_user_review'];
        if (terminalStates.includes(detail.task.state)) {
          return;
        }

        let currentState = detail.task.state;
        const start = Date.now();
        while (Date.now() - start < 600_000) {
          if ((token as { isCancellationRequested?: boolean })?.isCancellationRequested) break;
          await new Promise((r) => setTimeout(r, 2000));
          if ((token as { isCancellationRequested?: boolean })?.isCancellationRequested) break;
          try {
            const updated = await options.coreManager.call('task.get', { taskId });
            if (updated.task.state !== currentState) {
              currentState = updated.task.state;
              response.markdown(`\n- Tiến độ: trạng thái chuyển sang **${currentState}**`);
              if (terminalStates.includes(currentState)) {
                response.markdown(
                  `\nTask đã đạt trạng thái **${currentState}**. [Mở bảng Orchestra](command:orchestra.openBoard)`,
                );
                break;
              }
            }
          } catch {
            break;
          }
        }
      } else if (cmd === 'review') {
        const detail = await options.coreManager.call('task.get', { taskId: prompt });
        const diffs = await options.coreManager.call('diff.list', { taskId: prompt }).catch(() => []);
        response.markdown(
          `### Kết quả task: ${prompt}\n- Trạng thái: **${detail.task.state}**\n- Files thay đổi: ${diffs.length}\n- Subtasks hoàn thành: ${detail.subtasks.filter((s) => s.state === 'merged').length}/${detail.subtasks.length}`,
        );
      } else {
        response.markdown(
          '### Trợ lý điều phối Orchestra\n- `/new <mô tả>`: Tạo task mới\n- `/status [taskId]`: Xem trạng thái task\n- `/watch <taskId>`: Theo dõi tiến độ task\n- `/plan <taskId>`: Xem kế hoạch\n- `/review <taskId>`: Xem kết quả và diff',
        );
      }
    } catch (err: unknown) {
      response.markdown(`Lỗi khi gọi Orchestra core: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}
