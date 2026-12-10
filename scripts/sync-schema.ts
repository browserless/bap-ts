import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'graphql';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const DEFAULT_SCHEMA_PATH = resolve(
  ROOT,
  '..',
  'enterprise',
  'mutations.graphql',
);
const TARGET_SCHEMA_PATH = resolve(ROOT, 'src', 'mutations.graphql');

function getArg(name: string): string | undefined {
  const prefix = `${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);

  const index = process.argv.indexOf(name);
  if (index !== -1) return process.argv[index + 1];

  return undefined;
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 12);
}

const checkOnly = process.argv.includes('--check');
const sourceSchemaPath = resolve(
  ROOT,
  getArg('--schema') ?? process.env.BQL_SCHEMA_PATH ?? DEFAULT_SCHEMA_PATH,
);

if (!existsSync(sourceSchemaPath)) {
  console.error(`Schema source not found: ${sourceSchemaPath}`);
  process.exit(1);
}

const filterPublicSchema = (schema: string): string =>
  schema
    .replace(/\n\n  """\n  hCaptcha captcha type\n  """\n  hcaptcha/g, '')
    .replace(/solve\(type:\s*hcaptcha\)/g, 'solve(type: recaptcha)');

const source = filterPublicSchema(readFileSync(sourceSchemaPath, 'utf-8'));

if (/hcaptcha/i.test(source)) {
  console.error(
    'sync-schema: filtered schema still contains references the public export excludes; update filterPublicSchema to match the source formatting.',
  );
  process.exit(1);
}

try {
  parse(source);
} catch (error) {
  console.error(`Invalid GraphQL schema: ${sourceSchemaPath}`);
  throw error;
}

const target = existsSync(TARGET_SCHEMA_PATH)
  ? readFileSync(TARGET_SCHEMA_PATH, 'utf-8')
  : '';

if (source === target) {
  console.log(
    `bap-ts schema is current (${sha256(source)}) from ${sourceSchemaPath}`,
  );
} else if (checkOnly) {
  console.error(
    `bap-ts schema is stale: ${TARGET_SCHEMA_PATH}\n` +
      `Source: ${sourceSchemaPath} (${sha256(source)})\n` +
      'Run `npm run update:schema`.',
  );
  process.exit(1);
} else {
  writeFileSync(TARGET_SCHEMA_PATH, source);
  console.log(
    `wrote src/mutations.graphql from ${sourceSchemaPath} (${sha256(source)})`,
  );
}
