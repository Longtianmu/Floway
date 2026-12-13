import { hc } from 'hono/client';

import { authFetch } from './auth-fetch';
import type { ControlPlaneAppType as AppType } from '@floway-dev/gateway/app-type';
import {
  abortOptions,
  callApi,
  callApiNoContent,
  FlowayMaintenanceError,
  type ApiCallResult,
  type ApiResult,
  type GlobalError,
} from '@floway-dev/web-lib';

export {
  abortOptions,
  authFetch,
  callApi,
  callApiNoContent,
  FlowayMaintenanceError,
  type ApiCallResult,
  type ApiResult,
  type GlobalError,
};

export const api = hc<AppType>('/', { fetch: authFetch });
