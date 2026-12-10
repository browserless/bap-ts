import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

const workflow = (name) =>
  parse(readFileSync(`.github/workflows/${name}.yml`, 'utf8'));
const run = (script, env) =>
  spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  }).status;

test('required check requires E2E only on eligible upstream main pushes', () => {
  const job = workflow('test').jobs['test-required'];
  const step = job.steps[0];
  const env = {
    E2E_REQUIRED: 'false',
    ...Object.fromEntries(
      job.needs
        .filter((name) => name !== 'e2e')
        .map((name) => [name.toUpperCase(), 'success']),
    ),
    E2E: 'skipped',
  };
  assert.equal(run(step.run, env), 0);
  for (const name of job.needs.filter((name) => name !== 'e2e')) {
    const key = name.toUpperCase();
    for (const status of ['failure', 'cancelled', 'skipped', '']) {
      assert.notEqual(
        run(step.run, { ...env, [key]: status }),
        0,
        `${key}: ${status}`,
      );
    }
  }
  for (const status of ['skipped', 'cancelled', 'failure', '']) {
    assert.notEqual(
      run(step.run, { ...env, E2E_REQUIRED: 'true', E2E: status }),
      0,
    );
  }
  assert.equal(
    run(step.run, { ...env, E2E_REQUIRED: 'true', E2E: 'success' }),
    0,
  );
  for (const status of ['success', 'cancelled', 'failure', '']) {
    assert.notEqual(run(step.run, { ...env, E2E: status }), 0);
  }
  assert.equal(
    step.env.E2E_REQUIRED,
    `\${{ ${workflow('test').jobs.e2e.if} }}`,
  );
  assert.equal(job.if, '${{ always() }}');
  for (const name of job.needs) {
    assert.equal(step.env[name.toUpperCase()], `\${{ needs.${name}.result }}`);
  }
});

test('publisher rejects missing, extra, modified and malformed-checksum artifacts', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'publish-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'npm-package');
  mkdirSync(out);
  const archive = join(out, 'package.tgz');
  const contents = Buffer.from('the same bytes built in the unprivileged job');
  const digest = createHash('sha256').update(contents).digest('hex');
  const script = workflow('npm-publish').jobs.publish.steps.find(
    (step) => step.name === 'Verify same-run package checksum',
  ).run;
  const env = { RUNNER_TEMP: dir, PACKAGE_SHA256: digest };
  assert.notEqual(run(script, env), 0);
  writeFileSync(archive, contents);
  assert.equal(run(script, env), 0);
  writeFileSync(join(out, '.extra'), 'unexpected');
  assert.notEqual(run(script, env), 0);
  rmSync(join(out, '.extra'));
  for (const checksum of ['', 'not-a-sha', `${digest}\n`]) {
    assert.notEqual(run(script, { ...env, PACKAGE_SHA256: checksum }), 0);
  }
  writeFileSync(archive, 'modified');
  assert.notEqual(run(script, env), 0);
});

test('release waits for successful exact-commit main checks and fails closed', () => {
  const script = workflow('npm-publish').jobs['release-check'].steps[1].run;
  const harness = `
git() { return "$ANCESTRY"; }
gh() {
  if [ "$2" = list ]; then printf '%s' "$RESULT";
  else printf '%s' "$REQUIRED"; fi
}
sleep() { SECONDS=2401; }
${script}`;
  const env = {
    ANCESTRY: '0',
    GITHUB_SHA: '0123456789abcdef',
    GITHUB_REPOSITORY: 'browserless/bap-ts',
    RESULT: '[{"databaseId":1,"status":"completed","conclusion":"success"}]',
    REQUIRED: 'true',
  };
  assert.equal(run(harness, env), 0);
  assert.notEqual(run(harness, { ...env, ANCESTRY: '1' }), 0);
  assert.notEqual(run(harness, { ...env, REQUIRED: 'false' }), 0);
  for (const result of [
    '[]',
    '[{"status":"in_progress"}]',
    ...['failure', 'cancelled', 'skipped', ''].map((conclusion) =>
      JSON.stringify([{ status: 'completed', conclusion }]),
    ),
  ]) {
    assert.notEqual(run(harness, { ...env, RESULT: result }), 0, result);
  }
});
