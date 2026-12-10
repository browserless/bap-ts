import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isScalar, parseDocument, visit } from 'yaml';

const path = process.argv[2] ?? '.github/dependabot.yml';
assert(
  !existsSync(join(dirname(path), 'dependabot.yaml')),
  'use only dependabot.yml; alternate dependabot.yaml is not supported',
);
// Reject syntax before conversion: explicit merge tags and YAML 1.1 can expand
// merges despite merge:false, with precedence differing between YAML parsers.
const doc = parseDocument(readFileSync(path, 'utf8'), { merge: false });
assert.equal(doc.errors.length, 0, 'invalid Dependabot YAML');
assert(
  !doc.directives.yaml.explicit,
  'YAML version directives are not supported',
);
visit(doc, {
  Pair(_, { key }) {
    assert(
      !isScalar(key) ||
        (key.source !== '<<' &&
          key.value !== '<<' &&
          key.tag !== 'tag:yaml.org,2002:merge'),
      'YAML merge keys are not supported',
    );
  },
});
const { updates } = doc.toJS();
assert(Array.isArray(updates) && updates.length > 0, 'missing updaters');
for (const ecosystem of ['npm', 'github-actions']) {
  assert(
    updates.some((update) => update['package-ecosystem'] === ecosystem),
    `missing ${ecosystem} updater`,
  );
}
const keys = new Set([
  'default-days',
  'semver-major-days',
  'semver-minor-days',
  'semver-patch-days',
]);
for (const update of updates) {
  const cooldown = update.cooldown;
  const name = update['package-ecosystem'];
  assert(
    Number.isInteger(cooldown?.['default-days']) &&
      cooldown['default-days'] >= 3,
    `${name}: explicit cooldown of at least three days required`,
  );
  for (const [key, days] of Object.entries(cooldown)) {
    assert(keys.has(key), `${name}: unsupported cooldown key ${key}`);
    assert(Number.isInteger(days) && days >= 3, `${name}: invalid ${key}`);
  }
  assert(!('<<' in update), `${name}: updater merge keys are not supported`);
}
console.log(
  'Every Dependabot updater has an unfiltered cooldown of at least three days',
);
