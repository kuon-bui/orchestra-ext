import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { TaskDetail } from '@orchestra/protocol';
import type { RpcClient } from '../rpc/client.ts';
import {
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
    const summary = formatStatusSummary(sampleDetail);
    expect(summary).toContain('task-123');
    expect(summary).toContain('running');
    expect(summary).toContain('S1: [merged] (mock-claude)');
    expect(summary).toContain('S2: [in_progress] (mock-codex)');
    expect(summary).toContain('Active runs: 1');
    expect(summary).toContain('$0.20');
  });

  it('formats plan summary with version, goal, and subtasks', () => {
    const summary = formatPlanSummary(1, sampleDetail.plans[0]!.body);
    expect(summary).toContain('Plan version 1');
    expect(summary).toContain('Add search');
    expect(summary).toContain('S1: Backend search API');
    expect(summary).toContain('S2: Frontend search UI');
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
      'orchestra_list_tasks',
      'orchestra_open_in_board',
      'orchestra_submit_plan',
    ].sort();

    expect(toolNames).toEqual(expectedTools);

    const toolMap = new Map(toolsRes.tools.map((t) => [t.name, t]));

    // Read-only tools have readOnlyHint: true
    const readOnlyTools = [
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

    await client.close();
    await server.close();
  });

  it('executes tools against RPC client and handles errors', async () => {
    const calls: { method: string; params: unknown }[] = [];

    const mockClient = {
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (method === 'task.create') {
          return { taskId: 'task-new-1' };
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

    await client.close();
    await server.close();
  });
});
