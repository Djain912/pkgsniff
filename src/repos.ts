// Git repositories an agent fetches: git clone, skills, plugin marketplaces and extensions. An AI
// makes up repository names as easily as package names, and anyone can then register one, so a
// repository created days ago is held back like a package published days ago. Only github.com
// is asked. A repository that doesn't exist (or is private) passes: git itself then fails.

import { errorText, request } from './adapters/shared.js';
import { duration } from './format.js';
import type { CheckId, Finding, LookupContext } from './types.js';

export const GITHUB_API = 'https://api.github.com';
const DAY = 86_400_000;
const FOUND_TTL_MS = DAY;
const MISSING_TTL_MS = 3_600_000;

export interface RepoRef {
  owner: string;
  repo: string;
}

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * The GitHub repository a git URL or spec names: https://github.com/o/r(.git), git@github.com:o/r,
 * ssh://git@github.com/o/r, github.com/o/r and github:o/r; also o/r itself with `shorthand`
 * (gh repo clone, degit, skills add). Anything else, including other hosts, is undefined.
 */
export function githubRepo(raw: string, shorthand = false): RepoRef | undefined {
  const s = raw.trim().replace(/[#?].*$/, '');
  const m =
    /^(?:git\+)?(?:https?|git|ssh):\/\/(?:[^@/]+@)?(?:www\.)?github\.com(?::\d+)?\/([^/]+)\/([^/]+)/i.exec(s) ??
    /^(?:[\w.-]+@)?github\.com[:/]([^/]+)\/([^/]+)/i.exec(s) ??
    /^github:([^/]+)\/([^/]+)/i.exec(s) ??
    (shorthand ? /^([^/:@\\\s]+)\/([^/:@\\\s]+)/.exec(s) : null);
  if (!m) return undefined;
  const owner = m[1]!;
  const repo = m[2]!.replace(/\.git$/i, '');
  return OWNER.test(owner) && REPO.test(repo) && !/^\.+$/.test(repo) ? { owner, repo } : undefined;
}

interface RepoDoc {
  fullName: string;
  createdAt: string;
  archived: boolean;
  /** Seen with the user's token: theirs or their organization's, which no one else can register. */
  private?: boolean;
}
type RepoEntry = { status: 'found'; doc: RepoDoc } | { status: 'missing' };

/** GitHub's answer about a repository, cached; a string when it couldn't be asked. */
async function lookupRepo(ref: RepoRef, ctx: LookupContext, env: NodeJS.ProcessEnv): Promise<RepoEntry | string> {
  const key = `github:${ref.owner}/${ref.repo}`.toLowerCase();
  const hit = ctx.cache?.get<RepoEntry>(key);
  if (hit && ctx.now.getTime() - hit.storedAt.getTime() < (hit.value.status === 'found' ? FOUND_TTL_MS : MISSING_TTL_MS)) return hit.value;
  // 60 lookups an hour per IP address without a token, 5,000 with one. gh reads GH_TOKEN first too.
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  let entry: RepoEntry;
  try {
    const res = await request(ctx, `${GITHUB_API}/repos/${ref.owner}/${ref.repo}`, {
      headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
    if (res.status === 404) entry = { status: 'missing' };
    else if (!res.ok) {
      const limited = res.headers.get('x-ratelimit-remaining') === '0' || res.status === 429;
      return `HTTP ${res.status}${limited ? ', over its limit of 60 lookups an hour; set GITHUB_TOKEN or GH_TOKEN for more' : ''}`;
    } else {
      const raw = (await res.json()) as { full_name?: unknown; created_at?: unknown; archived?: unknown; private?: unknown };
      if (typeof raw.full_name !== 'string' || typeof raw.created_at !== 'string') return 'an answer pkgsniff could not read';
      entry = { status: 'found', doc: { fullName: raw.full_name, createdAt: raw.created_at, archived: raw.archived === true, private: raw.private === true } };
    }
  } catch (e) {
    return errorText(e);
  }
  ctx.cache?.set(key, entry, ctx.now);
  return entry;
}

/** When GitHub says the repository was created; undefined when it is missing, or GitHub can't be asked. */
export async function repoCreatedAt(ref: RepoRef, ctx: LookupContext, env: NodeJS.ProcessEnv = process.env): Promise<Date | undefined> {
  const entry = await lookupRepo(ref, ctx, env);
  return typeof entry === 'object' && entry.status === 'found' ? new Date(entry.doc.createdAt) : undefined;
}

/** Whether the user's config allows a check for this repository ("github:acme/*": ["age"]). */
function allowed(ref: RepoRef, ctx: LookupContext, check: CheckId): boolean {
  const full = `${ref.owner}/${ref.repo}`.toLowerCase();
  return ctx.policy.allow.some(
    (r) => r.ecosystem === 'github' && r.checks.includes(check) && new RegExp(`^${r.name.toLowerCase().replace(/[.]/g, '\\.').replace(/\*/g, '[^/]*')}$`).test(full),
  );
}

/**
 * What pkgsniff says about fetching this repository: a warning when it was created less than
 * minPackageAgeDays ago (age check; not for a private one, or one the config allows), notes otherwise. GitHub not answering is a note, not a block:
 * cloning only downloads code, and what it then installs or runs is checked on its own.
 */
export async function repoFindings(ref: RepoRef, ctx: LookupContext, env: NodeJS.ProcessEnv = process.env): Promise<Finding[]> {
  const name = `github.com/${ref.owner}/${ref.repo}`;
  const entry = await lookupRepo(ref, ctx, env);
  if (typeof entry === 'string') return [{ check: 'age', severity: 'info', message: `Could not ask GitHub about ${name} (${entry}).` }];
  if (entry.status === 'missing') return [{ check: 'existence', severity: 'info', message: `${name} does not exist, or is private.` }];
  const { doc } = entry;
  const findings: Finding[] = [];
  const age = ctx.now.getTime() - new Date(doc.createdAt).getTime();
  if (ctx.policy.checks.has('age') && age < ctx.policy.minPackageAgeDays * DAY && !doc.private && !allowed(ref, ctx, 'age')) {
    findings.push({
      check: 'age',
      severity: 'warn',
      message: `${name} was created ${duration(age)} ago. AI agents make up repository names, and anyone can register one.`,
    });
  }
  if (doc.fullName.toLowerCase() !== `${ref.owner}/${ref.repo}`.toLowerCase()) {
    findings.push({ check: 'existence', severity: 'info', message: `${name} moved to github.com/${doc.fullName}.` });
  }
  if (doc.archived) findings.push({ check: 'deprecation', severity: 'info', message: `${name} is archived.` });
  return findings;
}
