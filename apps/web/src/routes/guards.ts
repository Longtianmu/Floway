import { redirect } from 'react-router';

import type { AuthUser } from '../api/auth';
import { FlowayMaintenanceError } from '../api/client';
import { getSessionToken } from '../auth/session';
import { useAuthStore } from '../stores/auth-store';

// The one dashboard page every signed-in account can open.
const OPERATOR_LANDING = '/dashboard/services/api-keys';

// React Router runs matched loaders in parallel, so a child page's own gate is
// not redundant with the layout route's.
export const requireDashboardSession = (): void => {
  if (!getSessionToken()) throw redirect('/');
};

export const loadDashboardSession = async (request: Promise<AuthUser | null>): Promise<AuthUser | null> => {
  const user = await request;
  if (user === null) {
    const error = useAuthStore.getState().error;
    if (error instanceof FlowayMaintenanceError) throw error;
  }
  return user;
};

// For a loader that reads the account itself -- which view it may ask for, what
// it may group by. The layout route resolves the same session in parallel and
// puts it in the outlet context, so a component takes the user from there
// rather than from its own loader.
export const requireDashboardUser = async (): Promise<AuthUser> => {
  requireDashboardSession();
  const user = await loadDashboardSession(useAuthStore.getState().initialize());
  if (!user) throw redirect('/');
  return user;
};

export const requireDashboardAdmin = async (): Promise<void> => {
  requireDashboardSession();
  const user = await loadDashboardSession(useAuthStore.getState().initialize());
  if (!user?.isAdmin) throw redirect(OPERATOR_LANDING);
};

export const requireDashboardPermissions = async (): Promise<AuthUser> => {
  const user = await requireDashboardUser();
  if (!user.canViewPermissions) throw redirect(OPERATOR_LANDING);
  return user;
};
