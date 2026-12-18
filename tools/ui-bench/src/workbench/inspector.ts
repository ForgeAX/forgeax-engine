import type {
  BenchCase,
  CaseRunReport,
  CoverageAudit,
  RadarDefect,
  Severity,
} from '../harness/types.ts';
import {
  localizeAnomaly,
  localizeAssertionDetail,
  localizeAssertionLabel,
  localizeCaseTitle,
  localizeDefectSummary,
  localizeSeverityBadge,
} from './case-i18n.ts';
import { tx } from './i18n.ts';

const GROUP_LABELS: Readonly<Record<string, { readonly en: string; readonly zh: string }>> = {
  C1: { en: 'Catalog · Document & Canvas', zh: '标签簇 C1 · 文档骨架与 Canvas' },
  C2: { en: 'Catalog · Semantic & Block', zh: '标签簇 C2 · 语义地标与六级标题' },
  C3: { en: 'Catalog · Inline & Typography', zh: '标签簇 C3 · 行内文本与排版修饰' },
  C4: { en: 'Catalog · Lists & Disclosure', zh: '标签簇 C4 · 列表与折叠面板' },
  C5: { en: 'Catalog · Table Matrix', zh: '标签簇 C5 · 表格与行列合并' },
  C6: { en: 'Catalog · Forms & 14 Input Types', zh: '标签簇 C6 · 表单与 14 种 Input' },
  C7: { en: 'Catalog · Media, SVG & Shadow DOM', zh: '标签簇 C7 · 图像、模板与 Shadow DOM' },
  C8: { en: 'Catalog · Global Attrs & Probes', zh: '标签簇 C8 · 边界探针与全局属性' },
  ZA: {
    en: 'Zone A · Virtual Scroll & Hit-Test',
    zh: 'A 战区 · 万行虚拟滚动与变换/超大星图命中',
  },
  ZB: {
    en: 'Zone B · Compositor, Filter & GPU',
    zh: 'B 战区 · 合成器峰值、毛玻璃滤镜与 GPU 通道',
  },
  ZC: {
    en: 'Zone C · Forms, IME, Touch & i18n',
    zh: 'C 战区 · 复杂表单、模态栈、双摇杆触控与四语热切',
  },
  ZD: {
    en: 'Zone D · Layout, Shadow & Chaos',
    zh: 'D 战区 · MOBA 计分表、Shadow 插件、切角与混沌压测',
  },
  ZE: {
    en: 'Zone E · Cross-Platform Safe-Area & Production Game Contracts',
    zh: 'E 战区 · 跨端设备安全区、Alpha 叠层与原生拖拽实战',
  },
};

export function statusClassForReport(report: CaseRunReport | undefined): string {
  if (report === undefined) return '';
  if (
    report.runtimeErrors.length > 0 ||
    report.pixelSanity?.isBlankOrSolid === true ||
    report.assertions.some((a) => !a.passed)
  ) {
    return 'fail';
  }
  if (
    report.geometryDiffs.length > 0 ||
    report.hitDiffs.length > 0 ||
    report.portableErrors.length > 0 ||
    (report.pixelDiff !== null && report.pixelDiff.diffPercent > 5)
  ) {
    return 'warn';
  }
  return 'pass';
}

export function renderHealthStrip(
  container: HTMLElement,
  cases: readonly BenchCase[],
  reports: ReadonlyMap<string, CaseRunReport>,
): void {
  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const c of cases) {
    const cls = statusClassForReport(reports.get(c.id));
    if (cls === 'pass') pass += 1;
    else if (cls === 'warn') warn += 1;
    else if (cls === 'fail') fail += 1;
  }
  const pending = cases.length - pass - warn - fail;
  container.textContent = tx(
    `✓ ${pass} pass · ! ${warn} warn · ✕ ${fail} fail · ○ ${pending} idle`,
    `✓ ${pass} 通过 · ! ${warn} 偏差 · ✕ ${fail} 告警 · ○ ${pending} 待测`,
  );
}

export function renderGroupedCaseList(
  container: HTMLElement,
  cases: readonly BenchCase[],
  selectedId: string,
  reports: ReadonlyMap<string, CaseRunReport>,
  onSelect: (caseId: string) => void,
): void {
  const nodes: HTMLElement[] = [];
  let lastSection = '';

  for (const c of cases) {
    const section = c.category === 'catalog' ? 'CATALOG' : c.group;
    if (section !== lastSection) {
      lastSection = section;
      const header = document.createElement('div');
      header.className = 'wb-group-header';
      const grp = GROUP_LABELS[section];
      header.textContent =
        section === 'CATALOG'
          ? tx('Catalog · 83-Element Clusters (C1–C8)', '基础组合簇 · 83 全量标签矩阵 (C1–C8)')
          : grp !== undefined
            ? tx(grp.en, grp.zh)
            : section;
      nodes.push(header);
    }

    const report = reports.get(c.id);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `wb-case-item${c.id === selectedId ? ' selected' : ''}`;

    const label = document.createElement('span');
    label.className = 'wb-case-item-title';
    label.textContent = localizeCaseTitle(c);

    const meta = document.createElement('span');
    meta.className = 'wb-case-item-meta';
    if (report !== undefined) {
      const ms = document.createElement('span');
      ms.className = 'wb-ms-chip';
      ms.textContent = `${report.timing.p50Ms}ms`;
      meta.append(ms);
    }
    const dot = document.createElement('span');
    dot.className = `wb-dot ${statusClassForReport(report)}`;
    meta.append(dot);

    btn.append(label, meta);
    btn.addEventListener('click', () => onSelect(c.id));
    nodes.push(btn);
  }
  container.replaceChildren(...nodes);
}

export function renderDiffDetails(
  assertionsEl: HTMLElement,
  geomEl: HTMLElement,
  hitEl: HTMLElement,
  report: CaseRunReport,
): void {
  if (report.assertions.length === 0) {
    assertionsEl.textContent = tx(
      'No custom assertions for this case.',
      '当前用例无附加专项脚本断言。',
    );
  } else {
    assertionsEl.replaceChildren(
      ...report.assertions.map((a) => {
        const item = document.createElement('div');
        item.className = `wb-card-item ${a.passed ? 'pass' : 'fail'}`;
        const statusTxt = a.passed ? tx('PASS', '通过') : tx('FAIL', '未通过');
        item.textContent = `[${statusTxt}] ${localizeAssertionLabel(a)}`;
        const sub = document.createElement('div');
        sub.className = 'wb-card-sub';
        sub.textContent = localizeAssertionDetail(a.detail);
        item.append(sub);
        return item;
      }),
    );
  }

  if (report.geometryDiffs.length === 0) {
    geomEl.textContent = tx(
      '0 geometry diffs (>2px) vs Browser DOM.',
      '与浏览器原生 DOM 相比：0 处几何盒位置/尺寸偏差 (>2px)。',
    );
  } else {
    geomEl.replaceChildren(
      ...report.geometryDiffs.slice(0, 15).map((g) => {
        const item = document.createElement('div');
        item.className = `wb-card-item ${g.maxDelta > 12 ? 'high' : 'medium'}`;
        item.textContent = tx(
          `${g.key} (<${g.tag}>) · max Δ${g.maxDelta}px`,
          `${g.key} (<${g.tag}>) · 最大几何偏差 Δ${g.maxDelta}px`,
        );
        const sub = document.createElement('div');
        sub.className = 'wb-card-sub';
        sub.textContent = `dx=${g.dx} dy=${g.dy} dw=${g.dw} dh=${g.dh}`;
        item.append(sub);
        return item;
      }),
    );
  }

  if (report.hitDiffs.length === 0) {
    hitEl.textContent = tx(
      `All ${report.hitTotalProbes} hit-test probes matched Browser DOM.`,
      `全部 ${report.hitTotalProbes} 个网格点击命中探针与浏览器原生 DOM 100% 一致。`,
    );
  } else {
    hitEl.replaceChildren(
      ...report.hitDiffs.slice(0, 15).map((h) => {
        const item = document.createElement('div');
        item.className = 'wb-card-item high';
        item.textContent = tx(`Probe (${h.x}, ${h.y})`, `命中偏差坐标 (${h.x}, ${h.y})`);
        const sub = document.createElement('div');
        sub.className = 'wb-card-sub';
        sub.textContent = tx(
          `Browser: ${h.browserTarget} | ForgeAX UI: ${h.blitzTarget}`,
          `浏览器命中: ${h.browserTarget} | ForgeAX UI 命中: ${h.blitzTarget}`,
        );
        item.append(sub);
        return item;
      }),
    );
  }
}

export function renderFilterableRadar(
  container: HTMLElement,
  countEl: HTMLElement,
  defects: readonly RadarDefect[],
  severityFilter: Severity | 'all',
  onJump: (defect: RadarDefect) => void,
): void {
  countEl.textContent = String(defects.length);
  const visible =
    severityFilter === 'all' ? defects : defects.filter((d) => d.severity === severityFilter);
  if (visible.length === 0) {
    container.textContent = tx(
      'No defects match current filter.',
      '当前筛选条件下无匹配的缺陷记录（可点击顶部“全量扫描校准”收集全部场景遥测）。',
    );
    return;
  }
  container.replaceChildren(
    ...visible.slice(0, 120).map((d) => {
      const item = document.createElement('div');
      const jumpable = d.caseId !== 'PROFILE';
      item.className = `wb-card-item ${d.severity}${jumpable ? ' clickable' : ''}`;
      const loc = localizeDefectSummary(d);
      const caseBadge =
        d.caseId === 'PROFILE'
          ? tx('PROFILE', '规范画像')
          : d.atlasTarget !== undefined
            ? tx(`Atlas·${d.atlasTarget.pageId}`, `图谱·${d.atlasTarget.pageId}`)
            : d.caseId;
      item.textContent = `[${localizeSeverityBadge(d.severity)}][${caseBadge}] ${loc.summary}`;
      const detail = document.createElement('div');
      detail.className = 'wb-card-sub';
      detail.textContent =
        d.atlasTarget !== undefined && d.caseTitle.length > 0
          ? `${d.caseTitle} · ${loc.detail}`
          : loc.detail;
      item.append(detail);
      if (jumpable) {
        item.title =
          d.atlasTarget !== undefined
            ? tx(
                `Jump to Atlas ${d.atlasTarget.pageId} / ${d.atlasTarget.specimenId}`,
                `点击跳转至图谱 ${d.atlasTarget.pageId} 对应对比块现场复现`,
              )
            : tx(`Jump to ${d.caseId}`, `点击跳转至压测场景 ${d.caseId} 现场复现`);
        item.addEventListener('click', () => onJump(d));
      }
      return item;
    }),
  );
}

export function renderCoverageAudit(container: HTMLElement, audit: CoverageAudit): void {
  const rows: Array<{ cls: string; title: string; detail: string }> = [
    {
      cls: audit.missingNative.length === 0 ? 'pass' : 'fail',
      title: tx(
        `Native UI Elements: ${audit.coveredNative.length}/${audit.expectedNative.length}`,
        `便携原生 HTML 标签覆盖: ${audit.coveredNative.length}/${audit.expectedNative.length}`,
      ),
      detail:
        audit.missingNative.length === 0
          ? tx(
              '100% covered across dedicated single-tag pages & C1–C8',
              '69 个便携原生标签已 100% 拥有独立单标签专页与压测覆盖',
            )
          : tx(
              `Missing: ${audit.missingNative.join(', ')}`,
              `缺失: ${audit.missingNative.join(', ')}`,
            ),
    },
    {
      cls: audit.missingDocument.length === 0 ? 'pass' : 'fail',
      title: tx(
        `Document Structure Elements: ${audit.coveredDocument.length}/${audit.expectedDocument.length}`,
        `文档骨架与元数据标签覆盖: ${audit.coveredDocument.length}/${audit.expectedDocument.length}`,
      ),
      detail:
        audit.missingDocument.length === 0
          ? tx(
              '100% covered with dedicated single-tag pages',
              '9 个文档结构与元数据标签已 100% 独立建页覆盖',
            )
          : tx(
              `Missing: ${audit.missingDocument.join(', ')}`,
              `缺失: ${audit.missingDocument.join(', ')}`,
            ),
    },
    {
      cls: audit.missingInputTypes.length === 0 ? 'pass' : 'fail',
      title: tx(
        `Input Widget Types: ${audit.coveredInputTypes.length}/${audit.expectedInputTypes.length}`,
        `<input type="..."> 独立子类型覆盖: ${audit.coveredInputTypes.length}/${audit.expectedInputTypes.length}`,
      ),
      detail:
        audit.missingInputTypes.length === 0
          ? tx(
              'All 14 input types have dedicated 6-block pages',
              '全部 14 种 input type 均拥有独立专页 (每页 6 组属性与样式差分块)',
            )
          : tx(
              `Missing: ${audit.missingInputTypes.join(', ')}`,
              `缺失: ${audit.missingInputTypes.join(', ')}`,
            ),
    },
    {
      cls: 'pass',
      title: tx(
        `Non-Portable & Boundary Probes: ${audit.probeElements.length}`,
        `非便携与引擎架构边界探针标签: ${audit.probeElements.length}`,
      ),
      detail: audit.probeElements.map((p) => `<${p}>`).join(' '),
    },
    ...audit.anomalies.map((a) => {
      const loc = localizeAnomaly(a);
      return {
        cls: a.severity,
        title: tx(`Profile Anomaly: ${loc.title}`, `规范画像缺陷: ${loc.title}`),
        detail: loc.detail,
      };
    }),
  ];

  container.replaceChildren(
    ...rows.map((r) => {
      const item = document.createElement('div');
      item.className = `wb-card-item ${r.cls}`;
      item.textContent = r.title;
      const sub = document.createElement('div');
      sub.className = 'wb-card-sub';
      sub.textContent = r.detail;
      item.append(sub);
      return item;
    }),
  );
}
