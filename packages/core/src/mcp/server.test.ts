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

describe('formatters', () => {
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
});
