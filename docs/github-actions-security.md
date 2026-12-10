# GitHub Actions security maintenance

## Tool update procedure

Tool pins and literal SHA-256 checksums live in `.github/workflows/test.yml`.
Dependabot updates action references and existing `actions.lock` entries, not
shell-installed tools. Keep its cooldowns at three days.

1. Review upstream releases for gh-actions-lock v0.4.1, zizmor 1.32.0,
   actionlint 1.7.12 and ShellCheck 0.11.0. Verify replacement Linux amd64
   downloads against publisher checksums/signatures where available. Update
   version, URL, extraction path and literal checksum together. The lockfile
   job checks the installed extension executable before executing it; the
   analyzers check archives before extraction. Do not fetch expected hashes
   dynamically in CI. Keep zizmor at least 1.32.0 for lockfile support.
2. Review every action's inputs against its locked `action.yml`, including
   third-party `amannn/action-semantic-pull-request` and
   `googleapis/release-please-action`. Regenerate the lockfile after all workflow
   edits. Review resolved commits and repository/owner identities; never edit
   the generated lockfile by hand. Dependabot does not onboard new workflows.
3. Run from the repository root with the pinned tools and ShellCheck on PATH:

   ```sh
   gh actions-lock
   gh actions-lock --verify
   zizmor .
   actionlint
   shellcheck scripts/ci/*.sh
   node scripts/ci/check-dependabot-cooldowns.mjs
   node scripts/ci/check-lockfile-age.mjs
   node --test scripts/ci/*.node-test.mjs
   npm run check:codegen
   npm run build
   npm test
   npm run format:check
   ```

4. Commit workflows and regenerated lockfile together, and inspect PR CI before
   merging. Revisit the exceptions below with each tool upgrade. CI runs these
   checks independently of local pre-commit hooks.

## Exceptions and boundaries

- `.github/zizmor.yml` uses the approved three-day minimum, not seven. The
  cooldown guard checks every updater, integer defaults and SemVer overrides,
  and rejects filters, unknown keys, merge tags, YAML version directives and
  the alternate `dependabot.yaml` filename. zizmor 1.32.0 alone
  does not enforce that whole policy. Remove the guard only after demonstrating
  that an updated analyzer rejects these cases, including a later bad updater.
- actionlint 1.7.12 does not validate remote-action input schemas at full-semver
  refs; manual input review remains necessary. No broad analyzer ignores or
  runner-label exceptions are configured. Root-level `zizmor .` discovers the
  workflow lockfile; scanning individual workflow files is insufficient.
- `npm ci` does not enforce `min-release-age`, even with recent npm. Before
  every dependency install, the dependency-free lockfile guard checks registry
  publication times (at least three days, except `@browserless.io/*`), HTTPS
  npm registry URLs, integrity, and matching registry artifact metadata. Missing
  metadata and registry errors fail closed. Dependabot cooldowns alone do not
  cover human lockfile edits. Every test leg retains the approved install-once
  policy using Node 26's bundled npm (asserted >=11.10.0),
  then switches to the target Node to build/test the same `node_modules`.
  No package installation or network `npx` runs after that switch. Recheck native
  dependency compatibility when changing the lockfile or runtime versions.
  Publishing also uses bundled Node 26 npm, never a bootstrap.
- Live E2E runs only on main pushes in the `Browserless Token` environment.
  PRs, including forks, run secret-free build/unit checks; live tests are
  explicitly skipped, not reported as passed. This workflow guard is not a
  substitute for server-side environment restrictions. Missing credentials on
  main fail rather than silently skipping. There is no PR approval-to-run path.
- The E2E matrix retains full runners for 60–90-second network/CAPTCHA cases.
  The release gate also uses a full runner to wait up to 40 minutes for the
  exact tag commit's main-push Tests run and successful `test-required`, and
  rejects commits outside main's history. Main tests are not cancelled by newer
  pushes. Other jobs use slim with timeouts no greater than its 15-minute cap. Recheck
  hosted durations after workload changes; move jobs approaching eight minutes
  to full runners for headroom instead of raising timeouts past the cap.
- The release builder explicitly runs `prepublishOnly`, then packs with
  scripts disabled, without OIDC. The publisher checks the same-run tarball's
  SHA-256 and publishes with `--ignore-scripts`, without installing dependencies.
  The builder embeds `gitHead` before packing to retain the source commit.
  The checksum binds the handoff, not the safety of build dependencies.
  Observe a normal authorized release to verify OIDC; a dry run is not proof of
  registry authentication.
- `public-pr-rules.yml` checks PR titles, descriptions and commit messages for
  internal ticket IDs and links to private tools. It is detective, not
  preventive: the text is already visible when the check runs, and it runs the
  PR's own copy of the script. It runs on public repositories, or when the
  `ENFORCE_PUBLIC_PR_RULES` repository variable is `true`.
- Branch/environment and release-tag restrictions remain administrator controls,
  not guarantees provided by editable workflow YAML. Keep release credentials
  in restricted environments where possible.
  The existing App ID input is deprecated but retained until the App client ID
  is empirically verified; do not substitute an App ID into `client-id`.
