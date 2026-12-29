import { Environment, type ASTNode, type ParseResult } from '@marcbachmann/cel-js';

import { ModifierValidationError } from './errors.ts';
import { checkText, compact, patternFor, replace, type TextVault } from './text.ts';
import type { Modifier, ModifierStage } from '@floway-dev/gateway-contracts';

export type ModifierDecision = (model: string, text: string, question: string) => Promise<boolean>;

// One receiver per invocation (or per streaming output item). A cached CEL
// expression never closes over a caller's identity, message or model service.
export class ModifierContext {
  private pending = '';
  private reviewFailure?: { cause: unknown };
  final = true;

  constructor(private readonly vault: TextVault, private readonly review?: ModifierDecision) {}

  mask(text: string, pattern: string, label: string): string {
    return this.vault.mask(text, pattern, label);
  }

  restore(text: string): string {
    const full = this.pending + text;
    const end = this.final ? full.length : this.vault.pendingStart(full);
    this.pending = end === full.length ? '' : structuredClone(full.slice(end));
    return this.vault.restore(full.slice(0, end));
  }

  async decide(model: string, text: string, question: string): Promise<boolean> {
    try {
      if (!this.review) throw new Error('Decision service unavailable');
      const result = await this.review(model, checkText(text), question);
      if (typeof result !== 'boolean') throw new Error('Invalid Decision result');
      return result;
    } catch (error) {
      // CEL logical operators may otherwise absorb the error of an operand.
      this.reviewFailure = { cause: error };
      throw error;
    }
  }

  checkReview(): void {
    if (this.reviewFailure) throw this.reviewFailure.cause;
  }
}

const environment = (stage: ModifierStage): Environment => {
  const env = new Environment({
    limits: { maxAstNodes: 128, maxDepth: 20, maxListElements: 16, maxCallArguments: 4 },
  })
    .registerType('ModifierContext', ModifierContext)
    .registerVariable('ctx', 'ModifierContext')
    .registerVariable('model', 'string')
    .registerVariable('protocol', 'string')
    .registerVariable('role', 'string')
    .registerVariable('stream', 'bool')
    .registerVariable('text', 'string')
    .registerVariable('params', 'map<string, string>');
  if (stage !== 'output') env.registerFunction('compact(string, int): string', compact);
  switch (stage) {
  case 'input': return env
    .registerFunction('replace(string, string, string): string', replace)
    .registerFunction('ModifierContext.mask(string, string, string): string',
      (ctx: ModifierContext, text: string, pattern: string, label: string) => ctx.mask(text, pattern, label));
  case 'request': return env.registerFunction('ModifierContext.decision(string, string, string): bool',
    (ctx: ModifierContext, model: string, text: string, question: string) => ctx.decide(model, text, question), { async: true });
  case 'output': return env.registerFunction('ModifierContext.restore(string): string',
    (ctx: ModifierContext, text: string) => ctx.restore(text));
  }
};

const environments = new Map<ModifierStage, Environment>();
const cache = new Map<string, ParseResult>();
const isId = (node: ASTNode, id: string): boolean => node.op === 'id' && node.args === id;

const parameter = (node: ASTNode, params: Modifier['params']): string => {
  if (node.op === 'value' && typeof node.args === 'string') return node.args;
  if ((node.op === '.' || node.op === '[]') && isId(node.args[0], 'params')) {
    const key = node.op === '.' ? node.args[1] : node.args[1].op === 'value' ? node.args[1].args : null;
    if (typeof key !== 'string' || !Object.hasOwn(params, key)) throw new Error(`Unknown parameter: ${String(key)}`);
    const value = params[key];
    if ((key === 'keyword' || key === 'message') && !value.trim()) throw new Error(`Empty parameter: ${key}`);
    return value;
  }
  throw new Error('Expected a string literal or a configured parameter');
};

const checkLimit = (node: ASTNode, params: Modifier['params']): void => {
  const value = node.op === 'value' && typeof node.args === 'bigint'
    ? String(node.args)
    : node.op === 'call' && node.args[0] === 'int'
      ? parameter(node.args[1][0], params)
      : '';
  if (!/^[1-9][0-9]{0,6}$/.test(value) || Number(value) > 1_048_576) {
    throw new Error('Length limit must be an integer between 1 and 1048576');
  }
};

// Validate the unexpanded syntax before CEL binds macros. Only finite literal
// lists can be traversed. The string library's own matches() uses RegExp;
// keep all configurable regex work on the bounded RE2 path instead.
const inspect = (ast: ASTNode, { stage, params }: Modifier): void => {
  let decisions = 0;
  let transforms = 0;
  const visit = (node: ASTNode, iteration = false): void => {
    switch (node.op) {
    case 'id':
      if (stage === 'output' && node.args === 'text') throw new Error('Output conditions cannot depend on individual fragments');
      return;
    case 'value': return;
    case '.':
    case '[]':
      parameter(node, params);
      return;
    case 'list':
      if (!node.args.every(entry => entry.op === 'value')) throw new Error('Lists must contain literals');
      return;
    case 'call': {
      const [fn, args] = node.args;
      if (fn === 'replace' && args.length === 3) {
        if (iteration || ++transforms > 4) throw new Error('Too many text transformations');
        patternFor(parameter(args[1], params));
        parameter(args[2], params);
      } else if (fn === 'compact' && args.length === 2) {
        checkLimit(args[1], params);
      } else if (fn === 'int' && args.length === 1 && args[0].op === '.' && args[0].args[1] === 'limit') {
        checkLimit(node, params);
      } else if (!['size', 'int', 'string'].includes(fn)) {
        throw new Error(`Function not allowed: ${fn}`);
      }
      for (const arg of args) visit(arg, iteration);
      return;
    }
    case 'rcall': {
      const [fn, receiver, args] = node.args;
      if (fn === 'decision' && args.length === 3 && isId(receiver, 'ctx')) {
        if (iteration || ++decisions > 1) throw new Error('Only one Decision call per modifier is allowed');
        if (!parameter(args[0], params).trim() || !parameter(args[2], params).trim()) {
          throw new Error('Decision model and question are required');
        }
      } else if (fn === 'mask' && args.length === 3 && isId(receiver, 'ctx')) {
        if (iteration || ++transforms > 4) throw new Error('Too many text transformations');
        patternFor(parameter(args[1], params));
        if (!/^[A-Z][A-Z0-9_]{0,23}$/.test(parameter(args[2], params))) throw new Error('Invalid mask label');
      } else if (['exists', 'exists_one', 'all'].includes(fn) && !iteration && receiver.op === 'list') {
        iteration = true;
      } else if (!['contains', 'startsWith', 'endsWith', 'lowerAscii', 'upperAscii', 'trim', 'size'].includes(fn)) {
        throw new Error(`Method not allowed: ${fn}`);
      }
      visit(receiver, iteration);
      for (const arg of args) visit(arg, iteration);
      return;
    }
    case '!_':
    case '-_':
      visit(node.args, iteration);
      return;
    case '.?':
    case '[?]':
    case 'map':
      throw new Error(`Unsupported modifier syntax: ${node.op}`);
    default:
      for (const operand of node.args) visit(operand, iteration);
    }
  };
  // Restrict output to chunk-independent transforms. Arbitrary text predicates
  // would behave differently for HTTP, SSE and WebSocket chunk boundaries.
  const output = (node: ASTNode): void => {
    if (isId(node, 'text')) return;
    if (node.op === 'rcall' && node.args[0] === 'restore' && isId(node.args[1], 'ctx')
      && node.args[2].length === 1 && isId(node.args[2][0], 'text')) return;
    if (node.op === '?:') {
      visit(node.args[0]);
      output(node.args[1]);
      output(node.args[2]);
      return;
    }
    throw new Error('Output must return text or ctx.restore(text)');
  };
  if (stage === 'output') output(ast);
  else visit(ast);
};

export const compileModifier = (modifier: Modifier): ParseResult => {
  const { stage, expression, params } = modifier;
  const key = JSON.stringify([stage, expression, params]);
  const known = cache.get(key);
  if (known) return known;
  try {
    let env = environments.get(stage);
    if (!env) {
      env = environment(stage);
      environments.set(stage, env);
    }
    const program = env.parse(expression);
    inspect(program.ast, modifier);
    const checked = program.check();
    if (!checked.valid) throw checked.error;
    if (checked.type !== 'string') throw new Error('A modifier must return a string');
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(key, program);
    return program;
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Invalid CEL expression';
    throw new ModifierValidationError(modifier.id, detail, { cause: error });
  }
};

export const validateModifiers = (modifiers: readonly Modifier[]): void => {
  for (const modifier of modifiers) compileModifier(modifier);
};
