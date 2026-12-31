import { ArrowRouting24Regular, DismissRegular, EyeOffRegular, EyeRegular, GlobeSearch24Regular } from '@fluentui/react-icons';
import type { InferResponseType } from 'hono/client';
import { useCallback, useMemo, useState } from 'react';

import { api, callApi } from '../api/client';
import type { ControlPlaneModel, SearchConfig, UpstreamRecord } from '../api/types';
import deepseekIconUrl from '../assets/deepseek-color.svg';
import jinaIconUrl from '../assets/jina-color.svg';
import microsoftIconUrl from '../assets/microsoft-color.svg';
import tavilyIconUrl from '../assets/tavily-color.svg';
import { SEARCH_BACKEND_LABEL_KEYS } from '../components/search/backend';
import { eligibleSearchUpstreams, servesChatFor } from '../components/search/eligibility';
import { useTranslation } from '../i18n/translation';
import {
  ensureUpstreamKindsResolved,
  localizedUpstreamKindDescription,
  useUpstreamWebRegistrations,
} from '../upstreams';
import type { Route } from './+types/dashboard-providers-search';
import { requireDashboardAdmin } from './guards';
import { isWebSearchApiBackendName, WEB_SEARCH_API_BACKEND_NAMES, WEB_SEARCH_BACKEND_NAMES, type WebSearchApiBackendName } from '@floway-dev/gateway-contracts';
import { UpstreamKindIcon } from '@floway-dev/upstream-web';
import { useDangerTextClass, PageHeader, EmptyStateLine, Dropdown, LISTBOX_POSITIONING, PANEL_STACK_CLASS, SETTINGS_COLUMN_MAX_WIDTH_CLASS, SETTINGS_PAGE_CLASS, TWO_COLUMN_FORM_CLASS, OpenLinkLabel, OutcomeMessageBar, useOutcomeToasts, Panel, SecretInput, SectionHeader, SettingsExpander, SettingsSwitch, StatusBadge, TooltipIconButton } from '@floway-dev/web-ui';
import { Button, Field, Link, Option, Text } from '@floway-dev/web-winui';

type SearchConfigTestResult = InferResponseType<typeof api.api['search-config']['test']['$post'], 200>;

// `null` is a fetch that failed, distinct from a deployment that genuinely has
// no upstream: an empty catalog would prevent upstream selection.
interface LoaderData {
  config: SearchConfig;
  upstreams: UpstreamRecord[] | null;
  models: ControlPlaneModel[] | null;
  error: string | null;
}

export async function clientLoader({ request }: Route.ClientLoaderArgs): Promise<LoaderData> {
  await requireDashboardAdmin(request);
  const [configResult, upstreamsResult, modelsResult] = await Promise.all([
    callApi(() => api.api['search-config'].$get()),
    callApi(() => api.api.upstreams.$get()),
    callApi(() => api.api.models.$get({ query: { aliases: 'false', include_unlisted: 'true' } })),
  ]);
  if (configResult.error) throw new Error(configResult.error.message);
  if (upstreamsResult.data) {
    await ensureUpstreamKindsResolved(upstreamsResult.data.map(upstream => upstream.kind));
  }
  return {
    config: configResult.data,
    upstreams: upstreamsResult.data ?? null,
    models: modelsResult.data?.data ?? null,
    error: upstreamsResult.error?.message ?? modelsResult.error?.message ?? null,
  };
}

type SearchTarget = Pick<NonNullable<SearchConfig['openaiAlpha']>, 'upstreamId' | 'model'>;
const SEARCH_BACKENDS = ['disabled', ...WEB_SEARCH_BACKEND_NAMES] as const;
const PAGE_BACKENDS = ['disabled', ...WEB_SEARCH_API_BACKEND_NAMES] as const;

const API_OPTIONS = {
  'tavily': { field: 'tavily', iconUrl: tavilyIconUrl, url: 'https://app.tavily.com/' },
  'microsoft-web-iq': { field: 'microsoftWebIq', iconUrl: microsoftIconUrl, url: 'https://webiq.microsoft.ai/profiles' },
  'jina': { field: 'jina', iconUrl: jinaIconUrl, url: 'https://jina.ai/' },
  'deepseek': { field: 'deepseek', iconUrl: deepseekIconUrl, url: 'https://platform.deepseek.com/api_keys' },
} as const satisfies Record<WebSearchApiBackendName, { field: keyof SearchConfig; iconUrl: string; url: string }>;

const targetFor = (models: ControlPlaneModel[], upstreamId: string, preferredModel?: string): SearchTarget => {
  const candidates = models.filter(model => servesChatFor(model, upstreamId));
  const model = candidates.find(candidate => candidate.id === preferredModel) ?? candidates[0];
  if (!model) throw new Error(`Search upstream ${upstreamId} has no chat model`);
  return { upstreamId, model: model.id };
};

export default function DashboardProvidersSearch({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const [loadError, setLoadError] = useState(loaderData.error);
  const { models, upstreams } = loaderData;

  return (
    <section className={`dashboard-page ${SETTINGS_COLUMN_MAX_WIDTH_CLASS}`}>
      <PageHeader className={SETTINGS_COLUMN_MAX_WIDTH_CLASS} title={t('search.title')} />

      {loadError && (
        <OutcomeMessageBar onDismiss={() => setLoadError(null)}>{loadError}</OutcomeMessageBar>
      )}

      {upstreams === null || models === null
        ? <Panel><EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine></Panel>
        : <SearchSettings config={loaderData.config} models={models} upstreams={upstreams} />}
    </section>
  );
}

function SearchSettings({ config, models, upstreams }: {
  config: SearchConfig;
  models: ControlPlaneModel[];
  upstreams: UpstreamRecord[];
}) {
  const { t } = useTranslation();
  const registrations = useUpstreamWebRegistrations();
  const toasts = useOutcomeToasts();
  const dangerText = useDangerTextClass();
  const [draft, setDraft] = useState<SearchConfig>(config);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [secretVisible, setSecretVisible] = useState(false);

  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<SearchConfigTestResult | null>(
    null,
  );

  const hosted = draft.backend === 'openai-alpha' ? draft.openaiAlpha : undefined;
  const apiBackend = hosted?.pageBackend ?? draft.backend;
  const apiOption = isWebSearchApiBackendName(apiBackend) ? API_OPTIONS[apiBackend] : undefined;
  const canTest = isWebSearchApiBackendName(draft.backend);
  const eligibleUpstreams = useMemo(
    () => eligibleSearchUpstreams(upstreams, models, registrations),
    [models, registrations, upstreams],
  );
  const togglePassthrough = (enabled: boolean) => {
    const target = draft.passthroughOpenAiSearch;
    if (!enabled) {
      setDraft({ ...draft, passthroughOpenAiSearch: { ...target, enabled } });
      return;
    }
    const selected = eligibleUpstreams.find(upstream => upstream.id === target.upstreamId) ?? eligibleUpstreams[0];
    if (!selected) throw new Error('Search passthrough requires an eligible upstream');
    setDraft({ ...draft, passthroughOpenAiSearch: { ...targetFor(models, selected.id, target.model), enabled } });
  };

  const handleBackendChange = (backend: SearchConfig['backend']) => {
    const next = { ...draft, backend };
    if (backend === 'openai-alpha' && !next.openaiAlpha?.upstreamId) {
      const first = eligibleUpstreams[0];
      const target = first ? targetFor(models, first.id) : { upstreamId: '', model: '' };
      next.openaiAlpha = { ...target, pageBackend: next.openaiAlpha?.pageBackend ?? 'disabled' };
    }
    setDraft(next);
    setSecretVisible(false);
    setTestResult(null);
    setTestError(null);
  };

  const handleSave = useCallback(async () => {
    setSaving(true);
    setSaveError(null);
    const handle = toasts.start(t('search.toast.save.pending'));
    const result = await callApi(() =>
      api.api['search-config'].$put({ json: draft }));
    setSaving(false);
    if (result.error) {
      handle.settle();
      setSaveError(result.error.message);
      return;
    }
    handle.succeed(t('search.toast.save.success'));
  }, [draft, t, toasts]);

  const handleTest = useCallback(async () => {
    setTesting(true);
    setTestError(null);
    setTestResult(null);
    const result = await callApi(() => api.api['search-config'].test.$post({ json: draft }));
    setTesting(false);
    if (result.error) {
      // A failed probe is a structured test-result body at HTTP 400, and
      // rendering it keeps the upstream error code and the query visible. Every
      // other failure of this route carries a message and nothing to show.
      const raw = result.error.raw;
      if (raw && 'ok' in raw) setTestResult(raw);
      else setTestError(result.error.message);
      return;
    }
    setTestResult(result.data);
  }, [draft]);

  return (
    <>
      <div className={SETTINGS_PAGE_CLASS}>
        <SettingsExpander
          action={<BackendDropdown
            compact
            options={SEARCH_BACKENDS}
            onChange={handleBackendChange}
            value={draft.backend}
          />}
          defaultOpen={draft.backend !== 'disabled'}
          description={hosted ? t('search.hostedHint') : t('search.backendHint')}
          header={t('search.backendLabel')}
          icon={<GlobeSearch24Regular />}
          toggledOn={draft.backend !== 'disabled'}
        >
          <div className="grid gap-3">
            {hosted && <>
              <SearchTargetFields
                models={models}
                upstreams={eligibleUpstreams}
                target={hosted}
                onChange={target => setDraft({ ...draft, openaiAlpha: { ...hosted, ...target } })}
              />
              <Field label={t('search.pageBackend')}>
                <BackendDropdown
                  options={PAGE_BACKENDS}
                  value={hosted.pageBackend}
                  onChange={pageBackend => {
                    setDraft({ ...draft, openaiAlpha: { ...hosted, pageBackend } });
                    setSecretVisible(false);
                  }}
                />
              </Field>
            </>}
            {!hosted || apiOption ? <Field label={t('search.apiKeyLabel')}>
              <SecretInput
                contentAfter={<TooltipIconButton
                  icon={secretVisible ? <EyeOffRegular /> : <EyeRegular />}
                  label={secretVisible ? t('upstreamWeb.editor.actions.hideSecret') : t('upstreamWeb.editor.actions.showSecret')}
                  onClick={() => setSecretVisible(value => !value)}
                />}
                disabled={!apiOption}
                onChange={(_, { value }) => {
                  if (apiOption) setDraft({ ...draft, [apiOption.field]: { apiKey: value } });
                }}
                revealed={secretVisible}
                value={apiOption ? draft[apiOption.field].apiKey : ''}
              />
            </Field> : null}
            {apiOption && (
              <Link href={apiOption.url} target="_blank" rel="noopener noreferrer">
                <OpenLinkLabel>{t('search.getKeyLink')}</OpenLinkLabel>
              </Link>
            )}
          </div>
        </SettingsExpander>

        <SettingsExpander
          action={<SettingsSwitch
            checked={draft.passthroughOpenAiSearch.enabled}
            disabled={!draft.passthroughOpenAiSearch.enabled && eligibleUpstreams.length === 0}
            label={t('search.passthrough.title')}
            onChange={togglePassthrough}
          />}
          defaultOpen={draft.passthroughOpenAiSearch.enabled}
          description={t('search.passthrough.description')}
          header={t('search.passthrough.title')}
          icon={<ArrowRouting24Regular />}
          toggledOn={draft.passthroughOpenAiSearch.enabled}
        >
          <SearchTargetFields
            models={models}
            upstreams={eligibleUpstreams}
            target={draft.passthroughOpenAiSearch}
            disabled={!draft.passthroughOpenAiSearch.enabled}
            onChange={target => setDraft({ ...draft, passthroughOpenAiSearch: { ...target, enabled: true } })}
          />
        </SettingsExpander>
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Button
          appearance="primary"
          disabled={hosted !== undefined && (!hosted.upstreamId || !hosted.model)}
          disabledFocusable={saving}
          onClick={() => void handleSave()}
        >
          {t('ui.save')}
        </Button>
        <Button
          disabled={!canTest}
          disabledFocusable={testing}
          onClick={() => void handleTest()}
        >
          {t('search.test')}
        </Button>
      </div>

      {saveError && (
        <OutcomeMessageBar onDismiss={() => setSaveError(null)}>{saveError}</OutcomeMessageBar>
      )}
      {canTest && testError && (
        <OutcomeMessageBar onDismiss={() => setTestError(null)} title={t('search.testFailed')}>{testError}</OutcomeMessageBar>
      )}

      {canTest && testResult && (
        <Panel className={PANEL_STACK_CLASS}>
          <SectionHeader
            actions={<TooltipIconButton
              icon={<DismissRegular />}
              label={t('ui.dismiss')}
              onClick={() => setTestResult(null)}
            />}
            level={2}
            title={t('search.testResults')}
          />

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <StatusBadge tone={testResult.ok ? 'success' : 'danger'}>
              {testResult.ok ? t('search.testBadge.ok') : t('search.testBadge.error')}
            </StatusBadge>
            <Text size={200} className="text-fui-fg3">
              {t('search.testedBackend', {
                backend: SEARCH_BACKEND_LABEL_KEYS[testResult.backend] ? t(SEARCH_BACKEND_LABEL_KEYS[testResult.backend]) : testResult.backend,
              })}
            </Text>
            {testResult.query && <Text size={200} className="text-fui-fg3">
              {t('search.testedQuery', { query: testResult.query })}
            </Text>}
          </div>

          {testResult.ok && testResult.results ? (
            testResult.results.length === 0 ? (
              <Text size={200} className="text-fui-fg3">
                {t('search.testNoResults')}
              </Text>
            ) : (
              <ul className="m-0 p-0 list-none">
                {testResult.results.map(r => (
                  <li
                    key={r.url + r.title}
                    className="grid gap-1 border-0 border-t border-solid border-fui-divider py-3 first:border-t-0"
                  >
                    <div className="flex items-baseline gap-2 flex-wrap">
                      <Link
                        className="font-fui-semibold"
                        href={r.url}
                        rel="noopener noreferrer"
                        target="_blank"
                      >
                        {r.title}
                      </Link>
                      {r.pageAge && (
                        <Text size={100} className="text-fui-fg3">
                          {t('search.pageAge', {
                            age: r.pageAge,
                          })}
                        </Text>
                      )}
                    </div>
                    <Text size={100} className="text-fui-fg3 break-all">
                      {r.url}
                    </Text>
                    <Text size={200} className="text-fui-fg2">
                      {r.previewText}
                    </Text>
                  </li>
                ))}
              </ul>
            )
          ) : !testResult.ok ? (
            <div className="grid gap-1" role="alert">
              <Text className={dangerText} size={300} weight="semibold">
                {testResult.error.code}
              </Text>
              <Text className="text-fui-fg2" size={300}>
                {testResult.error.message}
              </Text>
            </div>
          ) : null}
        </Panel>
      )}
    </>
  );
}

const modelLabel = (model: ControlPlaneModel) => model.display_name ?? model.id;

function DescribedOptionLabel({ description, label }: { description?: string | undefined; label: string }) {
  return (
    <span className="grid gap-0.5 min-w-0">
      <span className="truncate">{label}</span>
      {description && (
        <Text block size={100} className="text-fui-fg3" truncate wrap={false}>
          {description}
        </Text>
      )}
    </span>
  );
}

function SearchTargetFields({ models, upstreams, target, disabled = false, onChange }: {
  models: ControlPlaneModel[];
  upstreams: UpstreamRecord[];
  target: SearchTarget;
  disabled?: boolean;
  onChange: (target: SearchTarget) => void;
}) {
  const { t } = useTranslation();
  const modelsForSelectedUpstream = useMemo(
    () => models.filter(model => servesChatFor(model, target.upstreamId)),
    [target.upstreamId, models],
  );
  const selectedUpstream = upstreams.find(upstream => upstream.id === target.upstreamId);
  const selectedModel = modelsForSelectedUpstream.find(model => model.id === target.model);
  // A stored target the catalog no longer offers is named in its own
  // picker rather than left blank, and stays unchoosable because reselecting it
  // cannot resolve a model. Saving keeps it until the operator picks a live one.
  const unavailableUpstreamId = target.upstreamId !== '' && !selectedUpstream
    ? target.upstreamId
    : null;
  const unavailableModelId = target.model !== '' && !selectedModel
    ? target.model
    : null;

  return (
    <div className="grid gap-3">
      <div className={`${TWO_COLUMN_FORM_CLASS} gap-3`}>
        <Field label={t('search.upstream')}>
          <Dropdown
            disabled={disabled || upstreams.length === 0}
            onOptionSelect={(_, data) => data.optionValue && onChange(targetFor(models, data.optionValue))}
            selectedOptions={[target.upstreamId]}
            value={selectedUpstream?.name ?? (unavailableUpstreamId === null ? '' : t('search.unavailable', { id: unavailableUpstreamId }))}
          >
            {unavailableUpstreamId !== null && <Option disabled text={unavailableUpstreamId} value={unavailableUpstreamId}>
              {t('search.unavailable', { id: unavailableUpstreamId })}
            </Option>}
            {upstreams.map(upstream => (
              <Option key={upstream.id} text={upstream.name} value={upstream.id}>
                <DescribedOptionLabel
                  description={localizedUpstreamKindDescription(upstream.kind, t) || undefined}
                  label={upstream.name}
                />
              </Option>
            ))}
          </Dropdown>
        </Field>
        <Field label={t('search.model')}>
          <Dropdown
            // A stale model must not prevent choosing a different upstream.
            disabled={disabled || modelsForSelectedUpstream.length === 0}
            onOptionSelect={(_, data) => {
              const model = data.optionValue;
              if (!model) return;
              onChange({ upstreamId: target.upstreamId, model });
            }}
            selectedOptions={[target.model]}
            value={selectedModel ? modelLabel(selectedModel) : (unavailableModelId === null ? '' : t('search.unavailable', { id: unavailableModelId }))}
          >
            {unavailableModelId !== null && <Option disabled text={unavailableModelId} value={unavailableModelId}>
              {t('search.unavailable', { id: unavailableModelId })}
            </Option>}
            {modelsForSelectedUpstream.map(model => (
              <Option key={model.id} text={modelLabel(model)} value={model.id}>
                <DescribedOptionLabel
                  description={modelLabel(model) === model.id ? undefined : model.id}
                  label={modelLabel(model)}
                />
              </Option>
            ))}
          </Dropdown>
        </Field>
      </div>
      {upstreams.length === 0 && <Text size={200} className="text-fui-fg3">{t('search.empty')}</Text>}
    </div>
  );
}

function BackendDropdown<T extends SearchConfig['backend']>({ options, value, compact, onChange }: {
  options: readonly T[];
  value: T;
  compact?: boolean;
  onChange: (value: T) => void;
}) {
  const { t } = useTranslation();
  const known = options.includes(value);
  const label = known ? t(SEARCH_BACKEND_LABEL_KEYS[value]) : t('search.unavailable', { id: value });
  return (
    <Dropdown
      {...(compact ? {
        'aria-label': t('search.backendLabel'),
        className: '!w-auto flex-none',
        listWidth: 'content' as const,
        positioning: { ...LISTBOX_POSITIONING, align: 'end' as const },
      } : {})}
      button={{ children: <BackendOptionLabel backend={value} label={label} /> }}
      onOptionSelect={(_, data) => {
        const selected = options.find(option => option === data.optionValue);
        if (selected) onChange(selected);
      }}
      selectedOptions={[value]}
      value={label}
    >
      {!known && <Option disabled text={value} value={value}>{label}</Option>}
      {options.map(option => (
        <Option key={option} value={option} text={t(SEARCH_BACKEND_LABEL_KEYS[option])}>
          <BackendOptionLabel backend={option} label={t(SEARCH_BACKEND_LABEL_KEYS[option])} />
        </Option>
      ))}
    </Dropdown>
  );
}

function BackendOptionLabel({ backend, label }: { backend: SearchConfig['backend']; label: string }) {
  return (
    <span className="flex items-center gap-2 min-w-0">
      {backend === 'openai-alpha' && <UpstreamKindIcon kind="chatgpt" className="h-4 w-4" />}
      {isWebSearchApiBackendName(backend) && <img alt="" className="block h-4 w-4 flex-none" src={API_OPTIONS[backend].iconUrl} />}
      <span className="truncate">{label}</span>
    </span>
  );
}
