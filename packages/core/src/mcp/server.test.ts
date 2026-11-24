import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AgentInfo, PlanForecast, TaskDetail } from '@orchestra/protocol';
import type { RpcClient } from '../rpc/client.ts';
import {
  formatAgentsSummary,
  formatPlanSummary,
  formatResultSummary,
  formatReviewSummary,
  formatStatusSummary,
} from './formatters.ts';
import { createOrchestraMcpServer } from './server.ts';

const sampleDetail: TaskDetail = {
  task: {
    id: 'task-123',
    title: 'Add search feature',
    description: 'Implement search',
    state: 'running',
    mode: 'step',
    baseCommit: 'commit-0',
    budget: { maxTokens: 100000, maxUsd: 5.0 },
    createdAt: 1000,
    updatedAt: 2000,
    integrationBranch: 'orchestra/task-123',
  },
  plans: [
    {
      id: 'plan-1',
      taskId: 'task-123',
      version: 1,
      authorAgent: 'mock-claude',
      status: 'approved',
      createdAt: 1050,
      body: {
        summary: 'Add search',
        subtasks: [
          {
            key: 'S1',
            title: 'Backend search API',
            description: 'Implement API',
            paths: ['src/api/**'],
            acceptance: ['API passes tests'],
            dependsOn: [],
          },
          {
            key: 'S2',
            title: 'Frontend search UI',
            description: 'Implement UI',
            paths: ['src/ui/**'],
            acceptance: ['UI passes'],
            dependsOn: ['S1'],
          },
        ],
      },
    },
  ],
  subtasks: [
    {
      id: 'sub-1',
      taskId: 'task-123',
      planId: 'plan-1',
      key: 'S1',
      title: 'Backend search API',
      state: 'merged',
      assignedAgent: 'mock-claude',
      spec: { description: 'Implement API', paths: ['src/api/**'], acceptance: ['API passes tests'] },
      dependsOn: [],
      reviewRound: 1,
    },
    {
      id: 'sub-2',
      taskId: 'task-123',
      planId: 'plan-1',
      key: 'S2',
      title: 'Frontend search UI',
      state: 'in_progress',
      assignedAgent: 'mock-codex',
      spec: { description: 'Implement UI', paths: ['src/ui/**'], acceptance: ['UI passes'] },
      dependsOn: ['S1'],
      reviewRound: 0,
    },
  ],
  runs: [
    {
      id: 'run-1',
      taskId: 'task-123',
      subtaskId: 'sub-1',
      kind: 'implement',
      agentId: 'mock-claude',
      state: 'succeeded',
      costUsd: 0.15,
    },
    {
      id: 'run-2',
      taskId: 'task-123',
      subtaskId: 'sub-2',
      kind: 'implement',
      agentId: 'mock-codex',
      state: 'running',
      costUsd: 0.05,
    },
  ],
  reviews: [
    {
      id: 'rev-1',
      subtaskId: 'sub-1',
      runId: 'run-1',
      round: 1,
      verdict: 'approve',
      body: {
        verdict: 'approve',
        summary: 'Looks good',
        issues: [],
        acceptanceCheck: [{ criterion: 'API passes tests', met: true }],
      },
    },
  ],
};

describe('formatters', () => {

  it('formats status summary with state, subtasks, runs, and cost', () => {
    const detailWithModel: TaskDetail = {
      ...sampleDetail,
      runs: sampleDetail.runs.map((r) => (r.state === 'running' ? { ...r, model: 'cx/gpt-6-luna' } : r)),
    };
    const summary = formatStatusSummary(detailWithModel);
    expect(summary).toContain('task-123');
    expect(summary).toContain('running');
    expect(summary).toContain('S1: [merged] (mock-claude)');
    expect(summary).toContain('S2: [in_progress] (mock-codex)');
    expect(summary).toContain('Active runs: 1');
    expect(summary).toContain('model: cx/gpt-6-luna');
    expect(summary).toContain('$0.20');
  });

  it('formats plan summary with version, goal, complexity, tier and model', () => {
    const planWithComplexity = {
      ...sampleDetail.plans[0]!.body,
      subtasks: [
        {
          ...sampleDetail.plans[0]!.body.subtasks[0]!,
          complexity: 'low' as const,
        },
        {
          ...sampleDetail.plans[0]!.body.subtasks[1]!,
          complexity: 'high' as const,
          preferredModel: 'cx/gpt-6-luna',
        },
      ],
    };
    const forecast: PlanForecast[] = [
      { key: 'S1', complexity: 'low', tier: 'fast', modelSource: 'auto' },
      { key: 'S2', complexity: 'high', tier: 'quality', model: 'cx/gpt-6-luna', modelSource: 'plan' },
    ];
    const summary = formatPlanSummary(1, planWithComplexity, forecast);
    expect(summary).toContain('Plan version 1');
    expect(summary).toContain('Add search');
    expect(summary).toContain('S1: Backend search API');
    expect(summary).toContain('complexity: low');
    expect(summary).toContain('tier: fast');
    expect(summary).toContain('S2: Frontend search UI');
    expect(summary).toContain('complexity: high');
    expect(summary).toContain('tier: quality');
    expect(summary).toContain('model: cx/gpt-6-luna (plan)');
  });

  it('formats plan summary default modelSource and forecast error', () => {
    const plan = sampleDetail.plans[0]!.body;
    const forecast: PlanForecast[] = [
      { key: 'S1', complexity: 'medium', tier: null, modelSource: 'default' },
    ];
    const summary = formatPlanSummary(1, plan, forecast, 'boom');
    expect(summary).toContain('    complexity: medium | tier: — | model: default');
    expect(summary).toContain('    complexity: medium | tier: — | model: —');
    expect(summary.split('\n').at(-1)).toBe('Model forecast unavailable: boom');
  });

  it('formats agents summary with model lines and cooldown', () => {
    const agents: AgentInfo[] = [
      {
        id: '9router',
        transport: 'acp',
        roles: ['planner', 'implementer', 'reviewer'],
        health: { ready: true, installed: true, authenticated: true },
        models: [
          { id: 'cx/gpt-6-luna', tier: 'quality', provider: 'openai', cooldownUntil: 1762400000000 },
          { id: 'ds/deepseek-v4-flash', tier: 'fast', provider: 'deepseek' },
        ],
      },
      {
        id: 'claude',
        transport: 'acp',
        roles: ['implementer'],
        health: { ready: true, installed: true, authenticated: 'unknown' },
      },
    ];
    const summary = formatAgentsSummary(agents);
    expect(summary).toContain('9router');
    expect(summary).toContain('cx/gpt-6-luna');
    expect(summary).toContain('quality');
    expect(summary).toContain('openai');
    expect(summary).toContain('cooldown until');
    expect(summary).toContain('ds/deepseek-v4-flash');
    expect(summary).toContain('claude');
  });

  it('formats review summary', () => {
    const summary = formatReviewSummary('sub-1', sampleDetail.reviews[0]);
    expect(summary).toContain('sub-1');
    expect(summary).toContain('approve');
    expect(summary).toContain('Looks good');

    const emptySummary = formatReviewSummary('sub-99', undefined);
    expect(emptySummary).toContain('No review found');
  });

  it('formats result summary with diffs and verification status', () => {
    const summary = formatResultSummary('task-123', sampleDetail, [
      { path: 'src/api/search.ts', status: 'added', leftRef: 'main', rightRef: 'head' },
    ]);
    expect(summary).toContain('task-123');
    expect(summary).toContain('src/api/search.ts');
    expect(summary).toContain('added');
  });
});

describe('Orchestra MCP Server tools registration', () => {
  it('registers all 11 tools with expected schemas and readOnlyHint annotations', async () => {
    const fakeClient = {
      call: async () => ({}),
      subscribe: async () => 'sub-1',
      close: async () => {},
    } as unknown as RpcClient;

    const server = await createOrchestraMcpServer({ repoPath: process.cwd(), client: fakeClient });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' }, { capabilities: {} });
    await client.connect(clientTransport);

    const toolsRes = await client.listTools();
    const toolNames = toolsRes.tools.map((t) => t.name).sort();

    const expectedTools = [
      'orchestra_approve_plan',
      'orchestra_control',
      'orchestra_create_task',
      'orchestra_decide',
      'orchestra_get_plan',
      'orchestra_get_result',
      'orchestra_get_review',
      'orchestra_get_status',
      'orchestra_list_agents',
      'orchestra_list_tasks',
      'orchestra_open_in_board',
      'orchestra_submit_plan',
    ].sort();

    expect(toolNames).toEqual(expectedTools);

    const toolMap = new Map(toolsRes.tools.map((t) => [t.name, t]));

    // Read-only tools have readOnlyHint: true
    const readOnlyTools = [
      'orchestra_list_agents',
      'orchestra_list_tasks',
      'orchestra_get_status',
      'orchestra_get_plan',
      'orchestra_get_review',
      'orchestra_get_result',
    ];
    for (const name of readOnlyTools) {
      expect(toolMap.get(name)?.annotations?.readOnlyHint).toBe(true);
    }

    // Mutating tools have readOnlyHint: false
    const mutatingTools = [
      'orchestra_create_task',
      'orchestra_submit_plan',
      'orchestra_approve_plan',
      'orchestra_decide',
      'orchestra_control',
      'orchestra_open_in_board',
    ];
    for (const name of mutatingTools) {
      expect(toolMap.get(name)?.annotations?.readOnlyHint).toBe(false);
    }

    // orchestra_decide schema MUST reject 'merge'
    const decideTool = toolMap.get('orchestra_decide')!;
    const inputSchemaObj = decideTool.inputSchema as {
      properties?: {
        decision?: {
          enum?: string[];
        };
      };
    };
    const decisionEnum = inputSchemaObj.properties?.decision?.enum;
    expect(decisionEnum).toEqual(['keep_branch', 'request_changes', 'reject']);
    expect(decisionEnum).not.toContain('merge');

    // orchestra_create_task models schema has no required kinds
    const createTool = toolMap.get('orchestra_create_task')!;
    const modelsSchema = (createTool.inputSchema as { properties?: { models?: { required?: unknown[] } } })
      .properties?.models;
    expect(modelsSchema).toBeDefined();
    expect(modelsSchema?.required).toBeUndefined();

    await client.close();
    await server.close();
  });

  it('executes tools against RPC client and handles errors', async () => {
    const calls: { method: string; params: unknown }[] = [];

    const mockClient = {
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (method === 'task.create') {
          const { models } = (params ?? {}) as { models?: Record<string, { model: string }> };
          if (models?.['implement']?.model === 'ambiguous') {
            throw new (await import('@orchestra/protocol')).OrchestraError(
              (await import('@orchestra/protocol')).ErrorCodes.InvalidParams,
              'model "ambiguous" is offered by a, b: write <agent>:<model>',
            );
          }
          return { taskId: 'task-new-1' };
        }
        if (method === 'agents.list') {
          return [
            {
              id: 'mock-agent',
              transport: 'acp',
              roles: ['implementer'],
              health: { ready: true, installed: true, authenticated: 'unknown' },
              models: [{ id: 'ds/fast', tier: 'fast', provider: 'deepseek' }],
            },
          ];
        }
        if (method === 'task.list') {
          return {
            items: [
              { id: 'task-123', title: 'Add search', state: 'running' },
            ],
          };
        }
        if (method === 'task.get') {
          const { taskId } = params as { taskId: string };
          if (taskId === 'not-found') {
            throw new (await import('@orchestra/protocol')).OrchestraError(-32001, 'Task not found');
          }
          if (taskId === 'error-data') {
            throw new (await import('@orchestra/protocol')).OrchestraError(-32004, 'Plan invalid', {
              errors: ['missing field'],
            });
          }
          if (taskId === 'empty-plan') {
            return { ...sampleDetail, plans: [] };
          }
          return sampleDetail;
        }
        if (method === 'plan.update') {
          return { version: 2 };
        }
        if (method === 'plan.approve') {
          return null;
        }
        if (method === 'plan.forecast') {
          return [
            { key: 'S1', complexity: 'medium', tier: 'fast', model: 'ds/fast', modelSource: 'task' },
            { key: 'S2', complexity: 'medium', tier: 'fast', model: 'ds/fast', modelSource: 'task' },
          ];
        }
        if (method === 'review.decide') {
          return null;
        }
        if (method === 'task.pause' || method === 'task.resume' || method === 'task.cancel') {
          return null;
        }
        if (method === 'diff.list') {
          return [{ path: 'file1.ts', status: 'modified', leftRef: 'a', rightRef: 'b' }];
        }
        if (method === 'ui.reveal') {
          const { taskId } = params as { taskId: string };
          if (taskId === 'no-ide') {
            throw new (await import('@orchestra/protocol')).OrchestraError(-32007, 'No IDE client connected');
          }
          return null;
        }
        return {};
      },
      subscribe: async () => 'sub-1',
      close: async () => {},
    } as unknown as RpcClient;

    const server = await createOrchestraMcpServer({ repoPath: process.cwd(), client: mockClient });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' }, { capabilities: {} });
    await client.connect(clientTransport);

    // 1. orchestra_create_task
    const createRes = await client.callTool({
      name: 'orchestra_create_task',
      arguments: { title: 'Do stuff', description: 'Detailed desc', mode: 'auto' },
    });
    expect((createRes.content as { type: string; text: string }[])[0]?.text).toContain('task-new-1');

    // 2. orchestra_list_tasks with awaiting_plan_approval
    const listRes = await client.callTool({
      name: 'orchestra_list_tasks',
      arguments: { state: 'awaiting_plan_approval', limit: 5 },
    });
    expect((listRes.content as { type: string; text: string }[])[0]?.text).toContain('task-123 [running] Add search');

    // 3. orchestra_get_status
    const statusRes = await client.callTool({
      name: 'orchestra_get_status',
      arguments: { taskId: 'task-123' },
    });
    expect((statusRes.content as { type: string; text: string }[])[0]?.text).toContain('Task: task-123');

    // 4. orchestra_get_plan
    const planRes = await client.callTool({
      name: 'orchestra_get_plan',
      arguments: { taskId: 'task-123' },
    });
    expect((planRes.content as { type: string; text: string }[])[0]?.text).toContain('Plan version 1');
    expect((planRes.content as { type: string; text: string }[])[0]?.text).toContain('model: ds/fast (task)');
    expect(
      (planRes.structuredContent as { forecast?: unknown[] })?.forecast,
    ).toHaveLength(2);

    // 5. orchestra_submit_plan (real PlanV1 with baseVersion: 0)
    const submitRes = await client.callTool({
      name: 'orchestra_submit_plan',
      arguments: {
        taskId: 'task-123',
        baseVersion: 0,
        plan: {
          summary: 'Updated plan',
          subtasks: [
            {
              key: 'S1',
              title: 'Task 1',
              description: 'Desc',
              paths: ['src/**'],
              acceptance: ['Test passes'],
              dependsOn: [],
            },
          ],
        },
      },
    });
    expect((submitRes.content as { type: string; text: string }[])[0]?.text).toContain('New version: 2');

    // 6. orchestra_approve_plan
    const approveRes = await client.callTool({
      name: 'orchestra_approve_plan',
      arguments: { taskId: 'task-123', version: 2 },
    });
    expect((approveRes.content as { type: string; text: string }[])[0]?.text).toContain('approved');

    // 7. orchestra_get_review by subtask key 'S1'
    const reviewRes = await client.callTool({
      name: 'orchestra_get_review',
      arguments: { subtaskId: 'S1' },
    });
    expect((reviewRes.content as { type: string; text: string }[])[0]?.text).toContain('approve');

    // 8. orchestra_get_result
    const resultRes = await client.callTool({
      name: 'orchestra_get_result',
      arguments: { taskId: 'task-123' },
    });
    expect((resultRes.content as { type: string; text: string }[])[0]?.text).toContain('file1.ts [modified]');

    // 9. orchestra_decide
    const decideRes = await client.callTool({
      name: 'orchestra_decide',
      arguments: { taskId: 'task-123', decision: 'keep_branch', feedback: 'Great job' },
    });
    expect((decideRes.content as { type: string; text: string }[])[0]?.text).toContain('keep_branch');

    // 10. orchestra_control
    const controlRes = await client.callTool({
      name: 'orchestra_control',
      arguments: { taskId: 'task-123', action: 'pause' },
    });
    expect((controlRes.content as { type: string; text: string }[])[0]?.text).toContain('paused successfully');

    // 11. orchestra_open_in_board - success
    const boardRes = await client.callTool({
      name: 'orchestra_open_in_board',
      arguments: { taskId: 'task-123', view: 'board' },
    });
    expect((boardRes.content as { type: string; text: string }[])[0]?.text).toContain('Revealed view "board"');

    // 12. orchestra_open_in_board - NoIdeClient graceful message (not isError: true)
    const noIdeRes = await client.callTool({
      name: 'orchestra_open_in_board',
      arguments: { taskId: 'no-ide', view: 'board' },
    });
    expect(noIdeRes.isError).toBeFalsy();
    expect((noIdeRes.content as { type: string; text: string }[])[0]?.text).toContain('Không có IDE client');

    // 13. RPC error returns isError: true
    const errorRes = await client.callTool({
      name: 'orchestra_get_status',
      arguments: { taskId: 'not-found' },
    });
    expect(errorRes.isError).toBe(true);
    expect((errorRes.content as { type: string; text: string }[])[0]?.text).toContain('Orchestra error [-32001]');

    // 14. orchestra_get_plan when plans array is empty
    const noPlanRes = await client.callTool({
      name: 'orchestra_get_plan',
      arguments: { taskId: 'empty-plan' },
    });
    expect((noPlanRes.content as { type: string; text: string }[])[0]?.text).toContain('No plan generated yet');

    // 15. orchestra_get_review when subtask not found
    const noReviewRes = await client.callTool({
      name: 'orchestra_get_review',
      arguments: { subtaskId: 'sub-unknown' },
    });
    expect((noReviewRes.content as { type: string; text: string }[])[0]?.text).toContain('No review found');

    // 16. orchestra_decide with 'merge' is rejected by input schema
    const mergeRes = await client.callTool({
      name: 'orchestra_decide',
      arguments: { taskId: 'task-123', decision: 'merge' },
    });
    expect(mergeRes.isError).toBe(true);

    // 17. RPC error with data details
    const errorDataRes = await client.callTool({
      name: 'orchestra_get_status',
      arguments: { taskId: 'error-data' },
    });
    expect(errorDataRes.isError).toBe(true);
    expect((errorDataRes.content as { type: string; text: string }[])[0]?.text).toContain('Details:');
    expect((errorDataRes.content as { type: string; text: string }[])[0]?.text).toContain('missing field');

    // 18. orchestra_create_task with models passes them to task.create
    const createWithModelsRes = await client.callTool({
      name: 'orchestra_create_task',
      arguments: {
        title: 'Task with models',
        description: 'Testing models parameter',
        models: {
          plan: { agent: '9router', model: 'cx/gpt-6-luna' },
          implement: { model: 'ds/deepseek-v4-flash' },
        },
      },
    });
    expect(createWithModelsRes.isError).toBeFalsy();
    const createCall = calls.find((c) => c.method === 'task.create' && (c.params as { title: string }).title === 'Task with models');
    expect(createCall).toBeDefined();
    expect((createCall?.params as { models?: unknown }).models).toEqual({
      plan: { agent: '9router', model: 'cx/gpt-6-luna' },
      implement: { model: 'ds/deepseek-v4-flash' },
    });

    // 19. ambiguous model returns isError with the InvalidParams message
    const ambiguousRes = await client.callTool({
      name: 'orchestra_create_task',
      arguments: {
        title: 'Task with ambiguous model',
        description: 'Testing ambiguous model error',
        models: {
          implement: { model: 'ambiguous' },
        },
      },
    });
    expect(ambiguousRes.isError).toBe(true);
    expect((ambiguousRes.content as { type: string; text: string }[])[0]?.text).toContain(
      'model "ambiguous" is offered by a, b: write <agent>:<model>',
    );

    // 20. orchestra_list_agents returns agent list with models
    const listAgentsRes = await client.callTool({
      name: 'orchestra_list_agents',
      arguments: {},
    });
    expect(listAgentsRes.isError).toBeFalsy();
    expect((listAgentsRes.content as { type: string; text: string }[])[0]?.text).toContain('mock-agent');
    expect((listAgentsRes.content as { type: string; text: string }[])[0]?.text).toContain('ds/fast');

    await client.close();
    await server.close();
  });

  describe('orchestra_control continue', () => {
    async function connect(
      handler: (method: string, params: unknown) => unknown,
    ): Promise<{ client: Client; close: () => Promise<void> }> {
      const mockClient = {
        call: async (method: string, params: unknown) => handler(method, params),
        subscribe: async () => 'sub-1',
        close: async () => {},
      } as unknown as RpcClient;
      const server = await createOrchestraMcpServer({ repoPath: process.cwd(), client: mockClient });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'test-mcp-client', version: '1.0.0' }, { capabilities: {} });
      await client.connect(clientTransport);
      return {
        client,
        close: async () => {
          await client.close();
          await server.close();
        },
      };
    }
    const textOf = (res: object): string =>
      ((res as { content?: { type: string; text: string }[] }).content ?? [])[0]?.text ?? '';

    it('continue calls task.continue', async () => {
      const calls: { method: string; params: unknown }[] = [];
      const { client, close } = await connect((method, params) => {
        calls.push({ method, params });
        return null;
      });
      const res = await client.callTool({
        name: 'orchestra_control',
        arguments: { taskId: 'task-9', action: 'continue' },
      });
      expect(res.isError).toBeFalsy();
      expect(textOf(res)).toContain('task-9');
      expect(textOf(res)).toContain('continued');
      expect(calls).toEqual([{ method: 'task.continue', params: { taskId: 'task-9' } }]);
      await close();
    });

    it('continue explains confirm_main_repo and lists the files', async () => {
      const { OrchestraError, ErrorCodes } = await import('@orchestra/protocol');
      const { client, close } = await connect(() => {
        throw new OrchestraError(ErrorCodes.InvalidParams, 'confirm_main_repo', {
          changedFiles: ['src/a.ts', 'README.md'],
        });
      });
      const res = await client.callTool({
        name: 'orchestra_control',
        arguments: { taskId: 'task-9', action: 'continue' },
      });
      const text = textOf(res);
      expect(res.isError).toBeFalsy();
      expect(text).toContain('src/a.ts\nREADME.md');
      expect(text).toContain('confirmMainRepo: true');
      await close();

      const unknown = await connect(() => {
        throw new OrchestraError(ErrorCodes.InvalidParams, 'confirm_main_repo', {
          changedFiles: [],
          changedFilesUnknown: true,
        });
      });
      const res2 = await unknown.client.callTool({
        name: 'orchestra_control',
        arguments: { taskId: 'task-9', action: 'continue' },
      });
      expect(textOf(res2)).toContain('không liệt kê được');
      expect(textOf(res2)).toContain('confirmMainRepo: true');
      await unknown.close();
    });

    it('continue passes confirmMainRepo', async () => {
      const calls: { method: string; params: unknown }[] = [];
      const { client, close } = await connect((method, params) => {
        calls.push({ method, params });
        return null;
      });
      await client.callTool({
        name: 'orchestra_control',
        arguments: { taskId: 'task-9', action: 'continue', confirmMainRepo: true },
      });
      expect(calls).toEqual([
        { method: 'task.continue', params: { taskId: 'task-9', confirmMainRepo: true } },
      ]);
      await close();
    });

    it('continue passes clearModels only when given', async () => {
      const calls: { method: string; params: unknown }[] = [];
      const { client, close } = await connect((method, params) => {
        calls.push({ method, params });
        return null;
      });
      await client.callTool({
        name: 'orchestra_control',
        arguments: { taskId: 'task-9', action: 'continue', clearModels: ['implement'] },
      });
      await client.callTool({
        name: 'orchestra_control',
        arguments: { taskId: 'task-9', action: 'continue' },
      });
      expect(calls).toEqual([
        { method: 'task.continue', params: { taskId: 'task-9', clearModels: ['implement'] } },
        { method: 'task.continue', params: { taskId: 'task-9' } },
      ]);
      expect(calls[1]!.params).not.toHaveProperty('clearModels');
      const bad = await client.callTool({
        name: 'orchestra_control',
        arguments: { taskId: 'task-9', action: 'continue', clearModels: ['bogus'] },
      });
      expect(bad.isError).toBe(true);
      expect(calls).toHaveLength(2);
      await close();
    });

    it('continue names the metric on budget_exceeded and the branches on missing_branches', async () => {
      const { OrchestraError, ErrorCodes } = await import('@orchestra/protocol');
      const budget = await connect(() => {
        throw new OrchestraError(ErrorCodes.InvalidParams, 'budget_exceeded', {
          metric: 'usd',
          current: 5.2,
          limit: 5,
        });
      });
      const budgetRes = await budget.client.callTool({
        name: 'orchestra_control',
        arguments: { taskId: 'task-9', action: 'continue' },
      });
      expect(budgetRes.isError).toBe(true);
      expect(textOf(budgetRes)).toContain('usd');
      expect(textOf(budgetRes)).toContain('5.2');
      expect(textOf(budgetRes)).toContain('5');
      // The tool takes no budget: the next step is the Continue dialog in the IDE.
      expect(textOf(budgetRes)).toContain('hộp thoại Chạy tiếp');
      expect(textOf(budgetRes)).toContain('IDE');
      await budget.close();

      const branches = await connect(() => {
        throw new OrchestraError(ErrorCodes.InvalidState, 'missing_branches', {
          branches: ['orchestra/task-9', 'orchestra/task-9/S1'],
        });
      });
      const branchRes = await branches.client.callTool({
        name: 'orchestra_control',
        arguments: { taskId: 'task-9', action: 'continue' },
      });
      expect(branchRes.isError).toBe(true);
      expect(textOf(branchRes)).toContain('orchestra/task-9\norchestra/task-9/S1');
      expect(textOf(branchRes)).toContain('Khôi phục các nhánh này');
      expect(textOf(branchRes)).toContain('tạo task mới');
      await branches.close();
    });
  });

  it('get_plan reports a forecast error', async () => {
    const mockClient = {
      call: async (method: string) => {
        if (method === 'task.get') return sampleDetail;
        if (method === 'plan.forecast') throw new Error('boom');
        return {};
      },
      subscribe: async () => 'sub-1',
      close: async () => {},
    } as unknown as RpcClient;

    const server = await createOrchestraMcpServer({ repoPath: process.cwd(), client: mockClient });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' }, { capabilities: {} });
    await client.connect(clientTransport);

    const planRes = await client.callTool({
      name: 'orchestra_get_plan',
      arguments: { taskId: 'task-123' },
    });

    expect(planRes.isError).toBeFalsy();
    const text = (planRes.content as { type: string; text: string }[])[0]?.text ?? '';
    expect(text.split('\n').at(-1)).toBe('Model forecast unavailable: boom');
    expect((planRes.structuredContent as Record<string, unknown>)?.forecast).toBeUndefined();

    await client.close();
    await server.close();
  });
});
