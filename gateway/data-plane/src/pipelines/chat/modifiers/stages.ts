import {
  jsonErrorHttpResponse,
  protocolError,
  type GatewayServices,
  type InboundHttpResponseValue,
} from '../../common/index.ts';
import { createModifierDecision } from '../../decision/modifier.ts';
import { modifierErrorBody, modifierFailure, type ModifierInputProtocol, type ModifierProtocol } from './errors.ts';
import { collectModifierText, editModifierInput, type ModifierPayload } from './input.ts';
import { createModifierOutputTransform } from './output.ts';
import { type ModifierSession } from '@floway-dev/gateway-runtime/modifiers';
import {
  createStream,
  defineStep,
  ok,
  optional,
  required,
  service,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  abortedError,
  operationOk,
  PROTOCOL_OPS,
  type OperationStreamError,
  type ProtocolOperationResult,
  type ProtocolResponse,
  type ProtocolStreamEvent,
} from '@floway-dev/upstream';

// Runs just after validation, before any session snapshot or other consumer of
// the original payload. WebSocket turns use the same entry after frame parsing.
export const prepareModifierInput = async <Op extends ModifierInputProtocol>(
  protocol: Op,
  model: string,
  stream: boolean,
  payload: ModifierPayload<Op>,
  services: GatewayServices,
): Promise<ModifierPayload<Op>> => {
  if (!services.modifiers) return payload;
  const session = services.modifiers.start({ model, protocol, stream });
  return await editModifierInput(protocol, payload, services.fileStore, session);
};

export const createModifierInputStage = <Op extends ModifierInputProtocol>(op: Op) =>
  defineStep({
    name: `gateway:${PROTOCOL_OPS[op].slug}:modifier-input`,
    services: service<GatewayServices>(),
    request: {
      needs: {
        modelId: required<string>(),
        stream: optional<boolean>(),
        payload: required<ModifierPayload<Op>>(),
      },
      provides: { payload: required<ModifierPayload<Op>>() },
    },
    shortCircuit: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
    execute: async (req, scope) => {
      if (!scope.services.modifiers) return await scope.next(req);
      let payload: ModifierPayload<Op>;
      try {
        payload = await prepareModifierInput(op, req.modelId, req.stream ?? false, req.payload, scope.services);
      } catch (cause) {
        const failure = modifierFailure(cause);
        return jsonErrorHttpResponse(failure.status, modifierErrorBody(op, failure));
      }
      return await scope.next(payload === req.payload ? req : { ...req, payload });
    },
  });

// Only authorized models reach review. Run once, before the candidate loop,
// which may send the same request to several different upstreams.
export const createModifierRequestStage = <Op extends ModifierProtocol>(
  op: Op,
  shouldReview?: (payload: ModifierPayload<Op>) => boolean,
) =>
  defineStep({
    name: `gateway:${PROTOCOL_OPS[op].slug}:modifier-request`,
    services: service<GatewayServices>(),
    request: { needs: { payload: required<ModifierPayload<Op>>() } },
    shortCircuit: { response: required<ProtocolOperationResult<Op>>() },
    execute: async (req, scope) => {
      const turn = scope.services.modifiers;
      if (!turn?.active.hasRequest) return await scope.next(req);
      if (shouldReview && !shouldReview(req.payload)) {
        turn.allow();
        return await scope.next(req);
      }
      try {
        const text = await collectModifierText(op, req.payload, scope.services.fileStore);
        const verdict = await turn.active.request(text, createModifierDecision(scope));
        if (scope.signal.aborted) return { response: abortedError(scope.signal) };
        if (verdict.action === 'reject') {
          scope.services.dump?.error('gateway');
          return { response: protocolError(403, modifierErrorBody(op, { status: 403, message: verdict.message })) };
        }
      } catch (cause) {
        if (scope.signal.aborted) return { response: abortedError(scope.signal) };
        scope.services.dump?.error('gateway');
        const failure = modifierFailure(cause);
        return { response: protocolError(failure.status, modifierErrorBody(op, failure)) };
      }
      turn.allow();
      return await scope.next(req);
    },
  });

const transformOutput = <Op extends ModifierProtocol>(
  op: Op,
  scope: StageScope<GatewayServices>,
  body: Stream<ProtocolStreamEvent<Op>, OperationStreamError>,
  session: ModifierSession,
): ProtocolResponse<Op> => {
  const transform = createModifierOutputTransform(op, session);
  return createStream(scope, producer =>
    (async function* (): AsyncGenerator<Result<ProtocolStreamEvent<Op>, OperationStreamError>> {
      const reader = producer.open(body);
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          for (const event of transform(item.value)) yield ok(event);
        }
      } finally {
        reader.discard();
      }
    })(), { moveResources: [body] }) as ProtocolResponse<Op>;
};

// At response time this wrapper runs after persistence and metering, and
// before the protocol's stream collector or SSE encoder.
export const createModifierOutputStage = <Op extends ModifierProtocol>(op: Op) =>
  defineStep({
    name: `gateway:${PROTOCOL_OPS[op].slug}:modifier-output`,
    services: service<GatewayServices>(),
    response: {
      needs: { response: required<ProtocolOperationResult<Op>>() },
      provides: { response: required<ProtocolOperationResult<Op>>() },
    },
    execute: async (req, scope) => {
      const result = await scope.next(req);
      const session = scope.services.modifiers?.active;
      if (!session?.hasOutput || !result.response.ok) return result;
      const { head, body } = result.response.value;
      return {
        ...result,
        response: operationOk(head, transformOutput(
          op, scope, body as Stream<ProtocolStreamEvent<Op>, OperationStreamError>, session,
        )),
      };
    },
  });
