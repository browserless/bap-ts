import { readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import {
  parse,
  print,
  type ASTNode,
  type DirectiveNode,
  type DocumentNode,
  type EnumTypeDefinitionNode,
  type InputObjectTypeDefinitionNode,
  type ObjectTypeDefinitionNode,
  type FieldDefinitionNode,
  type InputValueDefinitionNode,
  type TypeNode,
} from 'graphql';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const SCHEMA_PATH = resolve(ROOT, 'src/mutations.graphql');
const TYPES_DIR = resolve(ROOT, 'src/types');
const GRAPHQL_DIR = resolve(ROOT, 'src/graphql');

// ── Configuration ──────────────────────────────────────────────────

/** Rename GraphQL enum types to different TS names */
const ENUM_NAME_OVERRIDES: Record<string, string> = {
  CountryType: 'CountryCode',
  CaptchaTypes: 'CaptchaType',
  OperatorTypes: 'OperatorType',
};

/**
 * Response-type TS-name overrides. Seeded with genuine renames; the
 * `Response`-suffix entries for types that collide with a mutation name (eg
 * `WaitForRequest` the type vs `waitForRequest` the mutation) are derived from
 * the schema after parsing — see {@link deriveResponseNameOverrides}.
 */
const RESPONSE_TYPE_OVERRIDES: Record<string, string> = {
  Headers: 'RequestHeader',
};

/**
 * Colliding response types kept un-suffixed for historical reasons (their bare
 * names are the public TS type names and are referenced as `responseType`
 * strings in tests/clients).
 */
const RESPONSE_RENAME_EXCLUDE = new Set(['WaitForFunction', 'WaitForEvent']);

/** Custom scalar → TS type mappings */
const SCALAR_MAP: Record<string, string> = {
  String: 'string',
  Int: 'number',
  Float: 'number',
  Boolean: 'boolean',
  FloatOrString: 'number | string',
  StringOrArray: 'string | string[]',
  StringOrInstructions:
    "string | { layout?: 'modal' | 'panel'; format?: 'text' | 'markdown'; title?: string; summary?: string; steps?: string[]; currentStep?: number }",
};

/** Types to exclude from generation entirely */
const EXCLUDED_TYPES = new Set(['VerifyResponse', 'VerifyTypes']);

/** Mutation names to exclude from options generation */
const EXCLUDED_MUTATIONS = new Set([
  'if',
  'ifnot',
  'verify',
  'title',
  'url',
  'stopSessionRecording',
]);

/**
 * Positional-arg overrides. By default the positional args of a mutation are
 * derived from the schema — every required (NonNull) scalar arg becomes a
 * leading positional param and is dropped from the options interface (see
 * {@link positionalsFor}). This map only lists the exceptions where that
 * heuristic is wrong:
 *
 * - `viewport`: width/height are required but stay in the options object to
 *   keep the puppeteer-style `setViewport({ width, height })` signature.
 * - `evaluate`: `content` is optional in the schema (you may pass `url`
 *   instead) but the hand-written method treats it as the positional arg.
 * - `solveImageCaptcha`: required selectors stay in the options object (it has
 *   no positional params).
 */
const POSITIONAL_ARGS: Record<string, Set<string>> = {
  viewport: new Set([]),
  evaluate: new Set(['content']),
  solveImageCaptcha: new Set([]),
  // `hover` selector is optional in the schema but promoted to a positional
  // param (and dropped from HoverOptions) to match puppeteer's `hover(selector)`.
  hover: new Set(['selector']),
};

/**
 * Client-only properties injected into options interfaces.
 * These do NOT come from GraphQL but are needed in the TS client.
 */
const CLIENT_ONLY_PROPS: Record<string, string[]> = {
  GotoOptions: [
    '/** Request remote IP/port fields. Enable only when the target BQL schema supports them. */',
    'remoteResponseMetadata?: boolean;',
  ],
  ResponseFilterOptions: [
    '/** Request each response body. Off by default — bodies are the largest thing BrowserQL can put on the wire. */',
    'body?: boolean;',
    '/** Request the `base64Encoded` body flag, implying `body`. Enable only when the target BQL schema supports it. */',
    'bodyEncoding?: boolean;',
  ],
  QuerySelectorOptions: [
    "/** Request each match's `innerHTML` and `outerHTML`. Off by default — a serialized subtree per match is expensive when only the actions are wanted. */",
    'html?: boolean;',
  ],
  ScreenshotOptions: ['path?: string;'],
  PDFOptions: ['path?: string;'],
  AddScriptTagOptions: [
    '/** Read JavaScript from this local file before sending the mutation. Node.js only. */',
    'path?: string;',
  ],
  AddStyleTagOptions: [
    '/** Read CSS from this local file before sending the mutation. Node.js only. */',
    'path?: string;',
  ],
  WaitForFunctionOptions: [
    '/** Resolve after an async predicate promise settles, regardless of its return value. */',
    'completeOnPromiseResolution?: boolean;',
  ],
  WaitForResponseOptions: ['timeout?: number;'],
};

/**
 * Entirely client-only interfaces (not generated from GraphQL).
 */
const CLIENT_ONLY_INTERFACES: Record<string, string> = {
  SendOptions: `export interface SendOptions {
  variables?: Record<string, unknown>;
  timeout?: number;
}`,
  ConnectOptions: `export interface ConnectOptions {
  /**
   * The BrowserQL WebSocket endpoint to connect to. Optional when a custom
   * \`transport\` is supplied, since the transport owns the connection.
   */
  browserWSEndpoint?: string;
  token?: string;
  /**
   * Client-side deadline in ms for operations without a per-call \`timeout\`.
   * Also the dial deadline unless \`connectTimeout\` overrides it. Defaults to
   * 30000; \`0\` or a negative value disables it.
   *
   * This doesn't change BrowserQL's 30000 ms operation default. Use
   * \`page.preferences({ timeout })\` to change the session default, or pass a
   * per-call \`timeout\`. For timeout-bearing operations without an override,
   * an enabled client deadline uses the higher of the connect and session
   * values, plus 5000 ms.
   *
   * Exception: BrowserQL has no default limit for \`solve()\`, so without a
   * per-call \`timeout\` the SDK sends that deadline as the solve's limit and
   * waits another 5000 ms.
   */
  timeout?: number;
  /**
   * Deadline for opening the WebSocket, in ms. Defaults to \`timeout\`; \`0\` or a
   * negative value means no deadline. Set it when operations are long but a
   * queued session should fail fast — a large \`timeout\` would otherwise make
   * \`newPage()\` wait that long for a worker.
   */
  connectTimeout?: number;
  /**
   * Override the built-in WebSocket with your own transport (puppeteer-style).
   * Called once per Browser.newPage with the endpoint URL; must resolve a
   * ConnectionTransport that is already open. See {@link TransportFactory}.
   */
  transport?: TransportFactory;
}`,
};

/** Map mutation name → TS options interface name */
function optionsName(mutationName: string): string {
  const map: Record<string, string> = {
    goto: 'GotoOptions',
    back: 'NavigationOptions',
    forward: 'NavigationOptions',
    reload: 'NavigationOptions',
    content: 'SetContentOptions',
    click: 'ClickOptions',
    hover: 'HoverOptions',
    scroll: 'ScrollOptions',
    type: 'TypeOptions',
    checkbox: 'CheckboxOptions',
    select: 'SelectOptions',
    screenshot: 'ScreenshotOptions',
    pdf: 'PDFOptions',
    html: 'HTMLOptions',
    text: 'TextOptions',
    querySelector: 'QuerySelectorOptions',
    querySelectorAll: 'QuerySelectorOptions',
    mapSelector: 'MapSelectorOptions',
    waitForSelector: 'WaitForSelectorOptions',
    waitForNavigation: 'WaitForNavigationOptions',
    waitForRequest: 'WaitForRequestOptions',
    waitForResponse: 'WaitForResponseOptions',
    waitForTimeout: 'WaitForTimeoutOptions',
    viewport: 'ViewportOptions',
    cookies: 'SetCookieOptions',
    setExtraHTTPHeaders: 'SetExtraHTTPHeadersOptions',
    evaluate: 'EvaluateOptions',
    request: 'RequestFilterOptions',
    response: 'ResponseFilterOptions',
    reject: 'RejectOptions',
    reconnect: 'ReconnectOptions',
    liveURL: 'LiveURLOptions',
    preferences: 'PreferencesOptions',
    proxy: 'ProxyOptions',
    solve: 'SolveOptions',
    solveImageCaptcha: 'SolveImageCaptchaOptions',
    javaScriptEnabled: 'JavaScriptEnabledOptions',
    switchToWindow: 'SwitchToWindowOptions',
  };
  return (
    map[mutationName] ||
    `${mutationName[0].toUpperCase()}${mutationName.slice(1)}Options`
  );
}

/**
 * Mutations with no SDK surface at all (control-flow / deprecated constructs
 * that don't map to a single Page method).
 */
const PAGE_EXCLUDED = new Set(['if', 'ifnot', 'verify']);

/**
 * Mutations whose Page method is hand-written in src/page.ts because the
 * ergonomic signature can't be expressed declaratively: varargs, `string |
 * Options` unions, function serialization, Record→input-array transforms, or
 * non-arg unit remaps. The hand-written method overrides the (absent) generated
 * one via subclassing, so codegen skips these entirely. Note `cookies` is NOT
 * here: its reader `cookies()` is generated; only the `setCookie` writer is
 * hand-written (and lives under a different method name, so no collision).
 */
const PAGE_MANUAL = new Set([
  'select',
  'setExtraHTTPHeaders',
  'evaluate',
  // Both translate the client-only `html` flag into an OPTIONAL_FIELDS opt-in,
  // which the declarative emitter has no way to express.
  'querySelector',
  'querySelectorAll',
  'waitForFunction',
  'waitForRequest',
  'waitForResponse',
  'waitForTimeout',
  'addScriptTag',
  'addStyleTag',
]);

/**
 * Mutations whose generated method returns `T | null`. The GraphQL schema marks
 * every mutation return nullable, but the client historically narrows most to
 * non-null and keeps `| null` only for the navigation/auth set below.
 */
const NULLABLE_RETURNS = new Set([
  'goto',
  'back',
  'forward',
  'reload',
  'content',
  'authenticate',
]);

/** Response field to extract when a method returns a scalar/array, not the object. */
interface Unwrap {
  field: string;
  type: string;
  fallback: string;
}

interface MethodSpec {
  /** Emitted method name (defaults to the mutation name). */
  method: string;
  /** Arg names promoted to leading positional params, in order. */
  positional?: string[];
  /** Constant arg values injected into the operation (eg `checked: true`). */
  inject?: Record<string, string>;
  /** Emit an `options?` param. Defaults to true; set false for no-option methods. */
  options?: boolean;
  /** Drop these arg names from the options type via `Omit<…>`. */
  optionsOmit?: string[];
  /**
   * Return a single response field instead of the whole object. Set `true` to
   * derive the field/type/fallback from the response type (valid when it has
   * exactly one non-`time` field); pass an {@link Unwrap} to override.
   */
  unwrap?: Unwrap | true;
  /** base64 → Uint8Array (+ optional file write via `path`). */
  buffer?: boolean;
  /** Extra prose appended to the generated JSDoc (eg puppeteer-divergence notes). */
  note?: string;
}

/**
 * Per-mutation method shape. Mutations absent here get a single passthrough
 * method named after the mutation (all args via the options object). List
 * returns are detected from the schema, so they need no flag.
 */
const METHOD_SPECS: Record<string, MethodSpec[]> = {
  closeLiveURL: [
    { method: 'closeLiveURL', positional: ['liveURLId'], options: false },
  ],
  // Navigation
  goto: [{ method: 'goto', positional: ['url'] }],
  back: [{ method: 'goBack' }],
  forward: [{ method: 'goForward' }],
  reload: [{ method: 'reload' }],
  content: [{ method: 'setContent', positional: ['html'] }],
  // Interaction
  click: [{ method: 'click', positional: ['selector'] }],
  type: [{ method: 'type', positional: ['selector', 'text'] }],
  checkbox: [
    { method: 'check', positional: ['selector'], inject: { checked: 'true' } },
    {
      method: 'uncheck',
      positional: ['selector'],
      inject: { checked: 'false' },
    },
  ],
  loadSecret: [
    { method: 'loadSecret', positional: ['ref'], optionsOmit: ['ref'] },
  ],
  // Content extraction
  html: [
    { method: 'html' },
    { method: 'content', options: false, unwrap: true },
  ],
  text: [
    { method: 'text' },
    {
      method: '$eval',
      positional: ['selector'],
      options: false,
      unwrap: true,
      note: "Browser Automation Protocol divergence: unlike puppeteer's `$eval(selector, pageFunction)`, this returns the matched element's text content and takes no page-function argument.",
    },
  ],
  // Interaction (hover: selector promoted to positional for puppeteer parity)
  hover: [{ method: 'hover', positional: ['selector'] }],
  title: [{ method: 'title', options: false, unwrap: true }],
  url: [{ method: 'url', options: false, unwrap: true }],
  cookies: [{ method: 'cookies', options: false, unwrap: true }],
  // Screenshots / PDF (buffer methods auto-detected from the `base64` response field)
  screenshot: [{ method: 'screenshot' }],
  pdf: [{ method: 'pdf' }],
  // Selectors. `querySelector`/`querySelectorAll` are in PAGE_MANUAL — their
  // ElementHandle wrapping is hand-written in page.ts, so they have no spec here.
  mapSelector: [
    { method: 'mapSelector', positional: ['selector'] },
    {
      method: '$$eval',
      positional: ['selector'],
      note: "Browser Automation Protocol divergence: unlike puppeteer's `$$eval(selector, pageFunction)`, this delegates to `mapSelector` and returns structured `MapSelectorResponse[]`, not a page-function result.",
    },
  ],
  // Network (list-returning)
  request: [{ method: 'request' }],
  response: [{ method: 'response' }],
  // Page settings
  userAgent: [
    { method: 'setUserAgent', positional: ['userAgent'], options: false },
  ],
  viewport: [{ method: 'setViewport' }],
  javaScriptEnabled: [
    { method: 'setJavaScriptEnabled', positional: ['enabled'], options: false },
  ],
  emulateMediaType: [
    { method: 'emulateMediaType', positional: ['type'], options: false },
  ],
  authenticate: [
    { method: 'authenticate', positional: ['username', 'password'] },
  ],
  // Waits
  waitForSelector: [{ method: 'waitForSelector', positional: ['selector'] }],
  waitForFunction: [{ method: 'waitForFunction', positional: ['fn'] }],
  waitForEvent: [{ method: 'waitForEvent', positional: ['event'] }],
  watchEvent: [{ method: 'watchEvent', positional: ['event'], options: false }],
  // Session
  stopSessionRecording: [{ method: 'stopSessionRecording', options: false }],
};

/**
 * Per-type omissions: fields kept out of the default selection set, grouped by
 * the client option that adds them back. Two reasons a field lands here.
 *
 * **Unsupported** — the field is in this schema but not in every deployed BQL
 * version, and selecting it there is a validation error that kills the whole
 * operation.
 *
 * **Expensive** — the field is valid everywhere but ships a payload most
 * callers never read. `response.body` carries the bytes of every matched
 * response (script bundles, stylesheets, base64 images); `querySelector`'s
 * `innerHTML`/`outerHTML` carry each matched element's serialized subtree, even
 * when the caller only wanted to click it. Both are paid on the wire and again
 * in JSON parsing, on every call, by default.
 *
 * Each group is emitted to `OPTIONAL_FIELDS` so {@link Page} can append it to
 * the base selection at call time. Composing at the callsite is what lets two
 * opt-ins on one type (`body` and `bodyEncoding`) combine, instead of needing a
 * pre-baked selection string per combination.
 */
const OPTIONAL_FIELDS: Record<string, Record<string, string[]>> = {
  ClickResponse: { navigation: ['navigation'] },
  HTTPResponse: { remoteMetadata: ['ip', 'port'] },
  // `bodyEncoding` names the body it describes: the flag is meaningless
  // without it, so the dependency lives in the metadata rather than in each
  // caller. Groups are deduplicated on composition, so asking for both is safe.
  ResponseResponse: {
    body: ['body'],
    bodyEncoding: ['body', 'base64Encoded'],
  },
  QuerySelectorResponse: { html: ['innerHTML', 'outerHTML'] },
};

/** Every field of `typeName` that some {@link OPTIONAL_FIELDS} group owns. */
function optionalFieldsOf(typeName: string): Set<string> {
  return new Set(Object.values(OPTIONAL_FIELDS[typeName] ?? {}).flat());
}

/**
 * Mutations that share an options interface.
 * Second and subsequent ones sharing the same interface name should be skipped.
 */
const SHARED_OPTIONS: Record<string, string> = {
  back: 'NavigationOptions',
  forward: 'NavigationOptions',
  reload: 'NavigationOptions',
  querySelectorAll: 'QuerySelectorOptions',
};

// ── Parsing ────────────────────────────────────────────────────────

const schemaSource = readFileSync(SCHEMA_PATH, 'utf-8');
const doc: DocumentNode = parse(schemaSource);

const enums: EnumTypeDefinitionNode[] = [];
const inputs: InputObjectTypeDefinitionNode[] = [];
const responseTypes: ObjectTypeDefinitionNode[] = [];
let mutationType: ObjectTypeDefinitionNode | undefined;
let subscriptionType: ObjectTypeDefinitionNode | undefined;

for (const def of doc.definitions) {
  if (def.kind === 'EnumTypeDefinition') {
    if (!EXCLUDED_TYPES.has(def.name.value)) {
      enums.push(def);
    }
  } else if (def.kind === 'InputObjectTypeDefinition') {
    inputs.push(def);
  } else if (def.kind === 'ObjectTypeDefinition') {
    if (def.name.value === 'Mutation') {
      mutationType = def;
    } else if (def.name.value === 'Subscription') {
      // Handled by generateSubscriptions/generateEventMap, not emitted as a
      // response interface (its fields are event streams, not a payload shape).
      subscriptionType = def;
    } else if (
      def.name.value !== 'Query' &&
      !EXCLUDED_TYPES.has(def.name.value)
    ) {
      responseTypes.push(def);
    }
  }
}

/**
 * Append `Response` to response-type names that collide with a mutation name
 * (so `type WaitForRequest` becomes `WaitForRequestResponse`, distinct from the
 * `waitForRequest` mutation), skipping manual renames and historical
 * exclusions. Mutates {@link RESPONSE_TYPE_OVERRIDES} in place.
 */
function deriveResponseNameOverrides(): void {
  const mutationFieldNames = new Set(
    (mutationType?.fields || []).map((f) => f.name.value),
  );
  for (const rt of responseTypes) {
    const name = rt.name.value;
    if (name in RESPONSE_TYPE_OVERRIDES) continue;
    if (RESPONSE_RENAME_EXCLUDE.has(name)) continue;
    const asMutation = name[0].toLowerCase() + name.slice(1);
    if (mutationFieldNames.has(asMutation)) {
      RESPONSE_TYPE_OVERRIDES[name] = `${name}Response`;
    }
  }
}

deriveResponseNameOverrides();

// ── Helpers ────────────────────────────────────────────────────────

/** Resolve a GraphQL type name to its TS name for response context */
function resolveResponseTypeName(gqlName: string): string {
  if (SCALAR_MAP[gqlName]) return SCALAR_MAP[gqlName];
  if (ENUM_NAME_OVERRIDES[gqlName]) return ENUM_NAME_OVERRIDES[gqlName];
  if (RESPONSE_TYPE_OVERRIDES[gqlName]) return RESPONSE_TYPE_OVERRIDES[gqlName];
  return gqlName;
}

/** Resolve a GraphQL type name to its TS name for input/options context */
function resolveInputTypeName(gqlName: string): string {
  if (SCALAR_MAP[gqlName]) return SCALAR_MAP[gqlName];
  if (ENUM_NAME_OVERRIDES[gqlName]) return ENUM_NAME_OVERRIDES[gqlName];
  return gqlName;
}

/** Check if a type resolves to a scalar (not an object/enum reference that needs import) */
function isScalar(gqlName: string): boolean {
  return gqlName in SCALAR_MAP;
}

/**
 * Required (NonNull) scalar args become leading positional params by default,
 * in schema declaration order, and are dropped from the options interface.
 */
function derivePositionals(field: FieldDefinitionNode): Set<string> {
  const s = new Set<string>();
  for (const a of field.arguments || []) {
    const { typeName, isNonNull, isList } = unwrapType(a.type);
    if (isNonNull && !isList && isScalar(typeName)) s.add(a.name.value);
  }
  return s;
}

/** Positional args for a mutation: explicit {@link POSITIONAL_ARGS} override, else derived. */
function positionalsFor(field: FieldDefinitionNode): Set<string> {
  return POSITIONAL_ARGS[field.name.value] ?? derivePositionals(field);
}

/** Unwrap a TypeNode to get { typeName, isList, isNonNull, innerNonNull } */
function unwrapType(t: TypeNode): {
  typeName: string;
  isList: boolean;
  isNonNull: boolean;
  innerNonNull: boolean;
} {
  let isNonNull = false;
  let isList = false;
  let innerNonNull = false;
  let current = t;

  if (current.kind === 'NonNullType') {
    isNonNull = true;
    current = current.type;
  }

  if (current.kind === 'ListType') {
    isList = true;
    current = current.type;
    if (current.kind === 'NonNullType') {
      innerNonNull = true;
      current = current.type;
    }
  }

  if (current.kind === 'NamedType') {
    return { typeName: current.name.value, isList, isNonNull, innerNonNull };
  }

  throw new Error(`Unexpected type structure: ${JSON.stringify(t)}`);
}

/**
 * Format a TS type string for a response field.
 * Nullable fields → `T | null`, required fields → `T`.
 */
function formatResponseType(t: TypeNode): string {
  const { typeName, isList, isNonNull } = unwrapType(t);
  const resolved = resolveResponseTypeName(typeName);

  let base: string;
  if (isList) {
    base = `${resolved}[]`;
  } else {
    base = resolved;
  }

  return isNonNull ? base : `${base} | null`;
}

/** Render a GraphQL TypeNode back to its SDL string, eg `String!`, `[Method!]` */
function renderGraphQLType(t: TypeNode): string {
  if (t.kind === 'NonNullType') return `${renderGraphQLType(t.type)}!`;
  if (t.kind === 'ListType') return `[${renderGraphQLType(t.type)}]`;
  return t.name.value;
}

/**
 * Format a TS type string for an input/options field.
 * Non-required fields are optional (`field?: T`), required ones are `field: T`.
 */
function formatInputType(t: TypeNode): string {
  const { typeName, isList } = unwrapType(t);
  const resolved = resolveInputTypeName(typeName);

  if (isList) {
    return `${resolved}[]`;
  }
  return resolved;
}

// ── Documentation helpers ──────────────────────────────────────────

interface Described {
  description?: { value: string } | null;
}
interface MaybeDirectives {
  directives?: ReadonlyArray<DirectiveNode>;
}

/** Trimmed description text for a node, or undefined when absent. */
function descOf(node: Described): string | undefined {
  const v = node.description?.value?.trim();
  return v ? v : undefined;
}

/**
 * The lead prose of a description: everything up to the first usage example,
 * code fence, or "Field Definition" marker. Mutation descriptions embed long
 * GraphQL examples that aren't meaningful as TS-method docs, so we keep only
 * the explanatory summary.
 */
function leadProse(desc: string | undefined): string | undefined {
  if (!desc) return undefined;
  const markers = [
    '```',
    '**Usage Example',
    '**Field Definition',
    '**Simple Example',
    '**Advanced',
    'Simple Example',
    'Advanced Example',
    'Example (',
    '**Usage',
    '**Example',
  ];
  let cut = desc.length;
  for (const m of markers) {
    const i = desc.indexOf(m);
    if (i !== -1 && i < cut) cut = i;
  }
  const s = desc.slice(0, cut).trim();
  return s ? s : undefined;
}

/** `@deprecated` reason for a node, or undefined if not deprecated. */
function deprecationOf(node: MaybeDirectives): string | undefined {
  const d = node.directives?.find((x) => x.name.value === 'deprecated');
  if (!d) return undefined;
  const reason = d.arguments?.find((a) => a.name.value === 'reason');
  if (reason && reason.value.kind === 'StringValue') return reason.value.value;
  return '';
}

/** Short, single-line rendering of an arg's default value, or undefined. */
function defaultOf(node: InputValueDefinitionNode): string | undefined {
  if (!node.defaultValue) return undefined;
  const rendered = print(node.defaultValue as ASTNode)
    .replace(/\s+/g, ' ')
    .trim();
  // Skip noisy multi-item defaults (eg CleanInput's selector/regex lists).
  if (rendered.length > 60) return undefined;
  return rendered;
}

/**
 * Emit a JSDoc comment block at the given indent. Returns [] when there is
 * nothing to document. A lone single-line summary collapses to `/** … *\/`.
 */
function jsdocBlock(
  indent: string,
  summary: string | undefined,
  tags: string[] = [],
): string[] {
  const sumLines = (summary ?? '')
    .split('\n')
    .map((l) => l.replace(/\*\//g, '*​/').trimEnd());
  while (sumLines.length && !sumLines[0].trim()) sumLines.shift();
  while (sumLines.length && !sumLines[sumLines.length - 1].trim())
    sumLines.pop();

  if (!sumLines.length && !tags.length) return [];
  if (sumLines.length <= 1 && !tags.length) {
    return [`${indent}/** ${sumLines[0] ?? ''} */`];
  }

  const out = [`${indent}/**`];
  for (const l of sumLines) out.push(`${indent} *${l ? ` ${l}` : ''}`);
  if (sumLines.length && tags.length) out.push(`${indent} *`);
  for (const t of tags) out.push(`${indent} * ${t}`);
  out.push(`${indent} */`);
  return out;
}

/** Build `@default`/`@deprecated` tags for an input/arg field. */
function fieldTags(node: InputValueDefinitionNode): string[] {
  const tags: string[] = [];
  const def = defaultOf(node);
  if (def !== undefined) tags.push(`@default ${def}`);
  const dep = deprecationOf(node);
  if (dep !== undefined) tags.push(dep ? `@deprecated ${dep}` : '@deprecated');
  return tags;
}

// ── Enum imports tracking ──────────────────────────────────────────

/** Collect all enum names (using their TS names) */
const allEnumTSNames = new Set(
  enums.map((e) => ENUM_NAME_OVERRIDES[e.name.value] || e.name.value),
);

/** Collect all input type names */
const allInputNames = new Set(inputs.map((i) => i.name.value));

/** Collect all response type TS names */
const allResponseTSNames = new Set(
  responseTypes.map(
    (r) => RESPONSE_TYPE_OVERRIDES[r.name.value] || r.name.value,
  ),
);

/** Response type definitions keyed by their resolved TS name. */
const responseTypeByTSName = new Map<string, ObjectTypeDefinitionNode>();
for (const rt of responseTypes) {
  responseTypeByTSName.set(
    RESPONSE_TYPE_OVERRIDES[rt.name.value] || rt.name.value,
    rt,
  );
}

/** Mutation field definitions keyed by name. */
const mutationFieldByName = new Map<string, FieldDefinitionNode>();
for (const f of mutationType?.fields || [])
  mutationFieldByName.set(f.name.value, f);

/** Resolved TS names of response types carrying a `base64` field (→ Uint8Array methods). */
const bufferResponseTSNames = new Set(
  responseTypes
    .filter((rt) => (rt.fields || []).some((f) => f.name.value === 'base64'))
    .map((rt) => RESPONSE_TYPE_OVERRIDES[rt.name.value] || rt.name.value),
);

/**
 * Derive the {@link Unwrap} for a response type that exposes a single
 * meaningful field (everything but the ubiquitous `time`). Used by methods
 * declaring `unwrap: true` so the field name, TS type, and empty fallback don't
 * have to be hand-written.
 */
function deriveUnwrap(respTs: string): Unwrap {
  const rt = responseTypeByTSName.get(respTs);
  if (!rt)
    throw new Error(`Cannot derive unwrap: unknown response type ${respTs}`);
  const fields = (rt.fields || []).filter(
    (f) => !(f.arguments && f.arguments.length > 0) && f.name.value !== 'time',
  );
  if (fields.length !== 1) {
    throw new Error(
      `Cannot derive unwrap for ${respTs}: expected exactly one non-'time' field, got ${fields.length}`,
    );
  }
  const f = fields[0];
  const { typeName, isList } = unwrapType(f.type);
  const resolved = resolveResponseTypeName(typeName);
  const type = isList ? `${resolved}[]` : resolved;
  const fallback = isList
    ? '[]'
    : resolved === 'string'
      ? "''"
      : resolved === 'number'
        ? '0'
        : resolved === 'boolean'
          ? 'false'
          : 'null';
  return { field: f.name.value, type, fallback };
}

// ── Generate enums.ts ──────────────────────────────────────────────

function generateEnums(): string {
  const lines: string[] = [];

  // Sort enums: put CountryCode (CountryType) last since it's large
  const sorted = [...enums].sort((a, b) => {
    const aName = ENUM_NAME_OVERRIDES[a.name.value] || a.name.value;
    const bName = ENUM_NAME_OVERRIDES[b.name.value] || b.name.value;
    if (aName === 'CountryCode') return 1;
    if (bName === 'CountryCode') return -1;
    return aName.localeCompare(bName);
  });

  for (const e of sorted) {
    const tsName = ENUM_NAME_OVERRIDES[e.name.value] || e.name.value;
    const values = (e.values || []).map((v) => v.name.value);

    for (const docLine of jsdocBlock('', descOf(e))) lines.push(docLine);

    // CountryCode gets compact formatting (multiple per line)
    if (tsName === 'CountryCode') {
      lines.push(`export type ${tsName} =`);
      const chunks: string[] = [];
      for (let i = 0; i < values.length; i += 10) {
        const chunk = values.slice(i, i + 10);
        chunks.push('  | ' + chunk.map((v) => `'${v}'`).join(' | '));
      }
      lines.push(chunks.join('\n') + ';');
    } else {
      lines.push(`export type ${tsName} =`);
      lines.push(values.map((v) => `  | '${v}'`).join('\n') + ';');
    }

    lines.push('');
  }

  // Remove trailing blank line
  if (lines[lines.length - 1] === '') lines.pop();

  return lines.join('\n') + '\n';
}

// ── Generate inputs.ts ─────────────────────────────────────────────

function generateInputs(): string {
  const lines: string[] = [];
  const enumImports = new Set<string>();
  const inputImports = new Set<string>();

  // Collect imports needed
  for (const inp of inputs) {
    for (const field of inp.fields || []) {
      const { typeName } = unwrapType(field.type);
      const resolvedName = resolveInputTypeName(typeName);
      if (allEnumTSNames.has(resolvedName)) {
        enumImports.add(resolvedName);
      }
      // Check if it references another input type
      if (allInputNames.has(typeName) && typeName !== inp.name.value) {
        inputImports.add(typeName);
      }
    }
  }

  if (enumImports.size > 0) {
    const sorted = [...enumImports].sort();
    lines.push(`import type { ${sorted.join(', ')} } from './enums.js';`);
    lines.push('');
  }

  for (const inp of inputs) {
    for (const docLine of jsdocBlock('', descOf(inp))) lines.push(docLine);
    lines.push(`export interface ${inp.name.value} {`);
    for (const field of inp.fields || []) {
      const { isNonNull } = unwrapType(field.type);
      const tsType = formatInputType(field.type);
      const optional = isNonNull ? '' : '?';
      for (const docLine of jsdocBlock('  ', descOf(field), fieldTags(field))) {
        lines.push(docLine);
      }
      lines.push(`  ${field.name.value}${optional}: ${tsType};`);
    }
    lines.push('}');
    lines.push('');
  }

  if (lines[lines.length - 1] === '') lines.pop();

  return lines.join('\n') + '\n';
}

// ── Generate responses.ts ──────────────────────────────────────────

function generateResponses(): string {
  const lines: string[] = [];
  const enumImports = new Set<string>();
  const selfRefs = new Set<string>(); // response types referenced by other response types

  // First pass: collect all referenced types to determine imports
  for (const rt of responseTypes) {
    for (const field of rt.fields || []) {
      // Skip parameterized fields (those with arguments) in generation
      if (field.arguments && field.arguments.length > 0) continue;

      const { typeName } = unwrapType(field.type);
      const resolvedName = resolveResponseTypeName(typeName);
      if (allEnumTSNames.has(resolvedName)) {
        enumImports.add(resolvedName);
      }
      if (
        allResponseTSNames.has(resolvedName) &&
        resolvedName !==
          (RESPONSE_TYPE_OVERRIDES[rt.name.value] || rt.name.value)
      ) {
        selfRefs.add(resolvedName);
      }
    }
  }

  if (enumImports.size > 0) {
    const sorted = [...enumImports].sort();
    lines.push(`import type { ${sorted.join(', ')} } from './enums.js';`);
    lines.push('');
  }

  for (const rt of responseTypes) {
    const tsName = RESPONSE_TYPE_OVERRIDES[rt.name.value] || rt.name.value;
    for (const docLine of jsdocBlock('', descOf(rt))) lines.push(docLine);
    lines.push(`export interface ${tsName} {`);

    for (const field of rt.fields || []) {
      // Skip parameterized fields (like MapSelectorResponse.attribute, MapSelectorResponse.mapSelector)
      if (field.arguments && field.arguments.length > 0) continue;

      const tsType = formatResponseType(field.type);
      const dep = deprecationOf(field);
      const tags =
        dep !== undefined ? [dep ? `@deprecated ${dep}` : '@deprecated'] : [];
      for (const docLine of jsdocBlock('  ', descOf(field), tags))
        lines.push(docLine);
      // An opt-in field is absent from the response unless the caller asked for
      // it, so it is genuinely optional. Declaring it required would let
      // `response()[0].body` type-check and read `undefined` at runtime — and
      // would leave callers of the old always-selected behavior no compiler
      // signal that they now have to opt in.
      const optional = optionalFieldsOf(rt.name.value).has(field.name.value)
        ? '?'
        : '';
      lines.push(`  ${field.name.value}${optional}: ${tsType};`);
    }

    lines.push('}');
    lines.push('');
  }

  if (lines[lines.length - 1] === '') lines.pop();

  return lines.join('\n') + '\n';
}

// ── Generate options.ts ────────────────────────────────────────────

function generateOptions(): string {
  if (!mutationType) throw new Error('No Mutation type found in schema');

  const lines: string[] = [];
  const enumImports = new Set<string>();
  const inputTypeImports = new Set<string>();

  // First pass: collect imports needed
  for (const field of mutationType.fields || []) {
    if (EXCLUDED_MUTATIONS.has(field.name.value)) continue;
    if (!field.arguments || field.arguments.length === 0) continue;

    const positionals = positionalsFor(field);

    for (const arg of field.arguments) {
      if (positionals.has(arg.name.value)) continue;

      const { typeName } = unwrapType(arg.type);
      const resolved = resolveInputTypeName(typeName);
      if (allEnumTSNames.has(resolved)) {
        enumImports.add(resolved);
      }
      if (allInputNames.has(typeName)) {
        inputTypeImports.add(typeName);
      }
    }
  }

  // Build import lines
  if (enumImports.size > 0) {
    const sorted = [...enumImports].sort();
    lines.push(`import type {`);
    for (const name of sorted) {
      lines.push(`  ${name},`);
    }
    lines.push(`} from './enums.js';`);
  }

  if (inputTypeImports.size > 0) {
    const sorted = [...inputTypeImports].sort();
    lines.push(`import type { ${sorted.join(', ')} } from './inputs.js';`);
  }

  // Client-only: ConnectOptions references the transport override type.
  lines.push(`import type { TransportFactory } from '../transport.js';`);
  lines.push('');

  // Track already-emitted interface names to handle shared options
  const emittedInterfaces = new Set<string>();

  for (const field of mutationType.fields || []) {
    if (EXCLUDED_MUTATIONS.has(field.name.value)) continue;
    if (!field.arguments || field.arguments.length === 0) continue;

    const ifaceName = optionsName(field.name.value);

    // Skip if this mutation shares an options interface that was already emitted
    if (field.name.value in SHARED_OPTIONS) {
      if (emittedInterfaces.has(ifaceName)) continue;
    }

    // Skip if no remaining args after removing positionals
    const positionals = positionalsFor(field);
    const optionArgs = (field.arguments || []).filter(
      (a) => !positionals.has(a.name.value),
    );

    // Special case: waitForTimeout has only positional args, skip options
    if (optionArgs.length === 0) continue;

    emittedInterfaces.add(ifaceName);

    lines.push(`export interface ${ifaceName} {`);

    for (const arg of optionArgs) {
      const { isNonNull } = unwrapType(arg.type);
      const tsType = formatInputType(arg.type);
      const optional = isNonNull ? '' : '?';
      for (const docLine of jsdocBlock('  ', descOf(arg), fieldTags(arg))) {
        lines.push(docLine);
      }
      lines.push(`  ${arg.name.value}${optional}: ${tsType};`);
    }

    // Inject client-only props if any
    if (CLIENT_ONLY_PROPS[ifaceName]) {
      for (const prop of CLIENT_ONLY_PROPS[ifaceName]) {
        lines.push(`  ${prop}`);
      }
    }

    lines.push('}');
    lines.push('');
  }

  // Add client-only interfaces
  for (const [, iface] of Object.entries(CLIENT_ONLY_INTERFACES)) {
    lines.push(iface);
    lines.push('');
  }

  if (lines[lines.length - 1] === '') lines.pop();

  return lines.join('\n') + '\n';
}

// ── Generate mutations.ts (RESPONSE_FIELDS) ────────────────────────

/** Map of GraphQL response-type name → its definition (for nested recursion). */
const gqlTypeMap = new Map<string, ObjectTypeDefinitionNode>();
for (const rt of responseTypes) {
  gqlTypeMap.set(rt.name.value, rt);
}

/**
 * Build a GraphQL selection set for a response type. Nested object types
 * recurse into `{ subfields }`; parameterized and {@link OPTIONAL_FIELDS}
 * fields are dropped. Callers add the optional groups back at runtime via
 * `OPTIONAL_FIELDS`, so this only ever emits the base.
 */
function buildFieldString(typeDef: ObjectTypeDefinitionNode): string {
  const omit = optionalFieldsOf(typeDef.name.value);
  const parts: string[] = [];
  for (const field of typeDef.fields || []) {
    // Skip parameterized fields (those with arguments) and omitted fields.
    if (field.arguments && field.arguments.length > 0) continue;
    if (omit.has(field.name.value)) continue;

    const { typeName } = unwrapType(field.type);

    // Check if this is a nested response type
    const nested = gqlTypeMap.get(typeName);
    if (
      nested &&
      !isScalar(typeName) &&
      !allEnumTSNames.has(resolveResponseTypeName(typeName))
    ) {
      const subFields = buildFieldString(nested);
      parts.push(`${field.name.value} { ${subFields} }`);
    } else {
      parts.push(field.name.value);
    }
  }
  return parts.join(' ');
}

function generateMutations(): string {
  const lines: string[] = [];
  lines.push('export const RESPONSE_FIELDS: Record<string, string> = {');

  // Generate entries for each response type, using TS names as keys
  for (const rt of responseTypes) {
    const tsName = RESPONSE_TYPE_OVERRIDES[rt.name.value] || rt.name.value;
    const fieldStr = buildFieldString(rt);

    // Format the line - use multi-line for long strings
    const entry = `  ${tsName}: '${fieldStr}',`;
    lines.push(entry);
  }

  lines.push('};');
  lines.push('');
  lines.push(
    '/**',
    ' * Selection-set fragments kept out of the default response selection,',
    ' * keyed by response type and then by the opt-in group that requests them.',
    ' * `Page.execute` appends a group to the base selection when a caller opts',
    ' * in, so groups on the same type compose.',
    ' */',
    'export const OPTIONAL_FIELDS: Record<string, Record<string, string>> = {',
  );

  // Validated against the schema so a renamed or dropped field fails the build
  // here rather than as a GraphQL error on a customer's first opt-in call.
  for (const [typeName, groups] of Object.entries(OPTIONAL_FIELDS)) {
    const typeDef = gqlTypeMap.get(typeName);
    if (!typeDef) throw new Error(`No ${typeName} type found in schema`);
    const declared = new Set((typeDef.fields || []).map((f) => f.name.value));

    const entries = Object.entries(groups).map(([group, fields]) => {
      const missing = fields.filter((field) => !declared.has(field));
      if (missing.length > 0) {
        throw new Error(
          `OPTIONAL_FIELDS.${typeName}.${group} names ${missing.join(', ')}, which ${typeName} does not declare`,
        );
      }
      const selection = fields.map((name) => {
        const field = typeDef.fields!.find((f) => f.name.value === name)!;
        const { typeName } = unwrapType(field.type);
        const nested = gqlTypeMap.get(typeName);
        return nested &&
          !isScalar(typeName) &&
          !allEnumTSNames.has(resolveResponseTypeName(typeName))
          ? `${name} { ${buildFieldString(nested)} }`
          : name;
      });
      return `${group}: '${selection.join(' ')}'`;
    });

    const tsName = RESPONSE_TYPE_OVERRIDES[typeName] || typeName;
    lines.push(`  ${tsName}: { ${entries.join(', ')} },`);
  }

  lines.push('};');

  return lines.join('\n') + '\n';
}

// ── Generate ARG_TYPES (variable type map) ─────────────────────────

/**
 * Maps each mutation's argument name to its GraphQL type, so the client can
 * build parameterized operations (`mutation($url: String!) { goto(url: $url) }`)
 * and pass values as variables rather than interpolating them into the query.
 */
function generateArgTypes(): string {
  if (!mutationType) throw new Error('No Mutation type found in schema');

  const lines: string[] = [];
  lines.push(
    'export const ARG_TYPES: Record<string, Record<string, string>> = {',
  );

  for (const field of mutationType.fields || []) {
    if (!field.arguments || field.arguments.length === 0) continue;

    const entries = field.arguments
      .map((a) => `${a.name.value}: '${renderGraphQLType(a.type)}'`)
      .join(', ');
    lines.push(`  ${field.name.value}: { ${entries} },`);
  }

  lines.push('};');

  return lines.join('\n') + '\n';
}

// ── Generate subscriptions.ts (event-stream registry) ─────────────

/**
 * Emit the `SUBSCRIPTIONS` registry: for each `Subscription` field (an event
 * name like `console`/`request`/`response`), the TS payload type, the GraphQL
 * selection set to request, and the arg → GraphQL-type map used to build a
 * parameterized subscription document. Consumed by Page's event API, which
 * lazily opens the matching stream when a listener is attached.
 */
function generateSubscriptions(): string {
  const lines: string[] = [];
  lines.push(
    '// Generated by scripts/codegen.ts from mutations.graphql — do not edit.',
  );
  lines.push('');
  lines.push('export interface SubscriptionSpec {');
  lines.push('  /** TS name of the payload type emitted to listeners. */');
  lines.push('  responseType: string;');
  lines.push(
    '  /** GraphQL selection set requested for each streamed value. */',
  );
  lines.push('  fields: string;');
  lines.push(
    '  /** Argument name → GraphQL type, for parameterized documents. */',
  );
  lines.push('  argTypes: Record<string, string>;');
  lines.push('}');
  lines.push('');
  lines.push(
    'export const SUBSCRIPTIONS: Record<string, SubscriptionSpec> = {',
  );

  for (const field of subscriptionType?.fields || []) {
    const event = field.name.value;
    const { typeName } = unwrapType(field.type);
    const responseType = resolveResponseTypeName(typeName);
    const def = gqlTypeMap.get(typeName);
    if (!def) {
      throw new Error(
        `Subscription field "${event}" returns unknown type ${typeName}`,
      );
    }
    const fields = buildFieldString(def);
    const argEntries = (field.arguments || [])
      .map((a) => `${a.name.value}: '${renderGraphQLType(a.type)}'`)
      .join(', ');
    lines.push(`  ${event}: {`);
    lines.push(`    responseType: '${responseType}',`);
    lines.push(`    fields: '${fields}',`);
    lines.push(`    argTypes: { ${argEntries} },`);
    lines.push(`  },`);
  }

  lines.push('};');

  return lines.join('\n') + '\n';
}

// ── Generate types/events.ts (Page event → payload type map) ───────

/**
 * Emit `PageEventMap`, mapping each subscription event name to its TS payload
 * type. Gives Page's `on`/`once`/`off`/`emit` puppeteer-style type safety.
 */
function generateEventMap(): string {
  const lines: string[] = [];
  const entries: Array<{ event: string; type: string; desc?: string }> = [];
  const imports = new Set<string>();

  for (const field of subscriptionType?.fields || []) {
    const { typeName } = unwrapType(field.type);
    const type = resolveResponseTypeName(typeName);
    if (allResponseTSNames.has(type)) imports.add(type);
    entries.push({
      event: field.name.value,
      type,
      desc: leadProse(descOf(field)),
    });
  }

  lines.push(
    '// Generated by scripts/codegen.ts from mutations.graphql — do not edit.',
  );
  if (imports.size > 0) {
    lines.push(
      `import type { ${[...imports].sort().join(', ')} } from './responses.js';`,
    );
  }
  lines.push('');
  for (const docLine of jsdocBlock(
    '',
    'Maps each Page event name to the payload delivered to its listeners.\n' +
      'Backed by a GraphQL subscription that is opened lazily on first listen.',
  )) {
    lines.push(docLine);
  }
  lines.push('export interface PageEventMap {');
  for (const { event, type, desc } of entries) {
    for (const docLine of jsdocBlock('  ', desc)) lines.push(docLine);
    lines.push(`  ${event}: ${type};`);
  }
  lines.push('}');

  return lines.join('\n') + '\n';
}

// ── Generate page-generated.ts (passthrough Page methods) ──────────

/**
 * Emit the abstract `PageGenerated` base class. Almost every Page method is
 * generated here from the schema, shaped by {@link METHOD_SPECS}: renames,
 * positional args, injected constants, scalar/array unwrapping, Uint8Array + file
 * handling, ElementHandle wrapping, and list-returning queries. The handful of
 * exotic signatures (varargs, `string | Options` unions, function
 * serialization) are hand-written in src/page.ts, which extends this class and
 * provides the concrete `execute`.
 */
function generatePageMethods(): string {
  if (!mutationType) throw new Error('No Mutation type found in schema');

  // Per-mutation lookups derived from the schema.
  const responseTypeOf = new Map<string, string>();
  const returnIsList = new Map<string, boolean>();
  const argNodes = new Map<string, Map<string, InputValueDefinitionNode>>();
  const hasTimeoutArg = new Map<string, boolean>();
  const fieldNodeOf = new Map<string, FieldDefinitionNode>();

  for (const field of mutationType.fields || []) {
    const { typeName, isList } = unwrapType(field.type);
    responseTypeOf.set(
      field.name.value,
      RESPONSE_TYPE_OVERRIDES[typeName] || typeName,
    );
    returnIsList.set(field.name.value, isList);
    fieldNodeOf.set(field.name.value, field);
    const m = new Map<string, InputValueDefinitionNode>();
    let timeout = false;
    for (const a of field.arguments || []) {
      m.set(a.name.value, a);
      if (a.name.value === 'timeout') timeout = true;
    }
    argNodes.set(field.name.value, m);
    hasTimeoutArg.set(field.name.value, timeout);
  }

  const optionImports = new Set<string>();
  const responseImports = new Set<string>();
  const enumImports = new Set<string>();
  let needsBinary = false;

  /** Build the `{ … }` (or `null`) args literal forwarded to `execute`. */
  function argsLiteral(
    positional: string[],
    inject: Record<string, string>,
    hasOptions: boolean,
  ): string {
    const parts = [...positional];
    for (const [k, v] of Object.entries(inject)) parts.push(`${k}: ${v}`);
    if (hasOptions) return `{ ${[...parts, '...options'].join(', ')} }`;
    if (parts.length) return `{ ${parts.join(', ')} }`;
    return 'null';
  }

  /** Prepend a JSDoc block (mutation summary + positional `@param`s) to a method. */
  function withDoc(mut: string, spec: MethodSpec, body: string): string {
    const field = fieldNodeOf.get(mut)!;
    const args = argNodes.get(mut)!;
    const tags: string[] = [];
    for (const p of spec.positional || []) {
      const node = args.get(p);
      const first = descOf(node ?? {})
        ?.split('\n')[0]
        .trim();
      tags.push(`@param ${p}${first ? ` - ${first}` : ''}`);
    }
    const dep = deprecationOf(field);
    if (dep !== undefined)
      tags.push(dep ? `@deprecated ${dep}` : '@deprecated');
    let summary = leadProse(descOf(field));
    if (spec.note) summary = summary ? `${summary}\n\n${spec.note}` : spec.note;
    const docLines = jsdocBlock('  ', summary, tags);
    return docLines.length ? [...docLines, body].join('\n') : body;
  }

  /**
   * Emit one generated method — signature and body — for a mutation and the
   * {@link MethodSpec} that shapes it. The body is not a single template: a
   * spec can ask for the response to be decoded to bytes (and optionally
   * written to a file), unwrapped to one field with a fallback, or returned
   * whole. Each needs different code around the same `execute` call. The timeout
   * argument is decided here for the same reason — this is the only place that
   * knows both whether the mutation takes a server-side `timeout` and whether
   * the method exposes an options object to read one from. Doc comments are
   * added separately by {@link withDoc}.
   */
  function emitMethodBody(mut: string, spec: MethodSpec): string {
    const respTs = responseTypeOf.get(mut)!;
    const hasOptions = spec.options !== false;
    const positional = spec.positional || [];
    const inject = spec.inject || {};
    const args = argNodes.get(mut)!;

    // Positional params, typed from the schema.
    const params: string[] = [];
    for (const p of positional) {
      const node = args.get(p)!;
      const { typeName } = unwrapType(node.type);
      const resolved = resolveInputTypeName(typeName);
      if (allEnumTSNames.has(resolved)) enumImports.add(resolved);
      params.push(`${p}: ${formatInputType(node.type)}`);
    }
    if (hasOptions) {
      const optType = optionsName(mut);
      optionImports.add(optType);
      const t = spec.optionsOmit
        ? `Omit<${optType}, ${spec.optionsOmit.map((s) => `'${s}'`).join(' | ')}>`
        : optType;
      params.push(`options?: ${t}`);
    }

    // A mutation that takes a server-side `timeout` is waiting on the server
    // for exactly as long as the transport is waiting for the server, so the
    // transport gets a cushion — otherwise the two timers race and the server's
    // typed result loses to a bare client timeout roughly half the time.
    // A method with no options still races: it sends no timeout, so both sides
    // fall back to their own default and those defaults are the same wait.
    const timeoutArg = hasTimeoutArg.get(mut)
      ? hasOptions
        ? ', this.transportTimeout(options?.timeout)'
        : ', this.transportTimeout()'
      : '';
    const argObj = argsLiteral(positional, inject, hasOptions);
    const sig = `${spec.method}(${params.join(', ')})`;

    const useBuffer = spec.buffer ?? bufferResponseTSNames.has(respTs);
    if (useBuffer) {
      responseImports.add(respTs);
      needsBinary = true;
      return [
        `  async ${sig}: Promise<Uint8Array> {`,
        `    const { path, ...args } = options ?? {};`,
        `    const result = await this.execute<${respTs}>('${mut}', args, '${respTs}'${timeoutArg});`,
        `    const bytes = decodeBase64(result.base64 ?? '');`,
        `    if (path) await writeBinaryFile(path, bytes);`,
        `    return bytes;`,
        `  }`,
      ].join('\n');
    }

    if (spec.unwrap) {
      const u = spec.unwrap === true ? deriveUnwrap(respTs) : spec.unwrap;
      responseImports.add(respTs);
      const ref = u.type.match(/[A-Z][A-Za-z0-9]+/);
      if (ref && allResponseTSNames.has(ref[0])) responseImports.add(ref[0]);
      return [
        `  async ${sig}: Promise<${u.type}> {`,
        `    const result = await this.execute<${respTs}>('${mut}', ${argObj}, '${respTs}'${timeoutArg});`,
        `    return result.${u.field} ?? ${u.fallback};`,
        `  }`,
      ].join('\n');
    }

    if (returnIsList.get(mut)) {
      responseImports.add(respTs);
      return [
        `  async ${sig}: Promise<${respTs}[]> {`,
        `    return (await this.execute<${respTs}[]>('${mut}', ${argObj}, '${respTs}'${timeoutArg})) ?? [];`,
        `  }`,
      ].join('\n');
    }

    responseImports.add(respTs);
    const ret = NULLABLE_RETURNS.has(mut) ? `${respTs} | null` : respTs;
    return [
      `  async ${sig}: Promise<${ret}> {`,
      `    return this.execute<${respTs}>('${mut}', ${argObj}, '${respTs}'${timeoutArg});`,
      `  }`,
    ].join('\n');
  }

  const methods: string[] = [];
  for (const field of mutationType.fields || []) {
    const mut = field.name.value;
    if (PAGE_EXCLUDED.has(mut) || PAGE_MANUAL.has(mut)) continue;
    const specs = METHOD_SPECS[mut] || [{ method: mut }];
    for (const spec of specs)
      methods.push(withDoc(mut, spec, emitMethodBody(mut, spec)));
  }

  const lines: string[] = [];
  lines.push(
    '// Generated by scripts/codegen.ts from mutations.graphql — do not edit.',
  );
  lines.push('//');
  lines.push(
    '// Page methods. The handful of mutations with exotic signatures (varargs,',
  );
  lines.push(
    '// `string | Options` unions, function serialization) are hand-written in',
  );
  lines.push(
    '// src/page.ts, which extends this class and provides the concrete `execute`.',
  );
  if (needsBinary)
    lines.push(`import { decodeBase64, writeBinaryFile } from '#platform';`);
  lines.push(
    `import type { ${[...optionImports].sort().join(', ')} } from './types/options.js';`,
  );
  lines.push(
    `import type { ${[...responseImports].sort().join(', ')} } from './types/responses.js';`,
  );
  if (enumImports.size > 0) {
    lines.push(
      `import type { ${[...enumImports].sort().join(', ')} } from './types/enums.js';`,
    );
  }
  lines.push('');
  lines.push('export abstract class PageGenerated {');
  lines.push('  protected abstract execute<T>(');
  lines.push('    mutationName: string,');
  lines.push('    args: Record<string, unknown> | null,');
  lines.push('    responseType: string,');
  lines.push('    timeout?: number,');
  lines.push('  ): Promise<T>;');
  lines.push('');
  lines.push(
    '  /** Transport deadline for an operation that carries a server-side `timeout`. */',
  );
  lines.push(
    '  protected abstract transportTimeout(timeout?: number): number;',
  );
  lines.push('');
  lines.push(methods.join('\n\n'));
  lines.push('}');

  return lines.join('\n') + '\n';
}

// ── Generate README method table ───────────────────────────────────

/** Puppeteer `Page` methods that Browser Automation Protocol mirrors by name (for the "Puppeteer?" column). */
const PUPPETEER_METHODS = new Set([
  'goto',
  'goBack',
  'goForward',
  'reload',
  'setContent',
  'waitForNavigation',
  'click',
  'type',
  'select',
  'hover',
  'focus',
  'tap',
  'title',
  'url',
  'content',
  'screenshot',
  'pdf',
  '$',
  '$$',
  '$eval',
  '$$eval',
  'waitForSelector',
  'waitForFunction',
  'evaluate',
  'setUserAgent',
  'setViewport',
  'setCookie',
  'cookies',
  'setExtraHTTPHeaders',
  'setJavaScriptEnabled',
  'emulateMediaType',
  'addScriptTag',
  'addStyleTag',
  'bringToFront',
  'waitForTimeout',
  'waitForRequest',
  'waitForResponse',
  'close',
]);

/** Methods hand-written in src/page.ts (not emitted by codegen). */
const HANDWRITTEN_METHODS: Array<{
  method: string;
  mutation: string;
  returns: string;
}> = [
  {
    method: 'waitForLiveComplete',
    mutation: 'liveComplete',
    returns: 'LiveURLCompleteEvent',
  },
  { method: 'select', mutation: 'select', returns: 'SelectResponse' },
  { method: 'setCookie', mutation: 'cookies', returns: 'CookieResponse' },
  {
    method: '$',
    mutation: 'querySelector',
    returns: 'ElementHandle | null',
  },
  {
    method: '$$',
    mutation: 'querySelectorAll',
    returns: 'ElementHandle[]',
  },
  {
    method: 'setExtraHTTPHeaders',
    mutation: 'setExtraHTTPHeaders',
    returns: 'HTTPHeadersResponse',
  },
  { method: 'evaluate', mutation: 'evaluate', returns: 'string | null' },
  {
    method: 'waitForFunction',
    mutation: 'waitForFunction',
    returns: 'WaitForFunction',
  },
  {
    method: 'waitForRequest',
    mutation: 'waitForRequest',
    returns: 'WaitForRequestResponse',
  },
  {
    method: 'waitForResponse',
    mutation: 'waitForResponse',
    returns: 'WaitForResponseResponse',
  },
  { method: 'waitForTimeout', mutation: 'waitForTimeout', returns: 'void' },
  {
    method: 'addScriptTag',
    mutation: 'addScriptTag',
    returns: 'AddScriptTagResponse',
  },
  {
    method: 'addStyleTag',
    mutation: 'addStyleTag',
    returns: 'AddStyleTagResponse',
  },
  { method: 'send', mutation: '—', returns: 'T' },
  { method: 'close', mutation: '—', returns: 'void' },
];

/** The TS return type a generated method exposes (mirrors emitMethodBody). */
function pageReturnType(mut: string, spec: MethodSpec): string {
  const field = mutationFieldByName.get(mut)!;
  const { typeName, isList } = unwrapType(field.type);
  const respTs = RESPONSE_TYPE_OVERRIDES[typeName] || typeName;
  if (spec.buffer ?? bufferResponseTSNames.has(respTs)) return 'Uint8Array';
  if (spec.unwrap)
    return (spec.unwrap === true ? deriveUnwrap(respTs) : spec.unwrap).type;
  if (isList) return `${respTs}[]`;
  return NULLABLE_RETURNS.has(mut) ? `${respTs} | null` : respTs;
}

/**
 * Generate the Markdown rows for every Page method (generated + hand-written),
 * so the README method reference is built from the schema and can't go stale.
 */
function generateReadmeMethodTable(): string {
  const rows: Array<{ method: string; mutation: string; returns: string }> = [];

  for (const field of mutationType?.fields || []) {
    const mut = field.name.value;
    if (PAGE_EXCLUDED.has(mut) || PAGE_MANUAL.has(mut)) continue;
    const specs = METHOD_SPECS[mut] || [{ method: mut }];
    for (const spec of specs) {
      rows.push({
        method: spec.method,
        mutation: mut,
        returns: pageReturnType(mut, spec),
      });
    }
  }
  rows.push(...HANDWRITTEN_METHODS);
  rows.sort((a, b) => a.method.localeCompare(b.method));

  const lines = [
    '| Method | Source mutation | Returns | Puppeteer-named |',
    '| ------ | --------------- | ------- | --------------- |',
  ];
  for (const r of rows) {
    const pup = PUPPETEER_METHODS.has(r.method) ? '✅' : '—';
    // Escape pipes inside code spans so they don't split the Markdown table.
    const returns = r.returns.replace(/\|/g, '\\|');
    lines.push(
      `| \`${r.method}\` | \`${r.mutation}\` | \`${returns}\` | ${pup} |`,
    );
  }
  return lines.join('\n');
}

const README_START = '<!-- AUTOGEN:method-table START -->';
const README_END = '<!-- AUTOGEN:method-table END -->';

/** Replace the content between the AUTOGEN markers in README.md, if present. */
function writeReadmeMethods(): void {
  const readmePath = resolve(ROOT, 'README.md');
  let readme: string;
  try {
    readme = readFileSync(readmePath, 'utf-8');
  } catch {
    return;
  }
  const start = readme.indexOf(README_START);
  const end = readme.indexOf(README_END);
  if (start === -1 || end === -1 || end < start) {
    console.log('  skipped README.md (AUTOGEN markers not found)');
    return;
  }
  const block = `${README_START}\n\n${generateReadmeMethodTable()}\n\n${README_END}`;
  const next =
    readme.slice(0, start) + block + readme.slice(end + README_END.length);
  if (next !== readme) {
    writeFileSync(readmePath, next);
    console.log('  wrote README.md (method table)');
  } else {
    console.log('  unchanged README.md');
  }
}

// ── Write files ────────────────────────────────────────────────────

function writeIfChanged(path: string, content: string): void {
  let existing = '';
  try {
    existing = readFileSync(path, 'utf-8');
  } catch {
    // file doesn't exist yet
  }
  if (existing !== content) {
    writeFileSync(path, content);
    console.log(`  wrote ${path.replace(ROOT + '/', '')}`);
  } else {
    console.log(`  unchanged ${path.replace(ROOT + '/', '')}`);
  }
}

function generateVersion(): string {
  const pkg = JSON.parse(
    readFileSync(resolve(ROOT, 'package.json'), 'utf-8'),
  ) as {
    name: string;
    version: string;
  };
  return [
    '// Generated by scripts/codegen.ts from package.json — do not edit.',
    `export const PACKAGE_NAME = '${pkg.name}';`,
    `export const VERSION = '${pkg.version}';`,
    '',
  ].join('\n');
}

console.log('Generating types from mutations.graphql...\n');

writeIfChanged(resolve(ROOT, 'src/version.ts'), generateVersion());
writeIfChanged(resolve(TYPES_DIR, 'enums.ts'), generateEnums());
writeIfChanged(resolve(TYPES_DIR, 'inputs.ts'), generateInputs());
writeIfChanged(resolve(TYPES_DIR, 'responses.ts'), generateResponses());
writeIfChanged(resolve(TYPES_DIR, 'options.ts'), generateOptions());
writeIfChanged(resolve(TYPES_DIR, 'events.ts'), generateEventMap());
writeIfChanged(
  resolve(GRAPHQL_DIR, 'mutations.ts'),
  generateMutations() + '\n' + generateArgTypes(),
);
writeIfChanged(
  resolve(GRAPHQL_DIR, 'subscriptions.ts'),
  generateSubscriptions(),
);
writeIfChanged(resolve(ROOT, 'src/page-generated.ts'), generatePageMethods());
writeReadmeMethods();

console.log('\nDone!');
