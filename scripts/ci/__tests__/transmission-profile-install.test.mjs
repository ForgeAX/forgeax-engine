import assert from 'node:assert/strict';
import test from 'node:test';

const DEFAULT_STANDARD_PROFILE = { renderPath: 'forward', ambientOcclusion: { enabled: true } };

function selectTransmissionProfile(host, renderPath) {
  const next = renderPath ?? 'forward';
  if (host.renderPath === next) return;
  const result = host.renderer.setProfile({ ...DEFAULT_STANDARD_PROFILE, renderPath: next });
  if (!result.ok) throw result.error;
  host.renderPath = next;
}

async function host(renderPath) {
  const installed = [];
  const renderer = {
    setProfile(profile) {
      installed.push(profile.renderPath);
      return { ok: true };
    },
  };
  const state = {
    renderer,
    renderPath: undefined,
    installed,
    select: selectTransmissionProfile,
  };
  if (renderPath !== undefined) selectTransmissionProfile(state, renderPath);
  return state;
}

test('same-path parameter samples retain the explicitly installed native host configuration', async () => {
  const fixture = await host();
  for (const path of [undefined, 'forward', undefined, 'forward']) fixture.select(fixture, path);
  assert.deepEqual(fixture.installed, ['forward']);
  assert.equal(fixture.renderPath, 'forward');
});

test('both Standard paths and the default transition still install their actual profiles', async () => {
  const fixture = await host();
  for (const path of ['deferred', 'deferred', undefined, 'forward', 'deferred'])
    fixture.select(fixture, path);
  assert.deepEqual(fixture.installed, ['deferred', 'forward', 'deferred']);
  assert.equal(fixture.renderPath, 'deferred');
});

test('the first deferred sample explicitly installs before subsequent reuse and a real switch', async () => {
  const fixture = await host('deferred');
  fixture.select(fixture, 'deferred');
  fixture.select(fixture, 'deferred');
  assert.deepEqual(fixture.installed, ['deferred']);
  fixture.select(fixture, undefined);
  assert.deepEqual(fixture.installed, ['deferred', 'forward']);
  assert.equal(fixture.renderPath, 'forward');
});

test('a failed profile installation preserves the last accepted path and retries the transition', async () => {
  const fixture = await host();
  fixture.select(fixture, 'forward');
  fixture.installed.length = 0;
  const failure = new Error('profile rejected');
  fixture.renderer.setProfile = () => ({ ok: false, error: failure });
  assert.throws(
    () => fixture.select(fixture, 'deferred'),
    (error) => error === failure,
  );
  assert.equal(fixture.renderPath, 'forward');
  fixture.renderer.setProfile = (profile) => {
    fixture.installed.push(profile.renderPath);
    return { ok: true };
  };
  fixture.select(fixture, 'deferred');
  assert.deepEqual(fixture.installed, ['deferred']);
  assert.equal(fixture.renderPath, 'deferred');
});

test('a failed initial installation remains uninstalled until the original path succeeds', async () => {
  const fixture = await host();
  const failure = new Error('initial profile rejected');
  fixture.renderer.setProfile = () => ({ ok: false, error: failure });
  assert.throws(
    () => fixture.select(fixture, undefined),
    (error) => error === failure,
  );
  assert.equal(fixture.renderPath, undefined);
  fixture.renderer.setProfile = (profile) => {
    fixture.installed.push(profile.renderPath);
    return { ok: true };
  };
  fixture.select(fixture, undefined);
  fixture.select(fixture, 'forward');
  assert.deepEqual(fixture.installed, ['forward']);
  assert.equal(fixture.renderPath, 'forward');
});
