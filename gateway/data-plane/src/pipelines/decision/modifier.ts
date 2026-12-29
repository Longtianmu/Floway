import type { GatewayServices } from '../common/index.ts';
import type { ModifierDecision } from '@floway-dev/gateway-runtime/modifiers';
import type { StageScope } from '@floway-dev/pipeline';
import { parseDecisionRequest, parseDecisionResponse } from '@floway-dev/translate/decision';

const REVIEW_TIMEOUT_MS = 15_000;

export class ModifierDecisionError extends Error {
  override name = 'ModifierDecisionError';

  constructor(cause: unknown) {
    super('Modifier review could not obtain a Decision verdict', { cause });
  }
}

// A choice has the same two unambiguous string labels on all three dialects.
// https://developers.openai.com/api/reference/resources/decisions/methods/create
export const createModifierDecision = (
  scope: Pick<StageScope<GatewayServices>, 'services' | 'signal' | 'run' | 'cancel'>,
): ModifierDecision => async (model, text, question) => {
  try {
    // The compiled graph itself imports the chat stages that use this adapter.
    const { getCompiledDataPlane } = await import('../compiled.ts');
    scope.signal.throwIfAborted();
    const { request } = parseDecisionRequest('openai-decisions', {
      model,
      input: text,
      questions: [{
        type: 'choice',
        name: 'review',
        instructions: question,
        choices: [{ value: 'yes', description: 'Yes' }, { value: 'no', description: 'No' }],
      }],
    });
    const services = scope.services.subRequestServices();
    // Keep the review text and response out of the parent HTTP dump.
    const call = scope.run(getCompiledDataPlane().subRequests.decision, {
      'inbound.http.headers': [],
      modelId: model,
      payload: request,
    }, { ...services, http: { fetcher: services.http.fetcher } });

    const { promise: interrupted, reject } = Promise.withResolvers<never>();
    const onAbort = () => reject(scope.signal.reason);
    const timer = setTimeout(() => reject(new Error('Decision review timed out')), REVIEW_TIMEOUT_MS);
    scope.signal.addEventListener('abort', onAbort, { once: true });
    try {
      scope.signal.throwIfAborted();
      const { response } = await Promise.race([call, interrupted]);
      scope.signal.throwIfAborted();
      if (!response.ok) throw new ModifierDecisionError(response.error);
      const { answers } = parseDecisionResponse('openai-decisions', response.value.body);
      const [answer] = answers;
      if (answers.length !== 1 || answer?.type !== 'choice' || answer.name !== 'review'
        || (answer.choice !== 'yes' && answer.choice !== 'no')) {
        throw new Error('Expected one yes/no answer to the review question');
      }
      return answer.choice === 'yes';
    } finally {
      clearTimeout(timer);
      scope.signal.removeEventListener('abort', onAbort);
      scope.cancel(call);
    }
  } catch (error) {
    if (error instanceof ModifierDecisionError) throw error;
    throw new ModifierDecisionError(error);
  }
};
