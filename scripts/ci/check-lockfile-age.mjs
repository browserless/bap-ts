import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

async function registryMetadata(name) {
  const response = await fetch(
    `https://registry.npmjs.org/${encodeURIComponent(name)}`,
    {
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    },
  );
  assert(response.ok, `${name}: registry returned ${response.status}`);
  return response.json();
}

export async function checkLockfileAge(
  lock,
  metadata = registryMetadata,
  now = Date.now(),
) {
  assert.equal(lock.lockfileVersion, 3, 'expected lockfile v3');
  assert(
    lock.packages && Object.keys(lock.packages).length > 1,
    'missing locked packages',
  );
  const packages = new Map();
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === '') continue;
    const name = entry.name ?? path.split('node_modules/').at(-1);
    assert(
      !entry.link && typeof entry.version === 'string',
      `${path}: expected registry version`,
    );
    const url = new URL(entry.resolved);
    assert(
      url.origin === 'https://registry.npmjs.org' &&
        !url.username &&
        !url.password,
      `${path}: only the public npm registry is allowed`,
    );
    assert(
      /^sha(512|384|256|1)-[A-Za-z0-9+/]+={0,2}$/.test(entry.integrity ?? ''),
      `${path}: missing or malformed integrity`,
    );
    if (!packages.has(name)) packages.set(name, []);
    packages.get(name).push(entry);
  }
  // Bound concurrent registry requests without installing any dependencies.
  const names = [...packages.keys()];
  for (let i = 0; i < names.length; i += 10) {
    await Promise.all(
      names.slice(i, i + 10).map(async (name) => {
        const info = await metadata(name);
        for (const entry of packages.get(name)) {
          const dist = info.versions?.[entry.version]?.dist;
          assert(
            dist?.tarball === entry.resolved &&
              dist?.integrity === entry.integrity,
            `${name}@${entry.version}: registry artifact does not match lockfile`,
          );
          if (name.startsWith('@browserless.io/')) continue;
          const published = Date.parse(info.time?.[entry.version]);
          assert(
            Number.isFinite(published) && now - published >= 3 * 86_400_000,
            `${name}@${entry.version}: publication time missing or less than three days old`,
          );
        }
      }),
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await checkLockfileAge(JSON.parse(readFileSync('package-lock.json', 'utf8')));
  console.log(
    'Locked registry artifacts verified; non-exempt versions are at least three days old',
  );
}
