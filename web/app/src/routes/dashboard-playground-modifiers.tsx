import { useRevalidator } from 'react-router';

import { api, callApi } from '../api/client';
import { ModifierWorkspace } from '../components/modifiers/workspace';
import { useTranslation } from '../i18n/translation';
import type { Route } from './+types/dashboard-playground-modifiers';
import { dashboardSubpageHandle } from './dashboard-route-handle';
import { requireDashboardModifiers } from './guards';
import { OutcomeMessageBar, PageHeader } from '@floway-dev/web-ui';
import { Button } from '@floway-dev/web-winui';

export const handle = dashboardSubpageHandle('/dashboard/playground');

export async function clientLoader() {
  await requireDashboardModifiers();
  const [config, models] = await Promise.all([
    callApi(() => api.api.modifiers.$get()),
    callApi(() => api.api.models.$get({ query: { include_unlisted: 'true' } })),
  ]);
  return {
    config: config.data ?? null,
    catalogError: !!models.error,
    decisionModels: models.data?.data.filter(model => model.kind === 'decision').map(model => model.id) ?? [],
  };
}

export default function DashboardPlaygroundModifiers({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const revalidator = useRevalidator();
  if (loaderData.config === null) return <>
    <PageHeader title={t('modifiers.title')} />
    <OutcomeMessageBar action={<Button
      disabledFocusable={revalidator.state === 'loading'}
      onClick={() => void revalidator.revalidate()}
    >{t('modifiers.actions.reload')}</Button>}>{t('modifiers.errors.load')}</OutcomeMessageBar>
  </>;

  return <ModifierWorkspace
    catalogError={loaderData.catalogError}
    decisionModels={loaderData.decisionModels}
    initial={loaderData.config}
  />;
}
