import { parseStoredJson } from './stored-json.ts';
import type { ModifiersRepo } from './types.ts';
import { modifierConfigSchema, type ModifierConfig } from '@floway-dev/gateway-contracts';
import type { SqlDatabase } from '@floway-dev/platform';

export class SqlModifiersRepo implements ModifiersRepo {
  constructor(private readonly db: SqlDatabase) {}

  async get(): Promise<ModifierConfig> {
    const row = await this.db
      .prepare('SELECT revision, modifiers_json FROM modifier_config WHERE id = 1')
      .first<{ revision: number; modifiers_json: string }>();
    if (!row) throw new Error('modifier_config singleton row missing');
    return modifierConfigSchema.parse({
      revision: row.revision,
      modifiers: parseStoredJson<unknown>(row.modifiers_json, 'modifier_config.modifiers_json is malformed'),
    });
  }

  async save(config: ModifierConfig): Promise<ModifierConfig | null> {
    const { revision, modifiers } = modifierConfigSchema.parse(config);
    const saved = await this.db
      .prepare(`UPDATE modifier_config SET revision = revision + 1, modifiers_json = ?
        WHERE id = 1 AND revision = ? RETURNING revision`)
      .bind(JSON.stringify(modifiers), revision)
      .first<{ revision: number }>();
    return saved === null ? null : { revision: saved.revision, modifiers };
  }
}
