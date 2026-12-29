import { ModifierLimitError, ModifierRuntimeError, ModifierValidationError } from './errors.ts';
import { compileModifier, ModifierContext, type ModifierDecision } from './expression.ts';
import { checkText, TextLimitError, TextVault } from './text.ts';
import {
  MODIFIER_LIMITS,
  MODIFIER_TEXT_LIMIT,
  type Modifier,
  type ModifierPreviewInput,
  type ModifierPreviewResult,
  type ModifierPreviewStep,
} from '@floway-dev/gateway-contracts';

// The plugin host exposes the entire root runtime namespace. Keep CEL
// execution and its request-specific helpers on this separate entry point.
export { modifiersEnabledFromContext } from '../middleware/auth.ts';
export { ModifierLimitError, ModifierRuntimeError, ModifierValidationError } from './errors.ts';
export { type ModifierDecision, validateModifiers } from './expression.ts';

export interface ModifierMetadata {
  readonly model: string;
  readonly protocol: string;
  readonly stream: boolean;
}

export interface ModifierOutput {
  push(delta: string, final: boolean): string;
}

// Only consumed text is reported. A partial placeholder being held back
// belongs to the chunk that completes it. Observers must not retain strings.
type OutputObserver = (pass: number, source: string, replacement?: string) => void;

export type ModifierVerdict = { action: 'pass' } | { action: 'reject'; message: string };

export interface ModifierSession {
  readonly hasInput: boolean;
  readonly hasRequest: boolean;
  readonly hasOutput: boolean;
  input(text: string, role: string): string;
  request(text: string, decision?: ModifierDecision): Promise<ModifierVerdict>;
  output(text: string, observe?: OutputObserver): string;
  createOutput(observe?: OutputObserver): ModifierOutput;
}

type Rule = Pick<Modifier, 'id' | 'stage' | 'params'> & {
  evaluate: ReturnType<typeof compileModifier>;
};

const executionError = (id: string, cause: unknown): ModifierRuntimeError =>
  cause instanceof TextLimitError
    ? new ModifierLimitError(id, { cause })
    : new ModifierRuntimeError(id, { cause });

const checkedResult = (result: unknown): string => {
  if (typeof result !== 'string') throw new Error('Invalid modifier result');
  return checkText(result);
};

class Session implements ModifierSession {
  private readonly inputs: Rule[] = [];
  private readonly requests: Rule[] = [];
  private readonly outputs: Rule[] = [];
  private readonly vault = new TextVault();
  // One separator between adjacent fields in the aggregate review text.
  private remainingInput = MODIFIER_TEXT_LIMIT + 1;
  private remainingText = 32 * MODIFIER_TEXT_LIMIT;
  private remainingCalls = 262_144;

  constructor(
    modifiers: readonly Modifier[],
    private readonly meta: ModifierMetadata,
    private readonly steps?: ModifierPreviewStep[],
  ) {
    for (const modifier of modifiers) {
      if (!modifier.enabled) continue;
      const { id, stage, params } = modifier;
      const rule = { id, stage, params: { ...params }, evaluate: compileModifier(modifier) };
      switch (stage) {
      case 'input': this.inputs.push(rule); break;
      case 'request': this.requests.push(rule); break;
      case 'output': this.outputs.push(rule); break;
      }
    }
  }

  get hasInput(): boolean {
    return this.inputs.length > 0;
  }

  get hasRequest(): boolean {
    return this.requests.length > 0;
  }

  get hasOutput(): boolean {
    return this.outputs.length > 0;
  }

  private run(rule: Rule, text: string, role: string, ctx: ModifierContext): unknown {
    this.remainingText -= text.length;
    if (--this.remainingCalls < 0 || this.remainingText < 0) throw new TextLimitError();
    // A compiled CEL quantifier reuses an iteration scope that retains the
    // most recent activation. Clear the bindings after evaluation so cached
    // programs cannot keep the text, vault or review callback alive.
    const bindings = new Map<string, unknown>([
      ['model', this.meta.model], ['protocol', this.meta.protocol], ['stream', this.meta.stream],
      ['text', checkText(text)], ['role', role], ['params', rule.params], ['ctx', ctx],
    ]);
    let result: unknown;
    try {
      result = rule.evaluate(bindings);
      return result instanceof Promise ? result.finally(() => bindings.clear()) : result;
    } finally {
      if (!(result instanceof Promise)) bindings.clear();
    }
  }

  private trace(rule: Rule, before: string, after: string, message = ''): void {
    if (!this.steps) return;
    if (after.length > MODIFIER_LIMITS.preview) throw new TextLimitError();
    this.steps.push({
      id: rule.id,
      stage: rule.stage,
      before,
      after,
      action: message ? 'reject' : before === after ? 'pass' : 'modify',
      message,
    });
  }

  private transform(rule: Rule, text: string, role: string, ctx: ModifierContext): string {
    try {
      const next = checkedResult(this.run(rule, text, role, ctx));
      this.trace(rule, text, next);
      return next;
    } catch (error) {
      throw executionError(rule.id, error);
    }
  }

  input(text: string, role: string): string {
    if (!this.hasInput) return text;
    const ctx = new ModifierContext(this.vault);
    for (const rule of this.inputs) text = this.transform(rule, text, role, ctx);
    this.remainingInput -= text.length + 1;
    if (this.remainingInput < 0) throw new ModifierLimitError(this.inputs.at(-1)!.id);
    return text;
  }

  async request(text: string, decision?: ModifierDecision): Promise<ModifierVerdict> {
    for (const rule of this.requests) {
      const ctx = new ModifierContext(this.vault, decision);
      try {
        const message = checkedResult(await this.run(rule, text, 'user', ctx));
        ctx.checkReview();
        if (message.length > MODIFIER_LIMITS.paramValue) throw new TextLimitError();
        this.trace(rule, text, text, message);
        if (message) return { action: 'reject', message };
      } catch (error) {
        throw executionError(rule.id, error);
      }
    }
    return { action: 'pass' };
  }

  output(text: string, observe?: OutputObserver): string {
    if (!this.hasOutput) return text;
    return this.createOutput(observe).push(text, true);
  }

  // Every output item gets separate pending text, even when several items are
  // interleaved on one connection. Only the turn's vault is shared.
  createOutput(observe?: OutputObserver): ModifierOutput {
    const transforms = this.outputs.map((rule, pass) => ({
      rule,
      ctx: new ModifierContext(this.vault, undefined,
        observe && ((source, replacement) => observe(pass, source, replacement))),
    }));
    return {
      push: (text, final) => {
        for (const { rule, ctx } of transforms) {
          ctx.final = final;
          text = this.transform(rule, text, 'assistant', ctx);
        }
        return text;
      },
    };
  }
}

export const createModifierSession = (
  modifiers: readonly Modifier[],
  { model, protocol, stream }: ModifierMetadata,
): ModifierSession => {
  try {
    return new Session(modifiers, { model, protocol, stream });
  } catch (cause) {
    // A stale stored expression must go through the same public error path as
    // evaluation failures. The operator-only preview keeps validation detail.
    if (cause instanceof ModifierValidationError) throw new ModifierRuntimeError(cause.modifierId, { cause });
    throw cause;
  }
};

// The preview uses the exact same evaluator. Model reviews are simulated, and
// the post-input text is echoed to exercise output rules without a dial.
export const previewModifiers = async (
  { modifiers, text, model, decision }: ModifierPreviewInput,
): Promise<ModifierPreviewResult> => {
  const steps: ModifierPreviewStep[] = [];
  const session = new Session(modifiers, { model, protocol: 'openaiResponses', stream: false }, steps);
  const input = session.input(text, 'user');
  const verdict = await session.request(input, async () => decision);
  if (verdict.action === 'reject') return { ...verdict, input, output: '', steps };
  return { action: 'pass', message: '', input, output: session.output(input), steps };
};
