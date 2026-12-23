# Strategy

This page says why `Danathar/tududi` exists, what it deliberately does not do,
which goals are measured and where, and what the measurements said on the date
below. Rules for agents are in [`AGENTS.md`](../AGENTS.md); how agents share the
repository is in [`multi-agent.md`](multi-agent.md).

Every `gh` command here passes `--repo Danathar/tududi`. This repository is a
fork, and in a clone that has the parent as `upstream`, a bare `gh` reads the
parent instead.

## Why this fork exists

From [`README.md`](../README.md) and [`AGENTS.md`](../AGENTS.md):

- **A personal fork.** It is a customised copy of
  [`chrisvel/tududi`](https://github.com/chrisvel/tududi), tailored for its
  owner. It is not meant to replace upstream, and issues about the fork belong
  here. Nothing done here goes upstream unless the owner asks for a specific
  upstream action.
- **GPL-3.0-only.** The fork is relicensed under GPL-3.0 ([`LICENSE`](../LICENSE));
  the upstream MIT notice travels with the upstream code in
  [`LICENSE.MIT`](../LICENSE.MIT) and the README's License section. Neither
  may be removed or reverted.
- **Its own container image.** Every push to `main` publishes
  `ghcr.io/danathar/tududi` as `:latest`, `:sha-<short commit>` and
  `:v<version>-<short commit>`
  ([`docker-publish.yml`](../.github/workflows/docker-publish.yml)). Upstream's
  Docker Hub image, tag-driven releases and deploy workflow are not used.
- **Hive-run upstream sync.** The hive's upstream watch files an issue for each
  upstream release, the scanner opens the sync PR following
  [`sync-upstream.prompt.md`](../.github/prompts/sync-upstream.prompt.md), and
  the hive's serialized merge lane lands it as a real merge commit, never a
  squash, so upstream's history is kept. The owner can still sync by hand
  (merge #10 was a hand sync, "chore: sync upstream v1.7.8-v1.7.11"). There is no
  scheduled sync in this repository (no workflow, no cron), and the fork has no version line of its own: `package.json`
  keeps upstream's version, because backups embed it and
  `backend/services/backupService.js` refuses to restore a backup newer than the
  running app.
- **Agents help maintain it.** The owner uses AI agents (Hive agents, the Codex
  connector, local Claude Code or omp sessions) to build and review changes.
  The ACMM issues (`[ACMM L0]` to `[ACMM L6]`) are the scaffolding that makes
  that safe and auditable.

## What it will not do

- Send work upstream, or push anywhere but `origin`.
- Bump the package version, switch to CalVer, or add a version suffix.
- Relicense back to MIT, or drop the upstream MIT notice.
- Add a scheduled upstream sync or an upstream-style release workflow.
- Let an agent merge its own pull request or widen its own permissions
  ([`multi-agent.md`](multi-agent.md)).

## Measurable goals

Each goal names the place it is measured. "Now" means the answer changes as the
repository does; run the command for today's answer.

| goal | measured by | where |
|---|---|---|
| Reach and hold the target ACMM level | the ACMM evaluator's result for this repo, one file or directory per criterion; open criteria are the `[ACMM L<n>]` issues | `gh issue list --repo Danathar/tududi --state open --limit 200` (titles start with `[ACMM`) |
| `main` stays green | `test-sqlite` and `test-postgres` on pushes to `main` | `gh run list --repo Danathar/tududi --workflow ci.yml --branch main --limit 10 --json createdAt,conclusion` |
| Tests do not lose coverage | per-area floors | [`.coverage-thresholds.json`](../.coverage-thresholds.json), enforced by [`coverage-gate.yml`](../.github/workflows/coverage-gate.yml); a floor guards against regression, it is not a target to climb |
| Change flow is visible | PR counts, review findings, CI outcomes, read by `scripts/pr-metrics.mjs` | [`metrics.md`](metrics.md), dated snapshots in [`metrics/`](metrics/) |
| The published image tracks `main` | newest `docker-publish.yml` run on `main` succeeded; `:sha-<short>` matches `main` | `gh run list --repo Danathar/tududi --workflow docker-publish.yml --branch main --limit 5` |
| Upstream sync lag stays known | commits on `upstream/main` that `origin/main` lacks | below |
| Agent work is traceable | every agent PR has `Closes #N`, a signature line and a human or Hive-lane (App) merger | [`agent-tasks/`](agent-tasks/README.md), the `agent-audit.yml` run summary |

None of these is a velocity target. Throughput and coverage percentage are not
goals; optimising them would mean rushing review or padding tests.

### Upstream sync lag

The lag is how many commits `upstream/main` has that `origin/main` lacks. Fetch
first, because the number is only as fresh as the last fetch:

```bash
git fetch upstream
git rev-list --left-right --count origin/main...upstream/main
# prints: <commits only on origin/main>  <commits only on upstream/main>
git merge-base origin/main upstream/main
git describe --tags upstream/main
```

The second number is the lag. It counts commits, not missing changes: the hive
also ports single upstream commits between release syncs, one `upstream/port`
issue each, and a port lands under a new commit, so an upstream commit that is
already in `main` still counts until the next sync merge. The upstream changes
not yet in `main` are the open `upstream/port` issues:

```bash
gh issue list --repo Danathar/tududi --label upstream/port --state open
```

Syncs and ports are run by the hive as described above; the owner can still
sync by hand. A growing lag is information, not an alarm.

## Status on 2026-10-09

Read on 2026-10-09 at `origin/main` = `a6225863` (merge of PR #10). Left as it
was read; the next reading is a new dated section or file, not an edit.

| measure | reading | how it was read |
|---|---|---|
| Upstream sync lag | 49 commits behind; `upstream/main` = `4ecf6023` (`v1.8.2-1-g4ecf6023`, committed 2026-10-09); merge base `0e141330` (upstream release v1.7.11); 18 commits on `origin/main` not in upstream | `git fetch upstream && git rev-list --left-right --count origin/main...upstream/main` printed `18 49` |
| CI on `main` | last 5 runs of `ci.yml` on `main` all `success` (newest 2026-10-06T15:00:15Z) | `gh run list --repo Danathar/tududi --workflow ci.yml --branch main --limit 5` |
| Branch protection | at the first reading of the day `main` was unprotected with no rulesets; later the same day the ruleset `protect main` (id 24817503) was active, requiring `test-sqlite` and `test-postgres` with up-to-date branches; see [`branch-protection.md`](branch-protection.md) (PR #59). Hive's `merge_strategy` for `tududi` is `hive-serialized` since 2026-10-10 (issue #42) | `gh api repos/Danathar/tududi/rulesets` |
| Workflows on `main` | `ci.yml`, `docker-publish.yml`, `upgrade-docker.yml` | `.github/workflows/` at `a6225863`; the rest arrive with the ACMM pull requests in [`agent-tasks/2026-10-09.md`](agent-tasks/2026-10-09.md) |
| Coverage floors | none yet: `.coverage-thresholds.json` does not exist at `a6225863` (issue #11) | file absent |
| ACMM | 38 open `[ACMM L<n>]` issues (#11 to #48), one per missing criterion. The evaluator's current level was not read for this page: see the Hive dashboard card | `gh issue list --repo Danathar/tududi --state open` |
| Open pull requests | 1 (`acmm/pr-automation`) at the first reading; 9 (#49 to #57, the `acmm/*` branches) when re-read later the same day | `gh pr list --repo Danathar/tududi --state open` |
| Fork version | `package.json` `version` is `v1.7.11`, upstream's | `package.json:3` |

## Status on 2026-12-23

Read on 2026-12-23 at `origin/main` = `178d9cee`. Left as it was read; the next
reading is a new dated section or file, not an edit. The previous reading is
"Status on 2026-10-09" above. Pull request counts are all-time, and "closed"
includes merged.

| measure | reading | how it was read |
|---|---|---|
| Upstream sync lag | 4 commits behind, 474 ahead; `upstream/main` = `44afc542` (`v2.1.8-4-g44afc542`, committed 2026-12-22); merge base `26ecf456` (`v2.1.8`). All 4 were already ported on 2026-12-22 (#849, #850, #851, #853), and 0 `upstream/port` issues are open (253 filed in all) | `git fetch upstream && git rev-list --left-right --count origin/main...upstream/main` printed `474 4`; `gh api -X GET search/issues -f q="repo:Danathar/tududi is:issue label:upstream/port"`, then with `is:open` |
| Upstream syncs | 36 merges titled `chore: sync upstream`; the last five (2026-11-06 to 2026-12-20, ending at v2.1.8) were hive PRs (#565, #653, #676, #679, #842). Releases v2.1.6 and v2.1.7 had no sync merge of their own: their changes were ported one by one (#720, #779) and #842 merged v2.1.5 to v2.1.8 in one go | `git log --merges --format=%s origin/main \| grep -c '^chore: sync upstream'`; `gh api repos/Danathar/tududi/commits/<sha>/pulls` |
| Fork delta | 133 rows in [`fork-delta.md`](fork-delta.md), each a fork PR that changed an upstream-owned file | `grep -c '^\| \[#' docs/fork-delta.md` |
| CI on `main` | last 10 push runs of `ci.yml` on `main` all `success` (2026-12-19 to 2026-12-23) | `gh run list --repo Danathar/tududi --workflow ci.yml --branch main --limit 10` |
| Published image | last 5 `docker-publish.yml` runs on `main` all `success`; the newest built `178d9cee`, the current `main` | `gh run list --repo Danathar/tududi --workflow docker-publish.yml --branch main --limit 5` |
| Nightly compliance | failed on 2026-12-23 in `npm audit` after four green nights; issue #860 | `gh run list --repo Danathar/tududi --workflow nightly-compliance.yml --limit 5` |
| Branch protection | ruleset `protect main` (id 24817503) `active` | `gh api repos/Danathar/tududi/rulesets` |
| Coverage floors | [`.coverage-thresholds.json`](../.coverage-thresholds.json) sets floors for three areas: `backend` 91% lines, `backend-modules` 81%, `frontend` 45% | file at `178d9cee` |
| ACMM | 0 open and 38 closed `[ACMM` issues: the 38 (#11 to #48) the 2026-10-09 reading found open are all closed | `gh api -X GET search/issues -f q="repo:Danathar/tududi is:issue ACMM in:title is:open"`, then without `is:open` |
| Pull requests | 314 merged, 7 closed unmerged, 0 open; 295 of the merged ones merged on or after 2026-10-10 | `gh api -X GET search/issues -f q="repo:Danathar/tududi is:pr is:merged"`, with `is:closed is:unmerged`, `is:open` and `is:merged merged:>=2026-10-10` |
| Change-flow metrics | `pr-metrics.yml` writes them to its run summary every Monday (newest run 2026-12-21, `success`; its figures were not read for this page); the only snapshot kept in [`metrics/`](metrics/) is `2026-10-09.md` | `gh run list --repo Danathar/tududi --workflow pr-metrics.yml --limit 3`; `ls docs/metrics` |
| Fork version | `package.json` `version` is `v2.1.8`, upstream's | `package.json:3` |

What the reading says: upstream is not where the fork falls behind. Upstream
changes reach `main` within a day or two, as a port or a release sync,
and the commit lag of 4 overstates what is missing, which is nothing. The cost
of staying close is the fork delta: 133 fork PRs now edit files upstream also
owns, and each is a place a future sync can conflict. This reading does
not judge review time or reverts: the weekly metrics run computes them, but the
only copy kept in the repository is from 2026-10-09, before almost all of the
314 merged pull requests. The `npm audit` failure is a single night so far (#860).

## Keeping this page honest

Do not put a number here that a later commit can make false without dating it.
The status table is a dated reading; everything above it is commands and
reasons. When you change a command, run it and check it prints what the text
says.
