import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

export function resolveDocsRoot(
  requestedRoot?: string,
  candidates = [resolve(ROOT, '..', 'docs')],
): string {
  const roots = requestedRoot ? [resolve(ROOT, requestedRoot)] : candidates;
  const docsRoot = roots.find((candidate) =>
    existsSync(resolve(candidate, 'docs')),
  );

  if (docsRoot) return docsRoot;

  const checked = roots.map((candidate) => `- ${candidate}`).join('\n');
  throw new Error(
    `Browserless docs checkout not found. Checked:\n${checked}\n` +
      'Pass --docs-root <path> or set BROWSERLESS_DOCS_PATH.',
  );
}

export function generateSdkDocs(docsRoot: string): number {
  const docsPath = resolve(docsRoot, 'docs');
  const outputPath = resolve(docsPath, 'sdk', 'bap', 'reference');
  const typedocCli = resolve(ROOT, 'node_modules', 'typedoc', 'bin', 'typedoc');

  console.log(`Generating BAP SDK reference in ${outputPath}`);

  const result = spawnSync(
    process.execPath,
    [
      typedocCli,
      '--options',
      resolve(ROOT, 'typedoc.json'),
      '--out',
      outputPath,
      '--docsPath',
      docsPath,
    ],
    { cwd: ROOT, stdio: 'inherit' },
  );

  if (result.error) throw result.error;
  return result.status ?? 1;
}

function main(): void {
  const { values } = parseArgs({
    options: {
      'docs-root': { type: 'string' },
    },
    strict: true,
  });
  const docsRoot = resolveDocsRoot(
    values['docs-root'] ?? process.env.BROWSERLESS_DOCS_PATH,
  );
  process.exitCode = generateSdkDocs(docsRoot);
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1])) main();
