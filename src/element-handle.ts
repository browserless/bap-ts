import { BrowserQLError } from './errors.js';
import type { Page } from './page.js';
import type {
  ClickOptions,
  QuerySelectorOptions,
  TypeOptions,
} from './types/options.js';
import type {
  ClickResponse,
  HoverResponse,
  QuerySelectorResponse,
  SelectResponse,
  TypeResponse,
} from './types/responses.js';

// BrowserQL's source interpolation escapes quotes but not backslashes.
// URI encoding keeps nested selectors intact across that extra JS parse.
// JSON escapes lone UTF-16 surrogates before URI encoding can reject them.
function selectorLiteral(selector: string): string {
  return `JSON.parse(decodeURIComponent(${JSON.stringify(encodeURIComponent(JSON.stringify(selector)))}))`;
}

/** @internal BrowserQL accepts CSS first, then JavaScript on CSS syntax errors. */
export function selectorExpression(selector: string, all = false): string {
  const quoted = selectorLiteral(selector);
  return `(() => { try { return document.querySelector${all ? 'All' : ''}(${quoted}); } catch { return eval(${quoted}); } })()`;
}

/**
 * A handle to a matched element.
 *
 * Note: unlike puppeteer's live `ElementHandle`, the property getters
 * (`innerText`, `outerHTML`, …) return a **snapshot** captured when the handle
 * was created via `page.$()`. They do not re-query the DOM, so they won't
 * reflect later mutations. The action methods (`click`, `type`, `hover`,
 * `select`) and the scoped query methods (`$`, `$$`) always operate against the
 * live page.
 *
 * `innerHTML` and `outerHTML` are only captured when the query opted in with
 * `{ html: true }`; reading them otherwise throws rather than reporting a
 * serialized subtree that was never fetched as an absent one.
 */
export class ElementHandle {
  private readonly _selector: string;
  private readonly _properties: QuerySelectorResponse;
  private readonly _page: Page;

  /** @internal */
  constructor(page: Page, selector: string, properties: QuerySelectorResponse) {
    this._page = page;
    this._selector = selector;
    this._properties = properties;
  }

  /**
   * Read a field that the query only selects on opt-in. An unselected field is
   * absent from the GraphQL response rather than null, which is what separates
   * "you did not ask for this" from "the element genuinely has none".
   */
  #optionalHTML(name: 'innerHTML' | 'outerHTML'): string | null {
    // An unselected field is absent, so `undefined` here means "not requested".
    // A field that was selected and is genuinely empty comes back as `null`.
    const value = this._properties[name];
    if (value === undefined) {
      throw new BrowserQLError([
        {
          message: `${name} was not requested — pass { html: true } to the query that produced this handle.`,
        },
      ]);
    }
    return value;
  }

  /** The element's inner HTML. Requires `{ html: true }` on the query. */
  get innerHTML(): string | null {
    return this.#optionalHTML('innerHTML');
  }

  /** The element's visible text, when returned by BrowserQL. */
  get innerText(): string | null {
    return this._properties.innerText;
  }

  /** The element id, when present. */
  get id(): string | null {
    return this._properties.id;
  }

  /** The element class attribute, when present. */
  get className(): string | null {
    return this._properties.className;
  }

  /** The element local tag name. */
  get localName(): string | null {
    return this._properties.localName;
  }

  /** The element's outer HTML. Requires `{ html: true }` on the query. */
  get outerHTML(): string | null {
    return this.#optionalHTML('outerHTML');
  }

  /** The number of direct child elements. */
  get childElementCount(): number | null {
    return this._properties.childElementCount;
  }

  /** The selector used to create this handle. */
  get selector(): string {
    return this._selector;
  }

  /** Clicks the element using its original selector. */
  async click(options?: ClickOptions): Promise<ClickResponse> {
    return this._page.click(this._selector, options);
  }

  /** Hovers the element using its original selector. */
  async hover(): Promise<HoverResponse> {
    return this._page.hover(this._selector);
  }

  /** Types text into the element using its original selector. */
  async type(text: string, options?: TypeOptions): Promise<TypeResponse> {
    return this._page.type(this._selector, text, options);
  }

  /** Select option(s) on this element (it must be a `<select>`). */
  async select(...values: string[]): Promise<SelectResponse> {
    return this._page.select(this._selector, ...values);
  }

  /** Captures a screenshot of the element. */
  async screenshot(options?: { path?: string }): Promise<Uint8Array> {
    return this._page.screenshot({ selector: this._selector, ...options });
  }

  /** Reads the element's current text content. */
  async textContent(): Promise<string> {
    return this._page.$eval(this._selector);
  }

  /** Query for the first descendant matching `selector`, scoped to this element. */
  async $(
    selector: string,
    options?: QuerySelectorOptions,
  ): Promise<ElementHandle | null> {
    return this._page.$(
      `${selectorExpression(this._selector)}?.querySelector(${selectorLiteral(selector)})`,
      options,
    );
  }

  /** Query for all descendants matching `selector`, scoped to this element. */
  async $$(
    selector: string,
    options?: QuerySelectorOptions,
  ): Promise<ElementHandle[]> {
    return this._page.$$(
      `${selectorExpression(this._selector)}?.querySelectorAll(${selectorLiteral(selector)}) ?? []`,
      options,
    );
  }
}
