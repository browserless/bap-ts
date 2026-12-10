import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  checkPublicText,
  commitMessages,
  findViolations,
} from './check-public-text.mjs';

const SCRIPT = resolve('scripts/ci/check-public-text.mjs');

test('ticket IDs and internal tool links are reported', () => {
  assert.deepEqual(findViolations('fix: ABC-123 handle close'), ['ABC-123']);
  for (const text of [
    'see https://linear.app/acme/issue/1',
    'https://LINEAR.APP/acme',
    'https://ampcode.com/threads/T-1',
    'https://app.devin.ai/sessions/abc',
    'https://claude.ai/code/session_1',
    'https://chatgpt.com/codex/tasks/1',
    'https://acme.slack.com/archives/C123/p456',
    'https://app.slack.com/client/T1/C1',
    'https://hooks.slack.com/services/T1/B1/x',
    'https://files.slack.com/files-pri/T1/x.png',
    'https://acme.atlassian.net/browse/1',
    'https://www.notion.so/acme/page',
    'https://github.com/browserless/some-other-repo/pull/12',
    'blocked by browserless/some-other-repo#12',
    'git clone https://github.com/browserless/some-other-repo.git',
  ]) {
    assert.equal(findViolations(text).length, 1, text);
  }
});

test('public identifiers, public repos and the review badge are allowed', () => {
  for (const text of [
    'feat: add SHA-256 checksum and UTF-8 decoding',
    'fix: CVE-2026-1234 per RFC-6455, ISO-8601 dates, GPT-4, PEP-8',
    'Co-authored-by: Amp <amp@ampcode.com>',
    'lowercase abc-123 and single letter X-1',
    'https://nonlinear.app/page',
    'https://docs.slack.dev/apis and https://api.slack.com/methods',
    'https://github.com/browserless/bap-ts/pull/12 and browserless/bap-py#3',
    'https://github.com/browserless/browserless/issues/1',
    'git clone https://github.com/browserless/bap-ts.git',
    'See https://github.com/browserless/bap-py.',
    'https://github.com/browserless/.github',
    'https://app.devin.ai/review/browserless/bap-ts/pull/12',
    'https://static.devin.ai/assets/gh-devin-review-dark.svg?v=1',
  ]) {
    assert.deepEqual(findViolations(text), [], text);
  }
  assert.deepEqual(
    findViolations('https://app.devin.ai/review/browserless/bap-ts/pull/12/x'),
    ['devin.ai'],
  );
});

test('title, body and each commit message are checked', () => {
  const commits = () => [
    ['aaa1111', 'chore: tidy'],
    ['bbb2222', 'fix: ABC-9 and ABC-9 again'],
  ];
  const env = {
    PR_TITLE: 'feat: XY-1 thing',
    PR_BODY: 'clean',
    PR_AUTHOR: 'someone',
    BASE: 'a',
    HEAD_SHA: 'b',
  };
  assert.deepEqual(checkPublicText(env, commits), [
    ['title', ['XY-1']],
    ['commit bbb2222', ['ABC-9']],
  ]);
  assert.deepEqual(
    checkPublicText({ ...env, PR_TITLE: 'feat: thing' }, () => []),
    [],
  );
  assert.deepEqual(checkPublicText({ PR_TITLE: 'feat: thing' }), []);
});

test('dependency update PRs are checked by title only', () => {
  const env = {
    PR_TITLE: 'chore(deps): bump ws',
    PR_BODY: 'upstream notes mention ABC-1 and acme.slack.com',
    PR_AUTHOR: 'dependabot[bot]',
    BASE: 'a',
    HEAD_SHA: 'b',
  };
  const commits = () => {
    throw new Error('commits must not be read');
  };
  assert.deepEqual(checkPublicText(env, commits), []);
  assert.deepEqual(
    checkPublicText({ ...env, PR_TITLE: 'chore: ABC-1' }, commits),
    [['title', ['ABC-1']]],
  );
});

test('the CLI reads real commits and prints only the matches', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'public-text-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
      { cwd: repo, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'chore: base');
  const base = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'feat: clean');
  git('commit', '-q', '--allow-empty', '-m', 'fix: thing\n\n::warning::ABC-7');
  const head = git('rev-parse', 'HEAD');
  const short = git('rev-parse', '--short', 'HEAD');

  const run = (env) =>
    spawnSync(process.execPath, [SCRIPT], {
      cwd: repo,
      env: { PATH: process.env.PATH, ...env },
      encoding: 'utf8',
    });
  const failed = run({ PR_TITLE: 'feat: ok', BASE: base, HEAD_SHA: head });
  assert.equal(failed.status, 1);
  assert.equal(
    failed.stdout,
    `::error::PR commit ${short} contains internal references: ABC-7\n`,
  );
  assert.equal(
    run({ PR_TITLE: 'feat: ok', BASE: base, HEAD_SHA: base }).status,
    0,
  );

  const previous = process.cwd();
  process.chdir(repo);
  t.after(() => process.chdir(previous));
  assert.equal(commitMessages(base, head).length, 2);

  git('checkout', '-q', '-b', 'side', base);
  git('commit', '-q', '--allow-empty', '-m', 'chore: side');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'Merge side for XY-8', 'side');
  const messages = commitMessages(base, 'HEAD').map(([, message]) => message);
  assert.equal(messages.length, 4);
  assert.ok(messages.includes('Merge side for XY-8'));
});
