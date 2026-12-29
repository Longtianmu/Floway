import { Hono } from 'hono';

import { administratorPermissions } from '@floway-dev/gateway-access-control';
import { modifierConfigSchema, modifierPreviewInputSchema } from '@floway-dev/gateway-contracts';
import {
  type AuthVars,
  authMethodFromContext,
  gatewayRuntimeBindingsFromContext,
  userFromContext,
  zValidator,
} from '@floway-dev/gateway-runtime';
import {
  ModifierRuntimeError,
  ModifierValidationError,
  previewModifiers,
  validateModifiers,
} from '@floway-dev/gateway-runtime/modifiers';

const modifierError = (error: unknown) => {
  if (error instanceof ModifierValidationError || error instanceof ModifierRuntimeError) {
    return {
      code: error instanceof ModifierValidationError ? 'invalid_modifier' : 'modifier_runtime_error',
      modifierId: error.modifierId,
      error: error.message,
    };
  }
  throw error;
};

export const modifierRoutes = new Hono<{ Variables: AuthVars }>()
  .use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const permissions = administratorPermissions(userFromContext(c), authMethodFromContext(c) === 'api-key');
    if (!permissions['Modifier.Manage']) return c.json({ error: 'Direct administrator authentication required' }, 403);
    await next();
  })
  .get('/', async c => c.json(await gatewayRuntimeBindingsFromContext(c).repo.modifiers.get()))
  .put('/', zValidator('json', modifierConfigSchema), async c => {
    const config = c.req.valid('json');
    try {
      validateModifiers(config.modifiers);
    } catch (error) {
      return c.json(modifierError(error), 400);
    }
    const saved = await gatewayRuntimeBindingsFromContext(c).repo.modifiers.save(config);
    if (!saved) return c.json({ error: 'Modifiers changed since last load. Refresh and try again.' }, 409);
    return c.json(saved);
  })
  .post('/preview', zValidator('json', modifierPreviewInputSchema), async c => {
    try {
      return c.json(await previewModifiers(c.req.valid('json')));
    } catch (error) {
      return c.json(modifierError(error), 400);
    }
  });
