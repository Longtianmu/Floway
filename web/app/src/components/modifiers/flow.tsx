import {
  AddRegular,
  ArrowDownload20Regular,
  ArrowReply20Regular,
  ArrowRouting20Regular,
  Bot20Regular,
  ChevronDown12Regular,
  CodeRegular,
  DeleteRegular,
  EditRegular,
  ShieldCheckmark20Regular,
} from '@fluentui/react-icons';
import { Fragment, useId } from 'react';
import type { ReactNode } from 'react';

import { useTranslation } from '../../i18n/translation';
import { replaceStage, type Preset } from './data';
import {
  MODIFIED_BODY_MAX_BYTES,
  MODIFIER_LIMITS,
  MODIFIER_STAGES,
  MODIFIER_TEMPLATES,
  type Modifier,
  type ModifierPreviewResult,
  type ModifierStage,
} from '@floway-dev/gateway-contracts';
import {
  ConfirmFlyout,
  moveItem,
  Panel,
  ReorderHandle,
  RowTitleButton,
  SectionHeader,
  StatusBadge,
  Switch,
  TooltipIconButton,
  useReorderList,
} from '@floway-dev/web-ui';
import { Button, Menu, MenuItem, MenuList, MenuPopover, MenuTrigger, Text } from '@floway-dev/web-winui';

const stageIcons = {
  input: ArrowDownload20Regular,
  request: ShieldCheckmark20Regular,
  output: ArrowReply20Regular,
};

interface FlowProps {
  busy: boolean;
  modifiers: readonly Modifier[];
  preview: ModifierPreviewResult | null;
  onChange: (next: Modifier[]) => void;
  onEdit: (modifier: Modifier) => void;
  onInsert: (stage: ModifierStage, preset: Preset) => void;
}

function FlowNode({ children, icon, last }: { children: ReactNode; icon: ReactNode; last?: boolean }) {
  return <li className="grid grid-cols-[32px_minmax(0,1fr)] gap-3 min-w-0">
    <div aria-hidden className="flex flex-col items-center">
      <div className="flex items-center justify-center size-8 rounded-full bg-[var(--colorBrandBackground2)] text-[var(--colorBrandForeground1)]">{icon}</div>
      {!last && <>
        <div className="w-px flex-1 min-h-2 mt-1 bg-[var(--colorNeutralStroke1)]" />
        <ChevronDown12Regular className="text-fui-fg2 -mt-2 mb-1" />
      </>}
    </div>
    <div className={last ? 'min-w-0' : 'min-w-0 pb-4'}>{children}</div>
  </li>;
}

function InsertMenu({ stage, disabled, onInsert }: {
  stage: ModifierStage;
  disabled: boolean;
  onInsert: FlowProps['onInsert'];
}) {
  const { t } = useTranslation();
  return <Menu>
    <MenuTrigger disableButtonEnhancement>
      <Button
        aria-label={t('modifiers.actions.addTo', { stage: t(`modifiers.stages.${stage}.title`) })}
        disabled={disabled}
        icon={<AddRegular />}
      >{t('modifiers.actions.add')}</Button>
    </MenuTrigger>
    <MenuPopover>
      <MenuList>
        {MODIFIER_TEMPLATES.filter(item => item.stage === stage).map(item =>
          <MenuItem key={item.id} onClick={() => onInsert(stage, item.id)}>{t(`modifiers.templates.${item.id}`)}</MenuItem>)}
        <MenuItem icon={<CodeRegular />} onClick={() => onInsert(stage, 'custom')}>{t('modifiers.templates.custom')}</MenuItem>
      </MenuList>
    </MenuPopover>
  </Menu>;
}

function Stage({ stage, busy, modifiers, onChange, onEdit, onInsert, preview }: FlowProps & { stage: ModifierStage }) {
  const { t } = useTranslation();
  const heading = useId();
  const Icon = stageIcons[stage];
  const rows = modifiers.filter(item => item.stage === stage);
  const protectInput = stage === 'input' && rows.some(item => item.enabled);
  const reorder = useReorderList({
    busy,
    length: rows.length,
    onReorder: (from, to) => onChange(replaceStage(modifiers, stage, moveItem(rows, from, to))),
  });

  return <FlowNode icon={<Icon />} last={stage === 'output'}>
    <Panel aria-labelledby={heading} className="min-w-0" role="region">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-[1_1_160px]">
          <SectionHeader
            description={protectInput
              ? t('modifiers.stages.input.protected', { limit: MODIFIED_BODY_MAX_BYTES / 1024 ** 2 })
              : t(`modifiers.stages.${stage}.description`)}
            level={4}
            title={t(`modifiers.stages.${stage}.title`)}
            titleId={heading}
          />
        </div>
        <InsertMenu disabled={busy || modifiers.length >= MODIFIER_LIMITS.count} onInsert={onInsert} stage={stage} />
      </div>
      {rows.length > 0 && <ol {...reorder.listProps('m-0 p-0 grid gap-1 min-w-0 list-none')}>
        {rows.map((row, index) => {
          const step = preview?.steps.find(item => item.id === row.id);
          return <li
            key={row.id}
            {...reorder.itemProps(index, 'border-0 border-t border-solid border-fui-divider pt-2 min-w-0 flex flex-wrap gap-2 items-center')}
          >
            <div className="min-w-0 flex-[1_1_160px] flex gap-1 items-center">
              {rows.length > 1 && <ReorderHandle {...reorder.handleProps(index)} label={t('modifiers.actions.reorder', { name: row.name })} />}
              <div className="min-w-0 grid gap-1">
                <RowTitleButton disabled={busy} onClick={() => onEdit(row)}>{row.name}</RowTitleButton>
                <Text className="font-mono text-fui-fg2 min-w-0" size={200} truncate wrap={false}>{row.expression}</Text>
              </div>
            </div>
            <div className="flex items-center gap-1 ml-auto">
              {step && <StatusBadge tone={step.action === 'reject' ? 'danger' : step.action === 'modify' ? 'accent' : 'success'}>
                {t(`modifiers.status.${step.action}`)}
              </StatusBadge>}
              <Switch
                aria-label={t('modifiers.actions.toggle', { name: row.name })}
                checked={row.enabled}
                disabled={busy}
                onChange={(_, data) => onChange(modifiers.map(item => item.id === row.id ? { ...item, enabled: data.checked } : item))}
              />
              <TooltipIconButton disabled={busy} icon={<EditRegular />} label={t('modifiers.actions.edit', { name: row.name })} onClick={() => onEdit(row)} />
              <ConfirmFlyout
                actionLabel={t('modifiers.actions.remove')}
                disabled={busy}
                icon={<DeleteRegular />}
                message={t('modifiers.remove.message', { name: row.name })}
                onConfirm={async () => { onChange(modifiers.filter(item => item.id !== row.id)); return null; }}
                title={t('modifiers.remove.title')}
                triggerLabel={t('modifiers.actions.removeNamed', { name: row.name })}
              />
            </div>
          </li>;
        })}
      </ol>}
    </Panel>
  </FlowNode>;
}

export function ModifierFlow(props: FlowProps) {
  const { t } = useTranslation();
  return <ol className="list-none m-0 p-0 min-w-0" aria-label={t('modifiers.flow')}>
    {MODIFIER_STAGES.map(stage => <Fragment key={stage}>
      {stage === 'output' && <FlowNode icon={<Bot20Regular />}>
        <div className="flex gap-2 items-center min-h-8 text-fui-fg2">
          <ArrowRouting20Regular aria-hidden />
          <Text>{t('modifiers.upstream')}</Text>
        </div>
      </FlowNode>}
      <Stage {...props} stage={stage} />
    </Fragment>)}
  </ol>;
}
