/**
 * Public SDK exports for Browserless BrowserQL automation.
 *
 * The public surface is the Browserless, Browser, Page, and ElementHandle API,
 * the transport and GraphQL builder helpers, and the generated option and
 * response types.
 */
export { Browserless } from './browserless.js';
export { Browser } from './browser.js';
export { Page } from './page.js';
export type { PageEvents } from './page.js';
export { ElementHandle } from './element-handle.js';
export { Transport, WebSocketTransport } from './transport.js';
export type {
  ConnectionTransport,
  Subscriber,
  TransportFactory,
} from './transport.js';
// Named so a custom TransportFactory can type its second parameter.
export type { CreateWebSocketOptions } from './platform-types.js';
export type { MessageListener } from './page.js';
export { EventEmitter } from './emitter.js';
export type { Listener } from './emitter.js';
export { BrowserQLError, ConnectionError, TimeoutError } from './errors.js';
export type { ErrorCode } from './errors.js';
export { buildOperation, selectionFor } from './graphql/builder.js';
export {
  RESPONSE_FIELDS,
  OPTIONAL_FIELDS,
  ARG_TYPES,
} from './graphql/mutations.js';
export { SUBSCRIPTIONS } from './graphql/subscriptions.js';
export type { SubscriptionSpec } from './graphql/subscriptions.js';
export * from './types/index.js';

import { Browserless } from './browserless.js';
export default Browserless;
