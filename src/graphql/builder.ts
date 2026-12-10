import { BrowserQLError } from '../errors.js';
import { OPTIONAL_FIELDS, RESPONSE_FIELDS } from './mutations.js';

/**
 * Resolve the selection set for `responseType`, plus any {@link OPTIONAL_FIELDS}
 * groups the caller opted into. Groups are additive and order-independent, so
 * two opt-ins on one type combine into a single selection.
 *
 * Fields are deduplicated, so groups may overlap — `bodyEncoding` names the
 * `body` it describes, and asking for both it and `body` selects `body` once.
 *
 * @param responseType The response type key, eg `HTTPResponse`.
 * @param optIn        Names of optional field groups to append.
 */
export function selectionFor(
  responseType: string,
  optIn?: readonly string[],
): string {
  const base = RESPONSE_FIELDS[responseType];
  if (base === undefined) {
    throw new BrowserQLError([
      { message: `Unknown response type: ${responseType}` },
    ]);
  }
  if (!optIn?.length) return base;

  const groups = OPTIONAL_FIELDS[responseType] ?? {};
  // Deduplicate across groups only. `base` is appended verbatim: it can contain
  // nested selections (`headers { name value }`) whose inner field names may
  // repeat an outer one, so tokenizing it would drop real fields. Codegen never
  // puts an optional field in `base`, so there is nothing to dedupe against it.
  const extra = new Set<string>();
  for (const group of optIn) {
    const groupFields = groups[group];
    if (!groupFields) {
      throw new BrowserQLError([
        {
          message: `Unknown optional field group "${group}" for response type ${responseType}`,
        },
      ]);
    }
    for (const field of groupFields.split(' ')) extra.add(field);
  }
  return [base, ...extra].join(' ');
}

/**
 * Builds a parameterized GraphQL mutation document and its accompanying
 * variables payload. Argument values are passed as GraphQL variables rather
 * than interpolated into the query string, which lets the server coerce and
 * validate them by type (including enums and input objects) and keeps the
 * operation document constant across calls.
 *
 * @param name      The mutation field name, eg `goto`.
 * @param args      Argument values keyed by argument name. `undefined` values
 *                  are dropped. Pass `null` when the mutation takes no args.
 * @param fields    The selection set for the mutation's response.
 * @param argTypes  Map of argument name → GraphQL type (eg `String!`), used to
 *                  declare the operation's variables. Sourced from `ARG_TYPES`.
 * @param operation The GraphQL operation type. Defaults to `mutation`; pass
 *                  `subscription` to build a streaming operation.
 */
export function buildOperation(
  name: string,
  args: Record<string, unknown> | null,
  fields: string,
  argTypes: Record<string, string> = {},
  operation: 'mutation' | 'subscription' = 'mutation',
): { query: string; variables: Record<string, unknown> } {
  const provided = args
    ? Object.entries(args).filter(([, v]) => v !== undefined)
    : [];

  if (provided.length === 0) {
    return { query: `${operation} { ${name} { ${fields} } }`, variables: {} };
  }

  const varDefs = provided
    .map(([key]) => {
      const type = argTypes[key];
      if (!type) {
        throw new Error(
          `Missing GraphQL type for argument "${key}" of mutation "${name}"`,
        );
      }
      return `$${key}: ${type}`;
    })
    .join(', ');

  const argList = provided.map(([key]) => `${key}: $${key}`).join(', ');

  const variables: Record<string, unknown> = {};
  for (const [key, value] of provided) {
    variables[key] = value;
  }

  return {
    query: `${operation}(${varDefs}) { ${name}(${argList}) { ${fields} } }`,
    variables,
  };
}
