import { RE2JS } from 're2js';

import { shortId } from '../short-id.ts';
import { ModifierDiagnostic } from './errors.ts';
import { MODIFIER_TEXT_LIMIT } from '@floway-dev/gateway-contracts';

// The RE2 matcher and slice both use UTF-16 offsets. Never mix those with
// CEL size(text), which counts Unicode code points.
const MAX_MATCHES = 4096;
const MAX_TOKENS = 512;
const MAX_PRIVATE_TEXT = 32_768;
const MAX_TOKEN_LENGTH = 55;
const TOKEN = /<[A-Z][A-Z0-9_]{0,23}_[a-f0-9]{24}_[0-9]{1,3}>/g;

export class TextLimitError extends RangeError {}

export const checkText = (text: string): string => {
  if (text.length > MODIFIER_TEXT_LIMIT) throw new TextLimitError();
  return text;
};

export const compact = (text: string, limit: bigint): string => {
  const size = Number(limit);
  if (text.length <= size) return text;
  const head = Math.floor(size / 2);
  let count = 0;
  let end = 0;
  for (const char of text) {
    if (count < head) end += char.length;
    if (++count > size) break;
  }
  if (count <= size) return text;

  // Find the suffix without allocating a code point array for a large body.
  let start = text.length;
  for (let i = size - head - 1; i > 0; i--) {
    const low = text.charCodeAt(--start);
    if (low >= 0xdc00 && low <= 0xdfff && text.codePointAt(start - 1)! > 0xffff) start--;
  }
  return `${text.slice(0, end)}…${text.slice(start)}`;
};

// Only literal or configured patterns reach this cache, never request text.
const patterns = new Map<string, RE2JS>();

export const patternFor = (source: string): RE2JS => {
  const previous = patterns.get(source);
  if (previous !== undefined) return previous;
  if (!source || source.length > 512) throw new ModifierDiagnostic('Use a pattern of 1 to 512 characters');
  const pattern = RE2JS.compile(source);
  if (pattern.programSize() > 512 || pattern.groupCount() > 16) {
    throw new ModifierDiagnostic('Pattern is too complex');
  }
  if (pattern.test('')) throw new ModifierDiagnostic('Pattern must not match empty text');
  if (patterns.size >= 64) patterns.delete(patterns.keys().next().value!);
  patterns.set(source, pattern);
  return pattern;
};

export const replace = (text: string, pattern: string, replacement: string | ((match: string) => string)): string => {
  const matcher = patternFor(pattern).matcher(checkText(text));
  let cursor = 0;
  let length = text.length;
  const parts: string[] = [];
  while (matcher.find()) {
    const start = matcher.start();
    const end = matcher.end();
    if (start === end) throw new Error('Pattern returned an empty match');
    if (parts.length >= 2 * MAX_MATCHES) throw new TextLimitError();
    const insert = typeof replacement === 'string' ? replacement : replacement(text.slice(start, end));
    length += insert.length - (end - start);
    if (length > MODIFIER_TEXT_LIMIT) throw new TextLimitError();
    parts.push(text.slice(cursor, start), insert);
    cursor = end;
  }
  if (cursor === 0) return text;
  parts.push(text.slice(cursor));
  return parts.join('');
};

// Per logical request (one WebSocket turn). The only data retained for later
// output is the bounded set of explicitly reversible matches.
export class TextVault {
  private readonly tokens = new Map<string, string>();
  private readonly values = new Map<string, string>();
  private remaining = MAX_PRIVATE_TEXT;
  private restoreLimit = MODIFIER_TEXT_LIMIT;

  private store(label: string, value: string): string {
    const key = `${label}:${value}`;
    const existing = this.tokens.get(key);
    if (existing !== undefined) return existing;
    if (this.values.size >= MAX_TOKENS || value.length > this.remaining) throw new TextLimitError();
    const token = `<${shortId(label)}_${this.values.size + 1}>`;
    this.remaining -= value.length;
    // JS engines may otherwise keep the entire request behind a short slice.
    this.values.set(token, structuredClone(value));
    this.tokens.set(structuredClone(key), token);
    return token;
  }

  mask(text: string, pattern: string, label: string): string {
    return replace(text, pattern, value => this.store(label, value));
  }

  restore(text: string, observe?: (source: string, replacement?: string) => void): string {
    if (!this.values.size) return text;
    let cursor = 0;
    const result = text.replace(TOKEN, (token, index: number) => {
      const value = this.values.get(token);
      if (value === undefined) return token;
      this.restoreLimit -= value.length;
      if (this.restoreLimit < 0) throw new TextLimitError();
      if (observe) {
        if (index > cursor) observe(text.slice(cursor, index));
        observe(token, value);
        cursor = index + token.length;
      }
      return value;
    });
    if (observe && cursor < text.length) observe(text.slice(cursor));
    return result;
  }

  // A false prefix must never hold up ordinary user-visible text.
  pendingStart(text: string): number {
    if (!this.values.size) return text.length;
    const start = text.lastIndexOf('<');
    if (start < 0 || text.length - start >= MAX_TOKEN_LENGTH) return text.length;
    const tail = text.slice(start);
    for (const token of this.values.keys()) {
      if (tail.length < token.length && token.startsWith(tail)) return start;
    }
    return text.length;
  }
}
