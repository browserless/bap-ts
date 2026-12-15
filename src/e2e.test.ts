import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { Browserless } from './browserless.js';
import { BrowserQLError, ConnectionError, TimeoutError } from './errors.js';
import type { Browser } from './browser.js';
import type { Page } from './page.js';

const BROWSERLESS_TOKEN = process.env.BROWSERLESS_TOKEN;
const BROWSERLESS_URL =
  process.env.BROWSERLESS_URL ??
  'wss://production-sfo.browserless.io/chromium/bql';

const hasCredentials = !!BROWSERLESS_TOKEN;

describe.skipIf(!hasCredentials || !process.env.BROWSERLESS_URL)(
  'E2E: operation deadlines',
  () => {
    it.each([
      { client: 2000, session: 9000, server: 9000 },
      { client: 2000, session: 9000, override: 3000, server: 3000 },
      { client: 60000, server: 30000 },
      { client: 2000 },
      { session: 5000, server: 5000 },
    ])(
      'keeps server and client deadlines separate (%j)',
      { timeout: 90000 },
      async ({ client, session, override, server }) => {
        const browser = Browserless.connect({
          browserWSEndpoint: BROWSERLESS_URL,
          token: BROWSERLESS_TOKEN,
          timeout: client,
          connectTimeout: 30000,
        });
        try {
          const page = await browser.newPage();
          await page.title();
          if (session !== undefined)
            await page.preferences({ timeout: session });

          const start = performance.now();
          const wait = page.waitForSelector('#never-exists', {
            timeout: override,
          });
          if (server === undefined) {
            await expect(wait).rejects.toBeInstanceOf(TimeoutError);
            await expect(wait).rejects.toMatchObject({ timeoutMs: 7000 });
          } else {
            await expect(wait).rejects.toBeInstanceOf(BrowserQLError);
            await expect(wait).rejects.toThrow(`Timeout of ${server}ms`);
            if (server === 9000) {
              const elapsed = performance.now() - start;
              expect(elapsed).toBeGreaterThanOrEqual(8500);
              expect(elapsed).toBeLessThanOrEqual(12000);
              await expect(wait).rejects.not.toThrow(/token=/i);
            }
          }
        } finally {
          await browser.close();
        }
      },
    );
  },
);

describe.skipIf(!hasCredentials)(
  'E2E: live browserless',
  // Live prod calls: give each test a generous budget (some do proxy setup +
  // a proxied navigation, well over the 30s default) and one retry to absorb
  // transient network/endpoint latency rather than flaking the whole run.
  { sequential: true, timeout: 90_000, retry: 1 },
  () => {
    let browser: Browser;
    let page: Page;
    let domPage: Page;

    beforeAll(async () => {
      browser = Browserless.connect({
        browserWSEndpoint: BROWSERLESS_URL,
        token: BROWSERLESS_TOKEN,
        // Raise the transport per-operation timeout to match the test budget so
        // a slow live op (e.g. a proxied navigation) isn't cut off at the 30s
        // transport default before the test's own timeout applies.
        timeout: 90_000,
      });
      page = await browser.newPage();
    }, 90_000);

    beforeEach(async () => {
      if (!domPage || domPage.closed) {
        domPage = await browser.newPage();
        await domPage.setContent(
          '<title>BAP fixture</title><h1>BAP fixture</h1><p>Visible fixture text</p>',
        );
      }
      // A retry must not reuse a session that the server has already closed.
      if (page.closed) {
        page = await browser.newPage();
        await page.goto('https://example.com');
      }
    });

    afterAll(async () => {
      await domPage?.close();
      await page?.close();
      await browser?.close();
    });

    it('goto returns an HTTP response', async () => {
      const res = await page.goto('https://example.com');
      expect(res).toBeDefined();
      expect(res!.status).toBe(200);
    }, 90_000);

    it('title returns the page title', async () => {
      const title = await domPage.title();
      expect(title).toBe('BAP fixture');
    });

    it('url returns the current URL', async () => {
      const url = await page.url();
      expect(url).toContain('example.com');
    });

    it('content returns the full HTML', async () => {
      const html = await domPage.content();
      expect(html).toContain('BAP fixture');
      expect(html).toContain('<html');
    });

    it('text extracts visible text', async () => {
      const result = await domPage.text();
      expect(result.text).toContain('Visible fixture text');
    });

    it('html with selector returns scoped HTML', async () => {
      const result = await domPage.html({ selector: 'h1' });
      expect(result.html).toContain('BAP fixture');
    });

    it('evaluate runs JavaScript and returns a value', async () => {
      const result = await domPage.evaluate('document.title');
      expect(result).toBe('BAP fixture');
    });

    it('evaluate with a function expression', async () => {
      const result = await page.evaluate(() => 1 + 1);
      expect(result).toBe('2');
    });

    it('setViewport changes the viewport', async () => {
      const res = await page.setViewport({ width: 1280, height: 720 });
      expect(res).toBeDefined();
    });

    it('screenshot returns a non-empty buffer', async () => {
      const buf = await page.screenshot();
      expect(buf).toBeInstanceOf(Buffer);
      expect(buf.length).toBeGreaterThan(0);
    }, 90_000);

    it('pdf returns a non-empty buffer', async () => {
      const buf = await page.pdf();
      expect(buf).toBeInstanceOf(Buffer);
      expect(buf.length).toBeGreaterThan(0);
    }, 90_000);

    it('querySelector finds an element', async () => {
      const el = await domPage.$('h1');
      expect(el).not.toBeNull();
      expect(el!.localName).toBe('h1');
    });

    it('querySelector returns serialized HTML when opted in', async () => {
      const el = await domPage.$('h1', { html: true });
      expect(el).not.toBeNull();
      expect(el!.innerHTML).toBeDefined();
      expect(el!.outerHTML).toContain('<h1');
    });

    it('querySelectorAll finds multiple elements', async () => {
      const els = await domPage.$$('p');
      expect(els.length).toBeGreaterThan(0);
    });

    it.each(['.match', 'document.querySelectorAll(".match")'])(
      'handle actions index the matching set for %s',
      async (selector) => {
        const isolated = await browser.newPage();
        try {
          await isolated.setContent(`<main>
            <section><button class="match" onclick="this.textContent='clicked'">first</button>
              <i>gap</i><button class="match" onclick="this.textContent='clicked'">second</button></section>
            <section><button class="match" onclick="this.textContent='clicked'">third</button></section>
          </main>`);
          const matches = await isolated.$$(selector);
          expect(matches).toHaveLength(3);
          await matches[1].click({ timeout: 1000 });
          await matches[2].click({ timeout: 1000 });
          expect(
            await isolated.evaluate(
              'JSON.stringify(Array.from(document.querySelectorAll(".match"), el => el.textContent))',
            ),
          ).toBe('["first","clicked","clicked"]');

          const sections = await isolated.$$('section');
          const children = await sections[0].$$('.match', { html: true });
          expect(children).toHaveLength(2);
          expect(children[1].innerHTML).toBe('clicked');
          expect(await children[1].textContent()).toBe('clicked');
          const child = await sections[1].$('.match');
          expect(await child!.textContent()).toBe('clicked');
        } finally {
          await isolated.close();
        }
      },
    );

    it('cookies returns an array', async () => {
      const cookies = await page.cookies();
      expect(Array.isArray(cookies)).toBe(true);
    });

    it('setCookie then cookies round-trips', async () => {
      await page.setCookie({
        name: 'test_cookie',
        value: 'hello',
        url: 'https://example.com',
      });
      const cookies = await page.cookies();
      const found = cookies.find((c) => c.name === 'test_cookie');
      expect(found).toBeDefined();
      expect(found!.value).toBe('hello');
    });

    it('setUserAgent succeeds', async () => {
      const res = await page.setUserAgent('BAP-E2E-Test/1.0');
      expect(res).toBeDefined();
    });

    it('reload returns a response', async () => {
      const res = await page.reload();
      expect(res).toBeDefined();
    }, 90_000);

    it('waitForSelector resolves for an existing element', async () => {
      const res = await page.waitForSelector('body');
      expect(res).toBeDefined();
    });

    it('navigation flow: goto then back then forward', async () => {
      await page.goto('https://example.com');
      await page.goto('https://example.com/nonexistent');
      const backRes = await page.goBack();
      expect(backRes).toBeDefined();
      const fwdRes = await page.goForward();
      expect(fwdRes).toBeDefined();
    }, 90_000);

    // README: Take a Screenshot (with options)
    it('screenshot with fullPage, type, and quality options', async () => {
      await page.goto('https://example.com');
      const buf = await page.screenshot({
        fullPage: true,
        type: 'webp',
        quality: 80,
      });
      expect(buf).toBeInstanceOf(Buffer);
      expect(buf.length).toBeGreaterThan(0);
    }, 90_000);

    // README: Generate a PDF (with options)
    it('pdf with format, printBackground, and landscape options', async () => {
      const buf = await page.pdf({
        format: 'a4',
        printBackground: true,
        landscape: true,
      });
      expect(buf).toBeInstanceOf(Buffer);
      expect(buf.length).toBeGreaterThan(0);
    }, 90_000);

    // README: Fill Out a Form (type, click)
    it('type and click interact with form elements', async () => {
      await page.goto('https://example.com');
      await page.setContent(
        '<form><input id="username" type="text" /><input id="password" type="password" /><button id="submit" type="button">Submit</button></form>',
      );
      const typeRes1 = await page.type('#username', 'user@example.com');
      expect(typeRes1).toBeDefined();
      const typeRes2 = await page.type('#password', 'secret', {
        delay: [100, 200],
      });
      expect(typeRes2).toBeDefined();
      const clickRes = await page.click('#submit');
      expect(clickRes).toBeDefined();
    }, 90_000);

    // README: Query the DOM ($eval, $$eval)
    it('$eval extracts text content from a selector', async () => {
      const text = await domPage.$eval('h1');
      expect(text).toContain('BAP fixture');
    }, 90_000);

    it('$$eval maps over multiple elements', async () => {
      const items = await domPage.$$eval('p');
      expect(items.length).toBeGreaterThan(0);
    });

    // README: Wait for Elements and Navigation (waitForRequest, waitForResponse)
    it('waitForRequest resolves for a matching request', async () => {
      await page.goto('https://example.com');
      const res = await page.waitForRequest('https://example.com/');
      expect(res).toBeDefined();
    }, 90_000);

    it('waitForResponse resolves for a matching response', async () => {
      await page.goto('https://example.com');
      const res = await page.waitForResponse({
        url: 'https://example.com/',
        statuses: [200],
      });
      expect(res).toBeDefined();
    }, 90_000);

    // README: Set Viewport, Headers, and Cookies (mobile viewport, setExtraHTTPHeaders, multi-cookie)
    it('setViewport with mobile options', async () => {
      const res = await page.setViewport({
        width: 375,
        height: 812,
        mobile: true,
        deviceScaleFactor: 3,
      });
      expect(res).toBeDefined();
    });

    it('setExtraHTTPHeaders sets custom headers', async () => {
      const res = await page.setExtraHTTPHeaders({
        'Accept-Language': 'en-US',
        'X-Custom': 'value',
      });
      expect(res).toBeDefined();
    });

    it('setCookie sets multiple cookies with domain', async () => {
      await page.goto('https://example.com');
      await page.setCookie(
        { name: 'session', value: 'abc123', domain: '.example.com' },
        { name: 'prefs', value: 'dark', domain: '.example.com' },
      );
      const cookies = await page.cookies();
      const session = cookies.find((c) => c.name === 'session');
      const prefs = cookies.find((c) => c.name === 'prefs');
      expect(session).toBeDefined();
      expect(prefs).toBeDefined();
    }, 90_000);

    // README: Block Requests (reject)
    it('reject blocks specified resource types', async () => {
      const res = await page.reject({
        type: ['image', 'stylesheet'],
        operator: 'or',
      });
      expect(res).toBeDefined();
      await page.goto('https://example.com');
    }, 90_000);

    // README: Use a Proxy
    it('proxy sets up traffic routing', async () => {
      const res = await page.proxy({
        country: 'US',
        state: 'California',
        sticky: true,
      });
      expect(res).toBeDefined();
      await page.goto('https://example.com');
    }, 90_000);

    // README: Solve CAPTCHAs
    it('solve attempts CAPTCHA solving', async () => {
      await page.goto('https://example.com');
      const result = await page.solve({ type: 'cloudflare', timeout: 30000 });
      expect(result).toBeDefined();
      expect(typeof result.solved).toBe('boolean');
    }, 60_000);

    // README: Get a Live URL for Debugging
    it('liveURL returns a shareable debugging URL', async () => {
      const result = await page.liveURL({ interactable: true });
      expect(result).toBeDefined();
      expect(result.liveURL).toBeDefined();
      expect(typeof result.liveURL).toBe('string');
    }, 90_000);

    // README: Reconnect to a Session
    it('reconnect returns a new WebSocket endpoint', async () => {
      await page.goto('https://example.com');
      const session = await page.reconnect({ timeout: 500 });
      expect(session).toBeDefined();
      expect(session.browserWSEndpoint).toBeDefined();
    }, 90_000);

    // README: Error Handling
    it('error classes are properly exported and usable', () => {
      const bqlError = new BrowserQLError([{ message: 'test error' }]);
      expect(bqlError).toBeInstanceOf(Error);
      expect(bqlError).toBeInstanceOf(BrowserQLError);
      expect(bqlError.errors).toEqual([{ message: 'test error' }]);
      expect(bqlError.message).toBe('test error');
      expect(bqlError.code).toBe('BQL');

      const connError = new ConnectionError('connection failed');
      expect(connError).toBeInstanceOf(Error);
      expect(connError).toBeInstanceOf(ConnectionError);
      expect(connError.message).toBe('connection failed');
      expect(connError.code).toBe('CONNECTION');

      const timeoutError = new TimeoutError('operation timed out');
      expect(timeoutError).toBeInstanceOf(Error);
      expect(timeoutError).toBeInstanceOf(TimeoutError);
      expect(timeoutError.message).toBe('operation timed out');
      expect(timeoutError.code).toBe('TIMEOUT');

      const timeoutWithContext = new TimeoutError('timed out', {
        operation: 'mutation { goto }',
        timeoutMs: 30000,
      });
      expect(timeoutWithContext.operation).toBe('mutation { goto }');
      expect(timeoutWithContext.timeoutMs).toBe(30000);
    });
  },
);
