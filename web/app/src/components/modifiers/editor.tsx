import { AddRegular, DeleteRegular } from '@fluentui/react-icons';
import { useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import {
  MODIFIER_LIMITS,
  MODIFIER_PARAM_NAME,
  MODIFIER_STAGES,
  MODIFIER_TEMPLATES,
  type Modifier,
} from '@floway-dev/gateway-contracts';
import {
  Checkbox,
  Combobox,
  DialogShell,
  Dropdown,
  Input,
  OutcomeMessageBar,
  SectionHeader,
  Switch,
  TWO_COLUMN_FORM_CLASS,
  Textarea,
  TooltipIconButton,
  useDiscardGuard,
} from '@floway-dev/web-ui';
import { Button, DialogActions, DialogTitle, Field, Option, Text } from '@floway-dev/web-winui';

interface Param {
  id: string;
  key: string;
  value: string;
}

const knownKeys = ['limit', 'message', 'keyword', 'question', 'model', 'pattern', 'replacement', 'label'] as const;
const isKnownKey = (key: string): key is (typeof knownKeys)[number] => knownKeys.some(name => name === key);

function ParamField({ decisionModels, error, onChange, param }: {
  decisionModels: readonly string[];
  error: string | undefined;
  onChange: (value: string) => void;
  param: Param;
}) {
  const { key, value } = param;
  const { t } = useTranslation();
  return <Field
    label={isKnownKey(key) ? t(`modifiers.params.${key}`) : t('modifiers.fields.value')}
    validationMessage={error}
    validationState={error ? 'error' : 'none'}
  >
    {key === 'model'
      ? <Combobox
          className="font-mono"
          freeform
          maxLength={MODIFIER_LIMITS.paramValue}
          onChange={event => onChange(event.target.value)}
          onOptionSelect={(_, data) => { if (data.optionValue !== undefined) onChange(data.optionValue); }}
          placeholder={t('modifiers.fields.modelHint')}
          value={value}
        >
          {decisionModels.map(model => <Option key={model} value={model}>{model}</Option>)}
        </Combobox>
      : key === 'question' || key === 'message' || key === 'pattern'
        ? <Textarea
            className={key === 'pattern' ? 'font-mono' : undefined}
            rows={2}
            maxLength={MODIFIER_LIMITS.paramValue}
            value={value}
            onChange={(_, data) => onChange(data.value)}
          />
        : <Input
            maxLength={MODIFIER_LIMITS.paramValue}
            value={value}
            onChange={(_, data) => onChange(data.value)}
          />}
  </Field>;
}

export function ModifierEditor({ adding, allowRestore, decisionModels, initial, onApply, onClose, open }: {
  adding: boolean;
  allowRestore: boolean;
  decisionModels: readonly string[];
  initial: Modifier;
  onApply: (modifier: Modifier, restore: boolean) => void;
  onClose: () => void;
  open: boolean;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(initial.name);
  const [stage, setStage] = useState(initial.stage);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [expression, setExpression] = useState(initial.expression);
  const [restore, setRestore] = useState(allowRestore);
  const [params, setParams] = useState<Param[]>(() => Object.entries(initial.params).map(([key, value]) => ({ key, value, id: key })));
  const [submitted, setSubmitted] = useState(false);
  const { discardConfirmation, requestClose } = useDiscardGuard({
    onClose,
    values: { name, stage, enabled, expression, restore, params },
  });
  const template = MODIFIER_TEMPLATES.find(item => item.stage === stage && item.expression === expression.trim());
  const canPair = allowRestore && template?.id === 'mask';
  const keys = Object.keys(template?.params ?? {});
  const missing = keys.filter(key => !params.some(item => item.key === key));
  const valueIssue = ({ key, value }: Param) => {
    if (!keys.includes(key) || key === 'replacement' || (key === 'pattern' ? value : value.trim())) return;
    return t(key === 'model' ? 'modifiers.errors.model' : 'modifiers.errors.paramValue');
  };
  const update = (entry: Param, patch: Partial<Pick<Param, 'key' | 'value'>>) =>
    setParams(params.map(param => param.id === entry.id ? { ...param, ...patch } : param));
  const keyIssue = (param: Param) => !MODIFIER_PARAM_NAME.test(param.key)
    ? t('modifiers.errors.paramKey')
    : params.some(other => other.key === param.key && other.id !== param.id)
      ? t('modifiers.errors.duplicate')
      : undefined;

  const submit = () => {
    setSubmitted(true);
    if (!name.trim() || !expression.trim() || params.some(keyIssue) || missing.length || params.some(valueIssue)) return;
    onApply({
      id: initial.id, name: name.trim(), stage, enabled, expression: expression.trim(),
      params: Object.fromEntries(params.map(({ key, value }) => [key, value])),
    }, canPair && restore);
  };

  return <>{discardConfirmation}<DialogShell
    actions={<DialogActions>
      <Button onClick={requestClose}>{t('ui.cancel')}</Button>
      <Button appearance="primary" type="submit">{t(adding ? 'modifiers.actions.insert' : 'modifiers.actions.apply')}</Button>
    </DialogActions>}
    onOpenChange={(_, data) => { if (!data.open) requestClose(); }}
    onSubmit={submit}
    open={open}
    title={<DialogTitle>{t(adding ? 'modifiers.editor.new' : 'modifiers.editor.edit')}</DialogTitle>}
    width="editor"
  >
    <div className={`${TWO_COLUMN_FORM_CLASS} gap-3`}>
      <Field
        label={t('modifiers.fields.name')}
        validationMessage={submitted && !name.trim() ? t('modifiers.errors.name') : undefined}
        validationState={submitted && !name.trim() ? 'error' : 'none'}
      >
        <Input autoFocus maxLength={MODIFIER_LIMITS.name} value={name} onChange={(_, data) => setName(data.value)} />
      </Field>
      <Field label={t('modifiers.fields.stage')}>
        <Dropdown
          selectedOptions={[stage]}
          value={t(`modifiers.stages.${stage}.title`)}
          onOptionSelect={(_, data) => {
            const next = MODIFIER_STAGES.find(name => name === data.optionValue);
            if (next !== undefined) setStage(next);
          }}
        >
          {MODIFIER_STAGES.map(value => <Option key={value} value={value}>{t(`modifiers.stages.${value}.title`)}</Option>)}
        </Dropdown>
      </Field>
    </div>
    <Field
      hint={t(`modifiers.stages.${stage}.hint`)}
      label={t('modifiers.fields.expression')}
      validationMessage={submitted && !expression.trim() ? t('modifiers.errors.expression') : undefined}
      validationState={submitted && !expression.trim() ? 'error' : 'none'}
    >
      <Textarea
        className="font-mono"
        maxLength={MODIFIER_LIMITS.expression}
        onChange={(_, data) => setExpression(data.value)}
        rows={4}
        spellCheck={false}
        value={expression}
      />
    </Field>
    <section className="grid gap-2 min-w-0">
      <SectionHeader
        actions={<Button
          disabled={params.length >= MODIFIER_LIMITS.paramCount}
          icon={<AddRegular />}
          onClick={() => setParams([...params, { key: '', value: '', id: crypto.randomUUID() }])}
        >{t('modifiers.actions.addParam')}</Button>}
        description={t('modifiers.fields.paramsHint')}
        level={4}
        title={t('modifiers.fields.params')}
      />
      {params.map(entry => {
        const error = submitted ? keyIssue(entry) : undefined;
        return <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] gap-2 items-start max-[540px]:grid-cols-[minmax(0,1fr)_auto]" key={entry.id}>
          <Field label={t('modifiers.fields.key')} validationState={error ? 'error' : 'none'} validationMessage={error}>
            <Input
              className="font-mono"
              value={entry.key}
              onChange={(_, data) => update(entry, { key: data.value })}
              spellCheck={false}
            />
          </Field>
          <div className="min-w-0 max-[540px]:col-span-2">
            <ParamField
              decisionModels={decisionModels}
              error={submitted ? valueIssue(entry) : undefined}
              onChange={value => update(entry, { value })}
              param={entry}
            />
          </div>
          <TooltipIconButton
            className="mt-6 max-[540px]:col-start-2 max-[540px]:row-start-1"
            danger
            icon={<DeleteRegular />}
            label={t('modifiers.actions.removeParam', { name: entry.key })}
            onClick={() => setParams(params.filter(param => param.id !== entry.id))}
          />
        </div>;
      })}
      {submitted && missing.length > 0 && <OutcomeMessageBar>{t('modifiers.errors.missing', { keys: missing.join(', ') })}</OutcomeMessageBar>}
    </section>
    {template?.id === 'decision' && <OutcomeMessageBar intent="info">{t('modifiers.editor.decision')}</OutcomeMessageBar>}
    {canPair && <Checkbox checked={restore} label={t('modifiers.editor.restore')} onChange={(_, data) => setRestore(data.checked === true)} />}
    <div className="grid gap-1 min-w-0">
      <Switch checked={enabled} label={t('modifiers.fields.enabled')} onChange={(_, data) => setEnabled(data.checked)} />
      <Text size={200} className="text-fui-fg2">{t('modifiers.editor.draft')}</Text>
    </div>
  </DialogShell></>;
}
