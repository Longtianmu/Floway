import { expect, test } from 'vitest';

import { collectModifierText, editModifierInput } from '../../../../src/pipelines/chat/modifiers/input.ts';
import { readShimCompactionItems } from '../../../../src/pipelines/chat/openai-responses/lib/compact.ts';
import { createTestPipelineEnv } from '../../common/test-fixtures.ts';
import { MODIFIER_TEMPLATES } from '@floway-dev/gateway-contracts';
import { createModifierSession } from '@floway-dev/gateway-runtime/modifiers';
import { canonicalizeOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

const session = () => {
  const redact = MODIFIER_TEMPLATES.find(t => t.id === 'redact')!;
  return createModifierSession([{ ...redact, enabled: true, name: 'Mask addresses' }], {
    model: 'demo', protocol: 'openaiResponses', stream: false,
  });
};

const responses = (input: unknown[]) => {
  const parsed = canonicalizeOpenAIResponsesPayload({ model: 'demo', input });
  if ('error' in parsed) throw new Error(parsed.error.message);
  return parsed.payload;
};

test('projects tool history and agent text without changing identifiers, media, raw numbers or opaque data', async () => {
  const { fileStore } = createTestPipelineEnv();
  const address = 'sample@example.invalid';
  const native = { type: 'compaction', encrypted_content: 'opaque_vendor_payload' };
  const image = { type: 'input_image', image_url: 'data:image/png;base64,QUJD' };
  const shell = { type: 'shell_call_output', call_id: address, output: [{ stdout: address, stderr: address }] };
  const payload = responses([
    shell,
    { type: 'local_shell_call_output', output: address },
    { type: 'mcp_call', name: 'lookup', arguments: `{"q":"${address}","number":9007199254740993}`, output: address },
    { type: 'code_interpreter_call', code: address, outputs: [{ type: 'logs', logs: address }] },
    { type: 'agent_message', content: [{ type: 'input_text', text: address }, image] },
    { type: 'multi_agent_call_output', output: [{ type: 'output_text', text: address }] },
    { type: 'apply_patch_call', operation: { diff: address } },
    { type: 'function_call', arguments: `incomplete ${address}` },
    native,
  ]);
  const edited = await editModifierInput('openaiResponses', payload, fileStore, session());
  expect(edited.input[0]).toEqual({ ...shell, output: [{ stdout: '[EMAIL]', stderr: '[EMAIL]' }] });
  expect(edited.input[2]).toMatchObject({ arguments: '{"q":"[EMAIL]","number":9007199254740993}' });
  expect(edited.input[4]).toMatchObject({ content: [{ text: '[EMAIL]' }, image] });
  expect(edited.input.at(-1)).toBe(native);
  expect(readShimCompactionItems(native.encrypted_content)).toBeNull();
  expect(shell.output[0]?.stdout).toBe(address);
  const view = await collectModifierText('openaiResponses', edited, fileStore);
  expect(view.split('\n')).toEqual([...Array<string>(10).fill('[EMAIL]'), 'incomplete [EMAIL]']);
});

test('preserves a payload with no matches by identity and never projects media as text', async () => {
  const { fileStore } = createTestPipelineEnv();
  const payload = responses([
    { role: 'user', content: [{ type: 'input_text', text: 'hello' }, { type: 'input_image', image_url: 'data:image/png;base64,QUJD' }] },
    { type: 'reasoning', encrypted_content: 'opaque', summary: [] },
  ]);
  expect(await editModifierInput('openaiResponses', payload, fileStore, session())).toBe(payload);
  expect(await collectModifierText('openaiResponses', payload, fileStore)).toBe('hello');
});
