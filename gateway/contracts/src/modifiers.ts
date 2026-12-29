import { z } from 'zod';

export const MODIFIER_STAGES = ['input', 'request', 'output'] as const;
export type ModifierStage = (typeof MODIFIER_STAGES)[number];

export const MODIFIER_LIMITS = {
  count: 64,
  name: 80,
  expression: 8192,
  paramCount: 16,
  paramValue: 4096,
  preview: 16384,
  bytes: 256 * 1024,
} as const;

// The evaluated text budget is in UTF-16 code units. A policy may compare the
// actual Unicode code point count with size(text) instead.
export const MODIFIER_TEXT_LIMIT = 2_097_152;

// Input policies must inspect text before the raw body can enter temporary
// storage. These requests are parsed in memory within this byte limit.
export const MODIFIED_BODY_MAX_BYTES = 8 * 1024 * 1024;
export const MODIFIER_PARAM_NAME = /^(?!(?:__proto__|constructor|prototype)$)[a-zA-Z_][a-zA-Z_0-9]{0,63}$/;

export const modifierSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  name: z.string().trim().min(1).max(MODIFIER_LIMITS.name),
  stage: z.enum(MODIFIER_STAGES),
  enabled: z.boolean(),
  expression: z.string().trim().min(1).max(MODIFIER_LIMITS.expression),
  params: z.record(z.string().regex(MODIFIER_PARAM_NAME), z.string().max(MODIFIER_LIMITS.paramValue))
    .refine(params => Object.keys(params).length <= MODIFIER_LIMITS.paramCount, 'Too many modifier parameters'),
}).strict();

export type Modifier = z.infer<typeof modifierSchema>;

const modifiers = z.array(modifierSchema).max(MODIFIER_LIMITS.count)
  .refine(items => new Set(items.map(item => item.id)).size === items.length, 'Duplicate modifier ID')
  .refine(items => new TextEncoder().encode(JSON.stringify(items)).length <= MODIFIER_LIMITS.bytes, 'Modifier list is too large');

export const modifierConfigSchema = z.object({
  revision: z.number().int().nonnegative(),
  modifiers,
}).strict();
export type ModifierConfig = z.infer<typeof modifierConfigSchema>;

export const modifierPreviewInputSchema = z.object({
  modifiers,
  text: z.string().max(MODIFIER_LIMITS.preview),
  model: z.string().max(512),
  decision: z.boolean(),
}).strict();
export type ModifierPreviewInput = z.infer<typeof modifierPreviewInputSchema>;

export interface ModifierPreviewStep {
  id: string;
  stage: ModifierStage;
  before: string;
  after: string;
  action: 'pass' | 'modify' | 'reject';
  message: string;
}

export interface ModifierPreviewResult {
  action: 'pass' | 'reject';
  message: string;
  input: string;
  output: string;
  steps: ModifierPreviewStep[];
}

// Templates are editable starting points. No runtime behavior depends on a
// template ID, a display name or the presence of a particular sample.
const emailPattern = String.raw`(?i)\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b`;

export const MODIFIER_TEMPLATES = [
  {
    id: 'compact',
    stage: 'input',
    expression: 'compact(text, int(params.limit))',
    params: { limit: '4096' },
  },
  {
    id: 'redact',
    stage: 'input',
    expression: 'replace(text, params.pattern, params.replacement)',
    params: { pattern: emailPattern, replacement: '[EMAIL]' },
  },
  {
    id: 'mask',
    stage: 'input',
    expression: 'ctx.mask(text, params.pattern, params.label)',
    params: { pattern: emailPattern, label: 'EMAIL' },
  },
  {
    id: 'limit',
    stage: 'request',
    expression: 'size(text) > int(params.limit) ? params.message : ""',
    params: { limit: '8192', message: 'Request exceeds the configured character limit.' },
  },
  {
    id: 'keyword',
    stage: 'request',
    expression: 'text.contains(params.keyword) ? params.message : ""',
    params: { keyword: 'CONFIDENTIAL', message: 'Request contains a restricted keyword.' },
  },
  {
    id: 'decision',
    stage: 'request',
    expression: 'ctx.decision(params.model, text, params.question) ? params.message : ""',
    params: {
      model: '',
      question: 'Does this request ask for unauthorized access to private data?',
      message: 'Request denied by the review policy.',
    },
  },
  {
    id: 'restore',
    stage: 'output',
    expression: 'ctx.restore(text)',
    params: {},
  },
] as const satisfies readonly Pick<Modifier, 'id' | 'stage' | 'expression' | 'params'>[];

export type ModifierTemplateId = (typeof MODIFIER_TEMPLATES)[number]['id'];
