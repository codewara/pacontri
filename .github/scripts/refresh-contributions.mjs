/* Contributions snapshot generator (used by .github/workflows/refresh-stats.yml).
   Zero deps — Node ≥ 20 fetch only.

   Fetches the GitHub contribution grid + profile + repos (and an optional
   GitLab calendar), merges them by date, and writes the merged snapshot to a
   staging file (dist/stats.json) that the workflow publishes to the `output`
   branch. Consumers (e.g. codewara/portfolio-web) fetch that file at runtime;
   the display-side tour (collectPath) and the 26-week mobile window
   (gridWindow) are deliberately NOT computed here — they are consumer-side.

   Config comes from repo variables only (mapped to env by the workflow) — no
   code fallbacks. GITLAB_USERNAME='' forces GitHub-only by design.

   Safety: any GitHub-side failure exits non-zero WITHOUT writing (the workflow
   then leaves the last published snapshot untouched). If GitLab is configured
   but unreachable while the published snapshot already carries GitLab data, we
   also abort — a stale snapshot beats a wiped GitLab column. */

import { mkdirSync, writeFileSync } from 'node:fs';

const HEADERS = { 'User-Agent': 'codewara-portfolio' };
const GITLAB_BASE = process.env.GITLAB_BASE_URL?.trim() || '';
const GITLAB_USERNAME = process.env.GITLAB_USERNAME?.trim() || '';
const GITHUB_USERNAME = process.env.GITHUB_USERNAME?.trim();
if (!GITHUB_USERNAME) {
  throw new Error('GITHUB_USERNAME repo variable is not set (Settings → Secrets and variables → Actions → Variables)');
}
const OUT = 'dist/stats.json';
/* The currently published snapshot (404 on the very first run → nothing to
   protect). Used only for the GitLab-wipe guard below. */
const PUBLISHED = 'https://raw.githubusercontent.com/codewara/pacontri/output/stats.json';

/* ---- merge logic (consumer route, verbatim) ---- */
/* Grid days for the fetched window, in date order. `?y=last` returns the
   last-year window week-aligned (Sun→Sat), so it is used as-is: no
   trailing-365 trim, which would clip the window's first days and shift
   the grid off its week boundaries. */
function toDays(contributions) {
  return [...contributions]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({ date: d.date, total: d.count, github: d.count, gitlab: 0 }));
}

function mergeGrid(days, gitlab) {
  if (!gitlab) return { contributions: days, sources: ['github'] };
  const byDate = new Map(days.map((d) => [d.date, d]));
  const sources = ['github'];
  for (const [date, count] of Object.entries(gitlab)) {
    const day = byDate.get(date);
    if (!day || typeof count !== 'number' || count <= 0) continue;
    day.gitlab = count;
    day.total += count;
    if (!sources.includes('gitlab')) sources.push('gitlab');
  }
  return { contributions: days, sources };
}

/* ---- fetch ---- */
async function getJSON(url) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.json();
}

const grid = await getJSON(`https://github-contributions-api.jogruber.de/v4/${GITHUB_USERNAME}?y=last`);
const user = await getJSON(`https://api.github.com/users/${GITHUB_USERNAME}`);
const repos = await getJSON(`https://api.github.com/users/${GITHUB_USERNAME}/repos?per_page=100`);

let gitlab = null;
if (GITLAB_USERNAME) {
  try {
    const res = await fetch(`${GITLAB_BASE}/users/${encodeURIComponent(GITLAB_USERNAME)}/calendar.json`, {
      headers: HEADERS,
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) gitlab = await res.json();
    else console.error(`GitLab calendar → HTTP ${res.status}`);
  } catch (err) {
    console.error('GitLab calendar fetch failed:', err.message);
  }
}

// The published snapshot's GitLab column must never be wiped by a transient
// GitLab outage: configured-but-unreachable + published-has-GitLab → abort.
let publishedHasGitlab = false;
try {
  const res = await fetch(PUBLISHED, { headers: HEADERS, signal: AbortSignal.timeout(15000) });
  if (res.ok) {
    const prev = await res.json();
    publishedHasGitlab = prev?.grid?.contributions?.some((d) => d.gitlab > 0) ?? false;
  }
} catch {
  /* no published snapshot yet (first run) → nothing to protect */
}
if (GITLAB_USERNAME && !gitlab && publishedHasGitlab) {
  console.error('GitLab unreachable while the published snapshot carries GitLab data — refusing to publish. Last snapshot left untouched.');
  process.exit(1);
}

const counts = new Map();
for (const repo of repos) if (repo.language) counts.set(repo.language, (counts.get(repo.language) ?? 0) + 1);

const merged = mergeGrid(toDays(grid.contributions), gitlab);
const snapshot = {
  fetchedAt: new Date().toISOString(),
  publicRepos: user.public_repos,
  languages: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name]) => name),
  sources: merged.sources,
  grid: { contributions: merged.contributions },
};

mkdirSync('dist', { recursive: true });
writeFileSync(OUT, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
const active = snapshot.grid.contributions.filter((d) => d.total > 0).length;
console.log(`Wrote ${OUT}: ${snapshot.grid.contributions.length} days, ${active} active, sources [${snapshot.sources.join(', ')}]`);