/**
 * 无浏览器验证港湾 / 商店 UI 的渲染逻辑。
 *
 * 用最小 DOM stub 跑一遍 shell 的渲染路径，断言：
 * - 港湾热点按 harbor_hotspot 表生成 5 个按钮，文案不是原始 key
 * - 商店按三子栏分组，行数与 shop_catalog 一致
 * - 切换语言后文案真的变了（i18n 接线正确）
 *
 * 运行：npx tsx tools/verify-harbor-ui.mts
 */

// ── 最小 DOM stub ──
type El = {
  tagName: string;
  className: string;
  textContent: string;
  style: Record<string, string>;
  children: El[];
  attributes: Record<string, string>;
  listeners: Record<string, Array<() => void>>;
  type: string;
  append(...nodes: (El | string)[]): void;
  appendChild(node: El): El;
  addEventListener(name: string, fn: () => void): void;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | undefined;
  remove(): void;
  click(): void;
};

const created: El[] = [];

function makeEl(tagName: string): El {
  let text = '';
  const el: El & { _text: string } = {
    tagName,
    className: '',
    style: {},
    children: [],
    attributes: {},
    listeners: {},
    type: '',
    get textContent() {
      return text;
    },
    // 真实 DOM 语义：赋值 textContent 会丢弃全部子节点。
    set textContent(value: string) {
      text = value;
      el.children.length = 0;
    },
    append(...nodes) {
      for (const node of nodes) {
        if (typeof node === 'string') {
          text += node;
        } else {
          el.children.push(node);
        }
      }
    },
    appendChild(node) {
      el.children.push(node);
      return node;
    },
    addEventListener(name, fn) {
      (el.listeners[name] ??= []).push(fn);
    },
    setAttribute(name, value) {
      el.attributes[name] = value;
    },
    getAttribute(name) {
      return el.attributes[name];
    },
    remove() {},
    click() {
      for (const fn of el.listeners.click ?? []) fn();
    },
  } as El & { _text: string };
  created.push(el);
  return el;
}

(globalThis as Record<string, unknown>).document = {
  createElement: makeEl,
  body: makeEl('body'),
};

/** 递归收集文本，用来断言界面确实显示了译文。 */
function allText(el: El): string {
  return [el.textContent, ...el.children.map(allText)].join(' ');
}

function find(el: El, predicate: (node: El) => boolean, out: El[] = []): El[] {
  if (predicate(el)) out.push(el);
  for (const child of el.children) find(child, predicate, out);
  return out;
}

const { uiShell } = await import('../assets/ui/shell.pack.ts');
const { setLocale, t } = await import('../assets/shared/i18n.ts');
const { harborHotspotRows, shopCatalogRows } = await import('../assets/shared/game-config.ts');

const uiRoot = makeEl('div');
const ctx = {
  gameHost: { uiRoot },
  provide: () => {},
  effect: (fn: () => (() => void) | void) => {
    const dispose = fn();
    return dispose ?? (() => {});
  },
} as unknown as Parameters<typeof uiShell.apply>[0];

uiShell.apply(ctx);

const problems: string[] = [];
const check = (ok: boolean, message: string) => {
  if (!ok) problems.push(message);
};

// ── 港湾热点 ──
const harborLayer = find(uiRoot, (el) => el.className.includes('sea-harbor'))[0];
check(!!harborLayer, '未找到港湾层');
const spots = find(uiRoot, (el) => el.className === 'sea-hotspots')[0];
check(!!spots, '未找到热点网格');
check(
  spots?.children.length === harborHotspotRows.length,
  `热点数量 ${spots?.children.length} ≠ 表行数 ${harborHotspotRows.length}`,
);

const spotText = spots ? allText(spots) : '';
check(!spotText.includes('harbor.h1.name'), '热点仍显示原始 key（文案未接线）');
check(spotText.includes(t('harbor.h1.name')), `热点缺中文名 ${t('harbor.h1.name')}`);
check(spotText.includes('H1'), '热点缺业务 ID H1');

// ── 商店：点开 H3 ──
const shopSpots = spots?.children.filter((btn) => allText(btn).includes('H3')) ?? [];
check(shopSpots.length === 1, '未找到 H3 钓具店按钮');
shopSpots[0]?.click();

const shop = find(uiRoot, (el) => el.className === 'sea-shop')[0];
check(!!shop, '未找到商店容器');
check(shop?.style.display === 'block', `商店未展开（display=${shop?.style.display}）`);

const tabs = find(uiRoot, (el) => el.className === 'tabs')[0];
check(!!tabs, '未找到子栏 Tab');
for (const sub of ['shop.sub.rod', 'shop.sub.line', 'shop.sub.bait', 'shop.sub.bundle']) {
  check(allText(tabs!).includes(t(sub)), `子栏缺少 ${t(sub)}`);
}

/** 断言某个子栏的表格行数与配表一致。 */
function checkSubTab(index: number, sub: string) {
  const buttons = tabs?.children ?? [];
  check(buttons.length >= 4, `子栏数量不足：${buttons.length}`);
  buttons[index]?.click();
  const tables = find(shop!, (el) => el.tagName === 'table');
  const rows = tables[0]?.children.length ?? 0;
  const expected =
    shopCatalogRows.filter((item) => item.sub_tab === sub).length + 1; // +1 表头
  check(rows === expected, `${sub} 行数 ${rows} ≠ 期望 ${expected}`);
  const text = tables[0] ? allText(tables[0]) : '';
  check(text.includes(t('shop.col.price')), `${sub} 缺价格表头`);
}

checkSubTab(0, 'rod');
checkSubTab(1, 'line');
checkSubTab(2, 'bait');
checkSubTab(3, 'bundle');

// ── 语言切换 ──
const beforeLang = allText(uiRoot);
setLocale('en-US');
const afterLang = allText(uiRoot);
check(beforeLang !== afterLang, '切换语言后界面文案没变化（onLocaleChange 未生效）');
check(afterLang.includes(t('harbor.h1.name')), `切到英文后热点名未更新为 ${t('harbor.h1.name')}`);
check(!afterLang.includes('收购点'), '切到英文后仍残留中文「收购点」');
setLocale('zh-CN');

// ── 时段与海况切换条 ──
const tods = find(uiRoot, (el) => el.className.startsWith('sea-tod'));
check(tods.length === 2, `时段/海况切换条数量 ${tods.length} ≠ 2`);
const tod = tods.find((el) => !el.className.includes('weather'));
const weatherBar = tods.find((el) => el.className.includes('weather'));
check(!!tod, '未找到时段切换条');
check(!!weatherBar, '未找到海况切换条');
check((tod?.children.length ?? 0) >= 7, `时段按钮数量不足：${(tod?.children.length ?? 0) - 1}`);
check(
  (weatherBar?.children.length ?? 0) >= 6,
  `海况按钮数量不足：${(weatherBar?.children.length ?? 0) - 1}`,
);

console.log('港湾热点:', harborHotspotRows.length, '个');
console.log('商店条目:', shopCatalogRows.length, '个，子栏 4 个');
console.log('UI 节点创建总数:', created.length);

if (problems.length) {
  console.log('\n❌ 发现问题:');
  for (const p of problems) console.log('  -', p);
  process.exit(1);
}
console.log('\n✅ 港湾 / 商店 UI 渲染、文案、语言切换、时段切换全部通过。');
