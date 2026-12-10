import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const script = new URL('./check-dependabot-cooldowns.mjs', import.meta.url);

test('cooldown policy covers every updater and rejects bypasses', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cooldowns-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'dependabot.yml');
  const updater = (ecosystem) => ({
    'package-ecosystem': ecosystem,
    directory: '/',
    cooldown: { 'default-days': 3 },
  });
  const valid = () => ({
    version: 2,
    updates: [updater('npm'), updater('github-actions')],
  });
  const run = (value) => {
    writeFileSync(
      path,
      typeof value === 'string' ? value : JSON.stringify(value),
    );
    return spawnSync(process.execPath, [script.pathname, path], {
      encoding: 'utf8',
    });
  };
  assert.equal(run(valid()).status, 0);
  for (const ecosystem of ['npm', 'github-actions']) {
    for (const reverse of [false, true]) {
      for (const change of [
        (c) => delete c['default-days'],
        (c) => (c['default-days'] = 2),
        (c) => (c['default-days'] = '3'),
        (c) => (c['default-days'] = null),
        (c) => (c['default-days'] = 3.5),
        (c) => (c.include = ['*']),
        (c) => (c.exclude = []),
        (c) => (c.unknown = 3),
        ...['major', 'minor', 'patch'].flatMap((kind) => [
          (c) => (c[`semver-${kind}-days`] = 2),
          (c) => (c[`semver-${kind}-days`] = '3'),
        ]),
      ]) {
        const config = valid();
        change(
          config.updates.find((u) => u['package-ecosystem'] === ecosystem)
            .cooldown,
        );
        if (reverse) config.updates.reverse();
        assert.notEqual(run(config).status, 0, `${ecosystem}: ${change}`);
      }
      const config = valid();
      const update = config.updates.find(
        (u) => u['package-ecosystem'] === ecosystem,
      );
      delete update.cooldown;
      assert.notEqual(run(config).status, 0);
      config.updates = config.updates.filter((u) => u !== update);
      assert.notEqual(run(config).status, 0);
    }
  }
  const config = valid();
  Object.assign(config.updates[0].cooldown, {
    'semver-major-days': 3,
    'semver-minor-days': 4,
    'semver-patch-days': 3,
  });
  assert.equal(run(config).status, 0);
  config.updates.push({ 'package-ecosystem': 'docker', directory: '/' });
  assert.notEqual(run(config).status, 0);
  for (const value of [{}, { updates: [] }, { updates: null }]) {
    assert.notEqual(run(value).status, 0);
  }
  for (const cooldown of [
    'default-days: 3\n      default-days: 0',
    '<<: {default-days: 0}\n      default-days: 3',
    'default-days: 3\n      !!merge <<: {default-days: 1}',
  ]) {
    assert.notEqual(
      run(`version: 2
updates:
  - package-ecosystem: npm
    cooldown:
      ${cooldown}
  - package-ecosystem: github-actions
    cooldown: {default-days: 3}
`).status,
      0,
    );
  }
  for (const [directive, merge] of [
    ['', '!!merge <<'],
    ['%YAML 1.1\n---\n', '<<'],
  ]) {
    assert.notEqual(
      run(`${directive}version: 2
updates:
  - package-ecosystem: npm
    cooldown: {default-days: 3}
    ${merge}: {cooldown: {default-days: 1}}
  - package-ecosystem: github-actions
    cooldown: {default-days: 3}
`).status,
      0,
    );
  }
  writeFileSync(join(dir, 'dependabot.yaml'), JSON.stringify(valid()));
  assert.notEqual(run(valid()).status, 0);
});
