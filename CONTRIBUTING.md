# Contributing to Browser Automation Protocol

Thanks for your interest in contributing! This document explains how to get set
up, the conventions we follow, and how to propose changes.

By participating in this project, you agree to abide by our
[Code of Conduct](./CODE_OF_CONDUCT.md).

## Getting Started

1. **Fork and clone** the repository.
2. **Install dependencies** (Node.js 26 is selected in `.nvmrc`; CI also
   tests Node.js 22 and 24 for SDK consumers). On Linux, Node.js 26 requires the `libatomic`
   runtime (`libatomic1` on Debian/Ubuntu). Use npm 11.17.0, matching CI and
   supporting the repository's minimum release age policy:

   ```bash
   nvm install "$(cat .nvmrc)"
   npm install --global npm@11.17.0
   npm ci
   ```

3. **Build** the project:

   ```bash
   npm run build
   ```

4. **Run the test suite**:

   ```bash
   npm test
   ```

## Project Structure

| Path                 | Purpose                                                      |
| -------------------- | ------------------------------------------------------------ |
| `src/`               | TypeScript source for the SDK.                               |
| `src/types/`         | Type definitions, partly generated from `mutations.graphql`. |
| `src/graphql/`       | GraphQL query builder and generated mutations.               |
| `scripts/codegen.ts` | Generates types and mutations from the GraphQL schema.       |
| `dist/`              | Compiled output (generated, not committed).                  |

> Several files under `src/types/` and `src/graphql/mutations.ts` are generated
> by `npm run codegen`. Do not edit them by hand — update the codegen script or
> the source schema instead.

## Development Workflow

We use a few scripts to keep the codebase consistent:

```bash
npm run format      # Format with Prettier
npm run format:check # Verify formatting (used in CI)
npm run codegen     # Regenerate types/mutations from the GraphQL schema
npm test            # Run the Vitest suite
npm run build       # Type-check and emit to dist/
```

Please make sure `npm run format:check`, `npm run build`, and `npm test` all
pass before opening a pull request. PR CI checks formatting, generated-file
drift, builds and unit tests without secrets. Live E2E suites run only on main
pushes; publishing waits for that commit's successful main Tests run.

## Coding Conventions

- **TypeScript**, strict mode, ESM (`"type": "module"`).
- 2-space indentation, single quotes, semicolons, and trailing commas — these
  are enforced by Prettier, so run `npm run format` if in doubt.
- Prefer explicit, descriptive names and keep the public API close to the
  Puppeteer surface where it makes sense (see the README's "Browser Automation Protocol vs
  Puppeteer" section).
- Add or update tests for any behavioral change.

## Commit Messages

We loosely follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat: add support for custom proxies
fix: handle socket close during navigation
docs: clarify reconnect example
chore: bump dependencies
```

This keeps history readable and helps when assembling release notes.

## Pull Requests

1. Create a topic branch off `main` (e.g. `feat/proxy-support`).
2. Keep changes focused — smaller PRs are reviewed faster.
3. Fill out the pull request template and link any related issues.
4. Ensure CI is green.
5. Keep PR titles, descriptions and commit messages free of internal ticket
   IDs and links to private tools — they are public and feed the changelog.
   CI checks this (`scripts/ci/check-public-text.mjs`).

A maintainer will review your PR and may request changes. Once approved, we'll
merge it. Thanks for helping make Browser Automation Protocol better!

## Reporting Bugs and Requesting Features

Please use the [issue templates](https://github.com/browserless/bap-ts/issues/new/choose).
For security issues, **do not** open a public issue — see our
[Security Policy](./SECURITY.md).
