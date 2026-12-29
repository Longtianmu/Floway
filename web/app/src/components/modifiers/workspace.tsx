import { ArrowCounterclockwiseRegular, SaveRegular } from '@fluentui/react-icons';
import { useCallback, useEffect, useState } from 'react';
import { useBlocker, type BlockerFunction } from 'react-router';

import { api, callApi, type GlobalError } from '../../api/client';
import { useTranslation } from '../../i18n/translation';
import { describeError, fromTemplate, upsert, type Preset } from './data';
import { ModifierEditor } from './editor';
import { ModifierFlow } from './flow';
import { PreviewPanel } from './preview';
import {
  MODIFIER_LIMITS,
  MODIFIER_TEMPLATES,
  type Modifier,
  type ModifierConfig,
  type ModifierPreviewInput,
  type ModifierPreviewResult,
  type ModifierStage,
} from '@floway-dev/gateway-contracts';
import { canonicalJson } from '@floway-dev/web-lib';
import {
  ConfirmDialog,
  OutcomeMessageBar,
  PageHeader,
  PANE_GAP_CLASS,
  SETTINGS_COLUMN_MAX_WIDTH_CLASS,
  SectionHeader,
  useDialogInvocation,
  useOutcomeToasts,
} from '@floway-dev/web-ui';
import { Button, Text } from '@floway-dev/web-winui';

function LeaveGuard({ dirty }: { dirty: boolean }) {
  const { t } = useTranslation();
  const blocker = useBlocker(useCallback<BlockerFunction>(
    ({ currentLocation, nextLocation }) => dirty && currentLocation.pathname !== nextLocation.pathname,
    [dirty],
  ));
  const leave = useDialogInvocation<void>();
  const blocked = blocker.state === 'blocked';
  const [wasBlocked, setWasBlocked] = useState(blocked);
  if (blocked !== wasBlocked) {
    setWasBlocked(blocked);
    if (blocked) leave.open(); else leave.close();
  }
  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  return leave.invocation && <ConfirmDialog
    actionLabel={t('ui.discard.discard')}
    cancelLabel={t('ui.discard.keep')}
    key={leave.invocation.key}
    message={t('modifiers.discard')}
    onConfirm={leave.close}
    onExited={() => { if (blocker.state === 'blocked') blocker.proceed(); }}
    onOpenChange={open => { if (!open && blocker.state === 'blocked') blocker.reset(); }}
    open={leave.isOpen}
    title={t('ui.discard.title')}
  />;
}

export function ModifierWorkspace({ catalogError, decisionModels, initial }: {
  catalogError: boolean;
  decisionModels: readonly string[];
  initial: ModifierConfig;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(initial.modifiers);
  const [active, setActive] = useState<'preview' | 'save' | 'reload' | null>(null);
  const [error, setError] = useState<GlobalError | null>(null);
  const [preview, setPreview] = useState<ModifierPreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [discard, setDiscard] = useState(false);
  const editor = useDialogInvocation<{ modifier: Modifier; adding: boolean }>();
  const busy = active !== null;
  const dirty = canonicalJson(saved.modifiers) !== canonicalJson(draft);
  const conflict = error?.status === 409;

  const clearPreview = () => {
    setPreview(null);
    setPreviewError(null);
  };
  const change = (next: Modifier[]) => {
    clearPreview();
    if (!conflict) setError(null);
    setDraft(next);
  };
  const insert = (stage: ModifierStage, preset: Preset) => {
    editor.open({ adding: true, modifier: fromTemplate(stage, preset, t, decisionModels) });
  };
  const apply = (modifier: Modifier, restore: boolean) => {
    const next = upsert(draft, modifier);
    change(restore ? upsert(next, fromTemplate('output', 'restore', t, decisionModels)) : next);
    editor.close();
  };
  const save = async () => {
    if (busy || !dirty || conflict) return;
    setActive('save');
    const result = await callApi(() => api.api.modifiers.$put({ json: { revision: saved.revision, modifiers: draft } }));
    setActive(null);
    if (result.error) {
      setError(result.error);
      return;
    }
    setSaved(result.data);
    setDraft(result.data.modifiers);
    setError(null);
    toasts.succeed(t('modifiers.saved'));
  };
  const reset = async () => {
    setDiscard(false);
    if (busy) return;
    if (conflict) {
      setActive('reload');
      const result = await callApi(() => api.api.modifiers.$get());
      setActive(null);
      if (result.error) {
        setError(result.error);
        return;
      }
      setSaved(result.data);
      setDraft(result.data.modifiers);
    } else setDraft(saved.modifiers);
    setError(null);
    clearPreview();
  };
  const run = async (input: ModifierPreviewInput) => {
    if (busy) return;
    clearPreview();
    setActive('preview');
    const result = await callApi(() => api.api.modifiers.preview.$post({ json: input }));
    setActive(null);
    if (result.error) setPreviewError(describeError(result.error, draft, t));
    else setPreview(result.data);
  };
  const restoreTemplate = MODIFIER_TEMPLATES.find(template => template.id === 'restore')!;
  const hasRestore = draft.some(row => row.enabled && row.stage === 'output' && row.expression === restoreTemplate.expression);
  return <section className={`dashboard-page ${SETTINGS_COLUMN_MAX_WIDTH_CLASS}`}>
    <PageHeader
      className={SETTINGS_COLUMN_MAX_WIDTH_CLASS}
      segments={[{ label: t('playground.title'), to: '/dashboard/playground' }, { label: t('modifiers.title') }]}
      actions={<div className="flex flex-wrap gap-2 items-center">
        {dirty && <Text className="text-fui-fg2" size={200}>{t('modifiers.unsaved')}</Text>}
        <Button
          disabled={(!dirty && !conflict) || busy}
          icon={<ArrowCounterclockwiseRegular />}
          onClick={() => setDiscard(true)}
        >{t(conflict ? 'modifiers.actions.reload' : 'modifiers.actions.reset')}</Button>
        <Button
          appearance="primary"
          disabled={!dirty || conflict || (busy && active !== 'save')}
          disabledFocusable={active === 'save'}
          icon={<SaveRegular />}
          onClick={() => void save()}
        >{t('modifiers.actions.save')}</Button>
      </div>}
    />

    {error && <OutcomeMessageBar>{describeError(error, draft, t)}</OutcomeMessageBar>}
    {catalogError && <OutcomeMessageBar intent="warning">{t('modifiers.errors.catalog')}</OutcomeMessageBar>}
    {draft.length >= MODIFIER_LIMITS.count && <OutcomeMessageBar intent="warning">
      {t('modifiers.errors.limit', { count: MODIFIER_LIMITS.count })}
    </OutcomeMessageBar>}

    <div className={`flex flex-wrap items-start ${PANE_GAP_CLASS}`}>
      <div className="grid flex-[2_1_448px] min-w-0 gap-4">
        <SectionHeader level={3} title={t('modifiers.flow')} description={t('modifiers.description')} />
        <ModifierFlow
          busy={busy}
          modifiers={draft}
          onChange={change}
          onEdit={modifier => editor.open({ adding: false, modifier })}
          onInsert={insert}
          preview={preview}
        />
      </div>
      <div className="min-w-0 flex-[1_1_320px]">
        <PreviewPanel
          busy={busy}
          error={previewError}
          modifiers={draft}
          onClear={clearPreview}
          onRun={input => void run(input)}
          preview={preview}
          running={active === 'preview'}
        />
      </div>
    </div>

    {editor.invocation && <ModifierEditor
      adding={editor.invocation.value.adding}
      allowRestore={editor.invocation.value.adding && !hasRestore && draft.length + 2 <= MODIFIER_LIMITS.count}
      decisionModels={decisionModels}
      initial={editor.invocation.value.modifier}
      key={editor.invocation.key}
      onApply={apply}
      onClose={editor.close}
      open={editor.isOpen}
    />}
    <ConfirmDialog
      actionLabel={t(conflict ? 'modifiers.actions.reload' : 'ui.discard.discard')}
      cancelLabel={t('ui.discard.keep')}
      message={t(conflict ? 'modifiers.reload' : 'modifiers.discard')}
      onConfirm={() => void reset()}
      onOpenChange={setDiscard}
      open={discard}
      title={t('ui.discard.title')}
    />
    <LeaveGuard dirty={dirty} />
  </section>;
}
