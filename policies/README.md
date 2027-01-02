# Policies as code

JSON policies that `node scripts/check-policies.mjs` evaluates against the
repository tree. The `policy-check` workflow
([`.github/workflows/policy-check.yml`](../.github/workflows/policy-check.yml))
runs it on every pull request and push to `main`. Tests are in
[`scripts/tests/check-policies.test.mjs`](../scripts/tests/check-policies.test.mjs)
(`node --test scripts/tests/check-policies.test.mjs`).

This repository is a fork. Pull requests and issues go to `Danathar/tududi`
(`--repo Danathar/tududi`), never to `chrisvel/tududi`. See
[AGENTS.md](../AGENTS.md), section "This repository is a fork. All work happens
here."

Changing a policy is a Tier 1 change in [docs/risk-tiers.md](../docs/risk-tiers.md)
and merges on CI plus the hive's reviewer. Loosening a policy still needs the
owner (AGENTS.md, "Owner's standing decisions"), except as "Narrowing a check
so a fix can land" in AGENTS.md allows.

## fork-target.json

Stops agent instructions from sending work upstream.

- Every file that exists and matches `directionGlobs` must contain the literal
  `--repo Danathar/tududi`. Globs for files that do not exist are ignored.
- In those files and in every `.md` under the repository root, `docs/`,
  `.github/`, `.claude/` and `policies/` (`scanGlobs`), each `gh pr|issue|release|workflow|label`
  write command (`create`, `comment`, `edit`, `close`, `reopen`, `merge`,
  `review`, `delete`, `run`) must carry `--repo Danathar/tududi`, or `-R Danathar/tududi`
  on the same logical line (an environment variable is not enough in markdown). A command continued
  with a trailing backslash is one line. There is no exemption for prose: describe
  an unscoped command in words, or add the flag.
- No scanned line may pass `--repo`/`-R`/`GH_REPO` for `chrisvel/tududi`, make the upstream
  repository the `gh` default, or `git push` to `upstream`. Read-only
  links to upstream are allowed.
- `excludeGlobs` is empty on purpose. The inherited upstream docs
  (`.github/CONTRIBUTING.md`, `docs/NN-*.md`) contain no `gh` write commands,
  so they need no exemption. Add one only if that changes.

## workflow-permissions.json

For every `.github/workflows/*.yml`:

- a top-level `permissions:` block is present, so the token never gets the
  repository default, and it grants no write (`write-all` or `<scope>: write`
  is rejected; grant write on the job that needs it);
- `pull_request_target` is not used;
- every `uses:` outside `actions/` and `github/` is pinned to a 40-character
  commit SHA (keep the tag in a trailing `# vX` comment); local `./` and
  `docker://` references are skipped;
- every logical line that runs a `gh` write command passes `--repo`/`-R` with
  `Danathar/tududi` or `${{ github.repository }}`; or passes `"$GH_REPO"`, or
  nothing, when `env:` of that command's own step, its job or the workflow sets
  `GH_REPO` to one of those values. Scope follows the YAML block, so a
  `GH_REPO` in another job or step does not count. Any other `GH_REPO` or
  `--repo` value (for example the upstream repository) fails;
- a command-local `GH_REPO=<value>` before a `gh` write command (including
  `env GH_REPO=<value> gh ...`) must itself be an allowed value;
- `run:` scripts contain no attacker-controlled expression such as
  `${{ github.event.issue.title }}`, `github.head_ref`, `github.ref`,
  `toJSON(github.event)` or `inputs.*`, also inside a function such as
  `format()` or over several lines; pass it through `env:` and read `"$VAR"`
  (see `forbiddenRunExpressions`). Numbers, SHAs and
  `github.event.repository.name` are allowed;
- the write-command list includes `enable`, `disable`, `ready`, `upload`,
  `update-branch`, `lock` and `transfer`, and the `rerun`, `cancel` and `delete`
  verbs of `gh run`, besides
  `create`, `comment`, `edit`, `close`, `reopen`, `merge`, `review`, `delete`, `run`.

## check-policies-corpus.json

Not a policy the checker reads: a regression table its tests replay. Several
repositories carry their own copy of `scripts/check-policies.mjs`, and a fix
to one copy did not reach the others
([Danathar/akmods#245](https://github.com/Danathar/akmods/issues/245)). Each
row is one workflow file (`workflow`, one string per line) and every
run-expression violation the checker must report for it (`violations`, each a
`line` and an `expression`; an empty list means the workflow must pass).
`scripts/tests/check-policies.test.mjs` writes each row to a scratch
`.github/workflows/` directory, runs `checkWorkflows` with this repository's
`workflow-permissions.json`, and requires exactly those violations.

The canonical copy lives in
[Danathar/dns-failover](https://github.com/Danathar/dns-failover/blob/main/policies/check-policies-corpus.json).
Never edit this copy: change the row there, then copy the file byte for byte
and update `CORPUS_SHA256` in the test, which fails on any local edit.
`nightly-compliance.yml` (step `Check-policies corpus`) compares this copy with dns-failover's `main` every night and fails
when they differ, so a copy that is behind shows up without a pull request.

## Threat model

The checker catches accidental omissions: an agent-direction file or workflow
that forgets `--repo Danathar/tududi`, a missing `permissions:` block, an
unpinned action, an event expression interpolated into a script. It is not a
shell or YAML parser and does not defend against deliberately obfuscated
commands (variables built at runtime, `eval`, generated scripts, aliases). The
hard boundaries are the repository-scoped `GITHUB_TOKEN` and Hive's proxy; see
[docs/security/SECURITY-AI.md](../docs/security/SECURITY-AI.md).

## Risk tiers

Not a JSON policy file: the checker also compares the tier table in
[docs/risk-tiers.md](../docs/risk-tiers.md) with
[`risk-config.json`](../risk-config.json) and fails when tier numbers, names,
paths, required commands or review values differ.
`node scripts/check-policies.mjs --classify <path>...` prints the tier of a
path.
