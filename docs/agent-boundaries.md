# Agent boundaries

What an AI agent may change on its own in this fork, and what needs the owner
(Danathar). It maps the tiers in [docs/risk-tiers.md](risk-tiers.md) to the
owners in [`.github/CODEOWNERS`](../.github/CODEOWNERS), and complements
[AGENTS.md](../AGENTS.md) and the [AI security policy](security/SECURITY-AI.md).

Agents open pull requests against `Danathar/tududi` only
(`--repo Danathar/tududi`, never `chrisvel/tududi`).

## By tier

| Tier | Agent may | Agent may not |
| ---- | --------- | ------------- |
| 1 critical | Propose a change in a pull request when the owner asked for it, and run the required commands. | Merge it, change it as part of unrelated work, or edit files that bound agents (`AGENTS.md`, `policies/`, `scripts/check-policies.mjs`, `risk-config.json`, `.github/CODEOWNERS`, `.github/workflows/`, `.claude/settings.json`, `.claude/hooks/`) at all unless the owner told it to; narrowing a policy check so a fix can land is the one exception, as "Narrowing a check so a fix can land" in AGENTS.md allows. |
| 2 high | Open a pull request with the required commands run and reported. | Merge it. CI plus the hive's reviewer is the gate. |
| 3 medium | Open a pull request; CI (`test-sqlite`, `test-postgres`, `agent-tooling`) is the gate. | Skip a failing check, or loosen one except as "Narrowing a check so a fix can land" in AGENTS.md allows. |
| 4 low | Open a pull request; CI is the gate. | Use a docs-only label to hide code changes. |

Tier is by what the change can break, and the highest tier any touched path
matches applies. `node scripts/check-policies.mjs --classify <path>...` prints
the tier of a path.

## Who owns what

`.github/CODEOWNERS` assigns `@Danathar` to everything (`*`) and repeats the
Tier 1 and Tier 2 paths explicitly, so an owner review request is created for
them and the path list is easy to find. The branch ruleset does not require
code owner review, so CODEOWNERS is a review request, not a merge gate: Tier 1
and Tier 2 changes merge on CI plus the hive's reviewer. The owner still
reviews and merges the few changes [risk-tiers.md](risk-tiers.md) lists (a new
permission, token scope or secret, `.github/rulesets/**`, `.github/CODEOWNERS`,
anything that reads, moves or uses a signing key, and `LICENSE*`).
Keep the CODEOWNERS paths in step with the tier table in
[risk-tiers.md](risk-tiers.md).

## Always off limits

These need the owner's explicit instruction in the conversation, whatever the
tier:

- Anything that leaves this fork: PRs, issues or comments on `chrisvel/tududi`,
  pushes to `upstream`.
- Secrets, `.env` files, real user databases, backups and uploads
  ([SECURITY-AI.md](security/SECURITY-AI.md), section 2).
- Version bumps in `package.json`; edits to `LICENSE` or `LICENSE.MIT`.
- Repository settings, rulesets, labels, secrets, branch protection.
- Merging, approving, or force-pushing.

## Files that bound agents

Changing these can relax the agent boundary itself, so a green CI run is not
enough: the hive's reviewer reads the whole diff, and loosening one still needs
the owner (AGENTS.md, "Owner's standing decisions"), except as "Narrowing a
check so a fix can land" in AGENTS.md allows for a policy check (never for
`.claude/settings.json` or `.claude/hooks/`):

- `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `.cursor/rules/`,
  `.github/prompts/`, `.claude/skills/`, `.claude/memory/`
- `.claude/settings.json` and `.claude/hooks/` (the permission table and the
  Bash guard)
- `policies/`, `scripts/check-policies.mjs`, `risk-config.json`,
  `.github/CODEOWNERS`, `.github/workflows/`

`policies/fork-target.json` lists the direction files that must carry
`--repo Danathar/tududi`. Add a new one there when you add a new kind of agent
instruction file.
