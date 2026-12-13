import { deploymentSchemaQuery } from '@floway-dev/gateway-repo/deployment-schema';
import type { SqlDatabase } from '@floway-dev/platform';

export const deploymentReadiness = async (db: SqlDatabase): Promise<Response> => {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    const result = await db.prepare(deploymentSchemaQuery).all();
    if (!result.success) throw new Error('Floway D1 readiness query was unsuccessful');
    return Response.json({ ready: true }, { headers });
  } catch (error) {
    console.error('Floway D1 readiness check failed', error);
    return Response.json({ ready: false }, { status: 503, headers });
  }
};
