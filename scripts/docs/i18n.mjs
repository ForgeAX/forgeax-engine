import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const LOCALES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), 'locales');

const EN_MESSAGES = JSON.parse(readFileSync(resolve(LOCALES_DIR, 'en.json'), 'utf8'));
const ZH_MESSAGES = JSON.parse(readFileSync(resolve(LOCALES_DIR, 'zh-CN.json'), 'utf8'));

export const SUPPORTED_LOCALES = [
  { id: 'en', lang: 'en', prefix: '', messages: EN_MESSAGES },
  { id: 'zh-CN', lang: 'zh-CN', prefix: 'zh/', messages: ZH_MESSAGES },
];

export function getLocaleConfig(localeId = 'en') {
  return localeId === 'zh-CN' || localeId === 'zh' ? SUPPORTED_LOCALES[1] : SUPPORTED_LOCALES[0];
}

export function createTranslator(localeId = 'en') {
  const config = getLocaleConfig(localeId);
  const dict = config.messages;
  return (key, vars = {}) => {
    const template = dict[key] ?? EN_MESSAGES[key] ?? key;
    return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, name) =>
      Object.hasOwn(vars, name) ? String(vars[name]) : '',
    );
  };
}

export function buildClientUiStrings(localeId = 'en') {
  const t = createTranslator(localeId);
  return {
    overview: t('overview'),
    whatChanged: t('whatChanged'),
    copyForAi: t('copyForAi'),
    copying: t('copying'),
    copied: t('copied'),
    copyFailed: t('copyFailed'),
    latestSuffix: t('latestSuffix'),
    outdatedBanner: t('outdatedBanner'),
    openInLatest: t('openInLatest'),
    prereleaseBanner: t('prereleaseBanner'),
    returnToPage: t('returnToPage'),
    browseHome: t('browseHome'),
    searchEmpty: t('searchEmpty'),
  };
}
