import { readSafeJsonInteger, type MaybeRaw } from '@floway-dev/json-shared';

// OpenAI cites character positions; the translation layer also uses code
// points. Gemini cites UTF-8 bytes. Neither is a JavaScript string index.
// https://developers.openai.com/api/docs/guides/tools-web-search#output-and-citations
// https://ai.google.dev/api/generate-content#Segment
type Unit = 'characters' | 'bytes';
const length = (text: string, unit: Unit): number => {
  // Fast path for ASCII, including every generated placeholder.
  if (!/[\u0080-\uffff]/.test(text)) return text.length;
  let size = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    size += unit === 'characters' || code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
  }
  return size;
};

interface Edit {
  start: number;
  end: number;
  shift: number;
}

// One sparse coordinate map for each successive restoration pass. Only
// numeric boundaries survive a delta. A stream-wide budget keeps repeated
// one-character substitutions from building an unbounded edit history.
export const citationBudget = () => ({ remaining: 8192 });

class Pass {
  size = 0;
  highSurrogate = false;
  edits: Edit[] = [];

  offset(value: number): number | undefined {
    if (value > this.size) return undefined;
    let lo = 0;
    let hi = this.edits.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.edits[mid].start < value) lo = mid + 1;
      else hi = mid;
    }
    if (!lo) return value;
    const edit = this.edits[lo - 1];
    // A position inside a placeholder has no known corresponding character.
    return value < edit.end ? undefined : value + edit.shift;
  }
}

export class CitationOffsets {
  private readonly passes = new Map<number, Pass>();
  private incomplete = false;

  constructor(private readonly unit: Unit, private readonly budget: ReturnType<typeof citationBudget>) {}

  get changed(): boolean {
    for (const pass of this.passes.values()) if (pass.edits.length) return true;
    return false;
  }

  readonly observe = (index: number, source: string, replacement?: string): void => {
    if (this.incomplete || !source) return;
    let pass = this.passes.get(index);
    if (!pass) {
      pass = new Pass();
      this.passes.set(index, pass);
    }
    const first = source.charCodeAt(0);
    if (pass.highSurrogate && first >= 0xdc00 && first <= 0xdfff) pass.size -= this.unit === 'bytes' ? 2 : 1;
    const last = source.charCodeAt(source.length - 1);
    pass.highSurrogate = last >= 0xd800 && last <= 0xdbff;
    const start = pass.size;
    pass.size += length(source, this.unit);
    if (replacement === undefined) return;
    const delta = length(replacement, this.unit) - (pass.size - start);
    if (!delta) return;
    if (this.budget.remaining === 0) {
      this.incomplete = true;
      this.passes.clear();
      return;
    }
    this.budget.remaining--;
    pass.edits.push({ start, end: pass.size, shift: (pass.edits.at(-1)?.shift ?? 0) + delta });
  };

  // Leave unrelated, malformed, future or ambiguous ranges in their native
  // form. In particular, never treat an annotation ordinal as a text range.
  range(from: MaybeRaw<number> | undefined, to: MaybeRaw<number> | undefined) {
    if (!this.changed || from === undefined || to === undefined) return;
    let start = readSafeJsonInteger(from);
    let end = readSafeJsonInteger(to);
    if (start === undefined || end === undefined || start < 0 || end < start) return;
    const oldStart = start;
    const oldEnd = end;
    for (const pass of this.passes.values()) {
      start = pass.offset(start);
      end = pass.offset(end);
      if (start === undefined || end === undefined) return;
    }
    if (start === oldStart && end === oldEnd) return;
    return { start: start === oldStart ? from : start, end: end === oldEnd ? to : end };
  }
}
