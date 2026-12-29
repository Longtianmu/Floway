import type { Modifier } from '@floway-dev/gateway-contracts';
import type { Repo } from '@floway-dev/gateway-repo';
import { createModifierSession, type ModifierMetadata, type ModifierSession } from '@floway-dev/gateway-runtime/modifiers';

// One instance per client request or response.create. Subrequests never inherit
// the instance, so a Decision call cannot recursively review itself.
export class ModifierTurn {
  readonly protectsInput: boolean;
  private session?: ModifierSession;
  private readonly approval: PromiseWithResolvers<void> | undefined;

  constructor(private readonly rules: readonly Modifier[]) {
    this.protectsInput = rules.some(rule => rule.stage === 'input');
    this.approval = rules.some(rule => rule.stage === 'request') ? Promise.withResolvers<void>() : undefined;
  }

  start(meta: ModifierMetadata): ModifierSession {
    if (this.session) throw new Error('Modifier turn started twice');
    this.session = createModifierSession(this.rules, meta);
    return this.session;
  }

  get active(): ModifierSession {
    if (!this.session) throw new Error('Modifier turn has not started');
    return this.session;
  }

  get readyForEarlyStream(): Promise<void> | undefined {
    return this.approval?.promise;
  }

  allow(): void {
    this.approval?.resolve();
  }
}

export const loadModifierTurn = async (repo: Pick<Repo, 'modifiers'>): Promise<ModifierTurn | undefined> => {
  const { modifiers } = await repo.modifiers.get();
  const active = modifiers.filter(rule => rule.enabled);
  return active.length ? new ModifierTurn(active) : undefined;
};
