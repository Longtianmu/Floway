import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';

import { ModifierWorkspace } from '../../../src/components/modifiers/workspace';
import { i18n } from '../../../src/i18n';
import {
  MODIFIED_BODY_MAX_BYTES,
  MODIFIER_TEMPLATES,
  type Modifier,
  type ModifierConfig,
  type ModifierPreviewInput,
  type ModifierPreviewResult,
} from '@floway-dev/gateway-contracts';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const simple = (name: string): Modifier => ({ id: name, name, enabled: true, stage: 'input', params: {}, expression: 'text' });

const renderWorkspace = (modifiers: Modifier[] = [], decisionModels = ['review-one', 'review-two']) => {
  const router = createMemoryRouter([{
    path: '/dashboard/playground/modifiers',
    Component: () => <OutcomeToastProvider><ModifierWorkspace
      catalogError={false}
      decisionModels={decisionModels}
      initial={{ revision: 4, modifiers }}
    /></OutcomeToastProvider>,
  }, { path: '/dashboard/playground', element: null }], { initialEntries: ['/dashboard/playground/modifiers'] });
  return { router, ...renderInApp(<RouterProvider router={router} />) };
};

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const trackReveal = () => {
  const spy = vi.spyOn(Element.prototype, 'scrollIntoView');
  return (first: HTMLElement, second: HTMLElement) => spy.mock.contexts.some((element, index) =>
    element instanceof Element && element.contains(first) && element.contains(second)
    && (spy.mock.calls[index]?.[0] as ScrollIntoViewOptions | undefined)?.block === 'nearest');
};
const start = async (stage: string, preset: string) => {
  fireEvent.click(button(`Add modifier to ${stage}`));
  fireEvent.click(await screen.findByRole('menuitem', { name: preset }));
  return within(await screen.findByRole('dialog'));
};
const submit = async (label = 'Insert modifier') => {
  const surface = screen.getByRole('dialog');
  fireEvent.click(button(label));
  await waitFor(() => expect(surface.isConnected).toBe(false));
  await screen.findByRole('button', { name: 'Save flow' });
};

test('adding a reversible mask pairs it with an output modifier and previews the unsaved flow', async () => {
  let trial: ModifierPreviewInput | undefined;
  let saved: ModifierConfig | undefined;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/api/modifiers/preview') && init?.method === 'POST') {
      trial = JSON.parse(String(init.body)) as ModifierPreviewInput;
      const [mask, restore] = trial.modifiers;
      return Response.json({
        action: 'pass', message: '', input: '<MASK>', output: trial.text,
        steps: [
          { id: mask!.id, stage: 'input', action: 'modify', before: trial.text, after: '<MASK>', message: '' },
          { id: restore!.id, stage: 'output', action: 'modify', before: '<MASK>', after: trial.text, message: '' },
        ],
      } satisfies ModifierPreviewResult);
    }
    if (String(input).endsWith('/api/modifiers') && init?.method === 'PUT') {
      saved = JSON.parse(String(init.body)) as ModifierConfig;
      return Response.json({ ...saved, revision: 5 });
    }
    throw new Error('Unexpected request');
  });
  renderWorkspace();
  expect(button('Save flow').disabled).toBe(true);
  const dialog = await start('Input', 'Mask with placeholders');
  expect(dialog.getByRole<HTMLTextAreaElement>('textbox', { name: 'CEL expression' }).value).toBe('ctx.mask(text, params.pattern, params.label)');
  fireEvent.change(dialog.getByRole('textbox', { name: 'Name' }), { target: { value: 'Mail mask' } });
  await submit();
  expect(screen.getByRole('switch', { name: 'Enable Restore placeholders' })).toBeTruthy();
  expect(screen.getByRole('switch', { name: 'Enable Mail mask' })).toBeTruthy();
  const protectionNotice = i18n.t('modifiers.stages.input.protected', { limit: MODIFIED_BODY_MAX_BYTES / 1024 ** 2 });
  expect(screen.getByText(protectionNotice)).toBeTruthy();
  expect(button('Save flow').disabled).toBe(false);
  fireEvent.change(screen.getByRole('textbox', { name: 'Sample text' }), { target: { value: 'user@example.com' } });
  const revealedTogether = trackReveal();
  fireEvent.click(button('Run preview'));
  const result = await screen.findByText('Request allowed');
  expect(revealedTogether(result, button('Run preview'))).toBe(true);
  expect(saved).toBeUndefined();
  expect(trial?.modifiers.map(modifier => modifier.stage)).toEqual(['input', 'output']);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Text sent to the model' }).value).toBe('<MASK>');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Reply shown to the client' }).value).toBe('user@example.com');
  const trace = within(screen.getByRole('complementary')).getByRole('button', { name: 'Mail mask' });
  fireEvent.click(trace);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Before' }).value).toBe('user@example.com');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'After' }).value).toBe('<MASK>');
  fireEvent.click(button('Save flow'));
  await waitFor(() => expect(button('Save flow').disabled).toBe(true));
  expect(saved).toEqual({ revision: 4, modifiers: trial!.modifiers });
  fireEvent.click(screen.getByRole('switch', { name: 'Enable Mail mask' }));
  expect(screen.queryByText('Request allowed')).toBeNull();
  expect(screen.queryByText(protectionNotice)).toBeNull();
});

test('Decision rules require a model ID even when the catalog has no suggestions', async () => {
  renderWorkspace([], []);
  const dialog = await start('Request review', 'Review with a Decision model');
  expect(dialog.getByText(i18n.t('modifiers.editor.decision'))).toBeTruthy();
  const revealedTogether = trackReveal();
  const model = dialog.getByRole('combobox', { name: 'Decision model' });
  fireEvent.click(button('Insert modifier'));
  const error = dialog.getByText(i18n.t('modifiers.errors.model'));
  expect(document.activeElement).toBe(model);
  expect(revealedTogether(error, model)).toBe(true);
  const another = dialog.getByRole('textbox', { name: 'Review question' });
  another.focus();
  fireEvent.change(another, { target: { value: 'Flag this?' } });
  expect(document.activeElement).toBe(another);
  fireEvent.click(button('Insert modifier'));
  expect(document.activeElement).toBe(model);
  fireEvent.change(model, { target: { value: 'named-review' } });
  await submit();
  expect(button('Save flow').disabled).toBe(false);
});

test('Decision preview uses the selected model and the simulated verdict, never a live request', async () => {
  const seen: string[] = [];
  let payload: ModifierPreviewInput | undefined;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new URL(String(input), 'http://localhost').pathname);
    payload = JSON.parse(String(init?.body)) as ModifierPreviewInput;
    return Response.json({ action: 'reject', input: payload.text, output: '', message: 'Test rejection', steps: [] });
  });
  renderWorkspace();
  const dialog = await start('Request review', 'Review with a Decision model');
  const picker = dialog.getByRole<HTMLInputElement>('combobox', { name: 'Decision model' });
  expect(picker.value).toBe('');
  fireEvent.click(picker);
  fireEvent.click(await screen.findByRole('option', { name: 'review-two' }));
  await submit();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Simulate a flagged Decision result' }));
  const revealedTogether = trackReveal();
  fireEvent.click(button('Run preview'));
  const verdict = await screen.findByText('Test rejection');
  expect(revealedTogether(verdict, button('Run preview'))).toBe(true);
  expect(seen).toEqual(['/api/modifiers/preview']);
  expect(payload?.decision).toBe(true);
  expect(payload?.modifiers[0]?.params).toMatchObject({
    model: 'review-two', question: i18n.t('modifiers.messages.question'), message: i18n.t('modifiers.messages.decision'),
  });
  expect(screen.queryByRole('textbox', { name: 'Reply shown to the client' })).toBeNull();
});

test('keyboard reordering, editing CEL, removing and toggling all persist in the saved order', async () => {
  const saves: ModifierConfig[] = [];
  vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    const config = JSON.parse(String(init?.body)) as ModifierConfig;
    saves.push(config);
    return Response.json({ ...config, revision: config.revision + 1 });
  });
  renderWorkspace([simple('one'), simple('two'), simple('three')]);
  fireEvent.keyDown(button('Reorder two'), { key: 'ArrowUp', shiftKey: true, altKey: true });
  fireEvent.click(button('Edit one'));
  const dialog = within(await screen.findByRole('dialog'));
  fireEvent.change(dialog.getByRole('textbox', { name: 'CEL expression' }), { target: { value: 'text.trim()' } });
  await submit('Apply changes');
  fireEvent.click(screen.getByRole('switch', { name: 'Enable two' }));
  fireEvent.click(button('Remove three'));
  const confirm = within(await screen.findByRole('dialog'));
  await act(async () => { fireEvent.click(confirm.getByRole('button', { name: 'Remove' })); });
  expect(screen.queryByRole('switch', { name: 'Enable three' })).toBeNull();
  fireEvent.click(button('Save flow'));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(saves[0]).toEqual({
    revision: 4, modifiers: [{ ...simple('two'), enabled: false }, { ...simple('one'), expression: 'text.trim()' }],
  });
  await waitFor(() => expect(button('Save flow').disabled).toBe(true));
  fireEvent.click(screen.getByRole('switch', { name: 'Enable two' }));
  fireEvent.click(button('Save flow'));
  await waitFor(() => expect(saves[1]?.revision).toBe(5));
});

test('a duplicate parameter cannot silently replace an existing value', async () => {
  renderWorkspace();
  const dialog = await start('Input', 'Shorten long text');
  fireEvent.click(dialog.getByRole('button', { name: 'Add parameter' }));
  const keys = dialog.getAllByRole('textbox', { name: 'Parameter name' });
  fireEvent.change(keys[1]!, { target: { value: 'limit' } });
  fireEvent.click(button('Insert modifier'));
  expect(dialog.getAllByText(i18n.t('modifiers.errors.duplicate'))).toHaveLength(2);
  expect(document.activeElement).toBe(keys[0]);
  fireEvent.change(keys[1]!, { target: { value: 'another' } });
  await submit();
  expect(within(screen.getByRole('region', { name: 'Input' })).getByText(MODIFIER_TEMPLATES.find(template => template.id === 'compact')!.expression)).toBeTruthy();
});

test('a missing template parameter reveals the expression that depends on it', async () => {
  renderWorkspace();
  const dialog = await start('Input', 'Shorten long text');
  fireEvent.click(dialog.getByRole('button', { name: 'Remove parameter limit' }));
  fireEvent.click(button('Insert modifier'));
  expect(dialog.getByText(i18n.t('modifiers.errors.missing', { keys: 'limit' }))).toBeTruthy();
  expect(document.activeElement).toBe(dialog.getByRole('textbox', { name: 'CEL expression' }));
});

test('a failed preview reports the status without echoing an unstructured server response', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ error: 'untrusted sample contents' }, { status: 503 }));
  renderWorkspace([simple('one')]);
  fireEvent.click(button('Run preview'));
  expect(await screen.findByText(i18n.t('modifiers.errors.failed', { status: '503' }))).toBeTruthy();
  expect(screen.queryByText(/untrusted sample/)).toBeNull();
  expect(screen.queryByText('Request allowed')).toBeNull();
});

test('an invalid CEL result and a revision conflict keep edits until a confirmed reload', async () => {
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(init?.method ?? 'GET');
    if (init?.method === 'PUT') {
      if (requests.length === 1) return Response.json({ error: 'Bad syntax', modifierId: 'one', code: 'invalid_modifier' }, { status: 400 });
      return Response.json({ error: 'Conflict' }, { status: 409 });
    }
    return Response.json({ revision: 9, modifiers: [simple('current')] });
  });
  renderWorkspace([simple('one')]);
  fireEvent.click(screen.getByRole('switch', { name: 'Enable one' }));
  fireEvent.click(button('Save flow'));
  expect(await screen.findByText(/Modifier 1 in Input.*Bad syntax/)).toBeTruthy();
  expect(button('Save flow').disabled).toBe(false);
  fireEvent.click(button('Save flow'));
  await screen.findByText(i18n.t('modifiers.errors.conflict'));
  expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Enable one' }).checked).toBe(false);
  expect(button('Save flow').disabled).toBe(true);
  fireEvent.click(button('Reload'));
  expect(requests).toEqual(['PUT', 'PUT']);
  const confirm = within(await screen.findByRole('dialog'));
  fireEvent.click(confirm.getByRole('button', { name: 'Reload' }));
  await screen.findByRole('switch', { name: 'Enable current' });
  expect(requests).toEqual(['PUT', 'PUT', 'GET']);
  expect(screen.queryByRole('switch', { name: 'Enable one' })).toBeNull();
});
