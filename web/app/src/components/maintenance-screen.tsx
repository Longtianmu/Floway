import { useEffect } from 'react';

import { useTranslation } from '../i18n/translation';
import { ErrorShell } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Button } = fluentComponents;

export function MaintenanceScreen({ retryAfterMs }: { retryAfterMs: number | null }) {
  const { t } = useTranslation();

  useEffect(() => {
    const controller = new AbortController();
    const delay = Math.min(2_147_483_647, Math.max(1000, retryAfterMs ?? 30_000));
    const check = async () => {
      try {
        const response = await fetch('/api/health', { cache: 'no-store', signal: controller.signal });
        if (response.ok) {
          const health = await response.json();
          if (health?.service === 'floway' && health.status === 'ok' && !controller.signal.aborted) {
            window.location.reload();
            return;
          }
        }
      } catch {
        // A network interruption or an intermediary's HTML page can outlast the deployment.
      }
      if (!controller.signal.aborted) timer = window.setTimeout(() => void check(), delay);
    };
    let timer = window.setTimeout(() => void check(), delay);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [retryAfterMs]);

  return <ErrorShell
    title={t('common.errors.maintenanceTitle')}
    message={t('common.errors.maintenanceDescription')}
    action={<Button appearance="primary" onClick={() => window.location.reload()}>{t('common.errors.refresh')}</Button>}
  />;
}
