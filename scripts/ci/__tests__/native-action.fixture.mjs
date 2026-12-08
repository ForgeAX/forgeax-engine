import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

export function nativeActionSteps(owner) {
  const directory = `.github/actions/prepare-${owner}`;
  const read = (path) => parse(readFileSync(`${path}/action.yml`, 'utf8')).runs.steps;
  const steps = read(directory);
  const fallback = steps.find((step) => step.id === 'fallback');
  assert.equal(fallback?.uses, `./${directory}/fallback`);
  assert.equal(fallback.if, "steps.current.outputs.ready != 'true'");
  assert.ok(steps.every((step) => !step.uses || step === fallback));
  return steps.flatMap((step) => (step === fallback ? [step, ...read(step.uses)] : [step]));
}
