import { deploymentReadiness } from './src/deployment-readiness.ts';
import type { SqlDatabase } from '@floway-dev/platform';

export { ExecutionDO } from './src/execution-do.ts';

export default {
  async fetch(request: Request, env: { DB: SqlDatabase }): Promise<Response> {
    if (request.method === 'GET' && new URL(request.url).pathname === '/api/deployment-readiness') {
      const response = await deploymentReadiness(env.DB);
      response.headers.set('x-floway-maintenance', '1');
      return response;
    }
    return new Response(request.method === 'HEAD' ? null : 'Floway is temporarily unavailable during a database migration.', {
      status: 503,
      headers: {
        'cache-control': 'no-store',
        'retry-after': '30',
        'x-floway-maintenance': '1',
      },
    });
  },
  scheduled(): void {},
};
