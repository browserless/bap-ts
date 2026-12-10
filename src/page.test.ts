import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { buildSchema, parse, validate } from 'graphql';
import { buildOperation, selectionFor } from './graphql/builder.js';
import { BrowserQLError } from './errors.js';
import type { LiveURLOptions } from './types/options.js';
import {
  ARG_TYPES,
  OPTIONAL_FIELDS,
  RESPONSE_FIELDS,
} from './graphql/mutations.js';

const schemaSource = readFileSync(
  resolve(import.meta.dirname, 'mutations.graphql'),
  'utf-8',
);
const schema = buildSchema(schemaSource);

/**
 * Helper: builds a mutation the same way Page.execute does,
 * then validates it against the GraphQL schema.
 */
function expectValidMutation(
  mutationName: string,
  args: Record<string, unknown> | null,
  responseType: string,
  optIn: readonly string[] = [],
) {
  // The same composition Page.execute performs, not a copy of it — so a change
  // to selectionFor's join, ordering, or validation is caught here.
  const fields = selectionFor(responseType, optIn);

  const { query } = buildOperation(
    mutationName,
    args,
    fields,
    ARG_TYPES[mutationName],
  );
  const doc = parse(query);
  const errors = validate(schema, doc);

  expect(
    errors,
    `Query should be valid:\n${query}\nErrors: ${errors.map((e) => e.message).join('\n')}`,
  ).toHaveLength(0);
}

// --- Navigation ---

describe('Page navigation mutations', () => {
  it('goto with no options', () => {
    expectValidMutation('goto', { url: 'https://example.com' }, 'HTTPResponse');
  });

  it('goto with all options', () => {
    expectValidMutation(
      'goto',
      {
        url: 'https://example.com',
        waitUntil: 'load',
        waitUntilAll: ['domContentLoaded', 'networkIdle'],
        timeout: 30000,
        referer: 'https://referrer.example.com/',
        referrerPolicy: 'strict-origin-when-cross-origin',
      },
      'HTTPResponse',
    );
  });

  it('back with no options', () => {
    expectValidMutation('back', {}, 'HTTPResponse');
  });

  it('back with all options', () => {
    expectValidMutation(
      'back',
      {
        waitUntil: 'load',
        timeout: 5000,
      },
      'HTTPResponse',
    );
  });

  it('forward with no options', () => {
    expectValidMutation('forward', {}, 'HTTPResponse');
  });

  it('forward with all options', () => {
    expectValidMutation(
      'forward',
      {
        waitUntil: 'domContentLoaded',
        timeout: 5000,
      },
      'HTTPResponse',
    );
  });

  it('reload with no options', () => {
    expectValidMutation('reload', {}, 'HTTPResponse');
  });

  it('reload with all options', () => {
    expectValidMutation(
      'reload',
      {
        waitUntil: 'load',
        timeout: 10000,
      },
      'HTTPResponse',
    );
  });

  it('content (setContent) with required args', () => {
    expectValidMutation(
      'content',
      {
        html: '<h1>Hello</h1>',
      },
      'HTTPResponse',
    );
  });

  it('content (setContent) with all options', () => {
    expectValidMutation(
      'content',
      {
        html: '<h1>Hello</h1>',
        waitUntil: 'load',
        waitUntilAll: ['domContentLoaded', 'load'],
        timeout: 5000,
      },
      'HTTPResponse',
    );
  });

  it('waitForNavigation with no options', () => {
    expectValidMutation('waitForNavigation', {}, 'HTTPResponse');
  });

  it('waitForNavigation with all options', () => {
    expectValidMutation(
      'waitForNavigation',
      {
        waitUntil: 'networkIdle',
        timeout: 60000,
      },
      'HTTPResponse',
    );
  });
});

// --- Interaction ---

describe('Page interaction mutations', () => {
  it('click with required args', () => {
    expectValidMutation(
      'click',
      {
        selector: 'button',
      },
      'ClickResponse',
    );
  });

  it('click with all options', () => {
    expectValidMutation(
      'click',
      {
        selector: 'button',
        scroll: true,
        timeout: 5000,
        visible: true,
        wait: false,
        waitUntil: 'load',
      },
      'ClickResponse',
    );
  });

  it('click with waitUntil selects navigation', () => {
    expectValidMutation(
      'click',
      { selector: 'a', waitUntil: 'load' },
      'ClickResponse',
      ['navigation'],
    );
    expect(selectionFor('ClickResponse', ['navigation'])).toContain(
      'navigation { status time text url }',
    );
    expect(selectionFor('ClickResponse')).not.toContain('navigation');
  });

  it('preserves the plain-click request bytes', () => {
    expect(
      buildOperation(
        'click',
        { selector: '#go' },
        selectionFor('ClickResponse'),
        ARG_TYPES.click,
      ),
    ).toEqual({
      query:
        'mutation($selector: String!) { click(selector: $selector) { selector time x y } }',
      variables: { selector: '#go' },
    });
  });

  it('preserves existing optional-field fragments', () => {
    expect(OPTIONAL_FIELDS.HTTPResponse).toEqual({ remoteMetadata: 'ip port' });
    expect(OPTIONAL_FIELDS.ResponseResponse).toEqual({
      body: 'body',
      bodyEncoding: 'body base64Encoded',
    });
    expect(OPTIONAL_FIELDS.QuerySelectorResponse).toEqual({
      html: 'innerHTML outerHTML',
    });
  });

  it('hover with no options', () => {
    expectValidMutation('hover', {}, 'HoverResponse');
  });

  it('hover with all options', () => {
    expectValidMutation(
      'hover',
      {
        selector: 'a',
        x: 100,
        y: 200,
        scroll: false,
        timeout: 3000,
        visible: true,
        wait: true,
      },
      'HoverResponse',
    );
  });

  it('scroll with no options', () => {
    expectValidMutation('scroll', {}, 'ScrollResponse');
  });

  it('scroll with all options', () => {
    expectValidMutation(
      'scroll',
      {
        selector: '#footer',
        x: 0,
        y: 500,
        timeout: 3000,
        visible: false,
        wait: true,
      },
      'ScrollResponse',
    );
  });

  it('scroll through the entire page', () => {
    expectValidMutation(
      'scroll',
      {
        throughPage: true,
        timeout: 30000,
      },
      'ScrollResponse',
    );
  });

  it('type with required args', () => {
    expectValidMutation(
      'type',
      {
        selector: 'input',
        text: 'hello',
      },
      'TypeResponse',
    );
  });

  it('type with all options', () => {
    expectValidMutation(
      'type',
      {
        selector: 'input',
        text: 'hello world',
        delay: [50, 150],
        interactable: true,
        scroll: true,
        timeout: 5000,
        visible: false,
        wait: true,
      },
      'TypeResponse',
    );
  });

  it('checkbox (check) with required args', () => {
    expectValidMutation(
      'checkbox',
      {
        selector: "input[type='checkbox']",
        checked: true,
      },
      'ClickResponse',
    );
  });

  it('checkbox (uncheck) with all options', () => {
    expectValidMutation(
      'checkbox',
      {
        selector: "input[type='checkbox']",
        checked: false,
        scroll: true,
        timeout: 5000,
        visible: true,
        wait: false,
      },
      'ClickResponse',
    );
  });

  it('select with required args', () => {
    expectValidMutation(
      'select',
      {
        selector: 'select',
        value: 'option1',
      },
      'SelectResponse',
    );
  });

  it('select with array value', () => {
    expectValidMutation(
      'select',
      {
        selector: 'select',
        value: ['option1', 'option2'],
      },
      'SelectResponse',
    );
  });

  it('loadSecret with required args', () => {
    expectValidMutation(
      'loadSecret',
      {
        ref: 'op://Vault/Item/password',
      },
      'LoadSecretResponse',
    );
  });

  it('loadSecret with selector', () => {
    expectValidMutation(
      'loadSecret',
      {
        ref: 'op://Vault/Item/password',
        selector: 'input[type=password]',
      },
      'LoadSecretResponse',
    );
  });
});

// --- Content extraction ---

describe('Page content extraction mutations', () => {
  it('html with no args', () => {
    expectValidMutation('html', null, 'HTMLResponse');
  });

  it('html with all options', () => {
    expectValidMutation(
      'html',
      {
        selector: 'main',
        timeout: 5000,
        visible: true,
        clean: { removeAttributes: true, removeNonTextNodes: true },
        rewrite: {
          baseURL: 'https://example.com/page',
          resources: [
            {
              url: 'https://example.com/style.css',
              path: 'example.com/style.css',
            },
          ],
        },
      },
      'HTMLResponse',
    );
  });

  it('text with no args', () => {
    expectValidMutation('text', {}, 'TextResponse');
  });

  it('text with all options', () => {
    expectValidMutation(
      'text',
      {
        selector: 'h1',
        timeout: 5000,
        visible: true,
        clean: { removeAttributes: true },
      },
      'TextResponse',
    );
  });

  it('title', () => {
    expectValidMutation('title', null, 'TitleResponse');
  });

  it('url', () => {
    expectValidMutation('url', null, 'URLResponse');
  });

  it('markdown with no options', () => {
    expectValidMutation('markdown', {}, 'MarkdownResponse');
  });

  it('markdown with all options', () => {
    expectValidMutation(
      'markdown',
      {
        selector: 'article',
        timeout: 5000,
        visible: true,
      },
      'MarkdownResponse',
    );
  });
});

// --- Screenshots and PDF ---

describe('Page screenshot and PDF mutations', () => {
  it('screenshot with no options', () => {
    expectValidMutation('screenshot', {}, 'ScreenshotResponse');
  });

  it('screenshot with all options', () => {
    expectValidMutation(
      'screenshot',
      {
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 800, height: 600 },
        fromSurface: true,
        fullPage: true,
        omitBackground: false,
        optimizeForSpeed: true,
        quality: 80,
        selector: '#content',
        type: 'png',
        timeout: 10000,
        waitForImages: true,
      },
      'ScreenshotResponse',
    );
  });

  it('pdf with no options', () => {
    expectValidMutation('pdf', {}, 'PDFResponse');
  });

  it('pdf with all options', () => {
    expectValidMutation(
      'pdf',
      {
        displayHeaderFooter: true,
        format: 'a4',
        footerTemplate: '<span>footer</span>',
        generateDocumentOutline: false,
        generateTaggedPDF: false,
        landscape: true,
        omitBackground: true,
        printBackground: true,
        scale: 1.5,
        timeout: 60000,
        waitForImages: true,
        waitForFonts: false,
        width: '8.5in',
        headerTemplate: '<span>header</span>',
        height: '11in',
        marginBottom: '1cm',
        marginLeft: '1cm',
        marginRight: '1cm',
        marginTop: '1cm',
        pageRanges: '1-3',
        preferCSSPageSize: false,
        transferMode: 'ReturnAsStream',
      },
      'PDFResponse',
    );
  });
});

// --- Selectors ---

describe('Page selector mutations', () => {
  it('querySelector with required args', () => {
    expectValidMutation(
      'querySelector',
      {
        selector: 'h1',
      },
      'QuerySelectorResponse',
    );
  });

  it('querySelector with all options', () => {
    expectValidMutation(
      'querySelector',
      {
        selector: 'h1',
        timeout: 5000,
        visible: true,
      },
      'QuerySelectorResponse',
    );
  });

  it('querySelectorAll with required args', () => {
    expectValidMutation(
      'querySelectorAll',
      {
        selector: 'li',
      },
      'QuerySelectorResponse',
    );
  });

  it('querySelectorAll with all options', () => {
    expectValidMutation(
      'querySelectorAll',
      {
        selector: 'li',
        timeout: 5000,
        visible: false,
      },
      'QuerySelectorResponse',
    );
  });

  it('mapSelector with required args', () => {
    expectValidMutation(
      'mapSelector',
      {
        selector: '.item',
      },
      'MapSelectorResponse',
    );
  });

  it('mapSelector with all options', () => {
    expectValidMutation(
      'mapSelector',
      {
        selector: '.item',
        timeout: 5000,
        wait: true,
      },
      'MapSelectorResponse',
    );
  });

  it('waitForSelector with required args', () => {
    expectValidMutation(
      'waitForSelector',
      {
        selector: '#loaded',
      },
      'WaitForSelectorResponse',
    );
  });

  it('waitForSelector with all options', () => {
    expectValidMutation(
      'waitForSelector',
      {
        selector: '#loaded',
        visible: true,
        timeout: 10000,
      },
      'WaitForSelectorResponse',
    );
  });
});

// --- Wait methods ---

describe('Page wait mutations', () => {
  it('waitForTimeout', () => {
    expectValidMutation(
      'waitForTimeout',
      { time: 1000 },
      'WaitForTimeoutResponse',
    );
  });

  it('waitForNetworkIdle with all options', () => {
    expectValidMutation(
      'waitForNetworkIdle',
      { idleTime: 1000, concurrency: 0, timeout: 30000 },
      'WaitForTimeoutResponse',
    );
  });

  it('waitForRequest with no options', () => {
    expectValidMutation('waitForRequest', {}, 'WaitForRequestResponse');
  });

  it('waitForRequest with all options', () => {
    expectValidMutation(
      'waitForRequest',
      {
        url: 'https://api.example.com/*',
        method: 'GET',
        timeout: 10000,
      },
      'WaitForRequestResponse',
    );
  });

  it('waitForResponse with no options', () => {
    expectValidMutation('waitForResponse', {}, 'WaitForResponseResponse');
  });

  it('waitForResponse with all options', () => {
    expectValidMutation(
      'waitForResponse',
      {
        url: 'https://api.example.com/*',
        statuses: [200, 201],
      },
      'WaitForResponseResponse',
    );
  });

  it('waitForFunction with required args', () => {
    expectValidMutation(
      'waitForFunction',
      {
        fn: 'window.ready === true',
      },
      'WaitForFunction',
    );
  });

  it('waitForFunction with all options', () => {
    expectValidMutation(
      'waitForFunction',
      {
        fn: '() => document.readyState === "complete"',
        pollingType: 'mutation',
        timeout: 10000,
      },
      'WaitForFunction',
    );
  });

  it('waitForFunction with numeric polling', () => {
    expectValidMutation(
      'waitForFunction',
      {
        fn: '() => document.readyState === "complete"',
        polling: 200,
      },
      'WaitForFunction',
    );
  });

  it('waitForEvent with required args', () => {
    expectValidMutation(
      'waitForEvent',
      {
        event: 'app:ready',
      },
      'WaitForEvent',
    );
  });

  it('waitForEvent with all options', () => {
    expectValidMutation(
      'waitForEvent',
      {
        event: 'load',
        timeout: 5000,
      },
      'WaitForEvent',
    );
  });

  it('watchEvent with required args', () => {
    expectValidMutation(
      'watchEvent',
      {
        event: 'app:ready',
      },
      'WaitForEvent',
    );
  });
});

// --- Page settings ---

describe('Page settings mutations', () => {
  it('userAgent', () => {
    expectValidMutation(
      'userAgent',
      {
        userAgent: 'Mozilla/5.0 Custom',
      },
      'UserAgentResponse',
    );
  });

  it('authenticate with required args', () => {
    expectValidMutation(
      'authenticate',
      {
        username: 'user',
        password: 'pass',
      },
      'HTTPResponse',
    );
  });

  it('authenticate with origin', () => {
    expectValidMutation(
      'authenticate',
      {
        username: 'proxyUser',
        password: 'proxyPass',
        origin: 'http://my-proxy.example.com:8080',
      },
      'HTTPResponse',
    );
  });

  it('viewport with required args', () => {
    expectValidMutation(
      'viewport',
      {
        width: 1920,
        height: 1080,
      },
      'ViewportResponse',
    );
  });

  it('viewport with all options', () => {
    expectValidMutation(
      'viewport',
      {
        width: 375,
        height: 667,
        deviceScaleFactor: 2,
        mobile: true,
      },
      'ViewportResponse',
    );
  });

  it('cookies (set)', () => {
    expectValidMutation(
      'cookies',
      {
        cookies: [
          {
            name: 'session',
            value: '',
            url: 'https://example.com',
            priority: 'High',
            sourceScheme: 'Secure',
            partitionKey: {
              sourceOrigin: 'https://example.com',
              hasCrossSiteAncestor: false,
            },
          },
        ],
      },
      'CookieResponse',
    );
  });

  it('cookies (get)', () => {
    expectValidMutation('cookies', null, 'CookieResponse');
  });

  it('setExtraHTTPHeaders', () => {
    expectValidMutation(
      'setExtraHTTPHeaders',
      {
        headers: [{ name: 'X-Custom', value: 'test' }],
      },
      'HTTPHeadersResponse',
    );
  });

  it('javaScriptEnabled', () => {
    expectValidMutation(
      'javaScriptEnabled',
      {
        enabled: false,
      },
      'JavaScriptResponse',
    );
  });

  it('preferences with no options', () => {
    expectValidMutation('preferences', {}, 'DefaultResponse');
  });

  it('preferences with timeout', () => {
    expectValidMutation(
      'preferences',
      {
        timeout: 60000,
      },
      'DefaultResponse',
    );
  });

  it('emulateMediaType with required args', () => {
    expectValidMutation(
      'emulateMediaType',
      {
        type: 'print',
      },
      'EmulateMediaTypeResponse',
    );
  });

  it('addScriptTag with url', () => {
    expectValidMutation(
      'addScriptTag',
      {
        url: 'https://code.jquery.com/jquery-3.7.1.min.js',
      },
      'AddScriptTagResponse',
    );
  });

  it('addScriptTag with all options', () => {
    expectValidMutation(
      'addScriptTag',
      {
        url: 'https://example.com/script.js',
        content: 'console.log("hi")',
        id: 'my-script',
        type: 'module',
      },
      'AddScriptTagResponse',
    );
  });

  it('addStyleTag with content', () => {
    expectValidMutation(
      'addStyleTag',
      {
        content: 'body { background: #000; }',
      },
      'AddStyleTagResponse',
    );
  });

  it('addStyleTag with url', () => {
    expectValidMutation(
      'addStyleTag',
      {
        url: 'https://example.com/styles.css',
      },
      'AddStyleTagResponse',
    );
  });
});

// --- Evaluate ---

describe('Page evaluate mutation', () => {
  it('evaluate with content', () => {
    expectValidMutation(
      'evaluate',
      {
        content: 'document.title',
      },
      'EvaluateResponse',
    );
  });

  it('evaluate with url', () => {
    expectValidMutation(
      'evaluate',
      {
        url: 'https://example.com/script.js',
      },
      'EvaluateResponse',
    );
  });

  it('evaluate with all options', () => {
    expectValidMutation(
      'evaluate',
      {
        content: '2 + 2',
        timeout: 5000,
        url: 'https://example.com/script.js',
      },
      'EvaluateResponse',
    );
  });
});

// --- Network ---

describe('Page network mutations', () => {
  it('request with no options', () => {
    expectValidMutation('request', {}, 'RequestResponse');
  });

  it('request with all options', () => {
    expectValidMutation(
      'request',
      {
        url: ['https://example.com/*'],
        method: ['GET', 'POST'],
        type: ['document', 'xhr'],
        operator: 'and',
        wait: true,
        timeout: 10000,
      },
      'RequestResponse',
    );
  });

  it('response with no options', () => {
    expectValidMutation('response', {}, 'ResponseResponse');
  });

  it('response with all options', () => {
    expectValidMutation(
      'response',
      {
        url: ['https://example.com/*'],
        status: [200, 301],
        method: ['GET'],
        type: ['document'],
        operator: 'or',
        wait: false,
        timeout: 5000,
      },
      'ResponseResponse',
    );
  });

  // Kept out of the default selection — see OPTIONAL_FIELDS in codegen.
  // `body` for cost, `base64Encoded` because older BQL deployments lack it.
  it('keeps bodies and their encoding flag out of the default selection set', () => {
    expect(RESPONSE_FIELDS.ResponseResponse).not.toContain('body');
    expect(RESPONSE_FIELDS.ResponseResponse).not.toContain('base64Encoded');
  });

  it('keeps serialized HTML out of the default querySelector selection set', () => {
    expect(RESPONSE_FIELDS.QuerySelectorResponse).not.toContain('innerHTML');
    expect(RESPONSE_FIELDS.QuerySelectorResponse).not.toContain('outerHTML');
  });

  it('every opt-in group produces a schema-valid selection', () => {
    // One representative mutation per opt-in response type. A new OPTIONAL_FIELDS
    // entry without one fails the assertion below rather than going unvalidated.
    const cases: Record<
      string,
      { mutation: string; args: Record<string, unknown> }
    > = {
      ClickResponse: { mutation: 'click', args: { selector: 'a' } },
      HTTPResponse: { mutation: 'goto', args: { url: 'https://example.com' } },
      ResponseResponse: { mutation: 'response', args: {} },
      QuerySelectorResponse: {
        mutation: 'querySelector',
        args: { selector: 'h1' },
      },
    };

    for (const [responseType, groups] of Object.entries(OPTIONAL_FIELDS)) {
      const testCase = cases[responseType];
      expect(
        testCase,
        `no representative mutation mapped for ${responseType}`,
      ).toBeDefined();

      for (const group of Object.keys(groups)) {
        expectValidMutation(testCase.mutation, testCase.args, responseType, [
          group,
        ]);
      }
    }
  });

  it('composes multiple opt-in groups on one response type', () => {
    expectValidMutation('response', {}, 'ResponseResponse', [
      'body',
      'bodyEncoding',
    ]);
  });

  // selectionFor is exported, so direct callers must get a coherent selection
  // without relying on Page.response to patch the dependency in.
  it('selects the body for bodyEncoding without going through Page.response', () => {
    const selection = selectionFor('ResponseResponse', ['bodyEncoding']);

    expect(selection).toContain('body');
    expect(selection).toContain('base64Encoded');
  });

  it('selects an overlapping field once when groups are combined', () => {
    const selection = selectionFor('ResponseResponse', [
      'body',
      'bodyEncoding',
    ]);

    expect(selection.split(' ').filter((f) => f === 'body')).toHaveLength(1);
  });

  it('leaves nested selections intact when opting in', () => {
    // `base` carries `headers { name value }`; composition must not tokenize it.
    expect(selectionFor('ResponseResponse', ['body'])).toContain(
      'headers { name value }',
    );
  });

  it('reports an unknown response type with a machine-readable code', () => {
    const error = (() => {
      try {
        selectionFor('NoSuchResponse');
      } catch (e) {
        return e as BrowserQLError;
      }
    })();

    expect(error).toBeInstanceOf(BrowserQLError);
    expect(error!.code).toBe('BQL');
  });

  it('reports an unknown opt-in group with a machine-readable code', () => {
    const error = (() => {
      try {
        selectionFor('ResponseResponse', ['nope']);
      } catch (e) {
        return e as BrowserQLError;
      }
    })();

    expect(error).toBeInstanceOf(BrowserQLError);
    expect(error!.code).toBe('BQL');
  });

  it('reject with no options', () => {
    expectValidMutation('reject', {}, 'RejectResponse');
  });

  it('reject with all options', () => {
    expectValidMutation(
      'reject',
      {
        enabled: true,
        url: ['*google.com*'],
        regex: ['google\\.com$'],
        method: ['GET'],
        type: ['image', 'media'],
        operator: 'and',
      },
      'RejectResponse',
    );
  });

  it('fulfill with no options', () => {
    expectValidMutation('fulfill', {}, 'FulfillResponse');
  });

  it('fulfill with all options', () => {
    expectValidMutation(
      'fulfill',
      {
        url: ['*/api/user'],
        regex: ['/api/user$'],
        method: ['GET', 'POST'],
        type: ['xhr', 'fetch'],
        operator: 'or',
        status: 200,
        contentType: 'application/json',
        base64Body: 'AAEC',
        headers: [{ name: 'X-Custom', value: 'test' }],
      },
      'FulfillResponse',
    );
  });

  it('fulfill with a text body', () => {
    expectValidMutation(
      'fulfill',
      {
        url: ['*/api/user'],
        status: 200,
        contentType: 'application/json',
        body: '{"name":"test"}',
      },
      'FulfillResponse',
    );
  });
});

// --- Session management ---

describe('Page session management mutations', () => {
  it('reconnect with no options', () => {
    expectValidMutation('reconnect', {}, 'ReconnectionResponse');
  });

  it('reconnect with timeout', () => {
    expectValidMutation(
      'reconnect',
      {
        timeout: 60000,
      },
      'ReconnectionResponse',
    );
  });

  it('liveURL with no options', () => {
    expectValidMutation('liveURL', {}, 'LiveURLResponse');
  });

  it('liveURL with all options', () => {
    expectValidMutation(
      'liveURL',
      {
        timeout: 30000,
        interactable: false,
        type: 'jpeg',
        quality: 50,
        resizable: false,
        showBrowserInterface: true,
        compressed: false,
      },
      'LiveURLResponse',
    );
  });

  it('liveURL serializes legacy strings and rich cards with StringOrInstructions variables', () => {
    const common = {
      doneLabel: 'Continue',
      failLabel: 'Help',
      requesterName: 'Support',
    };
    const cases: LiveURLOptions[] = [
      {
        ...common,
        instructions: '**Sign in**',
        instructionsTitle: 'Login',
        steps: ['Enter code'],
        currentStep: 1,
        instructionsFormat: 'markdown',
      },
      {
        ...common,
        instructions: {
          layout: 'panel',
          format: 'markdown',
          title: 'Login',
          summary: '**Sign in**',
          steps: ['Enter code'],
          currentStep: 1,
        },
      },
      { instructions: { steps: ['Enter code'] } },
    ];
    for (const options of cases) {
      expectValidMutation(
        'liveURL',
        options as Record<string, unknown>,
        'LiveURLResponse',
      );
      const { query, variables } = buildOperation(
        'liveURL',
        options as Record<string, unknown>,
        selectionFor('LiveURLResponse'),
        ARG_TYPES.liveURL,
      );
      expect(query).toContain('$instructions: StringOrInstructions');
      expect(JSON.parse(JSON.stringify(variables))).toEqual(options);
    }
  });

  it('stopSessionRecording', () => {
    expectValidMutation(
      'stopSessionRecording',
      null,
      'StopSessionRecordingResponse',
    );
  });

  it('proxy with minimal options', () => {
    expectValidMutation(
      'proxy',
      {
        url: ['*'],
        country: 'US',
      },
      'ProxyResponse',
    );
  });

  it('proxy with external server', () => {
    expectValidMutation(
      'proxy',
      {
        url: ['*'],
        server: 'http://user:pass@proxy.example.com:8080',
      },
      'ProxyResponse',
    );
  });

  it('proxy with all filtering options', () => {
    expectValidMutation(
      'proxy',
      {
        country: 'BR',
        city: 'saopaulo',
        state: 'saopaulo',
        sticky: true,
        preset: 'px_gov01',
        method: ['GET', 'POST'],
        operator: 'and',
        type: ['document'],
        url: ['*example.com*'],
      },
      'ProxyResponse',
    );
  });

  it('solve with no options', () => {
    expectValidMutation('solve', {}, 'CaptchaResponse');
  });

  it('solve with all options', () => {
    expectValidMutation(
      'solve',
      {
        type: 'recaptcha',
        timeout: 60000,
        wait: true,
      },
      'CaptchaResponse',
    );
  });

  it('solveImageCaptcha with required args', () => {
    expectValidMutation(
      'solveImageCaptcha',
      {
        captchaSelector: 'img.captcha',
        inputSelector: 'input#captcha',
      },
      'CaptchaResponse',
    );
  });

  it('solveImageCaptcha with all options', () => {
    expectValidMutation(
      'solveImageCaptcha',
      {
        captchaSelector: 'img.captcha',
        inputSelector: 'input#captcha',
        timeout: 60000,
      },
      'CaptchaResponse',
    );
  });

  it('switchToWindow with no options', () => {
    expectValidMutation('switchToWindow', {}, 'SwitchWindowResponse');
  });

  it('switchToWindow with all options', () => {
    expectValidMutation(
      'switchToWindow',
      {
        url: 'https://popup.example.com/*',
        title: 'Popup',
        newest: true,
        timeout: 10000,
        waitUntil: 'load',
      },
      'SwitchWindowResponse',
    );
  });
});
