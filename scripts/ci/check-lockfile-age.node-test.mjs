import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkLockfileAge } from './check-lockfile-age.mjs';

test('locked packages require registry integrity and three days of age', async () => {
  const now = Date.parse('2026-11-13T12:00:00Z');
  const day = 86_400_000;
  const lock = (overrides = {}, name = 'example') => ({
    lockfileVersion: 3,
    packages: {
      '': { name: 'project' },
      [`node_modules/${name}`]: {
        version: '1.2.3',
        resolved: `https://registry.npmjs.org/${name}/-/example-1.2.3.tgz`,
        integrity: 'sha512-ZXhhbXBsZQ==',
        ...overrides,
      },
    },
  });
  const metadata = (age) => async (name) => ({
    time: { '1.2.3': new Date(now - age).toISOString() },
    versions: {
      '1.2.3': {
        dist: {
          tarball: `https://registry.npmjs.org/${name}/-/example-1.2.3.tgz`,
          integrity: 'sha512-ZXhhbXBsZQ==',
        },
      },
    },
  });
  await checkLockfileAge(lock(), metadata(3 * day), now);
  await assert.rejects(checkLockfileAge(lock(), metadata(3 * day - 1), now));
  const missingTime = await metadata(4 * day)('example');
  missingTime.time = {};
  await assert.rejects(checkLockfileAge(lock(), async () => missingTime, now));
  await assert.rejects(
    checkLockfileAge(
      lock(),
      async () => {
        throw Error('offline');
      },
      now,
    ),
  );
  for (const overrides of [
    { resolved: 'https://evil.example/package.tgz' },
    { resolved: 'http://registry.npmjs.org/package.tgz' },
    { resolved: 'https://registry.npmjs.org/example/-/different.tgz' },
    { integrity: undefined },
    { integrity: 'not-an-integrity' },
    { integrity: 'sha512-dGFtcGVyZWQ=' },
    { version: undefined },
    { link: true },
  ]) {
    await assert.rejects(
      checkLockfileAge(lock(overrides), metadata(4 * day), now),
    );
  }
  await checkLockfileAge(lock({}, '@browserless.io/example'), metadata(0), now);
  await assert.rejects(
    checkLockfileAge(
      lock({}, '@browserless.io-evil/example'),
      metadata(0),
      now,
    ),
  );
  await assert.rejects(
    checkLockfileAge(
      lock({ resolved: 'https://evil.example/x' }, '@browserless.io/example'),
      metadata(0),
      now,
    ),
  );
});
