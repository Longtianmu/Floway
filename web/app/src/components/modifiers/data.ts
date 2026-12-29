import type { GlobalError } from '../../api/client';
import type { TFunction } from '../../i18n/translation';
import { MODIFIER_STAGES, MODIFIER_TEMPLATES, type Modifier, type ModifierStage, type ModifierTemplateId } from '@floway-dev/gateway-contracts';
import { withoutUiTextEditorMarkers } from '@floway-dev/web-ui-text-editor';

export type Preset = ModifierTemplateId | 'custom';

export const fromTemplate = (stage: ModifierStage, preset: Preset, t: TFunction, decisionModels: readonly string[]): Modifier => {
  const template = MODIFIER_TEMPLATES.find(item => item.id === preset);
  const params: Record<string, string> = { ...template?.params };
  return withoutUiTextEditorMarkers(() => {
    if (preset === 'limit' || preset === 'keyword' || preset === 'decision') params.message = t(`modifiers.messages.${preset}`);
    if (preset === 'decision') {
      params.model = decisionModels[0] ?? '';
      params.question = t('modifiers.messages.question');
    }
    return {
      id: crypto.randomUUID(),
      name: t(`modifiers.templates.${preset}`),
      stage: template?.stage ?? stage,
      enabled: true,
      expression: template?.expression ?? (stage === 'request' ? '""' : 'text'),
      params,
    };
  });
};

export const replaceStage = (draft: readonly Modifier[], stage: ModifierStage, rows: readonly Modifier[]): Modifier[] =>
  MODIFIER_STAGES.flatMap(current => current === stage ? rows : draft.filter(item => item.stage === current));

export const upsert = (draft: readonly Modifier[], modifier: Modifier): Modifier[] => {
  if (draft.some(item => item.id === modifier.id && item.stage === modifier.stage)) {
    return draft.map(item => item.id === modifier.id ? modifier : item);
  }
  const others = draft.filter(item => item.id !== modifier.id);
  return replaceStage(others, modifier.stage, [...others.filter(item => item.stage === modifier.stage), modifier]);
};

export const describeError = (error: GlobalError, modifiers: readonly Modifier[], t: TFunction): string => {
  if (error.status === 409) return t('modifiers.errors.conflict');
  const raw = error.raw;
  if (raw && typeof raw === 'object' && 'modifierId' in raw && 'code' in raw
    && (raw.code === 'invalid_modifier' || raw.code === 'modifier_runtime_error')) {
    const modifier = modifiers.find(item => item.id === raw.modifierId);
    if (modifier) return t('modifiers.errors.script', {
      stage: t(`modifiers.stages.${modifier.stage}.title`),
      position: modifiers.filter(item => item.stage === modifier.stage).indexOf(modifier) + 1,
      message: error.message,
    });
  }
  return error.status === 0 ? t('modifiers.errors.connection') : t('modifiers.errors.failed', { status: String(error.status) });
};
