import localizationTable from '../../configs/localization.json' with { type: 'json' };
import localeConfig from '../../configs/localization_global_config.json' with { type: 'json' };

/**
 * 运行时文案查表（策划案 §17 / AGENTS.md「多语言文本」）。
 *
 * 唯一数据源是 `tools/excel2json/excel/localization.xlsx`，经 Excel2Json 导出到
 * `client/configs/localization.json`。业务代码只调 `t(key)`，禁止硬编码玩家可见文案。
 *
 * 表结构：`{ [key]: { key, 'zh-CN': ..., 'en-US': ..., ... } }`
 */

type Entry = Readonly<Record<string, string>>;

const TABLE = localizationTable as Readonly<Record<string, Entry>>;

export type Locale = {
  readonly languageId: string;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly isDefault: boolean;
};

/** 启用中的语言，按 sortOrder 排序；来自 localization_global_config 页签。 */
export const LOCALES: readonly Locale[] = (localeConfig as unknown as readonly Locale[])
  .filter((item) => item.enabled)
  .slice()
  .sort((a, b) => a.sortOrder - b.sortOrder);

const DEFAULT_LOCALE =
  LOCALES.find((item) => item.isDefault)?.languageId ?? LOCALES[0]?.languageId ?? 'zh-CN';

let current: string = DEFAULT_LOCALE;
const listeners = new Set<(locale: string) => void>();

/** 当前语言码。 */
export function locale(): string {
  return current;
}

/** 切换语言并通知订阅者。找不到的语言码会被忽略。 */
export function setLocale(id: string): void {
  if (id === current) return;
  if (!LOCALES.some((item) => item.languageId === id)) return;
  current = id;
  for (const listener of listeners) listener(id);
}

/** 订阅语言切换。返回解除订阅的函数。 */
export function onLocaleChange(listener: (locale: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * 取文案。缺失时回退到默认语言，再缺失则返回 key 本身并告警，
 * 这样漏配的 key 在界面上会直接暴露出来，而不是显示空白。
 */
export function t(key: string, vars?: Readonly<Record<string, string | number>>): string {
  const entry = TABLE[key];
  let text = entry?.[current] || entry?.[DEFAULT_LOCALE];
  if (!text) {
    if (!entry) console.warn(`[i18n] 缺少文案 key: ${key}`);
    text = key;
  }
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in vars ? String(vars[name]) : match,
  );
}

/** 表里是否存在该 key（供调试面板检查）。 */
export function hasKey(key: string): boolean {
  return key in TABLE;
}
