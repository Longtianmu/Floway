import { ChevronDownRegular, ChevronUpRegular, PlayRegular } from '@fluentui/react-icons';
import { useId, useLayoutEffect, useRef, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import { MODIFIER_LIMITS, type Modifier, type ModifierPreviewInput, type ModifierPreviewResult, type ModifierPreviewStep } from '@floway-dev/gateway-contracts';
import { Checkbox, Input, OutcomeMessageBar, PANEL_STACK_CLASS, Panel, SectionHeader, StatusBadge, Textarea } from '@floway-dev/web-ui';
import { withoutUiTextEditorMarkers } from '@floway-dev/web-ui-text-editor';
import { Button, Field, Text } from '@floway-dev/web-winui';

function TraceStep({ name, step }: { name: string; step: ModifierPreviewStep }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  return <li className="min-w-0">
    <div className="min-w-0 flex items-center gap-2">
      <Button
        appearance="subtle"
        aria-controls={id}
        aria-expanded={expanded}
        className="!min-w-0"
        icon={expanded ? <ChevronUpRegular /> : <ChevronDownRegular />}
        onClick={() => setExpanded(value => !value)}
      ><span className="min-w-0 truncate">{name}</span></Button>
      <StatusBadge className="ml-auto flex-none" tone={step.action === 'reject' ? 'danger' : step.action === 'modify' ? 'accent' : 'success'}>
        {t(`modifiers.status.${step.action}`)}
      </StatusBadge>
    </div>
    <div id={id} hidden={!expanded}>
      {expanded && <div className="grid gap-2 py-2 min-w-0">
        <Field label={t('modifiers.preview.before')}><Textarea readOnly rows={3} value={step.before} /></Field>
        {step.action === 'modify' && <Field label={t('modifiers.preview.after')}><Textarea readOnly rows={3} value={step.after} /></Field>}
        {step.message && <Text className="[overflow-wrap:anywhere]">{step.message}</Text>}
      </div>}
    </div>
  </li>;
}

export function PreviewPanel({ busy, error, modifiers, onClear, onRun, preview, running }: {
  busy: boolean;
  error: string | null;
  modifiers: Modifier[];
  onClear: () => void;
  onRun: (input: ModifierPreviewInput) => void;
  preview: ModifierPreviewResult | null;
  running: boolean;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState(() => withoutUiTextEditorMarkers(() => t('modifiers.preview.example')));
  const [model, setModel] = useState('');
  const [decision, setDecision] = useState(false);
  const summary = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!running && (preview || error)) summary.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [error, preview, running]);
  return <Panel role="complementary" aria-label={t('modifiers.preview.title')} className={`${PANEL_STACK_CLASS} min-w-0`}>
    <SectionHeader description={t('modifiers.preview.description')} level={3} title={t('modifiers.preview.title')} />
    <Field label={t('modifiers.preview.text')}>
      <Textarea
        rows={5}
        maxLength={MODIFIER_LIMITS.preview}
        value={text}
        disabled={busy}
        onChange={(_, data) => { setText(data.value); onClear(); }}
      />
    </Field>
    <Field label={t('modifiers.preview.model')}>
      <Input disabled={busy} maxLength={512} value={model} onChange={(_, data) => { setModel(data.value); onClear(); }} />
    </Field>
    <Checkbox
      checked={decision}
      disabled={busy}
      label={t('modifiers.preview.decision')}
      onChange={(_, data) => { setDecision(data.checked === true); onClear(); }}
    />
    <div ref={summary} className="grid min-w-0 gap-3 scroll-mb-4" aria-busy={running}>
      <Button
        className="justify-self-start"
        disabled={busy && !running}
        disabledFocusable={running}
        icon={<PlayRegular />}
        onClick={() => onRun({ modifiers, text, model, decision })}
      >{t(running ? 'modifiers.preview.running' : 'modifiers.preview.run')}</Button>
      {error && <OutcomeMessageBar>{error}</OutcomeMessageBar>}
      {preview && <OutcomeMessageBar className="[overflow-wrap:anywhere]" intent={preview.action === 'reject' ? 'warning' : 'success'} title={t(`modifiers.preview.${preview.action}`)}>
        {preview.message || t('modifiers.preview.count', { count: preview.steps.length })}
      </OutcomeMessageBar>}
    </div>
    {preview && <>
      {preview.action === 'pass' && <>
        <Field label={t('modifiers.preview.input')}><Textarea readOnly rows={3} value={preview.input} /></Field>
        <Field label={t('modifiers.preview.output')}><Textarea readOnly rows={3} value={preview.output} /></Field>
      </>}
      {preview.steps.length > 0 && <section className="grid gap-1 min-w-0">
        <SectionHeader level={4} title={t('modifiers.preview.trace')} />
        <ol className="grid gap-1 list-none m-0 p-0 min-w-0">
          {preview.steps.map(step => <TraceStep key={step.id} name={modifiers.find(item => item.id === step.id)?.name ?? step.id} step={step} />)}
        </ol>
      </section>}
    </>}
  </Panel>;
}
