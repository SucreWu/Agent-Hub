import type { FastifyInstance } from 'fastify';
import { store } from '../db.js';
import { publicSubtask } from './shared.js';

export function registerOverviewRoutes(app: FastifyInstance, port: number): void {
  // 健康检查
  app.get('/api/health', async () => ({ ok: true, service: 'agent-hub', port }));

  app.get<{ Querystring: { repoId?: string } }>('/api/overview', {
    schema: {
      querystring: {
        type: 'object',
        properties: { repoId: { type: 'string' } },
      },
    },
  }, async (req) => ({
    // 总览只需任务和子任务的状态摘要，剔除正文、提示词、输出和差异等大字段，避免数 MB 响应阻塞事件循环。
    tasks: store.listTasksWithSubtasks(req.query.repoId).map((task) => {
      const { requirement: _requirement, proposalMarkdown: _proposal, summaryReport: _summary, subtasks, ...summary } = task;
      return {
        ...summary,
        subtasks: subtasks.map((subtask) => {
          const { prompt: _prompt, lastOutput: _output, diffText: _diff, ...item } = publicSubtask(subtask);
          return item;
        }),
      };
    }),
    workers: store.listWorkers(),
  }));
}
