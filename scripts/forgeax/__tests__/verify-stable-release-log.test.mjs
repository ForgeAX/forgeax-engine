import assert from 'node:assert/strict';
import test from 'node:test';
import { validateStableReleaseLog } from '../verify-stable-release-log.mjs';

const ZH_TITLE = '\u5f15\u64ce\u7a33\u5b9a\u7248\u53d1\u5e03';
const ZH_SUMMARY =
  '\u65b0\u589e\u4e2d\u82f1\u53cc\u8bed\u6587\u6863\u4e0e\u53d1\u5e03\u6d41\u7a0b\u6821\u9a8c\u3002';
const ZH_BODY =
  '\u672c\u7248\u672c\u5b8c\u6210\u4e86\u6e32\u67d3\u7ba1\u7ebf\u4e0e\u8d44\u4ea7\u94fe\u8def\u7684\u7a33\u5b9a\u6027\u5347\u7ea7\uff0c\u5e76\u540c\u6b65\u53d1\u5e03\u5b8c\u6574\u7684\u4e2d\u82f1\u53cc\u8bed\u6587\u6863\u3002';

function makeValidDoc(overrides = {}) {
  const version = overrides.version ?? '0.8.0';
  const date = overrides.date ?? '2026-12-20';
  const statusLine = overrides.status ? `status: ${overrides.status}\n` : '';
  const title = overrides.title ?? 'ForgeAX Engine 0.8.0';
  const titleZh = overrides.titleZh ?? ZH_TITLE;
  const standfirst =
    overrides.standfirst ?? 'Stable release with improved rendering and bilingual docs.';
  const standfirstZh = overrides.standfirstZh ?? ZH_SUMMARY;
  const en =
    overrides.en ??
    'This stable release stabilizes the rendering pipeline, asset cooking, and bilingual documentation workflow.';
  const zh = overrides.zh ?? ZH_BODY;
  return `---
version: "${version}"
date: "${date}"
${statusLine}title:
  en: "${title}"
  zh: "${titleZh}"
standfirst:
  en: "${standfirst}"
  zh: "${standfirstZh}"
---

## en

${en}

## zh

${zh}
`;
}

test('validateStableReleaseLog accepts a complete bilingual stable release log', () => {
  const res = validateStableReleaseLog(makeValidDoc(), '0.8.0');
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.equal(res.version, '0.8.0');
});

test('validateStableReleaseLog rejects missing Chinese localization or draft status', () => {
  const missingZh = validateStableReleaseLog(
    makeValidDoc({
      titleZh: 'English only',
      standfirstZh: 'English summary',
      zh: 'English prose only for section zh with enough length.',
    }),
    '0.8.0',
  );
  assert.equal(missingZh.ok, false);
  assert.ok(missingZh.errors.some((e) => e.includes('title.zh')));
  assert.ok(missingZh.errors.some((e) => e.includes('standfirst.zh')));
  assert.ok(missingZh.errors.some((e) => e.includes('## zh')));

  const draft = validateStableReleaseLog(makeValidDoc({ status: 'draft' }), '0.8.0');
  assert.equal(draft.ok, false);
  assert.ok(draft.errors.some((e) => e.includes('draft')));
});

test('validateStableReleaseLog rejects version mismatch, placeholders, and non-stable versions', () => {
  const mismatch = validateStableReleaseLog(makeValidDoc({ version: '0.7.0' }), '0.8.0');
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.errors.some((e) => e.includes('must equal 0.8.0')));

  const todo = validateStableReleaseLog(
    makeValidDoc({ en: 'TODO fill in real release notes before promoting stable.' }),
    '0.8.0',
  );
  assert.equal(todo.ok, false);
  assert.ok(todo.errors.some((e) => e.includes('placeholder')));

  const nonStable = validateStableReleaseLog(makeValidDoc(), '0.8.0-rc.1');
  assert.equal(nonStable.ok, false);
});
