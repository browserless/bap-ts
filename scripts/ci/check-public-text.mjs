#!/usr/bin/env node
// Reject pull request text that carries internal ticket IDs or links to
// internal tools. Checks the PR title, description and commit messages.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Uppercase PREFIX-123 tokens that are public identifiers, not ticket IDs.
const ALLOWED_PREFIXES = new Set(
  (
    'AES ARM BASE BCP BQL CDP COVID CSS CVE CWE ECMA ES GHSA GPT HTML HTTP ' +
    'HTTPS IEEE ISO JSON MD PEP PKCS RFC RSA SHA SSL TCP TLS UDP UTF WCAG WIN'
  ).split(' '),
);
const TICKET_ID = /\b([A-Z]{2,})-\d+/g;
// Repositories under this organization that PR text may link to.
const PUBLIC_REPOS = new Set(['bap-ts', 'bap-py', 'browserless', '.github']);
const ORG_REPO =
  /\bgithub\.com\/browserless\/([\w.-]+)|\bbrowserless\/([\w.-]+)#\d+/gi;
// Issue trackers, chat, support and coding-agent session links. A co-author
// trailer (an email address) is allowed, and so are Slack's public docs.
const INTERNAL_HOST =
  /\blinear\.app\b|\bampcode\.com\/threads|\bclaude\.ai\/code|\bchatgpt\.com\/codex|\bdevin\.ai\b|\busepylon\.com\b|\bnotion\.so\b|\batlassian\.net\b/gi;
const SLACK_HOST = /(?<![\w.-])(?:[\w-]+\.)*slack\.com\b/gi;
const PUBLIC_SLACK_HOSTS = new Set(['api.slack.com', 'docs.slack.com']);
// The code review bot adds a badge to PR descriptions. Only the badge's exact
// review link and image URLs are exempt, and nothing may follow them.
const PUBLIC_BOT_LINK =
  /https:\/\/app\.devin\.ai\/review\/browserless\/bap-ts\/pull\/\d+(?![\w/.?#&=%-])|https:\/\/static\.devin\.ai\/assets\/gh-devin-review-(?:dark|light)\.svg(?:\?v=\d+)?(?![\w/.?#&=%-])/g;
// Dependency update descriptions quote upstream release notes verbatim.
const TITLE_ONLY_AUTHORS = new Set(['dependabot[bot]']);

// The repository name from a link, without a clone suffix or the full stop
// that ends a sentence.
function repoName(match) {
  return (match[1] ?? match[2]).toLowerCase().replace(/(?:\.git)?\.*$/, '');
}

export function findViolations(text) {
  const cleaned = text.replace(PUBLIC_BOT_LINK, '');
  const tickets = [...cleaned.matchAll(TICKET_ID)]
    .filter((match) => !ALLOWED_PREFIXES.has(match[1]))
    .map((match) => match[0]);
  const repos = [...cleaned.matchAll(ORG_REPO)]
    .filter((match) => !PUBLIC_REPOS.has(repoName(match)))
    .map((match) => match[0]);
  const hosts = [...cleaned.matchAll(INTERNAL_HOST)].map((match) => match[0]);
  const slack = [...cleaned.matchAll(SLACK_HOST)]
    .map((match) => match[0].toLowerCase())
    .filter((host) => !PUBLIC_SLACK_HOSTS.has(host));
  return [...tickets, ...repos, ...hosts, ...slack];
}

// Commits on the PR branch that the base branch does not already contain,
// merge commits included.
export function commitMessages(base, head) {
  return execFileSync(
    'git',
    ['log', '--format=%h%x01%B%x00', `${base}..${head}`],
    { encoding: 'utf8' },
  )
    .split('\0')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.split('\x01'));
}

export function checkPublicText(env, readCommits = commitMessages) {
  const fields = [['title', env.PR_TITLE ?? '']];
  if (!TITLE_ONLY_AUTHORS.has(env.PR_AUTHOR ?? '')) {
    fields.push(['body', env.PR_BODY ?? '']);
    if (env.BASE && env.HEAD_SHA) {
      for (const [sha, message] of readCommits(env.BASE, env.HEAD_SHA)) {
        fields.push([`commit ${sha}`, message]);
      }
    }
  }
  return fields
    .map(([name, text]) => [name, [...new Set(findViolations(text))].sort()])
    .filter(([, matches]) => matches.length > 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const failures = checkPublicText(process.env);
  for (const [name, matches] of failures) {
    // Print only the matches: the raw text is untrusted and could inject
    // workflow commands.
    console.log(
      `::error::PR ${name} contains internal references: ${matches.join(', ')}`,
    );
  }
  process.exit(failures.length > 0 ? 1 : 0);
}
