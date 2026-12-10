import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDocsRoot } from './generate-sdk-docs.js';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'bap-ts-docs-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('resolveDocsRoot', () => {
  it('uses an explicitly requested docs checkout', () => {
    const docsRoot = temporaryDirectory();
    mkdirSync(join(docsRoot, 'docs'));

    expect(resolveDocsRoot(docsRoot)).toBe(docsRoot);
  });

  it('uses the first candidate containing a docs directory', () => {
    const missingRoot = temporaryDirectory();
    const docsRoot = temporaryDirectory();
    mkdirSync(join(docsRoot, 'docs'));

    expect(resolveDocsRoot(undefined, [missingRoot, docsRoot])).toBe(docsRoot);
  });

  it('explains how to select a checkout when none exists', () => {
    const missingRoot = temporaryDirectory();

    expect(() => resolveDocsRoot(undefined, [missingRoot])).toThrow(
      'Pass --docs-root <path> or set BROWSERLESS_DOCS_PATH.',
    );
  });
});
