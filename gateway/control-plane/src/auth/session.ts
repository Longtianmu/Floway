import { canViewPermissions } from '../access-control/permission-view.ts';
import { canViewUpstreams } from '../access-control/upstream-edit.ts';
import { userToSessionWire } from '../users/wire.ts';
import { administratorPermissions } from '@floway-dev/gateway-access-control';
import { getRepo, type User } from '@floway-dev/gateway-repo';

export const describeSessionUser = async (user: User, viaApiKey: boolean) => {
  const repo = getRepo();
  const [canViewPermissionsValue, canViewUpstreamsValue, preferences, externalIdentity] = await Promise.all([
    canViewPermissions(user),
    canViewUpstreams(user),
    repo.userPreferences.get(user.id),
    repo.externalIdentities.getByUserId(user.id),
  ]);
  return userToSessionWire(
    user,
    {
      canManageModifiers: administratorPermissions(user, viaApiKey)['Modifier.Manage'],
      canViewPermissions: canViewPermissionsValue,
      canViewUpstreams: canViewUpstreamsValue,
    },
    preferences,
    externalIdentity !== null,
  );
};

// The one response shape every sign-in path returns to the dashboard. Each path
// states when its session ends; null never does.
export const openSession = async (user: User, expiresAt: string | null) => {
  const [session, sessionUser] = await Promise.all([
    getRepo().sessions.create(user.id, expiresAt),
    describeSessionUser(user, false),
  ]);
  return { token: session.id, user: sessionUser };
};
