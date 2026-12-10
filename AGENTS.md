# AGENTS.md

Guidance for AI coding agents working in this repository. Humans: see
[CONTRIBUTING.md](./CONTRIBUTING.md). For using the SDK as a library, see
[README.md](./README.md) and [llms.txt](./llms.txt).

## What this is

A Puppeteer-like TypeScript SDK for [Browserless](https://browserless.io). It is
a **GraphQL client**: each `Page` method builds a BrowserQL mutation, sends it
over one WebSocket, and awaits the response. There is no CDP connection.

## Golden rule: codegen is the source of truth

Several files are **generated** from `src/mutations.graphql` by
`scripts/codegen.ts`. **Never hand-edit them** — your change will be silently
overwritten on the next build, and CI fails on drift (it runs `npm run codegen`
and `git diff --exit-code`).

Generated (do not edit):

- `src/types/` (enums, inputs, responses, options, events)
- `src/graphql/mutations.ts`
- `src/graphql/subscriptions.ts`
- `src/page-generated.ts`
- `src/version.ts`

To change generated output, edit the **input** and regenerate:

1. Edit `src/mutations.graphql` (the schema) and/or `scripts/codegen.ts` (the
   generator — JSDoc, naming overrides, derivations).
2. Run `npm run codegen`.
3. Commit the regenerated files together with the source change.

Hand-written code lives in `src/page.ts` (overrides/extensions + the event
emitter API), `browserless.ts`, `browser.ts`, `element-handle.ts`,
`transport.ts` (the single `graphql-transport-ws` client carrying queries,
mutations, and subscriptions), `emitter.ts`, `errors.ts`, and the platform
bindings.

## Commands

```bash
npm ci             # install
npm run codegen    # regenerate from mutations.graphql (also runs in prebuild)
npm run build      # codegen (prebuild) + tsc
npm test           # vitest
npm run format     # format with Prettier
npm run format:check # verify formatting (CI gate)
```

There is **no** lint script yet — do not invoke `npm run lint`.

## Conventions

- TypeScript, strict, ESM (`"type": "module"`). Import paths use the `.js`
  extension.
- 2-space indent, single quotes, semicolons, trailing commas.
- Mirror Puppeteer's `Page` surface by name where it makes sense; document
  intentional divergences (see codegen `note:` fields and the README
  "Browser Automation Protocol vs Puppeteer" section).
- Isomorphic: code must work in Node and the browser. Node-only or
  browser-only behavior goes behind the `#platform` import
  (`platform.node.ts` / `platform.browser.ts`). Browsers cannot set custom
  WebSocket headers or write files to disk.
- Errors carry a machine-readable `code` (`'BQL' | 'CONNECTION' | 'TIMEOUT'`);
  prefer adding/branching on `code` over parsing message strings.

## Testing notes

- The e2e suites (`src/e2e.test.ts`, `src/browser-bundle.e2e.test.ts`) hit a
  **live Browserless server** using `BROWSERLESS_TOKEN` / `BROWSERLESS_URL`.
- These tests make real network calls and **flake** under network/proxy/CAPTCHA
  latency (e.g. `proxy`, `solve`, `goto` timeouts). A lone timeout failure is
  usually environmental — re-run before treating it as a regression. Do not
  "fix" flakes by loosening unrelated code.
- Add or update tests for any behavioral change.

## Before opening a PR

`npm run build` and `npm test` must pass, and generated files must be in sync
(`npm run codegen` leaves the tree clean). Fill out the PR template.
