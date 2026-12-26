/**
 * 校验 UI 引用的每个文案 key 都存在于 localization 表。
 *
 * 运行：npx tsx tools/verify-localization.mts
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const table = JSON.parse(
  readFileSync(join(root, 'configs/localization.json'), 'utf8'),
) as Record<string, Record<string, string>>;
const harbor = JSON.parse(
  readFileSync(join(root, 'configs/harbor_hotspot.json'), 'utf8'),
) as Record<string, Record<string, unknown>>;
const shop = JSON.parse(
  readFileSync(join(root, 'configs/shop_catalog.json'), 'utf8'),
) as Record<string, Record<string, unknown>>;
const locales = JSON.parse(
  readFileSync(join(root, 'configs/localization_global_config.json'), 'utf8'),
) as ReadonlyArray<{ languageId: string; enabled: boolean }>;

const shell = readFileSync(join(root, 'assets/ui/shell.pack.ts'), 'utf8');

const problems: string[] = [];

/** 1. shell.pack.ts 里所有字面量 t('...') 与模板拼接前缀。 */
const literalKeys = [...shell.matchAll(/\bt\('([a-zA-Z0-9_.]+)'/g)].map((m) => m[1]!);
const templatePrefixes = [...shell.matchAll(/\bt\(`([a-zA-Z0-9_.]+)\$\{/g)].map((m) => m[1]!);

for (const key of literalKeys) {
  if (!(key in table)) problems.push(`shell.pack.ts: 缺少 key ${key}`);
}

/** 2. 表内不存在的中文/英文值（用来发现漏翻译）。 */
for (const [key, entry] of Object.entries(table)) {
  for (const locale of locales) {
    const value = entry[locale.languageId];
    if (!value || !String(value).trim()) {
      problems.push(`localization: ${key} 缺少 ${locale.languageId} 译文`);
    }
  }
}

/** 3. 配置表引用的 key 必须存在。 */
const referenced: string[] = [];
for (const row of Object.values(harbor)) {
  referenced.push(String(row.name_key), String(row.blurb_key));
  referenced.push(`harbor.panel.${row.panel_kind}`);
  const npc = String(row.npc_id).replace(/^npc_/, '');
  if (!['sign_dock', 'weather_pole'].includes(String(row.npc_id))) {
    referenced.push(`harbor.npc.${npc}`);
  }
}
for (const row of Object.values(shop)) {
  referenced.push(String(row.name_key), `shop.desc.${row.id}`);
}
for (const key of referenced) {
  if (!(key in table)) problems.push(`配置表引用了不存在的 key: ${key}`);
}

/** 4. 模板前缀展开的 key（shop.sub.* / shop.tier.* / language.* / harbor.panel.*）。 */
const SUB_TABS = ['rod', 'line', 'bait', 'bundle'];
const expected = [
  ...SUB_TABS.map((s) => `shop.sub.${s}`),
  ...Object.values(shop).map((row) => `shop.tier.${row.tier}`),
  ...locales.map((l) => `language.${l.languageId}`),
  ...Object.values(harbor).map((row) => `harbor.panel.${row.panel_kind}`),
];
for (const key of expected) {
  if (!(key in table)) problems.push(`模板引用缺失: ${key}`);
}

console.log('文案 key 总数:', Object.keys(table).length);
console.log('shell 字面量 t() 调用:', literalKeys.length);
console.log('shell 模板前缀:', templatePrefixes.join(', '));
console.log('配置表引用 key:', referenced.length + expected.length);

if (problems.length) {
  console.log('\n❌ 发现问题:');
  for (const p of problems) console.log('  -', p);
  process.exit(1);
}
console.log('\n✅ 所有文案 key 均已覆盖，四语言译文齐全。');
