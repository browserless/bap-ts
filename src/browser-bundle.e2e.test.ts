import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Browserless } from './browserless.js';
import type { Browser } from './browser.js';
import type { Page } from './page.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const DIST_ENTRY = resolve(ROOT, 'dist', 'index.js');

const BROWSERLESS_TOKEN = process.env.BROWSERLESS_TOKEN;
const BROWSERLESS_URL =
  process.env.BROWSERLESS_URL ??
  'wss://production-sfo.browserless.io/chromium/bql';

const hasCredentials = !!BROWSERLESS_TOKEN;

/**
 * Verifies the browser build for real: bundle `dist/index.js` exactly as a
 * browser consumer's bundler would (`platform: 'browser'` + the `browser`
 * export condition, so `#platform` resolves to the native-`WebSocket`/`atob`
 * implementation and `ws`/Node built-ins are excluded), then use the **Node**
 * client to drive Browserless — injecting the bundle into a live page and
 * `evaluate`-ing it inside a real Chrome to prove it loads and that its native
 * WebSocket transport works end to end in the browser.
 */
describe.skipIf(!hasCredentials)(
  'E2E: browser bundle',
  { sequential: true },
  () => {
    let bundleCode = '';
    let browser: Browser;
    let page: Page;

    beforeAll(async () => {
      // The browser bundle is produced from the published `dist/`, so make sure it
      // exists (CI builds before e2e; this is a safety net for local runs).
      if (!existsSync(DIST_ENTRY)) {
        execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
      }

      const result = await build({
        entryPoints: [DIST_ENTRY],
        bundle: true,
        write: false,
        format: 'iife',
        globalName: 'BAP',
        platform: 'browser',
        conditions: ['browser'],
        target: 'es2022',
        minify: true,
      });
      // BrowserQL's addScriptTag rejects multi-line content, so collapse to a
      // single line. Safe here: the sources have no multi-line template literals,
      // so minified output carries no semantically-significant newlines.
      bundleCode = result.outputFiles[0].text.replace(/\n/g, ' ');

      browser = Browserless.connect({
        browserWSEndpoint: BROWSERLESS_URL,
        token: BROWSERLESS_TOKEN,
      });
      page = await browser.newPage();
      // Host the injected bundle in a document without a remote CSP. Injection
      // happens in a dedicated test below so failures are attributed there.
      await page.setContent(
        '<!doctype html><html><head></head><body></body></html>',
      );
    }, 60_000);

    afterAll(async () => {
      // Tolerate a failing page.close() so the browser session still gets closed.
      await page?.close().catch(() => {});
      await browser?.close().catch(() => {});
    });

    it('bundles without the ws package or Node built-ins', () => {
      expect(bundleCode.length).toBeGreaterThan(0);
      expect(bundleCode).not.toContain('\n');
      // No `ws` package and no Node filesystem in a browser bundle.
      expect(bundleCode).not.toMatch(/['"]ws['"]/);
      expect(bundleCode).not.toMatch(/node:fs/);
      expect(bundleCode).not.toMatch(/Buffer\.from/);
      // The browser platform binding is what got pulled in (minify renames the
      // arg, so match the constructor call rather than the exact param name).
      expect(bundleCode).toContain('new WebSocket(');
      expect(bundleCode).toContain('atob(');
    });

    it('evaluate accepts an expression (sanity check)', async () => {
      // BrowserQL captures the value of a bare expression. Isolates the evaluate
      // channel from the bundle-specific tests below.
      const two = await page.evaluate('1 + 1');
      expect(two).toBe('2');
    });

    it('injects the bundle and exposes the client API', async () => {
      // Pass the bundle as data to indirect eval. This keeps BrowserQL's
      // expression parser from interpreting the bundle's regex literals while
      // still executing the exact browser build in the page's global realm.
      await page.evaluate(
        `(0, eval)(${JSON.stringify(
          `${bundleCode};globalThis.BAP = BAP; undefined;`,
        )})`,
      );

      // Bare expression string (no top-level `return`): BrowserQL captures the
      // value. A string avoids vitest transpiling the payload before it ships.
      const raw = await page.evaluate(`JSON.stringify({
      loaded: typeof window.BAP !== 'undefined',
      hasBrowserless: typeof window.BAP?.Browserless === 'function',
      hasConnect: typeof window.BAP?.Browserless?.connect === 'function',
      hasDefault: typeof window.BAP?.default !== 'undefined',
    })`);
      const info = JSON.parse(raw!);
      expect(info).toEqual({
        loaded: true,
        hasBrowserless: true,
        hasConnect: true,
        hasDefault: true,
      });
    }, 30_000);

    it('drives Browserless over the native WebSocket from inside the browser', async () => {
      // Runs entirely in the headless Chrome: the injected bundle opens a *second*
      // BrowserQL session over the browser's native WebSocket and runs a query.
      // Async IIFE expression (no top-level `return`) so BrowserQL captures and
      // awaits the value. Secrets are interpolated as JSON string literals.
      const raw = await page.evaluate(
        `(async () => {
        let browser;
        try {
          const { Browserless } = window.BAP;
          browser = Browserless.connect({
            browserWSEndpoint: ${JSON.stringify(BROWSERLESS_URL)},
            token: ${JSON.stringify(BROWSERLESS_TOKEN)},
          });
          const page = await browser.newPage();
          const res = await page.goto('https://example.com');
          const title = await page.title();
          const shot = await page.screenshot({ type: 'png' });
          return JSON.stringify({
            ok: true,
            status: res?.status ?? null,
            title,
            shotLen: shot.length,
            magic: Array.from(shot.slice(0, 4)),
            isUint8Array: shot instanceof Uint8Array,
          });
        } catch (e) {
          return JSON.stringify({ ok: false, error: String((e && e.message) || e) });
        } finally {
          try { await browser?.close(); } catch (_) {}
        }
      })()`,
        { timeout: 60_000 },
      );
      const out = JSON.parse(raw!);
      expect(out.ok, `in-browser run failed: ${out.error}`).toBe(true);
      expect(out.status).toBe(200);
      expect(out.title).toBe('Example Domain');
      expect(out.isUint8Array).toBe(true);
      expect(out.shotLen).toBeGreaterThan(0);
      // PNG magic number — proves atob base64 decoding produced real image bytes
      // inside the browser.
      expect(out.magic).toEqual([0x89, 0x50, 0x4e, 0x47]);
    }, 90_000);
  },
);
