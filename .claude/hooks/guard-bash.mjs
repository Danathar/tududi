#!/usr/bin/env node
// PreToolUse hook for Claude Code's Bash tool (wired up in .claude/settings.json).
//
// Threat model: this hook prevents an agent that is following instructions
// from carelessly or accidentally targeting upstream (chrisvel/tududi) or
// running destructive commands. It is NOT a sandbox against deliberate
// obfuscation (eval of built strings, shell variables, scripts written to disk
// and executed, aliases, ...). The real boundaries are token scope (this
// fork's tokens and GitHub App cannot write to chrisvel/tududi) and Hive's
// proxy; findings that need deliberate obfuscation are out of scope here.
//
// Why: this repository is a fork (Danathar/tududi) of chrisvel/tududi. A bare
// `gh pr create` in a fork targets the upstream parent, so an agent can open
// PRs or issues on someone else's project by accident. AGENTS.md ("This
// repository is a fork. All work happens here.") forbids that; this hook makes
// the rule mechanical instead of relying on the model remembering it.
//
// Protocol (https://docs.anthropic.com/en/docs/claude-code/hooks): the hook
// receives JSON on stdin ({ tool_name, tool_input: { command } }). Exit 0 lets
// the call proceed; exit 2 blocks it and feeds stderr back to the model.
//
// What is blocked (fail closed when unsure):
//   - gh pr|issue|discussion|release|workflow|run|label|repo|secret|variable|
//     ruleset|cache
//     subcommands that are not read-only and do not target Danathar/tududi
//     via --repo/-R or a GH_REPO= prefix; any such command whose target is
//     chrisvel/tududi.
//   - gh api with a mutating method (or -f/-F/--input body) against anything
//     outside repos/Danathar/tududi; GraphQL mutations.
//   - git push with force, --mirror, a remote other than `origin`, a URL
//     remote, or no explicit remote; git push that deletes remote refs
//     (--delete, -d, --prune, an `origin :ref` refspec). A long push option is
//     also refused when abbreviated, as git accepts it (`--force-w`, `--mirr`,
//     `--del`, `--rep=URL`).
//   - git remote set-url that points a push URL at a real upstream.
//
// It also keeps the commands that .claude/settings.json auto-approves
// (`node --test`, `npm test` / `npm run *test*`, `git status|diff|log|show|
// branch`) from being turned into arbitrary code execution or arbitrary file
// writes, which would walk past the `Read(.env*)` deny rules and the `ask`/`deny`
// rules on the files that bound agents (#65, #69). Blocked:
//   - NODE_OPTIONS, npm_config_*, LD_PRELOAD, BASH_ENV and similar code-loading
//     variables, and HOME / XDG_CONFIG_HOME (git's global config folder), set
//     inline or stand-alone (also as NAME+=value), through `env`, or with
//     export/declare.
//   - node code-loading flags (-e/-p/-r, --eval, --print, --require, --import,
//     --loader, --env-file, ...); under `node --test` only an allowlist of
//     test-runner flags and in-repo relative file patterns.
//   - npm --node-options, --script-shell, --prefix, --userconfig, ...; arguments
//     forwarded to a test script pass only a jest allowlist.
//   - git file-writing or file-reading options on any subcommand other than
//     push/remote/config (--output*, --no-index, --orderfile/-O, format-patch
//     -o, --ext-diff, --open-files-in-pager, ...), --upload-pack (and its
//     abbreviations such as --upl), --exec and clone/ls-remote -u on git
//     fetch|pull|clone|ls-remote|archive, which run the program they name,
//     GIT_* environment other than identity/locking variables, pagers and
//     editors other than cat/true (also written in front of a shell, eval or
//     another program whose command string runs git:
//     `GIT_EXTERNAL_DIFF=x bash -c 'git diff'`), and `-c`/config writes of
//     keys that run programs (core.pager, core.fsmonitor, diff.*, alias.*,
//     include.*, ...).
//   - git --shallow-file before the subcommand: it reads a chosen file (.env)
//     and quotes it in its error.
//   - git --git-dir, --bare and --work-tree before the subcommand: they name a
//     repository, which safe.bareRepository=explicit lets git load, so a bare
//     folder a branch committed could run its diff.*.textconv program.
//   - git -c / --config-env with a safe.* key: it overrides the
//     safe.bareRepository=explicit setting in .claude/settings.json.
//   - removing or overwriting that setting's GIT_CONFIG_* variables, wherever
//     it stands: `unset`, `export -n`, `declare`/`typeset +x`, `env -u` /
//     `--unset` naming one, a `GIT_CONFIG_*=...` statement or such an operand
//     of export/declare/typeset/local/readonly; and git run behind `env -i`,
//     `--ignore-environment`, a lone `-`, or `exec -c`, which empty its
//     environment.
//   - PATH, HOME or a GIT_CONFIG_* name assigned with no NAME=value word: `let`,
//     `(( ))` and `$(( ))` arithmetic, and declare/typeset/readonly/local PATH=;
//     also `wait -p NAME`, the legacy `$[ ]` arithmetic, a substring offset or
//     length (`${x:HOME=1}`), a value given to an integer variable
//     (`declare -i n; n=HOME=1`), a `[[ ]]` number test (`[[ x=HOME=1 -eq 1 ]]`),
//     a descriptor variable (`exec {HOME}>/dev/null`) or its subscript, element 0
//     (`PATH[0]=x`), a nameref to one (`declare -n r=HOME`), and printf -v
//     behind command's own options (`command -p printf -v HOME 1`).
//   - git once the shell exports every variable it assigns: `set -a`, `set -o
//     allexport`, `shopt -so allexport`, or a shell started with -a or
//     -o allexport.
//   - git, node or npm run after a `cd`, `pushd` or `popd` that may leave the
//     checkout (the shell's spelling of `git -C DIR`); a cd to the project root
//     or into a literal relative path inside the checkout is fine (on a line that
//     mentions CDPATH the path must start with `./`), except on a
//     line that mentions ln, mv or cp, which can turn the folder into a link
//     out of the checkout first; on such a line `git -C` is refused too. Git
//     in a substitution after the cd (`cd /tmp; x=$(git diff a b)`) counts, and
//     so does git in the body of a function called after it, in a trap action
//     and in a loop whose earlier pass ran the cd; one that runs before the cd
//     does not.
//   - git after such a variable in front of a special builtin (`X=1 exit`,
//     `source`, `eval`, `:`) on a line with a trap, whose action gets it, or in
//     POSIX mode, where every later command does: it is read as an export.
//   - git, node, npm or a shell run through xargs: xargs appends words read at
//     run time (`printf '%s\n' --output=FILE | xargs git log`), so none of the
//     argument checks here could see them.
//   - git, gh, node, npm or a shell anywhere behind flock, watch, taskset,
//     chrt, unshare or find (-exec/-execdir/-ok), whatever its arguments are:
//     those programs' own options are not modelled here, so the command they
//     run is never checked word by word.
//   - behind any other program that is not checked here (setarch, prlimit,
//     script -c, nsenter, setpriv, busybox, ...), a checked command it would
//     run that is refused on its own, and more than 8 checked commands behind
//     one program.
//   - git, node or npm behind systemd-run, flatpak-spawn, bwrap or nsenter
//     (also behind another program: `prlimit bwrap ... git`), whatever their
//     options: they start the command in a folder and environment of their
//     own choosing (`systemd-run --user` in the home folder, `--chdir`,
//     `--directory=`, `--wd=`, `--env=`), outside the checkout.
//   - git, node or npm when the session's shell directory (the payload's
//     `cwd`) is already outside the checkout, after an earlier call's cd.
//   - a `git diff` operand that starts with the home folder (`~`, `~name`,
//     `$HOME`, `${HOME}`) or with `$PWD`, `$OLDPWD` or `$TMPDIR`: the shell
//     expands it to a path outside the checkout (`"$PWD/../x"`), and git diff
//     falls back to --no-index and prints the file.
//   - any other `git diff` operand that resolves outside the checkout (a
//     full path such as `/dev/null` or `/etc/hostname`, or one that climbs
//     out with `..`), for the same reason (#753).
//   - a script a shell would run that is refused on its own: a `-c` string,
//     fish's -c/--command/-C/--init-command strings, and, for a shell with no
//     script operand, the heredoc, here-string or echo/printf text fed to it
//     on stdin (`bash <<'EOF'`, `echo '...' | sh`), also when the shell runs
//     behind another program (`systemd-run --pipe bash <<< '...'`). The same
//     text is read when a shell, `source` or `.` is given it as a file:
//     `source /dev/stdin <<< '...'`, `bash <(echo '...')`.
//   - a command name built with braces (`{git,}`, `g{i,x}t`) that can expand
//     to a checked command. A glob (`/usr/bin/g?t`, or `g?t` beside a file
//     named git) is checked as each checked command it can match, and
//     `$'\x67it'` and `$"git"` are read as the git they decode to.
//   - a command name made only of wildcards (`*`, `./???`), which runs
//     whichever file it matches first.
//   - any command still being checked after BUDGET_MS: Claude Code runs a
//     command whose hook times out or dies.
//   - git, node or npm with a redirection that writes a file (`>FILE`, `>>`,
//     `1<>`; `2>&1` and /dev/null are fine), or that reads one outside the
//     checkout, one bash rewrites or one holding secrets on stdin
//     (`git log --stdin <.env`). A redirection after a group closer, on eval,
//     on coproc or on a call of a shell function counts for the commands
//     inside; `exec <FILE`, `exec >FILE` and a trap action that runs one are
//     refused the same way.
//
// Read-only gh commands (view, list, status, diff, checks, api GET, ...) are
// always allowed. The command is split into segments on && || ; | & newlines,
// subshells and command substitutions; shell -c / eval strings are analysed
// recursively. Redirections (`>log`, `2>&1`, `<file`) are not arguments, and
// quoted heredoc bodies are data unless a shell reads them. Quoted text is
// data, so a quoted "chrisvel/tududi" inside a read-only command or an `echo`
// is fine.
//
// Layout: the reading described in these notes (words, quotes, `$'...'`,
// substitutions and heredocs, brace and wildcard names, wrappers and the
// commands they run, shell and fish command strings, the git option, config
// and environment rules, the time budget) lives in shell-reader.mjs. That file
// names no repository and is kept byte-identical in every repository that
// carries this guard (its sha256 is pinned by
// .claude/hooks/tests/shell-reader.test.mjs); a reading fix is made in
// Danathar/akmods first and then copied here. This file holds this
// repository's rules (the list above), its messages and the hook's entry
// point, and imports the reader. Two readings are kept here as this
// repository's policy, stricter than the shared reader: sudo's option table,
// and the refusal of any git option that starts with `--out`, `--no-ind` or
// `--orde` (see checkGitFileOptions()).

import { basename, dirname, join, resolve, sep } from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// Reading the command line as the shell would is shared with the other
// repositories that carry this guard; see shell-reader.mjs.
import {
    arithmeticAsText, ARGUMENT_ONLY_PROGRAMS, BUDGET_MS, CHDIR, commandNameReader, closeParen, commandStrings,
    COMMAND_STRING_SEPARATORS, EXEC_GIT_CONFIG, expandWrapperOptions, extractSubstitutions, fishScripts, GIT_EXEC_OPTION,
    EXTGLOB_OPEN, GIT_SHORT_UPLOAD_PACK, GIT_UPLOAD_PACK_OPTION, GIT_UPLOAD_PACK_SUBCOMMANDS, isAssignment,
    KEYWORDS, MAX_UNLISTED_INNER, NOOP_PROGRAMS, OverBudget, PROGRAM_ENV, REFUSED_GIT_OPTION, RISKY_GIT_CONFIG, SHELLS,
    spend, startBudget, tokenize, unquoted, walkExpanded, WRAPPERS, wrapperTarget,
} from './shell-reader.mjs';

// Kept importable from here, where they were defined before the split.
export { BUDGET_MS, extractSubstitutions, tokenize } from './shell-reader.mjs';

export const FORK = 'danathar/tududi';
export const UPSTREAM = 'chrisvel/tududi';

const GUIDANCE =
    'This repository is a fork: PRs/issues/releases go to Danathar/tududi, ' +
    'never chrisvel/tududi (see AGENTS.md, "This repository is a fork. All ' +
    'work happens here."). Add `--repo Danathar/tududi`, and push only to ' +
    '`origin`.';

// gh command groups whose non-read actions mutate a repository.
// Value = actions that are read-only (or purely local) and need no --repo.
const GH_GROUPS = {
    pr: ['view', 'list', 'status', 'diff', 'checks', 'checkout'],
    issue: ['view', 'list', 'status'],
    release: ['view', 'list', 'download', 'verify', 'verify-asset'],
    workflow: ['view', 'list'],
    run: ['view', 'list', 'watch', 'download'],
    label: ['list'],
    repo: ['view', 'list', 'clone', 'gitignore', 'license'],
    secret: ['list'],
    variable: ['list', 'get'],
    ruleset: ['list', 'view', 'check'],
    cache: ['list'],
    discussion: ['view', 'list'],
    codespace: ['list', 'view', 'logs', 'ports'],
};

// gh groups outside GH_GROUPS that may run without a repo target.
// true = every action is read-only or local; array = only those actions.
const GH_OTHER_READONLY = {
    auth: ['status'],
    browse: true,
    search: true,
    status: true,
    config: ['get', 'list'],
    alias: ['list'],
    extension: ['list', 'search', 'browse'],
    'ssh-key': ['list'],
    'gpg-key': ['list'],
    org: ['list'],
    project: ['list', 'view', 'field-list', 'item-list'],
    attestation: ['verify', 'inspect', 'trusted-root'],
    completion: true,
    help: true,
    version: true,
};

// Commands whose auto-approved forms (.claude/settings.json) are vetted below.
const NODE_CMDS = ['node', 'nodejs', 'npm'];
// Programs that run a command of their own choosing. The shared reader can
// step over most of them, but `chrt -o +0` and `flock -n /tmp/l` take values
// that look like a command, `unshare --wd=DIR` and `find -execdir` move the
// command out of this checkout, `find -exec ... {}` hands it operands that are
// not in this string, and `watch` and `flock -c` hand it to `sh -c` as one
// string. Claude Code's allow-rule matcher does not step over them, so in
// bypass and auto mode nothing prompts either. A checked command anywhere
// behind one of these is refused outright, whatever its arguments are; see
// opaqueWrapperCommand().
const OPAQUE_WRAPPERS = new Set(['flock', 'watch', 'taskset', 'chrt', 'unshare', 'find']);
// The shared reader can also step over these. This guard reads them as
// programs it does not list (checkUnlistedProgram()): every later word that
// names a checked command, and every command string, is checked as though it
// stood alone, which refuses at least as much as stepping over them.
const READ_AS_UNLISTED = new Set(['nsenter', 'setpriv', 'chroot', 'busybox']);
// Programs that start the command behind them in a folder and environment of
// their own choosing (`systemd-run --user` in the home folder, `flatpak-spawn
// --directory=` / `--env=`, `bwrap --chdir`, `nsenter --wd`), whatever options
// they are given. A checked command behind one is read as one that runs after
// leaving the checkout (see leavingState()).
const LEAVES_CHECKOUT = new Set(['systemd-run', 'flatpak-spawn', 'bwrap', 'nsenter']);
// Wrappers that are looked through to the command they run (env, nice,
// timeout, xargs, sudo, time, ...).
const STEPPED_OVER = new Set([...WRAPPERS].filter((w) => !OPAQUE_WRAPPERS.has(w) && !READ_AS_UNLISTED.has(w)));
// The commands this hook checks, which a wrapper is looked through to find
// (env and exec are read again as wrappers).
const CHECKED_NAMES = new Set(['gh', 'git', ...SHELLS, 'eval', ...NODE_CMDS, 'env', 'exec']);

// sudo's options as getopt reads them: the short letters that take a value
// (from the rest of the word, or else the next word), the one whose value is
// optional (only the rest of the same word), and the long names, of which
// `takesValue` take one (getopt_long accepts any unambiguous prefix). The
// shared reader has no table for sudo, so this guard keeps its own: without
// it `sudo -u git gh pr merge 1` would be read as git rather than gh.
const SUDO_GETOPT = {
    value: 'aCcDgpRrTtUu',
    optional: 'h',
    long: [
        'askpass', 'auth-type', 'background', 'bell', 'close-from', 'chdir', 'preserve-env', 'edit', 'group', 'set-home',
        'help', 'host', 'login', 'remove-timestamp', 'reset-timestamp', 'list', 'login-class', 'non-interactive',
        'preserve-groups', 'prompt', 'chroot', 'role', 'stdin', 'shell', 'type', 'command-timeout', 'other-user', 'user',
        'version', 'validate',
    ],
    takesValue: [
        'auth-type', 'close-from', 'chdir', 'group', 'host', 'login-class', 'prompt', 'chroot', 'role', 'type',
        'command-timeout', 'other-user', 'user',
    ],
};

/** Index of the command sudo runs, past its options, their values and NAME=value words, or -1. */
function sudoTarget(w) {
    for (let k = 1; k < w.length; k++) {
        const a = w[k];
        if (isAssignment(a)) continue;
        if (a === '--') return k + 1 < w.length ? k + 1 : -1;
        if (!a.startsWith('-') || a === '-') return k;
        if (a.startsWith('--')) {
            const eq = a.indexOf('=');
            const name = a.slice(2, eq === -1 ? undefined : eq);
            const hits = SUDO_GETOPT.long.filter((l) => l.startsWith(name));
            const opt = SUDO_GETOPT.long.includes(name) ? name : hits.length === 1 ? hits[0] : null;
            if (eq === -1 && SUDO_GETOPT.takesValue.includes(opt)) k++;
            continue;
        }
        for (let j = 1; j < a.length; j++) {
            if (SUDO_GETOPT.optional.includes(a[j])) break; // `sudo -hgit`: git is -h's value
            if (!SUDO_GETOPT.value.includes(a[j])) continue;
            if (j + 1 === a.length) k++; // the value is the next word
            break;
        }
    }
    return -1;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Normalise OWNER/REPO, HOST/OWNER/REPO, or a github URL to "owner/repo". */
export function normalizeRepo(value) {
    return String(value)
        .trim()
        .toLowerCase()
        .replace(/^(?:https?:\/\/|git@|ssh:\/\/git@)?github\.com[/:]/, '')
        .replace(/\.git$/, '')
        .replace(/\/+$/, '');
}

/** True if a word is (a URL for) chrisvel/tududi, optionally with a suffix path. */
export function namesUpstream(word) {
    const w = String(word).toLowerCase();
    return new RegExp(
        `^(?:(?:https?://|git@|ssh://git@)?github\\.com[/:])?${UPSTREAM}(?:\\.git)?(?:/.*)?$`
    ).test(w);
}

function isFork(value) {
    return normalizeRepo(value) === FORK;
}

/**
 * Extract the effective --repo/-R value from gh args, or null. gh honours the
 * LAST repeated flag, so a fork flag followed by another repo must not pass:
 * if any value is not the fork, that one is returned; otherwise the last.
 */
function repoFlag(args) {
    const values = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--repo' || a === '-R') values.push(args[++i] ?? '');
        else if (a.startsWith('--repo=')) values.push(a.slice(7));
        else if (a.startsWith('-R') && a.length > 2 && !a.startsWith('--')) values.push(a.slice(2));
    }
    if (!values.length) return null;
    return values.find((v) => !isFork(v)) ?? values[values.length - 1];
}

const block = (reason) => ({ blocked: true, reason: `${reason}\n${GUIDANCE}` });

const LOCAL_GUIDANCE =
    'The auto-approved test and git commands must not run injected code or write ' +
    'files: that would bypass the .env read-deny and the ask/deny rules on the files ' +
    'that bound agents (see docs/security/SECURITY-AI.md). Run the plain command, or ' +
    'ask the owner to run this one.';
const blockLocal = (reason) => ({ blocked: true, reason: `${reason}\n${LOCAL_GUIDANCE}` });

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

/**
 * Variables that make any process (node, npm, bash, the loader) run extra code.
 * HOME and XDG_CONFIG_HOME pick the folder git reads its global config from
 * (`$HOME/.gitconfig`, `$XDG_CONFIG_HOME/git/config`), and the settings env in
 * .claude/settings.json does not replace it: `HOME=planted; git diff` runs a
 * diff.external a branch committed in planted/.gitconfig. HOME is always
 * exported, so the stand-alone assignment reaches the next command too (#640).
 */
function isCodeEnv(name) {
    return (
        /^(NODE_OPTIONS|NODE_PATH|NODE_REPL_EXTERNAL_MODULE|LD_PRELOAD|LD_AUDIT|LD_LIBRARY_PATH|BASH_ENV|LESSOPEN|LESSCLOSE|HOME|XDG_CONFIG_HOME)$/.test(name) ||
        /^DYLD_/.test(name) ||
        /^npm_config_/i.test(name)
    );
}

function checkCodeEnv(names) {
    const hit = names.find(isCodeEnv);
    if (hit) return blockLocal(`Blocked: setting ${hit} can load and run arbitrary code in the commands that follow.`);
    return null;
}

/**
 * A name a builtin assigns without an `NAME=value` word: `read -r HOME`,
 * `printf -v PATH ...`, `mapfile -t PATH < list`, `for HOME in planted`. HOME,
 * XDG_CONFIG_HOME and the other code variables are exported, so the git after
 * it reads the planted value just as it would after `HOME=planted;`. PATH is
 * already exported, so assigning it picks which git the next command runs. A
 * GIT_CONFIG_* name overwrites the settings env in .claude/settings.json.
 * `NAME[0]` assigns an element of NAME, which for an exported name is its value.
 */
function checkAssignedName(word, what) {
    const name = word.replace(/\[.*$/, '');
    if (name.includes('GIT_CONFIG')) return blockSettingsEnvOverwrite(what);
    if (name === 'PATH') return blockPathAssignment(what);
    return checkCodeEnv([name]);
}

/**
 * The names an arithmetic text assigns: `NAME = 1`, `NAME += 1`, `NAME[0] = 1`,
 * `NAME++`, `--NAME`. `let` and `(( ))` assign the name on the left of the
 * expression with no NAME=value word, so bash does it to an exported HOME, to
 * PATH or to a GIT_CONFIG_* name just as `HOME=planted;` would. A comparison
 * (`==`, `<=`, `>=`, `!=`) assigns nothing. Reading more names than bash
 * assigns can only over-refuse.
 */
function arithmeticAssignedNames(text) {
    const names = new Set();
    const name = '[A-Za-z_][A-Za-z0-9_]*';
    const index = '(?:\\[[^\\]]*\\]\\s*)?';
    for (const m of text.matchAll(new RegExp(`(${name})\\s*${index}(?:[-+*/%&^|]|<<|>>)?=(?!=)`, 'g'))) names.add(m[1]);
    for (const m of text.matchAll(new RegExp(`(?:\\+\\+|--)\\s*(${name})|(${name})\\s*${index}(?:\\+\\+|--)`, 'g'))) {
        names.add(m[1] ?? m[2]);
    }
    return [...names];
}

/** The refusal for the first gated name an arithmetic text assigns, or null. */
function checkArithmeticNames(text, what) {
    for (const name of arithmeticAssignedNames(text)) {
        const refusal = checkAssignedName(name, what(name));
        if (refusal) return refusal;
    }
    return null;
}

/**
 * Every `(( ... ))` command and `$(( ... ))` expansion in a command line is
 * read for the names it assigns. The tokenizer reads them as nested subshells
 * and sees no NAME=value word in `(( PATH = 1 ))`, so this reads the text.
 */
function checkArithmeticAssignments(command) {
    let i = command.indexOf('((');
    while (i !== -1) {
        spend();
        let depth = 0;
        let j = i;
        do {
            if (command[j] === '(') depth++;
            else if (command[j] === ')') depth--;
            j++;
        } while (depth > 0 && j < command.length);
        const refusal = checkArithmeticNames(command.slice(i + 2, j), (name) => `(( ${name} = ... ))`);
        if (refusal) return refusal;
        i = command.indexOf('((', j);
    }
    // The legacy `$[ HOME = 1 ]` expansion is arithmetic as `$(( ))` is, and so
    // are the offset and length of a substring (`${x:HOME=1}`, `${x:0:HOME=1}`),
    // also inside double quotes. `:-`, `:=`, `:+` and `:?` are default-value
    // forms whose word is not arithmetic. Text in single quotes is read too,
    // which can only over-refuse.
    for (const m of command.matchAll(/\$\[([^\]]*)\]?/g)) {
        spend();
        const refusal = checkArithmeticNames(m[1], (name) => `$[ ${name} = ... ]`);
        if (refusal) return refusal;
    }
    const substring = /\$\{(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*])(?:\[[^\]]*\])?:(?![-=+?])([^}]*)\}?/g;
    for (const m of command.matchAll(substring)) {
        spend();
        const refusal = checkArithmeticNames(m[1], (name) => `\${x:${name}=...}`);
        if (refusal) return refusal;
    }
    return null;
}

// Bash's integer variables (`declare -i n`, `local -i n`): every value given
// to one is arithmetic, so `declare -i n=HOME=1` and `declare -i n; n=HOME=5`
// assign HOME with no HOME=value word. The names are collected from the whole
// line first and kept on the state, so a substitution sees them too.
const DECLARERS = new Set(['declare', 'typeset', 'local']);

function integerNames(segments, outer) {
    const names = new Set(outer ?? []);
    for (const words of segments) {
        const at = words.findIndex((x) => DECLARERS.has(x));
        if (at === -1) continue;
        const args = words.slice(at + 1);
        if (!args.some((a) => /^-[a-zA-Z]*i/.test(a))) continue;
        for (const a of args) {
            if (a.startsWith('-') || a.startsWith('+')) continue;
            names.add(a.split('=', 1)[0].replace(/\+$/, '').replace(/\[.*$/, ''));
        }
    }
    return names;
}

// Inside `[[ ]]` both sides of -eq, -ne, -lt, -le, -gt and -ge are arithmetic,
// so `[[ x=HOME=1 -eq 1 ]]` assigns HOME.
const NUMBER_TEST = /^-(?:eq|ne|lt|le|gt|ge)$/;
// A descriptor variable (`exec {HOME}>/dev/null`, `: {PATH}<<<x`) is assigned
// the number of the descriptor bash opens, and its subscript is arithmetic.
// The reader keeps `{NAME}` as a word of its own; one that is not before a
// redirection is plain text, and refusing it only refuses more.
const DESCRIPTOR_VARIABLE = /^\{([A-Za-z_][A-Za-z0-9_]*)(?:\[([\s\S]*)\])?\}$/;
// `PATH[0]=10` assigns element 0, which is PATH itself; the reader does not
// take a word with a subscript before its `=` as an assignment.
const ELEMENT_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\[[^\]]*\]\+?=/;

/**
 * The refusal for a name a word assigns that no NAME=value word shows: a value
 * given to an integer variable, an operand of a `[[ ]]` number test, a
 * descriptor variable or its subscript, and an array element; or null. Every
 * word of every segment is read, wherever it stands, which can only over-refuse.
 */
function checkWordAssignments(command, segments, state) {
    state.integers = integerNames(segments, state.integers);
    const tests = command.includes('[[');
    for (const words of segments) {
        for (let k = 0; k < words.length; k++) {
            spend();
            const word = words[k];
            if (isAssignment(word)) {
                const eq = word.indexOf('=');
                if (state.integers.has(word.slice(0, eq).replace(/\+$/, ''))) {
                    const refusal = checkArithmeticNames(word.slice(eq + 1), () => `declare -i ...; ${word}`);
                    if (refusal) return refusal;
                }
            }
            const element = ELEMENT_ASSIGNMENT.exec(word);
            if (element) {
                const refusal = checkAssignedName(element[1], word);
                if (refusal) return refusal;
            }
            if (tests && NUMBER_TEST.test(word)) {
                for (const side of [words[k - 1], words[k + 1]]) {
                    if (side === undefined) continue;
                    const refusal = checkArithmeticNames(side, () => `[[ ${side} ${word} ... ]]`);
                    if (refusal) return refusal;
                }
            }
            const fd = DESCRIPTOR_VARIABLE.exec(word);
            if (fd) {
                const refusal = checkAssignedName(fd[1], word) ?? checkArithmeticNames(fd[2] ?? '', () => word);
                if (refusal) return refusal;
            }
        }
    }
    return null;
}

function blockPathAssignment(what) {
    return blockLocal(
        `Blocked: \`${what}\` sets PATH, which is already exported, so the next command is looked up in the ` +
            'folders it names and can run a program a branch committed there.'
    );
}

// ---------------------------------------------------------------------------
// Directory changes
// ---------------------------------------------------------------------------

// The checkout's real path, and whether a real path lies in it. projectRoot()
// throws when the root cannot be resolved; each caller then fails closed.
const projectRoot = () => realpathSync(process.env.CLAUDE_PROJECT_DIR || process.cwd());
const isInside = (root, path) => path === root || path.startsWith(root + sep);

/**
 * Every operand check here resolves paths against the checkout, so a `cd` that
 * leaves it makes them meaningless: `cd /tmp && git diff -- x .env` runs git
 * outside any repository, where it falls back to --no-index and prints both
 * files, while both operands looked like in-tree paths. It is the shell's
 * spelling of `git -C DIR`. A change stays allowed only when its one operand is
 * the project root or a literal relative path with no `..` whose real path is
 * inside the checkout. Anything that cannot be read as a literal path leaves:
 * no operand (HOME), `-`, `~`, a `$` or backtick, a glob, a nonexistent path,
 * and every `popd`. With CDPATH set, bash searches it for a relative name that
 * does not start with `./`, so those leave too. Returns the change as typed
 * when it may leave the checkout, else null.
 */
function directoryChangeLeaves(cmd, args, cdpath) {
    const shown = [cmd, ...args].join(' ');
    if (cmd === 'popd' || args.length !== 1) return shown;
    const target = args[0];
    if (target === '$CLAUDE_PROJECT_DIR' || target === '${CLAUDE_PROJECT_DIR}') return null;
    if (target === '' || /^[-+~]|[$`*?[{]/.test(target)) return shown;
    if (!target.startsWith('/') && (target.split('/').includes('..') || (cdpath && !target.startsWith('./')))) return shown;
    try {
        const root = projectRoot();
        const resolved = realpathSync(target.startsWith('/') ? target : join(root, target));
        return isInside(root, resolved) ? null : shown;
    } catch {
        return shown;
    }
}

// `ln` makes or replaces a link before a later `cd` or `git -C` on the same
// line follows it (`ln -s /tmp t && cd t`), so the folder this hook finds on
// disk is not the one the shell enters. `mv` and `cp` do the same with a link
// an earlier call made (`mv out tests && cd tests`, `rm -rf tests && cp -P out
// tests`). On a line that mentions any of them, every cd, pushd and popd counts
// as leaving the checkout, and `git -C` is refused. The text is read with
// quotes, backslashes and `$` removed, so a quoted mention counts too, which
// can only over-refuse.
const MENTIONS_LINKER = /(?:^|[^\w.+-])(?:ln|mv|cp)(?:$|[^\w.+-])/;
const mentionsLinker = (command) => MENTIONS_LINKER.test(command.replace(/\\\n/g, '').replace(/[$"'\\]/g, ''));

const LINKING_HINT =
    ' This line also runs ln, mv or cp, which can turn a folder into a link out of the checkout: run those in a ' +
    'Bash call of their own.';

// ---------------------------------------------------------------------------
// gh
// ---------------------------------------------------------------------------

function checkGhApi(args) {
    let method = null;
    let hasBody = false;
    const positionals = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-X' || a === '--method') method = (args[++i] ?? '').toUpperCase();
        else if (a.startsWith('--method=')) method = a.slice(9).toUpperCase();
        else if (/^-X./.test(a)) method = a.slice(2).toUpperCase();
        else if (['-f', '-F', '--field', '--raw-field', '--input'].includes(a)) {
            hasBody = true;
            i++;
        } else if (/^--(field|raw-field|input)=/.test(a) || /^-[fF]./.test(a)) hasBody = true;
        else if (['-H', '--header', '--hostname', '-q', '--jq', '-t', '--template', '--cache'].includes(a)) i++;
        else if (!a.startsWith('-')) positionals.push(a);
    }
    const endpoint = (positionals[0] ?? '').replace(/^\/+/, '');
    const mutating = method ? !['GET', 'HEAD'].includes(method) : hasBody;
    const isGraphql = endpoint.toLowerCase() === 'graphql';

    if (isGraphql) {
        // GraphQL is always POST; allow queries, refuse mutations (target unknowable).
        if (args.some((a) => /\bmutation\b/i.test(a))) {
            return block('Blocked: `gh api graphql` mutation. The target repository cannot be verified.');
        }
        // The query must be a visible literal: a body from a file/stdin (--input,
        // query=@file) or a shell variable could hide a mutation.
        const query = args.map((a) => /^query=([\s\S]*)$/.exec(a)).find(Boolean);
        const opaque =
            args.some((a) => a === '--input' || a.startsWith('--input=')) ||
            !query ||
            /^[@$]/.test(query[1]);
        if (opaque) {
            return block('Blocked: `gh api graphql` without an inline literal `-f query=...`; the request cannot be inspected for mutations.');
        }
        return null;
    }
    if (!mutating) return null;

    // `{owner}/{repo}` placeholders resolve to gh's default repo, which may be upstream.
    const m = /^repos\/([^/]+\/[^/?#]+)(?:[/?#]|$)/i.exec(endpoint);
    if (m && m[1].toLowerCase() === FORK) return null;

    return block(
        `Blocked: mutating \`gh api\` call (${method ?? 'implicit POST'}) to "${endpoint || '?'}"; ` +
            'only paths under repos/Danathar/tududi are allowed.'
    );
}

function checkGh(args, envRepo) {
    // Locate group and action (first two non-flag words).
    // The value of --repo/-R is not a command word, wherever the flag sits
    // (`gh -R chrisvel/tududi pr create` must still resolve to group "pr").
    const plain = args.filter((a, n) => !a.startsWith('-') && !['--repo', '-R'].includes(args[n - 1]));
    const group = plain[0];
    if (!group) return null;

    if (group === 'api') return checkGhApi(args.slice(args.indexOf('api') + 1));
    if (!Object.hasOwn(GH_GROUPS, group)) {
        // Fail closed: groups outside GH_GROUPS pass only via the explicit
        // read-only allowlist (GH_OTHER_READONLY). This also covers `gh alias set`,
        // which could define an alias that hides a write.
        const allowed = GH_OTHER_READONLY[group];
        if (allowed === true || (Array.isArray(allowed) && allowed.includes(plain[1] ?? ''))) return null;
        return block(
            `Blocked: \`gh ${group} ${plain[1] ?? ''}\` is not on the read-only allowlist ` +
                '(unknown or mutating gh command; the target repository cannot be verified).'
        );
    }

    const action = plain[1] ?? '';
    const flagRepo = repoFlag(args);
    const target = flagRepo ?? envRepo;

    // Reads against upstream are harmless; anything else aimed at it is refused.
    if (target !== null && namesUpstream(target) && !GH_GROUPS[group].includes(action)) {
        return block(`Blocked: \`gh ${group} ${action}\` targets ${UPSTREAM}.`);
    }

    if (group === 'repo' && action === 'set-default') {
        const rest = plain.slice(2);
        if (args.includes('--view') || args.includes('-v')) return null;
        if (rest.length === 1 && isFork(rest[0])) return null;
        return block('Blocked: `gh repo set-default` must be `gh repo set-default Danathar/tududi` (or --view).');
    }

    if (GH_GROUPS[group].includes(action)) return null; // read-only

    // A write that names upstream anywhere (e.g. `gh repo sync chrisvel/tududi`,
    // `gh pr merge <upstream PR URL>`) is refused even if --repo points at the fork.
    if (args.some(namesUpstream)) {
        return block(`Blocked: \`gh ${group} ${action}\` names ${UPSTREAM}.`);
    }

    if (group === 'repo') {
        // Repo-scoped writes take the repo as the word right after the action
        // (`gh repo edit Danathar/tududi ...`). A later plain word may be a flag
        // value (`gh repo edit -d Danathar/tududi` edits gh's default repo).
        const words = args.flatMap((a, n) => (!a.startsWith('-') && !['--repo', '-R'].includes(args[n - 1]) ? [n] : []));
        const repoArg = args[words[1] + 1];
        if (isFork(flagRepo ?? '') || (repoArg !== undefined && isFork(repoArg)) || isFork(envRepo ?? '')) return null;
        return block(`Blocked: \`gh repo ${action}\` without an explicit Danathar/tududi target.`);
    }

    if (target === null) {
        return block(`Blocked: \`gh ${group} ${action}\` has no --repo/-R/GH_REPO; gh would default to the upstream parent.`);
    }
    if (!isFork(target)) {
        return block(`Blocked: \`gh ${group} ${action}\` targets "${target}", not Danathar/tududi.`);
    }
    if (group === 'pr' && action === 'create') return checkPrCreate(args);
    return null;
}

/** AGENTS.md: PRs are created with an explicit `--base main` and `--head <branch>`. */
function checkPrCreate(args) {
    // Flags whose value must be skipped so e.g. `--body "-Bump deps"` is not read as `-B`.
    const takesValue = new Set([
        '--title', '-t', '--body', '-b', '--body-file', '-F', '--label', '-l', '--assignee', '-a',
        '--reviewer', '-r', '--milestone', '-m', '--project', '-p', '--template', '-T',
    ]);
    const flagValue = (long, short) => {
        let found = null;
        for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (a === long || a === short) found = args[i + 1] ?? '';
            else if (a.startsWith(`${long}=`)) found = a.slice(long.length + 1);
            else if (a.startsWith(short) && a.length > 2 && !a.startsWith('--')) found = a.slice(2); // -Bdevelop
            if (a === long || a === short || takesValue.has(a)) i++; // skip this flag's value
        }
        return found; // gh honours the last occurrence of a repeated flag
    };
    const base = flagValue('--base', '-B');
    const head = flagValue('--head', '-H');
    if (base !== 'main') {
        return block('Blocked: `gh pr create` needs an explicit `--base main`.');
    }
    if (!head) {
        return block('Blocked: `gh pr create` needs an explicit `--head <branch>`.');
    }
    return null;
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

// git config keys that can redirect a push (RISKY_GIT_CONFIG) or make git run a
// program or read config from elsewhere (EXEC_GIT_CONFIG) come from the shared
// reader. This guard also refuses the keys below, which it refused before it
// adopted the shared reader and the shared list does not name
// (core.excludesfile, core.worktree, difftool.*, mergetool.*, ssh.*, sendemail.*).
const LOCAL_EXEC_GIT_CONFIG =
    /^(core\.(pager|editor|fsmonitor|hookspath|askpass|gitproxy|attributesfile|excludesfile|worktree)$|pager\.|diff\.|difftool\.|merge\.|mergetool\.|filter\.|alias\.|include\.|includeif\.|gpg\.|ssh\.|sequence\.editor$|interactive\.difffilter$|uploadpack\.|protocol\.|sendemail\.)/i;
const runsProgram = (key) => EXEC_GIT_CONFIG.test(key) || LOCAL_EXEC_GIT_CONFIG.test(key);

// GIT_* variables that only set identity, locking or pathspec behaviour.
const SAFE_GIT_ENV = new Set([
    'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE',
    'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
    'GIT_TERMINAL_PROMPT', 'GIT_OPTIONAL_LOCKS', 'GIT_MERGE_AUTOEDIT',
    'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS',
    'GIT_FLUSH', 'GIT_ADVICE', 'GIT_PROGRESS_DELAY',
]);

function checkGitEnv(env) {
    for (const [name, value] of Object.entries(env)) {
        // PROGRAM_ENV (GIT_PAGER, PAGER, editors) is harmless only with a NOOP_PROGRAMS value.
        const unsafe = PROGRAM_ENV.has(name)
            ? !NOOP_PROGRAMS.has(String(value ?? '\0'))
            : name === 'PATH' || (/^GIT_/.test(name) && !SAFE_GIT_ENV.has(name));
        if (unsafe) {
            return blockLocal(`Blocked: \`git\` with ${name}= in its environment can run another program or read/write other files.`);
        }
    }
    return null;
}

/**
 * Run `check` with the variables written in front of a command string added to
 * state.prefixEnv: `GIT_EXTERNAL_DIFF=x bash -c 'git diff'` starts the git in
 * the string with them set. Kept apart from state.exportedEnv because they last
 * only as long as the string: the git after
 * `PATH=./node_modules/.bin:$PATH bash -c 'eslint .'` does not see that PATH.
 */
function withPrefixEnv(env, state, check) {
    const outer = state.prefixEnv;
    state.prefixEnv = { ...outer, ...env };
    const refusal = check();
    state.prefixEnv = outer;
    return refusal;
}

// The special builtins. bash keeps an assignment in front of one for what the
// builtin itself sets off, such as a trap action that runs as `X=1 exit` ends
// the shell, and in POSIX mode for every later command too.
const SPECIAL_BUILTINS = new Set([
    ':', '.', 'break', 'continue', 'eval', 'exec', 'exit', 'export', 'readonly',
    'return', 'set', 'shift', 'source', 'times', 'trap', 'unset',
]);

/**
 * Record the assignments in front of the special builtin `cmd` as exported when
 * a trap or a later command may get them, so checkCommand() reads the line again
 * with them. A harmless value never replaces the one on record: it may not last.
 */
function exportBeforeBuiltin(cmd, inlineEnv, state) {
    if (!SPECIAL_BUILTINS.has(cmd) || !Object.keys(inlineEnv).length) return;
    if (!state.posix && !state.knownSegments.some(setsTrap)) return;
    for (const [name, value] of Object.entries(inlineEnv)) {
        if (state.exportedEnv && Object.hasOwn(state.exportedEnv, name) && NOOP_PROGRAMS.has(value)) continue;
        (state.exportedEnv ??= {})[name] = value;
    }
}

// bash's long options whose value is the next word.
const SHELL_FILE_OPTIONS = new Set(['--rcfile', '--init-file']);

/**
 * The leading options of `set` or of a shell, as { allexport, command, stdin,
 * operands }. allexport: whether they turn it on, by `-a`, also in a cluster
 * (`-ea`), or by `-o allexport`. command, stdin: whether a shell got -c or -s.
 * operands: the words after the options and their values, so
 * `set -- -a` and a script's own arguments turn nothing on.
 */
function readShellOptions(args) {
    let allexport = false;
    let command = false;
    let stdin = false;
    let k = 0;
    for (; k < args.length && /^[-+]./.test(args[k]); k++) {
        const a = args[k];
        if (a === '--') {
            k++;
            break;
        }
        if (a.startsWith('--')) {
            if (SHELL_FILE_OPTIONS.has(a)) k++;
            continue;
        }
        const on = a.startsWith('-');
        if (on && a.includes('a')) allexport = true;
        if (on && a.includes('c')) command = true;
        if (on && a.includes('s')) stdin = true;
        // Each -o and bash's -O takes an option name from the next word
        // (`-euo pipefail`, `-oo errexit pipefail`).
        for (let n = a.match(/o/gi)?.length ?? 0; n > 0 && !/^[-+]/.test(args[k + 1] ?? '-'); n--) {
            k++;
            if (on && args[k] === 'allexport') allexport = true;
        }
    }
    return { allexport, command, stdin, operands: args.slice(k) };
}

// Value-taking short options of the diff/log family; a cluster's value starts at them.
const GIT_SHORT_VALUED = 'SGIlnUMCBXL';
// Subcommands whose -o names an output file or directory.
const GIT_O_WRITES = new Set(['format-patch', 'archive', 'bugreport', 'diagnose']);

/** Whether a git option makes fetch|pull|clone|ls-remote|archive run the program it names. */
function runsUploadPack(sub, a) {
    return (
        GIT_UPLOAD_PACK_SUBCOMMANDS.has(sub) &&
        (GIT_UPLOAD_PACK_OPTION.test(a) ||
            ((sub === 'ls-remote' || sub === 'archive') && GIT_EXEC_OPTION.test(a)) ||
            ((sub === 'clone' || sub === 'ls-remote') && GIT_SHORT_UPLOAD_PACK.test(a)))
    );
}

/**
 * Options that make an otherwise read-only git command write a file at a chosen
 * path (`--output=`, format-patch `-o`), read any file on the machine
 * (`diff --no-index`, `--orderfile`/`-O`) or run a program (`--ext-diff`,
 * `--open-files-in-pager`, `fetch --upload-pack`). Pathspecs after `--` are not
 * options. Any option that starts with `--out`, `--no-ind` or `--orde` is
 * refused, which is stricter than the shared REFUSED_GIT_OPTION (the prefixes
 * git accepts of `--output` and `--no-index`): it also refuses
 * `--output-directory` and spellings that brace expansion completes
 * (`--outpu{t,t}=FILE`).
 */
function checkGitFileOptions(sub, rest) {
    for (const a of rest) {
        if (a === '--') break;
        if (/^--out/.test(a)) return blockLocal(`Blocked: \`git ${sub} ${a.split('=')[0]}\` writes a file at a chosen path.`);
        if (/^--no-ind/.test(a)) return blockLocal(`Blocked: \`git ${sub} --no-index\` reads files outside the repository's history (e.g. .env).`);
        if (/^--orde/.test(a)) return blockLocal(`Blocked: \`git ${sub} --orderfile\` reads an arbitrary file.`);
        if (/^--upload-pack/.test(a) || runsUploadPack(sub, a)) {
            return blockLocal(`Blocked: \`git ${sub} ${a.split('=')[0]}\` runs a chosen program (--upload-pack, --exec, clone/ls-remote -u).`);
        }
        if (REFUSED_GIT_OPTION.test(a)) {
            return blockLocal(`Blocked: \`git ${sub} ${a.split('=')[0]}\` writes a file, reads outside the repository or runs a program.`);
        }
        if (/^-[^-]/.test(a)) {
            if (GIT_O_WRITES.has(sub) && a.includes('o')) {
                return blockLocal(`Blocked: \`git ${sub} -o\` writes files at a chosen path.`);
            }
            for (const ch of a.slice(1)) {
                if (ch === 'O') return blockLocal(`Blocked: \`git ${sub} -O\` reads a chosen file (--orderfile) or runs a program (grep --open-files-in-pager).`);
                if (GIT_SHORT_VALUED.includes(ch)) break;
            }
        }
    }
    return null;
}

// .claude/settings.json sets safe.bareRepository=explicit through
// GIT_CONFIG_COUNT / GIT_CONFIG_KEY_0 / GIT_CONFIG_VALUE_0. Removing any of
// them (`unset`, `env -u`) puts git back on its default, and a committed bare
// repository's diff.*.textconv runs again. A name is refused when it contains
// GIT_CONFIG, and so is any word bash rewrites before unset or env sees it
// (`${!GIT_CONFIG@}`, `$v`, `GIT_{CONFIG_COUNT,X}`, a glob): only a plain word
// of letters, digits, `_` and `-` (a name or an option) passes.
function removesSettingsEnv(name) {
    return name.includes('GIT_CONFIG') || /[^\w-]/.test(name);
}

function blockSettingsEnvRemoval(what) {
    return blockLocal(
        `Blocked: \`${what}\` can remove the GIT_CONFIG_* settings env in .claude/settings.json that stops a ` +
            'committed repository folder from running a program. Leave it set.'
    );
}

// A bare `GIT_CONFIG_COUNT=0` statement, or `declare GIT_CONFIG_VALUE_0=all`,
// changes the value and keeps the variable exported, so git reads the new
// value: the same effect as removing it.
function blockSettingsEnvOverwrite(what) {
    return blockLocal(
        `Blocked: \`${what}\` overwrites the GIT_CONFIG_* settings env in .claude/settings.json that stops a ` +
            'committed repository folder from running a program; the variable stays exported, so git reads the ' +
            'new value. Leave it set.'
    );
}

// A word that starts with the home folder as the shell expands it: `~`,
// `~name` (that user's home, the current user's own name included), `$HOME`,
// `${HOME}` and the `${HOME<operator>...}` forms (`${HOME:-/}`). `$PWD`,
// `$OLDPWD` and `$TMPDIR` count the same way: they expand to an absolute path,
// or to nothing (`/x` when unset), so `"$PWD/../x"` climbs out of the checkout
// while it reads like a path inside it.
const HOME_OPERAND =
    /^(?:~[\w.-]*|\$(?:HOME|PWD|OLDPWD|TMPDIR)|\$\{(?:HOME|PWD|OLDPWD|TMPDIR)(?:[:#%/^,@+=?-][^}]*)?\})(?:\/|$)/;

// The first `git diff` operand that names a path outside the checkout, or
// undefined. git diff falls back to --no-index when an operand points outside
// the working tree and prints both files (`git diff /dev/null ./.env`,
// `git diff -- /home/me/.ssh/id_ed25519 README.md`), so every operand is read:
// the words after `--`, and the words before it that do not start with `-`.
// The word after a bare -S or -G is read too: git takes that -S as the value of
// a preceding option (`git diff --line-prefix -S /dev/null ./.env`), so the
// next word can be a real operand. Search text that looks like an outside path
// is written attached (`-S/api/v1`). Each is
// resolved from the project root, the shallowest folder inside the checkout,
// so a `..` that climbs out from any folder in it is caught; symlinks are
// resolved on the deepest part that exists. A revision (`HEAD~1`,
// `main..feature`, `HEAD:path`) resolves inside and is allowed.
function diffOperandOutside(rest) {
    let root;
    try {
        root = projectRoot();
    } catch {
        return rest.find((a) => a !== '--' && !a.startsWith('-'));
    }
    let options = true;
    for (const a of rest) {
        if (options && a === '--') {
            options = false;
            continue;
        }
        if (options && a.startsWith('-')) continue;
        let head = resolve(root, a);
        let tail = '';
        for (;;) {
            spend(); // a very deep missing path is walked one folder at a time
            try {
                head = realpathSync(head);
                break;
            } catch {
                const parent = dirname(head);
                if (parent === head) break;
                tail = tail ? join(basename(head), tail) : basename(head);
                head = parent;
            }
        }
        const real = tail ? join(head, tail) : head;
        if (!isInside(root, real)) return a;
    }
    return undefined;
}

// git's global options whose value is the next word (see checkGit()).
const GIT_GLOBAL_VALUE_OPTIONS = ['-C', '-c', '--namespace', '--config-env', '--attr-source'];

/** Whether git's global options before the subcommand include `-C` (also `-CDIR`). */
function gitChangesFolder(args) {
    for (let i = 0; i < args.length && args[i].startsWith('-'); i += GIT_GLOBAL_VALUE_OPTIONS.includes(args[i]) ? 2 : 1) {
        if (args[i] === '-C' || /^-C./.test(args[i])) return true;
    }
    return false;
}

function checkGit(args, inlineEnv = {}, exported = {}) {
    // Walk global options to find the subcommand, vetting `-c key=value`.
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
        const a = args[i];
        let configKey = null;
        if (a === '-c' || a === '--config-env') configKey = (args[i + 1] ?? '').split('=')[0];
        else if (a.startsWith('--config-env=')) configKey = a.slice(13).split('=')[0];
        if (configKey !== null && RISKY_GIT_CONFIG.test(configKey)) {
            return block(`Blocked: \`git ${a} ${configKey}=...\` could redirect pushes or credentials.`);
        }
        if (configKey !== null && runsProgram(configKey)) {
            return blockLocal(`Blocked: \`git ${a} ${configKey}=...\` can make git run a program or read other files.`);
        }
        // `-c` is read at the same scope as the GIT_CONFIG_* env in
        // .claude/settings.json and wins over it, so `-c safe.bareRepository=all`
        // would switch that protection off: git would load a bare repository a
        // branch committed and run its diff.*.textconv program. git reads the
        // section name in any case.
        if (configKey !== null && /^safe\./i.test(configKey)) {
            return blockLocal(
                `Blocked: \`git ${a} ${configKey}=...\` overrides the safe.* setting in .claude/settings.json ` +
                    'that stops a committed repository folder from running a program. Run git without it.'
            );
        }
        if (a.startsWith('--exec-path=')) {
            return blockLocal('Blocked: `git --exec-path=...` makes git run programs from a chosen directory.');
        }
        // `--shallow-file PATH` reads PATH as the shallow list, and git's error
        // quotes the first line it cannot parse, so `--shallow-file .env` prints
        // a line of .env (#640). Nothing ordinary passes this internal option.
        if (a === '--shallow-file' || a.startsWith('--shallow-file=')) {
            return blockLocal('Blocked: `git --shallow-file` reads a chosen file (e.g. .env) and quotes it in its error.');
        }
        // safe.bareRepository=explicit (.claude/settings.json) refuses a bare
        // repository git finds by itself, but allows one that is named, and
        // these options name it: a bare repository committed in a branch could
        // then run its diff.*.textconv program. --work-tree reads outside the
        // project. git matches these global options exactly, not by prefix.
        if (['--git-dir', '--bare', '--work-tree'].includes(a) || /^--(?:git-dir|work-tree)=/.test(a)) {
            return blockLocal(
                `Blocked: \`git ${a.split('=')[0]}\` points git at another repository or work tree, ` +
                    'whose config can make git run a program. Run git from the project without it.'
            );
        }
        // Options whose value is the next word. Without --attr-source here,
        // `git --attr-source HEAD -c safe.bareRepository=all log -p` stopped at
        // HEAD and never checked the -c after it.
        i += ['-C', '-c', '--namespace', '--config-env', '--attr-source'].includes(a) ? 2 : 1;
    }
    const sub = args[i];
    const rest = args.slice(i + 1);
    // `git diff -- ~/.bashrc README.md`: the shell expands the home folder
    // before git runs, the operand is outside the checkout, and git diff falls
    // back to --no-index and prints the file. Every word is read, after `--`
    // too; the quotes are gone, so `"$HOME/x"` and `${HOME}/x` read the same.
    if (sub === 'diff') {
        const home = rest.find((a) => HOME_OPERAND.test(a));
        if (home !== undefined) {
            return blockLocal(
                `Blocked: \`git diff ... ${home}\` names a file under the home folder, or under $PWD/.., $OLDPWD ` +
                    'or $TMPDIR, outside this checkout; the ' +
                    'shell expands it before git runs, and git diff falls back to --no-index and prints it. ' +
                    'Name files inside the checkout.'
            );
        }
        const outside = diffOperandOutside(rest);
        if (outside !== undefined) {
            return blockLocal(
                `Blocked: \`git diff ... ${outside}\` names a path outside this checkout; git diff falls back to ` +
                    '--no-index and prints it as a plain file. Name files inside the checkout.'
            );
        }
    }
    // `git -C DIR diff -- x .env` is the `cd DIR && git diff` move written as an
    // option: git runs outside this checkout, falls back to --no-index and
    // prints both files. Other subcommands keep `-C` (`git -C ../wt push`).
    if (sub === 'diff') {
        for (let k = 0; k < i; k++) {
            if (args[k] !== '-C') continue;
            const left = directoryChangeLeaves('git -C', [args[k + 1] ?? ''], false);
            if (left !== null) {
                return blockLocal(
                    `Blocked: \`${left} diff\` runs git outside this checkout, where it falls back to --no-index ` +
                        'and prints files an in-tree operand check cannot see. It is the shell\'s `cd DIR && git diff`. ' +
                        'Run git diff from the checkout and name the paths.'
                );
            }
        }
    }
    const env = { ...exported, ...inlineEnv };

    if (sub === 'push') {
        const envKey = Object.keys(env).find((k) => /^(GIT_CONFIG_|GIT_SSH)/i.test(k));
        if (envKey) return block(`Blocked: \`git push\` with ${envKey}= could redirect the push.`);
        return checkGitEnv(env) ?? checkGitPush(rest);
    }
    const envBlock = checkGitEnv(env);
    if (envBlock) return envBlock;
    if (sub === 'remote') return checkGitRemote(rest);
    if (sub === 'config') return checkGitConfig(rest);
    if (sub === undefined) return null;
    return checkGitFileOptions(sub, rest);
}

/** Writes to push-redirecting config keys (`git config remote.origin.url ...`). */
function checkGitConfig(rest) {
    // Only flags that pick a read mode. --show-origin/--show-scope are display
    // modifiers: `git config --show-scope remote.origin.url URL` still writes.
    const readOnly = ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l'];
    if (rest.some((a) => readOnly.includes(a))) return null;

    // Collect positionals, skipping the values of options that take one
    // (`git config -f .git/config remote.origin.url <url>`).
    const valueFlags = ['-f', '--file', '--blob', '--type', '--default', '--comment', '--value', '--url'];
    const positionals = [];
    for (let k = 0; k < rest.length; k++) {
        const a = rest[k];
        if (valueFlags.includes(a)) k++;
        else if (!a.startsWith('-')) positionals.push(a);
    }

    // Modern syntax: `git config set|unset|replace-all|... <key> [value]`.
    const verbs = ['set', 'unset', 'replace-all', 'add', 'rename-section', 'remove-section', 'edit'];
    const readVerbs = ['get', 'list'];
    let modifies = false;
    const verbRenames = positionals[0] === 'rename-section';
    if (positionals.length && readVerbs.includes(positionals[0])) return null;
    if (positionals.length && verbs.includes(positionals[0])) {
        if (positionals[0] === 'edit') {
            return block('Blocked: `git config edit` could redirect pushes or credentials.');
        }
        positionals.shift();
        modifies = true;
    }
    const key = positionals[0];
    // Legacy syntax: a write is `key value`, or --unset/--add/--replace-all/section edits.
    modifies =
        modifies ||
        positionals.length > 1 ||
        rest.some((a) => /^--(unset|unset-all|add|replace-all|remove-section|rename-section)$/.test(a));
    if (key !== undefined && RISKY_GIT_CONFIG.test(key) && modifies) {
        return block(`Blocked: \`git config ${key}\` write could redirect pushes or credentials.`);
    }
    if (key !== undefined && runsProgram(key) && modifies) {
        return blockLocal(`Blocked: \`git config ${key}\` write can make git run a program or read other files.`);
    }
    // Section renames move settings between names: check both the old and the new
    // section (`git config rename-section foo remote.origin` adopts foo.pushurl).
    const renames = verbRenames || rest.includes('--rename-section');
    if (renames && positionals.some((p) => RISKY_GIT_CONFIG.test(`${p}.x`) || runsProgram(`${p}.x`) || p.toLowerCase() === 'core')) {
        return block('Blocked: `git config rename-section` involving a remote/url/credential section (or one that runs programs) could redirect pushes.');
    }
    if (rest.includes('--edit') || rest.includes('-e')) {
        return block('Blocked: `git config --edit` could redirect pushes or credentials.');
    }
    return null;
}

// Long `git push` options that force, mirror, delete or redirect. git accepts any
// unambiguous abbreviation of a long option (`--force-w`, `--del`, `--mirr`), so a
// word that is a prefix of one of these is refused, not just the full spelling.
const PUSH_DANGER = [
    ['--force', 'force push'],
    ['--force-with-lease', 'force push'],
    ['--force-if-includes', 'force push'],
    ['--mirror', '`git push --mirror` overwrites the remote'],
    ['--delete', 'deleting remote refs'],
    ['--prune', 'deleting remote refs (--prune)'],
    ['--repo', '`git push --repo` redirects the push; name the remote `origin` instead'],
];

function checkGitPush(rest) {
    const positionals = [];
    for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (['-o', '--push-option', '--receive-pack', '--exec'].includes(a)) {
            i++;
            continue;
        }
        if (a.startsWith('--') && a.length > 2) {
            const name = a.split('=')[0];
            const hit = name.length >= 3 ? PUSH_DANGER.find(([full]) => full.startsWith(name)) : undefined;
            if (hit) return block(`Blocked: \`git push ${a}\`: ${hit[1]}.`);
        } else if (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)) {
            return block('Blocked: force push (-f).');
        } else if (/^-[a-zA-Z]*d[a-zA-Z]*$/.test(a)) {
            return block('Blocked: `git push -d` deletes remote refs.');
        } else if (!a.startsWith('-')) positionals.push(a);
    }
    const [remote, ...refspecs] = positionals;
    if (remote === undefined) {
        return block('Blocked: `git push` without an explicit remote; use `git push origin <branch>`.');
    }
    if (remote !== 'origin') {
        return block(`Blocked: \`git push ${remote}\`; only the \`origin\` remote may be pushed to.`);
    }
    if (refspecs.some((r) => r.startsWith('+'))) {
        return block('Blocked: force push via "+" refspec.');
    }
    if (refspecs.some((r) => r.startsWith(':'))) {
        return block('Blocked: `git push origin :ref` deletes a remote ref.');
    }
    return null;
}

function checkGitRemote(rest) {
    const sub = rest[0];
    const flags = [];
    const plain = [];
    for (let k = 1; k < rest.length; k++) {
        const a = rest[k];
        if (a.startsWith('-')) {
            flags.push(a);
            if (['-t', '-m', '--track', '--master'].includes(a)) k++; // option takes a value
        } else plain.push(a);
    }
    const [name, url] = plain;
    const originHint =
        'AGENTS.md defines origin as https://github.com/Danathar/tududi; it must not be removed, renamed or re-pointed.';

    // Anything that could remove, replace or re-point `origin` would defeat the
    // "push only to origin" rule (`git push origin` would then reach another repo).
    if (['remove', 'rm', 'rename'].includes(sub) && plain.includes('origin')) {
        return block(`Blocked: \`git remote ${sub}\` involving origin. ${originHint}`);
    }
    if (sub === 'add' && name === 'origin' && !isFork(url ?? '')) {
        return block(`Blocked: \`git remote add origin\` with a non-fork URL. ${originHint}`);
    }
    if (sub !== 'set-url') return null;
    if (url === undefined) return null;
    const push = flags.includes('--push');
    if (push && url !== 'DISABLE' && !(name === 'origin' && isFork(url))) {
        return block(
            `Blocked: \`git remote set-url --push ${name}\` to a real URL. ` +
                'Use `DISABLE` for upstream, or the Danathar/tududi URL for origin.'
        );
    }
    if (name === 'origin' && !isFork(url)) {
        return block(`Blocked: \`origin\` may only point at https://github.com/Danathar/tududi.`);
    }
    return null;
}

// ---------------------------------------------------------------------------
// node / npm (#65, #69)
// ---------------------------------------------------------------------------

/** A file pattern or path that stays inside the checkout: relative, no `..`. */
function isInRepoPath(p) {
    return !/^[/~]/.test(p) && !/^[a-z][a-z0-9+.-]*:/i.test(p) && !p.split(/[\\/]/).includes('..');
}

// node flags that load or run code, read an env file, or write a file.
const NODE_DENIED = /^--(eval|print|require|import|loader|experimental-loader|env-file|env-file-if-exists|experimental-config-file|experimental-default-config-file|inspect|inspect-brk|inspect-wait|inspect-port|debug-port|run|snapshot-blob|build-snapshot|build-snapshot-config|experimental-sea-config|openssl-config|experimental-policy|redirect-warnings|report-directory|report-filename|diagnostic-dir|cpu-prof-dir|heap-prof-dir|tls-keylog|localstorage-file|test-reporter|test-reporter-destination)(=|$)/;
// Short node flags that run code: -e, -p, -r (and clusters such as -pe).
const NODE_DENIED_SHORT = /^-[a-zA-Z]*[epr]/;

// Under `node --test`, only these flags (value = takes a value).
const NODE_TEST_FLAGS = {
    '--test': false, '--test-only': false, '--test-force-exit': false, '--test-update-snapshots': false,
    '--test-name-pattern': true, '--test-skip-pattern': true, '--test-concurrency': true,
    '--test-timeout': true, '--test-shard': true, '--test-isolation': true,
    '--test-reporter': true, '--test-reporter-destination': true,
    '--experimental-test-coverage': false, '--test-coverage-branches': true, '--test-coverage-functions': true,
    '--test-coverage-lines': true, '--test-coverage-include': true, '--test-coverage-exclude': true,
    '--experimental-test-module-mocks': false, '--experimental-test-snapshots': false,
    '--experimental-strip-types': false, '--no-experimental-strip-types': false,
    '--experimental-transform-types': false, '--experimental-vm-modules': false,
    '--no-warnings': false, '--enable-source-maps': false, '--trace-warnings': false,
    '--trace-uncaught': false, '--trace-deprecation': false, '--unhandled-rejections': true,
    '--stack-trace-limit': true, '--watch': false,
};
const NODE_TEST_REPORTERS = new Set(['spec', 'tap', 'dot', 'junit', 'lcov']);

function checkNode(args) {
    const isTest = args.some((a) => a === '--test' || a.startsWith('--test='));
    if (isTest) {
        // The auto-approved `node --test` shape: allowlist every word. Node may
        // still read options after the first file pattern, so all words are vetted.
        for (let k = 0; k < args.length; k++) {
            const a = args[k];
            if (a === '--') continue;
            if (!a.startsWith('-')) {
                if (!isInRepoPath(a)) return blockLocal(`Blocked: \`node --test ${a}\` names a file outside the checkout.`);
                continue;
            }
            const eq = a.indexOf('=');
            const name = eq === -1 ? a : a.slice(0, eq);
            if (!Object.hasOwn(NODE_TEST_FLAGS, name)) {
                return blockLocal(`Blocked: \`node --test ${name}\` is not on the test-runner flag allowlist (it can load code, read .env or write files).`);
            }
            if (!NODE_TEST_FLAGS[name]) continue;
            const value = eq === -1 ? args[++k] ?? '' : a.slice(eq + 1);
            if (name === '--test-reporter' && !NODE_TEST_REPORTERS.has(value)) {
                return blockLocal(`Blocked: \`node --test --test-reporter ${value}\` loads a reporter module; use a built-in reporter.`);
            }
            if (name === '--test-reporter-destination' && !['stdout', 'stderr'].includes(value)) {
                return blockLocal('Blocked: `node --test --test-reporter-destination` writes a file; use stdout or stderr.');
            }
        }
        return null;
    }
    // Any other node run: refuse the code-loading flags among node's own options.
    // The script is the first plain word that is not the value of a preceding
    // `--flag value` option; words after it are the script's own arguments.
    let maybeValue = false;
    for (const a of args) {
        if (a === '--') break;
        if (!a.startsWith('-')) {
            if (!maybeValue) break;
            maybeValue = false;
            continue;
        }
        if (NODE_DENIED.test(a) || (!a.startsWith('--') && NODE_DENIED_SHORT.test(a))) {
            return blockLocal(`Blocked: \`node ${a.split('=')[0]}\` loads or runs code (or reads/writes files) outside the script.`);
        }
        maybeValue = !a.includes('=');
    }
    return null;
}

// npm options (normalised: lower case, `_` as `-`) that run code, change which
// package.json or npmrc is used, or swap the shell that runs scripts.
const NPM_DENIED = new Set([
    'node-options', 'script-shell', 'shell', 'userconfig', 'globalconfig', 'prefix', 'c', 'call',
    'editor', 'browser', 'viewer', 'git', 'node-gyp', 'onload-script', 'init-module', 'logs-dir', 'cache',
]);
// npm expands any unambiguous prefix of a config key to the full key
// (`--node-o` -> `--node-options`, `--script-sh` -> `--script-shell`), so a
// denied option reached unabbreviated is still reachable abbreviated. Treat any
// option that is a non-empty prefix of a denied key as that denied key.
const isNpmDeniedAbbrev = (n) => n.length > 0 && [...NPM_DENIED].some((d) => d.startsWith(n));
const NPM_TEST_ALIASES = new Set(['test', 't', 'tst']);
const NPM_RUN_ALIASES = new Set(['run', 'run-script', 'rum', 'urn']);

// jest flags a test script may receive (value = takes a value). Anything else
// (--config, --setupFiles, --globalSetup, --reporters, --outputFile, --rootDir,
// --coverageDirectory, --testEnvironment, ...) can load code or write files.
const JEST_FLAGS = {
    ci: false, coverage: false, noCoverage: false, runInBand: false, i: false, verbose: false,
    silent: false, bail: false, b: false, watch: false, watchAll: false, detectOpenHandles: false,
    forceExit: false, passWithNoTests: false, listTests: false, onlyChanged: false, o: false,
    onlyFailures: false, f: false, updateSnapshot: false, u: false, colors: false, noColors: false,
    logHeapUsage: false, noStackTrace: false, expand: false, e: false, clearMocks: false,
    resetMocks: false, restoreMocks: false, errorOnDeprecated: false, json: false, useStderr: false,
    cache: false, noCache: false, lastCommit: false, randomize: false, watchman: false,
    noWatchman: false, findRelatedTests: false, showConfig: false, debug: false, help: false, version: false,
    t: true, testNamePattern: true, testPathPattern: true, testPathPatterns: true,
    testPathIgnorePatterns: true, maxWorkers: true, w: true, testTimeout: true, seed: true,
    shard: true, changedSince: true, maxConcurrency: true,
};
const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

function checkTestScriptArgs(script, scriptArgs) {
    for (let k = 0; k < scriptArgs.length; k++) {
        const a = scriptArgs[k];
        if (a === '--') continue;
        if (!a.startsWith('-')) {
            if (!isInRepoPath(a)) return blockLocal(`Blocked: \`npm ${script}\` argument "${a}" names a path outside the checkout.`);
            continue;
        }
        const eq = a.indexOf('=');
        const raw = (eq === -1 ? a : a.slice(0, eq)).replace(/^--?/, '');
        const name = camel(raw);
        if (!Object.hasOwn(JEST_FLAGS, name)) {
            return blockLocal(`Blocked: \`npm ${script}\` with \`${a.split('=')[0]}\` is not on the test-argument allowlist (it can load code or write files).`);
        }
        if (JEST_FLAGS[name] && eq === -1) k++; // skip the value
        if (/^testPath/.test(name)) {
            const value = eq === -1 ? scriptArgs[k] ?? '' : a.slice(eq + 1);
            if (!isInRepoPath(value)) return blockLocal(`Blocked: \`npm ${script} --${raw}\` names a path outside the checkout.`);
        }
    }
    return null;
}

function checkNpm(args) {
    const dd = args.indexOf('--');
    const npmArgs = dd === -1 ? args : args.slice(0, dd);
    const afterDd = dd === -1 ? [] : args.slice(dd + 1);
    const positionals = [];
    for (const a of npmArgs) {
        if (!a.startsWith('-')) {
            positionals.push(a);
            continue;
        }
        const name = a.replace(/^--?/, '').split('=')[0].toLowerCase().replace(/_/g, '-');
        const bare = name.replace(/^no-/, '');
        if (NPM_DENIED.has(name) || NPM_DENIED.has(bare)
            || isNpmDeniedAbbrev(name) || isNpmDeniedAbbrev(bare) || /^-[cC]/.test(a)) {
            return blockLocal(`Blocked: \`npm ${a.split('=')[0]}\` can run injected code or another package's scripts.`);
        }
    }
    const [sub, ...more] = positionals;
    let script = null;
    let scriptArgs = [];
    if (NPM_TEST_ALIASES.has(sub)) {
        script = 'test';
        scriptArgs = more;
    } else if (NPM_RUN_ALIASES.has(sub) && more.length) {
        script = `run ${more[0]}`;
        scriptArgs = more.slice(1);
    }
    if (script === null || !/test/i.test(script)) return null;
    return checkTestScriptArgs(script, [...scriptArgs, ...afterDd]);
}

// ---------------------------------------------------------------------------
// Command names the shell builds
// ---------------------------------------------------------------------------

// How the shell may build one of CHECKED_NAMES out of a word (brace groups
// and sequences, wildcards, POSIX classes, extended glob groups); see
// commandNameReader() in shell-reader.mjs. Returns { braces: true } or
// { globs: [names] }, or null when the word builds none.
const { builtCommandName: builtName } = commandNameReader(CHECKED_NAMES);

/** Whether this word names a checked command, also once the shell has expanded it. */
function namesChecked(word) {
    return CHECKED_NAMES.has(basename(word)) || builtName(word) !== null;
}

/** The checked command this word runs as a command name (a braced word as written), or null. */
function commandName(word) {
    if (CHECKED_NAMES.has(basename(word))) return basename(word);
    const built = builtName(word);
    if (built === null) return null;
    return built.globs?.[0] ?? word;
}

/** Whether a command name is made only of wildcards (`*`, `./???`, `@(git)` read with extglob). */
const onlyWildcards = (word) => /^[*?]+$/.test(basename(word));

/**
 * The checked command a command string names, or null: in the text cut at its
 * punctuation and quotes, or in its words as the shell reads them, where
 * `$'\x67it'` is git and braces, a glob or an extended glob group can build a
 * name (#368, #389).
 */
function checkedNameIn(text) {
    spend();
    const hit = text.split(COMMAND_STRING_SEPARATORS).find((piece) => piece && CHECKED_NAMES.has(basename(piece)));
    if (hit !== undefined) return basename(hit);
    // Only text the cut above can misread is read as words: tokenizing every
    // tail of a long short-option cluster costs as much again. A
    // backslash-newline is one of them: the shell drops it before it reads a
    // word, so `gi\<newline>t` is git.
    if (!/\$['"]|[{}*?[]|\\\n/.test(text) && !EXTGLOB_OPEN.test(text)) return null;
    // tokenize() also reads each extended glob group as `*`.
    for (const word of tokenize(text).flat()) {
        const name = commandName(word);
        if (name !== null) return name;
    }
    return null;
}

/** The checked command a command string in this word names, or null. */
function stringCheckedName(word) {
    for (const text of commandStrings(word)) {
        const name = checkedNameIn(text);
        if (name !== null) return name;
    }
    return null;
}

// ---------------------------------------------------------------------------
// Programs that run a command (flock, watch, ..., and any program not listed)
// ---------------------------------------------------------------------------

/**
 * For a segment whose command is an OPAQUE_WRAPPERS program, the checked
 * command it runs (`flock /tmp/l git diff`, `chrt -o -- -0 git diff`,
 * `find . -exec git diff ... \;`, `watch 'git diff ...'`), or null. Every
 * later word is read, since the wrapper's own options are not modelled.
 */
function opaqueWrapperCommand(w) {
    for (const x of w.slice(1)) {
        spend();
        const name = commandName(x);
        if (name !== null) return name;
        const found = stringCheckedName(x);
        if (found !== null) return found;
    }
    return null;
}

/**
 * The state for a command at w[n] behind a program: one that has left the
 * checkout when any word ahead of it names a program in LEAVES_CHECKOUT, the
 * outer program or one it runs (`prlimit systemd-run --user git ...`). Whether
 * such a word runs the helper or is only an argument is not told apart, so
 * `xxd docs/bwrap git` is read the same way and refused.
 */
function leavingState(w, n, state) {
    if (state.leftCheckout !== undefined) return state;
    for (let k = 0; k < n; k++) {
        const name = basename(unquoted(w[k]));
        if (LEAVES_CHECKOUT.has(name)) return Object.assign(Object.create(state), { leftCheckout: name });
    }
    return state;
}

/**
 * `to`, carrying the stdin the tokenizer found for the segment `from` (a
 * heredoc body, a here-string, a `< file` and the segment piped into it) and
 * its output targets, which redirectRefusal() reads. A
 * command read out of a segment keeps them, so a shell there reads them as its
 * script (`systemd-run --pipe bash <<< '...'`, `echo '...' | prlimit sh`).
 */
function carryInput(from, to) {
    const { pipedFrom, subshellLine, stdinFrom, hereString, heredocBody, processBodies, inputTargets, numericOuts } = from;
    const carried = { pipedFrom, subshellLine, stdinFrom, hereString, heredocBody, processBodies, inputTargets, numericOuts };
    return Object.assign(to, carried, { outs: from.outs ?? [] });
}

/**
 * For a segment whose command is a program this hook neither checks nor steps
 * over (`setarch x86_64 git diff ...`, `prlimit ...`, `script -qc '...'`), the
 * refusal for the checked command it would run, or null. Each later word where
 * a checked command starts is checked from there to the end, with the
 * assignments in front of the program, and each command string a later word
 * carries is checked as a command line of its own, with them too. A command
 * that passes alone still passes behind a program, unless a word ahead of it
 * names one in LEAVES_CHECKOUT (see leavingState()). Only over-refusing is guessed at: an
 * option value that reads as a checked command
 * (`uname -- git diff --no-index a b`) is refused too.
 */
function checkUnlistedProgram(w, inlineEnv, state) {
    const cmd = w[0];
    if (ARGUMENT_ONLY_PROGRAMS.has(cmd)) return null;
    const env = Object.entries(inlineEnv).map(([name, value]) => `${name}=${value}`);
    let checked = 0;
    for (let n = 1; n < w.length; n++) {
        spend();
        let refusal = null;
        // A name the shell joins back together (`g""it`) is checked as the
        // shell would run it; a word that already names one, or that braces or
        // a glob build into one (`{git,}`, `/usr/bin/g?t`), is read as written,
        // and checkSegment() reads it as a command name (#368).
        const word = namesChecked(w[n]) ? w[n] : unquoted(w[n]);
        if (namesChecked(word)) {
            if (++checked > MAX_UNLISTED_INNER) {
                return blockLocal(
                    `Blocked: more than ${MAX_UNLISTED_INNER} commands this hook checks behind \`${basename(cmd)}\`, ` +
                        'too many to read. Run them as commands of their own.'
                );
            }
            let start = n;
            while (start > 1 && isAssignment(w[start - 1])) start--;
            refusal = checkSegment(carryInput(w, [...env, ...w.slice(start, n), word, ...w.slice(n + 1)]), leavingState(w, n, state));
        }
        if (!refusal) {
            for (const text of commandStrings(w[n])) {
                // The text as written, then as the shell would run it once its
                // quoted names are joined back together (`$'git'` is read as
                // `$git` as written). Each is checked only if it names a
                // checked command.
                for (const candidate of new Set([text, unquoted(text)])) {
                    if (checkedNameIn(candidate) === null) continue;
                    const inner = leavingState(w, n, state);
                    refusal = withPrefixEnv(inlineEnv, inner, () => checkCommand(candidate, inner));
                    if (refusal) break;
                }
                if (refusal) break;
            }
        }
        if (refusal) {
            return {
                ...refusal,
                reason:
                    `\`${basename(cmd)}\` runs a command that is refused on its own, and bypass and auto modes ` +
                    `prompt for neither, so it is checked as though it stood alone. ${refusal.reason}`,
            };
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Redirections
// ---------------------------------------------------------------------------

// Redirection targets that name no file: a descriptor copy or close (`2>&1`,
// `>&-`, `<&3`) leaves a number or `-`, and /dev/null takes or gives nothing.
const NO_FILE_TARGET = /^(?:\d+-?|-|\/dev\/null)$/;

// Files that can hold secrets, by name: .env files, netrc files, the npm login
// file, git's credential store and private keys by extension or SSH name.
const SECRET_FILE =
    /^(?:\.env(?:\..*)?|[._]netrc|\.npmrc|\.git-credentials|.*\.(?:pem|key|priv|p12|pfx|jks|keystore)|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?)$/i;
// Login files known by their folder, and anything under .ssh/ but a public key.
const SECRET_PATH =
    /(?:^|\/)(?:gh\/hosts\.yml|\.docker\/config\.json|containers\/auth\.json|\.aws\/credentials|\.kube\/config|gcloud\/application_default_credentials\.json|git\/credentials)$/;
const SSH_PATH = /(?:^|\/)\.ssh(?:\/|$)/;

/**
 * Whether reading `target` on stdin could hand a command a file it must not
 * print: anything but /dev/null or a descriptor that leaves the checkout (`~`,
 * an absolute path, a `..` step), that bash rewrites first (`$`, a backtick, a
 * wildcard, a brace group), or that has the shape of a file holding secrets.
 */
function unsafeInputTarget(target) {
    if (NO_FILE_TARGET.test(target)) return false;
    if (/^[~/]/.test(target) || /[$`*?[{]/.test(target) || /(?:^|\/)\.\.(?:\/|$)/.test(target)) return true;
    if ((SECRET_PATH.test(target) || SSH_PATH.test(target)) && !target.endsWith('.pub')) return true;
    return SECRET_FILE.test(basename(target));
}

/**
 * Every `< file`, `N< file` and `<> file` target written anywhere in `command`,
 * quotes off. The shared reader keeps only the last `<` target of a segment and
 * drops its descriptor, so `git log --stdin <.env 3</dev/null` and
 * `git log --stdin 3<.env <&3` read .env on stdin although the reader reports
 * /dev/null or a descriptor. Reading the raw text lists them all; a target in
 * quoted text or a heredoc is listed too, which can only refuse more.
 */
function inputTargetsOf(command) {
    const targets = [];
    // A word may mix quoted and bare parts (`.e''nv`, `.e"n"v`, `\.env`); bash
    // drops the quotes and backslashes, so the target is read with them off.
    for (const m of command.matchAll(/(?<!<)<>?(?![<(&])\s*((?:"[^"]*"|'[^']*'|\\[^]|[^\s;&|()<>"'\\])+)/g)) {
        targets.push(m[1].replace(/["'\\]/g, ''));
    }
    return targets;
}

/**
 * A shell word with its quoting taken off the way bash does: `$'..'` decodes
 * its escapes (`\x31`, `\061`, `\u0031` are the digit 1), `$".."` is a plain
 * double-quoted piece, and quotes and backslashes elsewhere just drop away.
 */
function unquoteWord(word) {
    const ansiC = (body) =>
        body.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|[^])/g, (_, e) => {
            if (/^[xuU]/.test(e) && e.length > 1) return String.fromCodePoint(parseInt(e.slice(1), 16));
            if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8) & 255);
            return { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', f: '\f', v: '\v' }[e] ?? e;
        });
    return word
        .replace(/\$'((?:[^'\\]|\\[^])*)'|\$"([^"]*)"/g, (_, a, d) => (a !== undefined ? ansiC(a) : d))
        .replace(/["'\\]/g, '');
}

/**
 * Every output target written anywhere in `command` that is only digits or `-`
 * and is a file, not a descriptor: `>1`, `>-`, `>> 0`, `&>1`, `2>1`, `>|1`. The
 * shared reader drops the operator, so it cannot tell `>1` (creates a file
 * named 1) from `>&1` (copies a descriptor); the raw text can. `>&1`, `2>&-`
 * and `<&3` are descriptor forms and are skipped. Callers pass text whose quoted
 * operators are masked (maskQuotedOperators), or raw text when it cannot be.
 */
function numericOutputTargetsOf(command) {
    const targets = [];
    for (const m of command.matchAll(/(&>>?|>>?\|?)(&?)\s*((?:"[^"]*"|'[^']*'|\\[^]|[^\s;&|()<>"'\\])+)/g)) {
        if (m[2] === '&' && m[1].startsWith('>')) continue; // `>&1`, `2>&-`: a descriptor copy or close
        const target = unquoteWord(m[3]);
        if (/^(?:\d+-?|-)$/.test(target)) targets.push(target);
    }
    return targets;
}

/**
 * `command` with every shell operator character that sits in quoted text or
 * after a backslash made inert (`_`), so `--grep 'count > 0'` and `echo '>1'`
 * hold no redirect. Quotes stay, so a quoted target (`>'1'`, `>$'1'`) is still
 * one word. Returns null when the text cannot be masked safely (an unclosed
 * quote, or a heredoc whose body may hold stray quotes): the caller then reads
 * the raw text, which can only refuse more.
 */
function maskQuotedOperators(command) {
    if (command.includes('<<')) return null;
    const inert = (c) => (/[<>;&|()\n\s]/.test(c) ? '_' : c);
    let out = '';
    let quote = null; // `'`, `"` or `$'` (ANSI-C: a backslash escapes there too)
    for (let i = 0; i < command.length; i++) {
        const c = command[i];
        if (quote === null) {
            if (c === '\\' && i + 1 < command.length) {
                out += '\\' + inert(command[++i]);
            } else if (c === "'" || c === '"') {
                quote = c;
                out += c;
            } else if (c === '$' && command[i + 1] === "'") {
                quote = "$'";
                out += "$'";
                i++;
            } else {
                out += c;
            }
        } else if (quote === "'") {
            if (c === "'") quote = null;
            out += c === "'" ? c : inert(c);
        } else if (c === '\\' && i + 1 < command.length) {
            out += '\\' + inert(command[++i]);
        } else if (c === (quote === '"' ? '"' : "'")) {
            quote = null;
            out += c;
        } else {
            out += inert(c);
        }
    }
    return quote === null ? out : null;
}

/**
 * The numeric output targets of each top-level statement of `command` (split at
 * `;`, `&`, `|` and newlines outside quotes), one list per statement, or null
 * when the statements cannot be told apart from quoting alone.
 */
function numericOutputTargetsByStatement(command) {
    const masked = maskQuotedOperators(command);
    if (masked === null) return null;
    // The tokenizer splits at `|&` and keeps `$( )`, backticks and `( )` apart in
    // ways this splitter does not, so equal counts could still pair a segment with
    // another statement's targets. A `)` alone does it too: the tokenizer ends a
    // segment at a case pattern `a)`, which this splitter does not. Give up and
    // let the caller use every target.
    if (/\$\(|`|[()]|\|&/.test(masked)) return null;
    // A redirect operator is not a separator: `2>&1`, `&>1`, `>|1` stay whole.
    const parts = masked.split(/(?<![<>&|])(?:&&|\|\||[;\n|]|&(?![>]))(?![>&|]|\d*&)/);
    return parts.map((part) => numericOutputTargetsOf(part));
}

/**
 * The refusal for the redirections on a segment that runs `what` (git, node,
 * npm, or an exec that keeps them open for the rest of the shell), or null.
 * The shell opens an output target for writing before the command starts, so
 * `git log -1 >.claude/hooks/guard-bash.mjs` empties this hook whatever git
 * prints, and `git log --format=` or `git show REV:PATH` print chosen text
 * into any file with no prompt; `1<>FILE` writes too. An input file outside
 * the checkout, one bash rewrites or one holding secrets reaches the command
 * on stdin, and `git log --stdin <.env` prints each line it cannot read as a
 * revision.
 */
function redirectRefusal(what, words) {
    const written = (words.outs ?? []).find((t) => !NO_FILE_TARGET.test(t)) ?? (words.numericOuts ?? [])[0];
    if (written !== undefined) {
        return blockLocal(
            `Blocked: \`${what}\` with a redirection into \`${written}\`: the shell opens that file for writing ` +
                `before ${what} starts, so a pre-approved command could write chosen text into any file (this hook ` +
                'included) with no prompt. Read the output directly (2>&1 and >/dev/null are fine), or write the ' +
                'file with the Edit or Write tool.'
        );
    }
    const from = [words.stdinFrom, ...(words.inputTargets ?? [])].find((t) => t !== undefined && unsafeInputTarget(t));
    if (from !== undefined) {
        return blockLocal(
            `Blocked: \`${what}\` reading its input from \`<${from}\`, a file outside the checkout, a word bash ` +
                "rewrites first or a file that can hold secrets; git log --stdin prints each line it cannot read, so " +
                "the file's lines reach the output. Redirect from a file inside the checkout, spelled out " +
                '(</dev/null is fine).'
        );
    }
    return null;
}

/** Add the stdin file and output targets of `from` to the segment `words`. */
function attachRedirects(words, from) {
    if (from.stdinFrom !== undefined && words.stdinFrom === undefined) words.stdinFrom = from.stdinFrom;
    if (from.outs?.length) words.outs = [...(words.outs ?? []), ...from.outs];
    if (from.inputTargets?.length) words.inputTargets = [...(words.inputTargets ?? []), ...from.inputTargets];
    if (from.numericOuts?.length) words.numericOuts = [...(words.numericOuts ?? []), ...from.numericOuts];
}

// Words that only close a group: `{ ...; }`, `if ...; fi`, `for ...; done`, `case ...; esac`.
// The `)` of a subshell already ends its segment and leaves no word.
const GROUP_CLOSERS = new Set(['}', 'fi', 'done', 'esac']);

/**
 * A redirection written after a group closer (`{ git log --stdin; } <.env`,
 * `( git diff HEAD ) >.env`, `done >.env`, `coproc { ...; } <.env`) applies to
 * every command in the group, but the reader hangs it on the closer's own
 * segment. Give it to every earlier segment in the line as well: where the
 * group began is not tracked, and reading more commands than the shell would
 * can only refuse more.
 */
function spreadGroupRedirects(segments) {
    segments.forEach((closer, at) => {
        if (!closer.every((w) => GROUP_CLOSERS.has(w))) return;
        if (closer.stdinFrom === undefined && !(closer.outs ?? []).length) return;
        for (const inner of segments.slice(0, at)) attachRedirects(inner, closer);
    });
}

// A shell function's name: `f() { ...; }` (also `f () ...`) and `function f ...`.
// A name starts only after a character that cannot be part of one, so a long
// word is tried once from its start, not from every character in it.
const FUNCTION_NAME_CHAR = String.raw`[^\s;&|()<>'"\x60$={}\\]`;
const FUNCTION_NAME = `${FUNCTION_NAME_CHAR}+`;
const POSIX_FUNCTION = new RegExp(`(?<!${FUNCTION_NAME_CHAR})(${FUNCTION_NAME})\\s*\\(\\s*\\)`, 'g');
const KEYWORD_FUNCTION = new RegExp(`(?<![\\w-])function\\s+(${FUNCTION_NAME})`, 'g');

/**
 * The names of the shell functions `command` defines. The raw text is read,
 * quotes included, so a function defined inside eval text
 * (`eval 'f() { git diff HEAD; }'`) counts too. A name found where no function
 * is defined only makes more calls checked, which can only refuse more.
 */
function definedFunctions(command) {
    const names = new Set();
    for (const m of command.matchAll(POSIX_FUNCTION)) names.add(m[1]);
    for (const m of command.matchAll(KEYWORD_FUNCTION)) names.add(m[1]);
    return names;
}

/** The command word of a segment, past assignments, shell keywords (`time -p` too) and `coproc`, or undefined. */
function commandWord(words) {
    return words.find(
        (w, i) =>
            !isAssignment(w) &&
            !KEYWORDS.has(w) &&
            w !== 'coproc' &&
            w !== 'time' &&
            !((w === '-p' || w === '--') && words.slice(0, i).includes('time')),
    );
}

// How deep evalTextSegments() reads an eval inside eval text.
const MAX_EVAL_DEPTH = 4;

/**
 * The segments of the text each eval in `segments` runs, and of any eval in
 * that text. eval runs its text in this shell, so a function it defines
 * (`eval 'f() { git diff HEAD; }'; f >.env`) runs those commands when called.
 */
function evalTextSegments(segments, depth = 0) {
    const out = [];
    for (const words of segments) {
        spend();
        if (commandWord(words) !== 'eval') continue;
        const inner = tokenize(words.slice(words.indexOf('eval') + 1).join(' '));
        out.push(...inner);
        if (depth + 1 < MAX_EVAL_DEPTH) out.push(...evalTextSegments(inner, depth + 1));
    }
    return out;
}

/**
 * A redirection written on the call of a shell function (`f >.env`, `f <.env`)
 * applies to every command the function's body runs, so `f() { git diff HEAD; };
 * f >.env` truncates .env as `git diff HEAD >.env` does, and a body may call a
 * function defined after it. Where each body starts and ends is not tracked:
 * every segment the line holds (and those of the lines around it and of eval
 * text) is checked again as though the call's redirection were written on it,
 * which reads more commands than the shell would and can only refuse more. A
 * descriptor form (`2>&1`) and /dev/null name no file and pass as they do on
 * the plain command. The checks made this way do not look for calls again.
 */
function checkFunctionCall(call, state) {
    const name = commandWord(call);
    if (name === undefined || !state.functions?.has(name)) return null;
    // `GIT_EXTERNAL_DIFF=x f` runs every command in f with that variable.
    const env = {};
    for (const word of call.slice(0, call.indexOf(name))) {
        const eq = word.indexOf('=');
        if (isAssignment(word)) env[word.slice(0, eq).replace(/\+$/, '')] = word.slice(eq + 1);
    }
    const redirected =
        call.stdinFrom !== undefined || [call.outs, call.inputTargets, call.numericOuts].some((list) => list?.length);
    if (!redirected && !Object.keys({ ...state.prefixEnv, ...env }).length) return null;
    for (const body of state.knownSegments ?? []) {
        spend();
        const copy = carryInput(body, body.slice());
        attachRedirects(copy, call);
        const inner = Object.assign(Object.create(state), { rechecking: true });
        const r = withPrefixEnv(env, inner, () => checkSegment(copy, inner));
        if (r) {
            return {
                ...r,
                reason:
                    `\`${name}\` is a shell function called with a redirection or a variable in front, and bash applies ` +
                    `it to every command the function runs, so each is checked as though it were written on it. ${r.reason}`,
            };
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Segment / command analysis
// ---------------------------------------------------------------------------

// What startState() records when the session's shell directory is already
// outside the checkout.
const EARLIER_CD = "an earlier call's cd";

/** The refusal for a checked command that may run outside the checkout (see state.leftCheckout), or null. */
function blockAfterDirectoryChange(cmd, state) {
    if (state.leftCheckout === undefined) return null;
    let advice =
        'A cd to the project root (`cd "$CLAUDE_PROJECT_DIR"`) or into a literal relative path inside the ' +
        'checkout (`cd tests`) is not refused; otherwise run the command from the checkout and name the paths.';
    if (state.leftCheckout === EARLIER_CD) {
        advice =
            'The shell is already outside the checkout: run `cd "$CLAUDE_PROJECT_DIR"` as a Bash call of its ' +
            'own first, then run this command.';
    } else if (LEAVES_CHECKOUT.has(state.leftCheckout)) {
        advice =
            `A \`cd\` first does not help here: run \`${cmd}\` from the checkout without ` +
            `\`${state.leftCheckout}\`.`;
    }
    return blockLocal(
        `Blocked: \`${state.leftCheckout}\` may move the shell out of this checkout before \`${cmd}\` runs, and every ` +
            'operand check here resolves paths against the checkout: `cd /some/dir && git diff -- a.env b` passed ' +
            'as two in-tree operands, then git ran outside any repository, fell back to --no-index on its own ' +
            `and printed both files. It is the shell's spelling of \`git -C DIR\`. ${advice}` +
            (state.linking ? LINKING_HINT : '')
    );
}

// The most text one `printf` may print into a shell. Its format repeats for the
// remaining arguments, so a short command can print more than Node can hold,
// and a hook that dies lets the command run.
const MAX_PRINTED = 65536;

/**
 * The index in `w`, whose first word is a wrapper, of the command it runs, or -1.
 * wrapperTarget() reads a -v anywhere in `command ...` as the lookup form, so
 * `command -p printf -v HOME 1` looked like a lookup. Only command's own
 * leading options decide; its target is the first word after them.
 */
function wrappedIndex(cmd, w) {
    const idx = cmd === 'sudo' ? sudoTarget(w) : wrapperTarget(w);
    if (cmd !== 'command' || idx !== -1) return idx;
    let k = 1;
    while (k < w.length && /^-[a-zA-Z]+$/.test(w[k]) && !/[vV]/.test(w[k])) k++;
    if (w[k] === '--') k++;
    else if (/^-[a-zA-Z]+$/.test(w[k] ?? '')) return -1; // `command -v NAME` is a lookup
    return k < w.length ? k : -1;
}

/**
 * A segment without the assignments, reserved words and wrappers in front of
 * its command: `{ FOO=1 command echo x` is read as `echo x`.
 */
function barePrinter(words) {
    let w = words.slice();
    for (;;) {
        spend();
        while (w.length && (isAssignment(w[0]) || KEYWORDS.has(w[0]) || w[0] === 'coproc')) w.shift();
        const cmd = basename(w[0] ?? '');
        if (!WRAPPERS.has(cmd)) return w;
        if (cmd !== 'sudo') w = expandWrapperOptions(cmd, w);
        const idx = wrappedIndex(cmd, w);
        if (idx < 1) return [];
        w = w.slice(idx);
    }
}

// A `)`, any redirections of the subshell, then a pipe (not `||`). The target is
// taken whole (lookahead and \1): if it could give digits back to the next \d*,
// `)>11>11...` with no pipe would backtrack exponentially, past any spend().
const PIPED_PAREN = /\)(?:\s*\d*(?:>&|&>|>>?|<)\s*(?=([^\s|;&()<>]+))\1)*\s*\|(?!\|)/;

/**
 * The segments whose output the shell segment `words` may read through a pipe.
 * When one of them closes a group (`{ ...; }`, `if ...; fi`, `done`), every
 * earlier segment in the line is one too: where the group began is not tracked,
 * as in spreadGroupRedirects(). The reader records no pipe after a `)`, so a
 * line that pipes one reads every segment.
 */
function pipeFeeders({ pipedFrom, subshellLine }) {
    const feeders = new Set(subshellLine);
    let groupEnd = 0;
    let line;
    for (let p = pipedFrom; p; p = p.pipedFrom) {
        spend();
        feeders.add(p);
        if (p.line && p.at > groupEnd) ({ line, at: groupEnd } = p);
    }
    for (let k = 0; k < groupEnd; k++) feeders.add(line[k]);
    return [...feeders];
}

/** Note on each segment what pipeFeeders() needs to know about its line. */
function markPipedGroups(command, segments) {
    const subshellPiped = PIPED_PAREN.test(command.replace(/\\\n/g, ''));
    segments.forEach((words, at) => {
        if (words.every((w) => GROUP_CLOSERS.has(w))) Object.assign(words, { line: segments, at });
        if (subshellPiped) words.subshellLine = segments;
    });
}

/**
 * The text a literal `echo` or `printf` segment prints, for a shell it is piped
 * into. `echo` keeps every word after its own leading -n/-e/-E, since a later
 * one is an option of the printed command. `printf` is read twice: its
 * arguments alone, and its format with each conversion replaced by the next
 * argument, the format repeating while arguments remain, as the shell does it.
 */
function printedTexts(segment) {
    const words = barePrinter(segment);
    const name = basename(words[0] ?? '');
    const rest = words.slice(1);
    const lineBreaks = (text) => text.replace(/\\n/g, '\n');
    if (name === 'echo') {
        let escapes = false;
        while (/^-[neE]+$/.test(rest[0] ?? '')) escapes = rest.shift().includes('e') || escapes;
        const text = rest.join(' ');
        return [escapes ? lineBreaks(text) : text];
    }
    if (name !== 'printf') return [];
    const operands = rest.filter((a) => !a.startsWith('-')).slice(1);
    if (rest[0] === '--') rest.shift();
    const [format = '', ...args] = rest;
    let used = 0;
    let printed = '';
    do {
        spend();
        printed += format.replace(/%(%|[-+ #0-9.*]*[a-zA-Z])/g, (_, c) => (c === '%' ? '%' : (args[used++] ?? '')));
        if (printed.length > MAX_PRINTED) {
            throw new OverBudget(
                `Blocked: this printf pipes more than ${MAX_PRINTED} characters into a shell, too much to check. ` +
                    'Put the commands in a script file, or run them as commands of their own.'
            );
        }
    } while (used > 0 && used < args.length);
    return [operands.join(' '), lineBreaks(printed)];
}

// A program's own stdin, named as a file.
const STDIN_FILE = /^\/(?:dev\/stdin|dev\/fd\/0|proc\/self\/fd\/0)$/;
// The word the reader leaves for a process substitution, `<(...)` or `>(...)`.
const PROCESS_FILE = '/dev/fd/N';

/** The bodies of the `<(...)` process substitutions written in `command` itself. */
function processSubstitutions(command) {
    const found = [];
    walkExpanded(command, (text, i, inDouble) => {
        if (text[i + 1] !== '(' || !(text[i] === '$' || (!inDouble && '<>'.includes(text[i])))) return undefined;
        const end = closeParen(text, i + 2);
        if (text[i] === '<') found.push(text.slice(i + 2, end - 1));
        return end;
    });
    return found;
}

/** The segments that may write what the process substitution `body` hands over. */
function processFeeders(body) {
    spend();
    return [...tokenize(body), ...processSubstitutions(body).flatMap(processFeeders)];
}

/**
 * The refusal for the text a shell, `source` or `.` runs when it reads `file`
 * (undefined: its stdin), or null. Only text written on the line can be read: a
 * heredoc, a here-string or a literal echo/printf, fed on stdin or from a
 * process substitution. Which `<(...)` a word stands for is not tracked, so a
 * line with several has each one read.
 */
function checkFedText(file, words, state) {
    const readsStdin = file === undefined || STDIN_FILE.test(file);
    const readsProcess = (readsStdin ? words.stdinFrom : file) === PROCESS_FILE;
    if (!readsStdin && !readsProcess) return null;
    // One feeder at a time, so their printed texts are not all held at once.
    const fedBy = (f) => [f.heredocBody, f.hereString, ...printedTexts(f)];
    const feeders = [
        ...(readsStdin ? [null, ...pipeFeeders(words)] : []),
        ...(readsProcess ? (words.processBodies ?? []).flatMap(processFeeders) : []),
    ];
    for (const feeder of feeders) {
        for (const text of feeder ? fedBy(feeder) : [words.heredocBody, words.hereString]) {
            if (text === undefined) continue;
            const r = checkCommand(text, state);
            if (r) return r;
        }
    }
    return null;
}

/**
 * The refusal for the code a shell invocation runs, or null: its command
 * strings, or, with no script operand or with -s, what is fed to it on stdin. `words` is
 * the segment as the tokenizer read it (see carryInput()).
 */
function checkShellScripts(cmd, args, words, state) {
    let scripts;
    const options = readShellOptions(args);
    // With -s the program comes from stdin, and the operands become $1...
    const readsStdin = cmd !== 'fish' && options.stdin && !options.command;
    if (cmd === 'fish') {
        // fish takes code from -c/--command and -C/--init-command (each may repeat,
        // with the value attached or in the next word); every one of them runs.
        scripts = fishScripts(args);
    } else {
        const c = readsStdin ? -1 : args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
        // The script is the first operand after the options and their values
        // (`sh -c -x 'cmd'`, `bash -ceuo pipefail 'cmd'`). The first non-option
        // word after -c is read too: zsh takes an option name attached
        // (`-c -oerrexit 'cmd'`), where the next word is the script.
        scripts =
            c === -1
                ? []
                : [...new Set([options.operands.find((a) => a !== '-'), args.slice(c + 1).find((a) => !a.startsWith('-'))])].filter(
                      (a) => a !== undefined
                  );
    }
    if (scripts.length) {
        for (const script of scripts) {
            const r = checkCommand(script, state);
            if (r) return r;
        }
        return null;
    }
    // No script operand, or -s: the shell reads its program from stdin. A heredoc
    // or here-string fed to it is a script it runs, and so is the text piped
    // in from a heredoc, a here-string or a literal echo/printf
    // (`cat <<'EOF' | bash`, `echo 'git push ...' | sh`). The name in
    // `bash -o allexport` is an option's value, not a script.
    if (readsStdin || !args.some((a) => !a.startsWith('-')) || !options.operands.length) {
        return checkFedText(undefined, words, state);
    }
    // A script operand that is stdin or a process substitution is fed the same way.
    return checkFedText(options.operands[0], words, state);
}

function checkSegment(words, state) {
    spend();
    let w = words.slice();
    const inlineEnv = {};
    const assign = (x) => {
        const eq = x.indexOf('=');
        inlineEnv[x.slice(0, eq).replace(/\+$/, '')] = x.slice(eq + 1);
    };
    // Set once the segment runs through xargs: xargs appends words it reads at
    // run time, so no argument check below sees the real command line.
    let xargsFed = false;
    for (;;) {
        // `function f { ...; }` and `coproc [NAME] { ...; }` run their body in
        // this shell (or beside it): the words after the header are read as the
        // command, so `function f { HOME=/tmp; }` is the assignment it holds.
        while (w.length && (isAssignment(w[0]) || KEYWORDS.has(w[0]) || w[0] === 'function' || w[0] === 'coproc')) {
            if (isAssignment(w[0])) assign(w[0]);
            if (w[0] === 'function' || (w[0] === 'coproc' && w[2] === '{')) w.shift();
            w.shift();
        }
        const envBlock = checkCodeEnv(Object.keys(inlineEnv));
        if (envBlock) return envBlock;
        if (!w.length) {
            // Only assignments: they set shell variables, and an exported one keeps its export.
            const name = Object.keys(inlineEnv).find((k) => k.includes('GIT_CONFIG'));
            if (name !== undefined) return blockSettingsEnvOverwrite(`${name}=${inlineEnv[name]}`);
            // PATH is always exported, so `PATH=planted:$PATH; git log` reaches the git after it.
            if ('PATH' in inlineEnv) return blockPathAssignment(`PATH=${inlineEnv.PATH}`);
            if ('CDPATH' in inlineEnv) state.cdpath = true;
            // A new value for a name already exported reaches git too. A harmless
            // one never replaces the value on record: it may not run.
            for (const [key, value] of Object.entries(inlineEnv)) {
                if (state.exportedEnv && Object.hasOwn(state.exportedEnv, key) && !NOOP_PROGRAMS.has(value)) {
                    state.exportedEnv[key] = value;
                }
            }
            return null;
        }
        // A name made only of `*` and `?` (`*`, `./???`) runs whichever file
        // sorts first, which in a directory holding only a file named git is git.
        if (onlyWildcards(w[0])) {
            return blockLocal(
                `Blocked: \`${w[0]}\` is a command name made only of wildcards, so the shell runs whichever ` +
                    'file it matches first, which can be a command this hook checks. Spell the name out.'
            );
        }
        // A command name the shell builds before it looks it up (#368). Braces
        // are refused: `{git,diff} --no-index ...` is `git diff --no-index ...`,
        // and the words they add are not modelled here. A glob
        // (`/usr/bin/g?t`, `g?t`) is checked as each checked command it can match,
        // with the assignments and any xargs in front of it.
        const built = CHECKED_NAMES.has(basename(w[0])) ? null : builtName(w[0], true);
        if (built?.braces) {
            return blockLocal(
                `Blocked: \`${w[0]}\` is a command name the shell expands with its braces before running it, ` +
                    'and it can expand to a command this hook checks only when the name is spelled out. ' +
                    'Spell the name out.'
            );
        }
        if (built) {
            const env = Object.entries(inlineEnv).map(([name, value]) => `${name}=${value}`);
            for (const name of built.globs) {
                const refusal = checkSegment(carryInput(words, [...env, ...(xargsFed ? ['xargs'] : []), name, ...w.slice(1)]), state);
                if (refusal) return refusal;
            }
            return null;
        }
        const cmd = basename(w[0]);
        if (!STEPPED_OVER.has(cmd)) break;
        // Each wrapper's packed and abbreviated options are spelled out one per
        // word first (`env -iu X` -> `env -i -u X`), so an option's value
        // (`env -u git`, `exec -a gh`) is never taken for the command it runs.
        if (cmd !== 'sudo') w = expandWrapperOptions(cmd, w);
        // `env -S 'gh pr create'` / `--split-string=...` runs a command string.
        // Only env's own leading options and NAME=value words are scanned; the
        // wrapped command's arguments (e.g. `--title -Sx`) are not env options.
        if (cmd === 'env') {
            for (let k = 1; k < w.length; k++) {
                const a = w[k];
                if (isAssignment(a)) continue;
                if (!a.startsWith('-')) break; // first word of the wrapped command
                // `env -u GIT_CONFIG_COUNT git ...` removes the GIT_CONFIG_*
                // settings env (.claude/settings.json) for the command it runs.
                const unsetName =
                    a === '-u' || a === '--unset'
                        ? (w[k + 1] ?? '')
                        : /^-u./.test(a)
                          ? a.slice(2)
                          : a.startsWith('--unset=')
                            ? a.slice(8)
                            : undefined;
                if (unsetName !== undefined && removesSettingsEnv(unsetName)) {
                    return blockSettingsEnvRemoval(`env -u ${unsetName}`);
                }
                // `env -i` / `--ignore-environment` / a lone `-` drop the whole
                // environment, the settings env with it; git is refused below.
                if (a === '-i' || a === '--ignore-environment' || a === '-') {
                    state = Object.assign(Object.create(state), { envCleared: true });
                }
                // `env -C DIR` / `--chdir=DIR` starts the command in DIR: the
                // same move as `cd DIR &&`, so it is read the same way.
                const chdirTarget =
                    a === '-C' || a === '--chdir' ? (w[k + 1] ?? '') : a.startsWith('--chdir=') ? a.slice(8) : undefined;
                if (chdirTarget !== undefined && state.leftCheckout === undefined) {
                    const left = directoryChangeLeaves(`env ${a}`, [chdirTarget], false);
                    if (left !== null) state = Object.assign(Object.create(state), { leftCheckout: left });
                }
                if (['-u', '--unset', '-C', '--chdir', '-a', '--argv0'].includes(a)) {
                    k++;
                    continue;
                }
                let script = null;
                let rest = k + 1;
                if (a === '-S' || a === '--split-string') {
                    script = w[k + 1] ?? '';
                    rest = k + 2;
                } else if (a.startsWith('--split-string=')) script = a.slice(15);
                else if (/^-S./.test(a)) script = a.slice(2);
                if (script === null) continue;
                // Check the string on its own, then as the head of the command
                // that still has the remaining words appended.
                const head = tokenize(script).flat();
                // An option at the start of the string is an env option
                // (`env -S "-i git log"`), so check it with env in front.
                if (head.length && head[0].startsWith('-')) head.unshift('env');
                const whole = carryInput(words, [...head, ...w.slice(rest)]);
                return withPrefixEnv(inlineEnv, state, () => checkCommand(script, state) ?? checkSegment(whole, state));
            }
        }
        // bash's `exec -c` clears the environment just as `env -i` does. The
        // options are already one letter each (`exec -cl` is `-c -l`).
        if (cmd === 'exec') {
            exportBeforeBuiltin(cmd, inlineEnv, state);
            // `exec <.env` and `exec 3<.env` keep the file open as stdin (or a
            // descriptor) for every later command in the shell, and `exec >FILE`
            // sends all later output into FILE, so they are refused here whether
            // or not a command follows.
            const kept = redirectRefusal('exec', words);
            if (kept) return kept;
            for (let k = 1; k < w.length && w[k].startsWith('-') && w[k] !== '--'; k++) {
                if (w[k] === '-a') k++;
                else if (w[k] === '-c') state = Object.assign(Object.create(state), { envCleared: true });
            }
        }
        // Look through the wrapper to the command it runs, past its own options
        // (and their values), NAME=value words and operands such as timeout's
        // duration. A nested env or exec is read again above, an opaque
        // wrapper (`nice taskset -c 0 git log`) below, and a command name made
        // only of wildcards in the wrapper's command position (`nice * diff`)
        // is refused above.
        const idx = wrappedIndex(cmd, w);
        for (const x of w.slice(1, idx === -1 ? w.length : idx)) if (isAssignment(x)) assign(x);
        if (idx === -1) return checkCodeEnv(Object.keys(inlineEnv));
        // Any xargs on the way to the real command counts, so an outer wrapper
        // (`nice xargs git log`, `timeout 5 xargs git log`) does not hide it.
        if (cmd === 'xargs') xargsFed = true;
        w = w.slice(idx);
    }

    const cmd = basename(w[0]);
    const args = w.slice(1);
    exportBeforeBuiltin(cmd, inlineEnv, state);
    // `printf '%s\n' --output=FILE | xargs git log` and
    // `printf '%s\n' /dev/null .env | xargs git diff` reach git with options
    // and operands this hook never sees, under the git allow rules.
    if (xargsFed && (cmd === 'git' || NODE_CMDS.includes(cmd) || SHELLS.has(cmd))) {
        return blockLocal(
            `Blocked: \`xargs ${cmd}\`; xargs adds arguments read at run time, so this hook cannot check the ` +
                `${cmd} command line the allow rules pre-approve. Write the ${cmd} command out in full instead.`
        );
    }

    // A directory change that may leave the checkout; the git, node or npm
    // after it is refused below (see directoryChangeLeaves()).
    if (CHDIR.has(cmd) && state.leftCheckout === undefined) {
        const left = directoryChangeLeaves(cmd, args, state.cdpath || 'CDPATH' in inlineEnv || 'CDPATH' in process.env);
        if (left !== null) state.leftCheckout = left;
        // With ln, mv or cp on the line, the folder may be a link out by the time cd runs.
        else if (state.linking) state.leftCheckout = [cmd, ...args].join(' ');
    }
    // `wait -p NAME` (also `-pNAME`, `-fnp NAME`) assigns NAME the id of the job
    // it waited for, and unsets it first, so `wait -p PATH` leaves PATH unset.
    if (cmd === 'wait') {
        for (let k = 0; k < args.length && args[k].startsWith('-') && args[k] !== '--'; k++) {
            const p = args[k].indexOf('p');
            if (p === -1) continue;
            const name = args[k].slice(p + 1) || args[++k];
            if (name === undefined) continue;
            const refusal = checkAssignedName(name, `wait -p ${name}`);
            if (refusal) return refusal;
        }
    }
    // From here on the shell exports every variable it assigns, so a plain
    // `GIT_EXTERNAL_DIFF=x;`, a `read` or a sourced file reaches git. `set +a` is
    // not read as the end of it: a name already exported stays exported.
    if (cmd === 'set' && readShellOptions(args).allexport) state.allexport = true;
    if (cmd === 'shopt' && args.includes('allexport') && args.some((a) => /^-[a-zA-Z]*s/.test(a))) state.allexport = true;
    // `let NAME=1` assigns NAME, with no NAME=value word.
    if (cmd === 'let') {
        const refusal = checkArithmeticNames(args.join(' '), (name) => `let ${name}=...`);
        if (refusal) return refusal;
    }

    // Builtins that assign a variable named by an operand rather than by a
    // `NAME=value` word. Every operand of read, mapfile, readarray and getopts is
    // checked, option values included (`read -p HOME x` is refused too): only
    // over-refusing is guessed at.
    if (['read', 'mapfile', 'readarray', 'getopts'].includes(cmd)) {
        for (const a of args) {
            const refusal = checkAssignedName(a, `${cmd} ${a}`);
            if (refusal) return refusal;
        }
    }
    // `printf -v NAME` (or `-vNAME`) assigns NAME the formatted text.
    if (cmd === 'printf') {
        for (let k = 0; k < args.length; k++) {
            if (args[k] === '--' || !args[k].startsWith('-')) break;
            const named = args[k] === '-v' ? args[k + 1] : args[k].startsWith('-v') ? args[k].slice(2) : undefined;
            if (named === undefined) continue;
            const refusal = checkAssignedName(named, `printf -v ${named}`);
            if (refusal) return refusal;
        }
    }
    // `for NAME in ...` and `select NAME in ...` assign NAME before the body runs.
    if ((cmd === 'for' || cmd === 'select') && args.length) {
        const refusal = checkAssignedName(args[0], `${cmd} ${args[0]}`);
        if (refusal) return refusal;
    }

    if (OPAQUE_WRAPPERS.has(cmd)) {
        const hidden = opaqueWrapperCommand(w);
        if (hidden === null) return null;
        return blockLocal(
            `Blocked: \`${cmd}\` runs \`${hidden}\` where this hook cannot check it: flock, watch, taskset, ` +
                'chrt, unshare and find have options that can move the command out of this checkout ' +
                '(`unshare --wd`, `find -execdir`), hand it operands that are not in this string ' +
                '(`find -exec ... {}`) or pass it to `sh -c` as one string (`watch`, `flock -c`), and ' +
                'bypass and auto modes prompt for none of them. Run the command on its own instead.'
        );
    }

    // `export -n NAME` and `declare +x NAME` un-export NAME, and an operand
    // that assigns (`declare GIT_CONFIG_COUNT=0`, `readonly ...`) overwrites it.
    // An export (`export NAME=`, `declare -x NAME=`) is recorded below instead,
    // and the git that follows is refused by checkGitEnv().
    if (['export', 'declare', 'typeset', 'local', 'readonly'].includes(cmd)) {
        const unexports = args.some((a) => (cmd === 'export' && /^-[a-zA-Z]*n/.test(a)) || /^\+[a-zA-Z]*x/.test(a));
        const exports = cmd === 'export' || args.some((a) => /^-[a-zA-Z]*x/.test(a));
        for (const a of args) {
            if (a.startsWith('-') || a.startsWith('+')) continue;
            const eq = a.indexOf('=');
            if (!exports && eq !== -1 && a.slice(0, eq).includes('GIT_CONFIG')) return blockSettingsEnvOverwrite(`${cmd} ${a}`);
            // `declare HOME=planted` keeps HOME's export, so git reads the new value.
            // PATH is always exported, so declare, typeset, readonly and local
            // assign the one git is looked up in just as `PATH=planted;` does.
            if (eq !== -1 && a.slice(0, eq).replace(/\+$/, '').replace(/\[.*$/, '') === 'PATH') {
                return blockPathAssignment(`${cmd} ${a}`);
            }
            if (eq !== -1) {
                const envBlock = checkCodeEnv([a.slice(0, eq).replace(/\+$/, '')]);
                if (envBlock) return envBlock;
            }
            if (unexports && removesSettingsEnv(eq === -1 ? a : a.slice(0, eq))) {
                const flags = args.filter((o) => o.startsWith('-') || o.startsWith('+'));
                return blockSettingsEnvRemoval([cmd, ...flags, a].join(' '));
            }
            // `declare -n r=HOME; r=/tmp` assigns HOME through the reference, so
            // a reference to a name this hook refuses to assign is refused too.
            if (DECLARERS.has(cmd) && eq !== -1 && args.some((o) => /^-[a-zA-Z]*n/.test(o))) {
                const refusal = checkAssignedName(a.slice(eq + 1), `${cmd} -n ${a}`);
                if (refusal) return refusal;
            }
        }
    }
    // `unset GIT_CONFIG_COUNT` removes the settings env for every later command,
    // and so do `unset ${!GIT_CONFIG@}` and `v=GIT_CONFIG_COUNT; unset $v`.
    if (cmd === 'unset') {
        const name = args.find(removesSettingsEnv);
        if (name !== undefined) return blockSettingsEnvRemoval(`unset ${name}`);
    }
    if (cmd === 'export' || ((cmd === 'declare' || cmd === 'typeset') && args.some((a) => /^-[a-zA-Z]*x/.test(a)))) {
        for (const a of args) {
            if (a.startsWith('-')) continue;
            if (a.startsWith('GH_REPO=')) state.exportedGhRepo = a.slice(8);
            const eq = a.indexOf('=');
            const name = (eq === -1 ? a : a.slice(0, eq)).replace(/\+$/, '');
            const envBlock = checkCodeEnv([name]);
            if (envBlock) return envBlock;
            // A bare `export NAME` exports a value we cannot see.
            (state.exportedEnv ??= {})[name] = eq === -1 ? undefined : a.slice(eq + 1);
        }
        return null;
    }
    if (NODE_CMDS.includes(cmd)) {
        // A PATH set in the same command picks which `sh`, `node` or `jest` runs.
        if ([inlineEnv, state.prefixEnv, state.exportedEnv].some((env) => env && 'PATH' in env)) {
            return blockLocal(`Blocked: \`${cmd}\` with PATH= set in the same command can run a different program.`);
        }
        const refusal = cmd === 'npm' ? checkNpm(args) : checkNode(args);
        return refusal ?? redirectRefusal(cmd, words) ?? blockAfterDirectoryChange(cmd, state);
    }
    if (cmd === 'gh') {
        const envRepo = inlineEnv.GH_REPO ?? state.exportedGhRepo ?? null;
        return checkGh(args, envRepo);
    }
    if (cmd === 'git') {
        if (state.linking && gitChangesFolder(args)) {
            return blockLocal(
                'Blocked: `git -C DIR` on a line that also runs ln, mv or cp: DIR may have become a link out of the ' +
                    "checkout by the time git runs, and git then reads that folder's repository and configuration, " +
                    'which can make it run a program.' + LINKING_HINT
            );
        }
        const refusal =
            checkGit(args, inlineEnv, state.exportedEnv ?? {}) ??
            checkGitEnv(state.prefixEnv ?? {}) ??
            redirectRefusal('git', words) ??
            blockAfterDirectoryChange(cmd, state);
        if (refusal) return refusal;
        if (state.allexport) {
            return blockLocal(
                'Blocked: `git` where the shell exports every variable it assigns (`set -a`, `set -o allexport`, ' +
                    '`shopt -so allexport`, `bash -a`): any variable assigned on the way, also by `read` or a sourced ' +
                    'file, reaches git and can make it run a program. `set +a` does not take back what was exported. ' +
                    'Run git as a Bash call of its own.'
            );
        }
        if (!state.envCleared) return null;
        return blockLocal(
            'Blocked: `env -i` (`--ignore-environment`, a lone `-`) and `exec -c` run git without the GIT_CONFIG_* ' +
                'settings env in .claude/settings.json that stops a committed repository folder from running a ' +
                'program. Run git without clearing the environment.'
        );
    }
    if (SHELLS.has(cmd)) {
        // `bash -a -c '...'` exports what the string assigns, in that shell only.
        // sh is bash in POSIX mode on many systems.
        const { allexport: outer, posix } = state;
        if (readShellOptions(args).allexport) state.allexport = true;
        if (cmd === 'sh' || args.some((a) => /posix/i.test(a))) state.posix = true;
        const refusal = withPrefixEnv(inlineEnv, state, () => checkShellScripts(cmd, args, words, state));
        state.allexport = outer;
        state.posix = posix;
        return refusal;
    }
    // bash opens a redirection written on eval before eval runs its text, so
    // every command in the text inherits it: `eval git diff HEAD >.env` writes
    // .env as `git diff HEAD >.env` does. The text is checked with it.
    if (cmd === 'eval') {
        state.carriedRedirects = { outs: words.outs ?? [], stdinFrom: words.stdinFrom, inputTargets: words.inputTargets ?? [], numericOuts: words.numericOuts ?? [] };
        return withPrefixEnv(inlineEnv, state, () => checkCommand(args.join(' '), state));
    }
    // `source /dev/stdin <<< '...'` and `. <(echo '...')` run the text in this shell.
    if (cmd === 'source' || cmd === '.') {
        const file = args.find((a) => a !== '--') ?? '';
        const refusal = withPrefixEnv(inlineEnv, state, () => checkFedText(file, words, state));
        if (refusal) return refusal;
    }
    // `trap 'exec <.env' DEBUG` runs its action as a command line later.
    if (cmd === 'trap') {
        const action = args.find((a) => !a.startsWith('-'));
        const refusal = action === undefined ? null : checkCommand(action, state);
        if (refusal) return refusal;
    }
    return checkUnlistedProgram(carryInput(words, w), inlineEnv, state);
}

/**
 * The segments of `command` in order, each with the substitutions written in
 * it: a list of { words, subs }. `substitutions` is what extractSubstitutions()
 * found, in the order this same walk meets them. A substitution stands in the
 * last segment of the text before it; one in a here-document body belongs to
 * the segment the here-document feeds, and one in a comment runs nothing. When
 * the tokenizer reads a line more than once the place found can only be later
 * than the real one, which can only refuse more.
 */
function placeSubstitutions(command, segments, substitutions) {
    const line = segments.map((words) => ({ words, subs: [] }));
    let next = 0;
    walkExpanded(command, (text, i, inDouble) => {
        const c = text[i];
        const paren = (c === '$' || (!inDouble && (c === '<' || c === '>'))) && text[i + 1] === '(';
        if (!paren && c !== '`') return undefined;
        spend();
        const sub = substitutions[next++];
        const at =
            text.length === command.length
                ? Math.min(tokenize(`${text.slice(0, i)}x`).length, segments.length) - 1
                : segments.findLastIndex((words) => words.heredocBody?.includes(text));
        line[at]?.subs.push(sub);
        return i + (paren ? 2 : 1) + sub.length + 1;
    });
    return line;
}

// Words after which a `{` or `}` is still read as a reserved word.
const BEFORE_BRACE = new Set([...KEYWORDS, 'fi', 'done', 'esac', 'time', '-p', '--', 'coproc']);

/**
 * How many more brace groups are open after the segment `words` than before it.
 * Only a `{` or `}` where bash reads a command counts, so an argument
 * (`echo '{'`) does not, and `fi }`, `done }`, `esac }` and `]] }` close.
 */
function braceDepth(words) {
    let depth = 0;
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (w === '{') depth++;
        else if (w === '}') depth--;
        else if (w === '[[' && words.includes(']]', i)) i = words.indexOf(']]', i);
        else if (w === 'function') i++;
        else if (words[i + 1] === '{' && words[i - 1] === 'coproc') continue;
        else if (!BEFORE_BRACE.has(w)) break;
    }
    return depth;
}

/**
 * The bodies of the `{ ...; }` functions named in `names` that `line` (see
 * placeSubstitutions()) defines, as a Map from name to the body's part of the
 * line. Each segment of a definition is marked `defines`: it runs when the
 * function is called, not where it is written. `f() {` reads as the segment
 * `f` and then one that opens with `{`; `function f {` is one segment. When no
 * end is found the body is the rest of the line, and none of it is marked: it
 * is followed both where it is written and at each call.
 */
function functionBodies(line, names) {
    const bodies = new Map();
    for (let at = 0; at < line.length; at++) {
        const { words } = line[at];
        const keyword = words[0] === 'function';
        const name = keyword ? words[1] : commandWord(words);
        if (!names.has(name) || bodies.has(name)) continue;
        const start = keyword && words[2] === '{' ? at : at + 1;
        if (start > at && (words.at(-1) !== name || line[start]?.words[0] !== '{')) continue;
        let end = start;
        let depth = 0;
        do {
            depth += braceDepth(line[end++].words);
        } while (depth > 0 && end < line.length);
        bodies.set(name, line.slice(start, end));
        if (depth > 0) continue;
        for (const part of line.slice(at, end)) part.defines = true;
        at = end - 1;
    }
    return bodies;
}

const LOOP_WORDS = new Set(['while', 'until', 'for', 'select']);

/**
 * The word that starts a loop in the segment `words`, or undefined, also behind
 * words that may stand in front of one (`! time -p while`, `coproc NAME for`, `function f { for`).
 */
function loopWord(words) {
    const first = words.find(
        (w, i) =>
            LOOP_WORDS.has(w) ||
            (!BEFORE_BRACE.has(w) && w !== 'function' && words[i - 1] !== 'coproc' && words[i - 1] !== 'function'),
    );
    return LOOP_WORDS.has(first) ? first : undefined;
}

/** Whether the segment `words` sets a trap. */
const setsTrap = (words) => barePrinter(words)[0] === 'trap';

/** How many more `do ... done` bodies are open after the segment `words` than before it. */
function doDepth(words) {
    const command = words.findIndex((w) => !BEFORE_BRACE.has(w));
    const reserved = command === -1 ? words : words.slice(0, command);
    return reserved.filter((w) => w === 'do').length - reserved.filter((w) => w === 'done').length;
}

/**
 * `line` with each outermost loop written twice, the second time marked `again`:
 * what a loop's first pass did to the shell holds for all of its second. The
 * body is `do ... done` or, after `for` and `select`, `{ ... }`; a brace group in
 * a `while` or `until` condition is not a body. A loop whose end is not found runs to the end of the line, which can only refuse more.
 */
function repeatLoops(line) {
    const out = [];
    for (let at = 0; at < line.length; at++) {
        const loopKind = loopWord(line[at].words);
        if (!loopKind) {
            out.push(line[at]);
            continue;
        }
        let end = at;
        let depth = 0;
        let depthOf;
        const braceBody = loopKind === 'for' || loopKind === 'select';
        do {
            const { words } = line[end++];
            if (depthOf === undefined && doDepth(words) > 0) depthOf = doDepth;
            else if (depthOf === undefined && braceBody && end > at + 1 && words[0] === '{') depthOf = braceDepth;
            depth += depthOf?.(words) ?? 0;
        } while ((depthOf === undefined || depth > 0) && end < line.length);
        const loop = line.slice(at, end);
        out.push(...loop, ...loop.map((part) => ({ ...part, again: true })));
        at = end - 1;
    }
    return out;
}

/**
 * The refusal for git, node or npm that a substitution, a loop's next pass or a
 * function call on `line` runs after a `cd` that may leave the checkout, or
 * null. checkCommand() reads every substitution before the segments, and a loop
 * or function body where it is written, so none saw a `cd` that runs between. Here the line is followed
 * in the order it runs: `shell.leftCheckout` starts as the line did and is set
 * by the segment that moves the shell, a call's body included. Outside a body
 * the segments themselves were checked already, so only their `cd` counts.
 */
function checkAfterDirectoryChange(line, shell, inBody = false) {
    for (const { words, subs, again } of repeatLoops(line)) {
        spend();
        if (shell.leftCheckout !== undefined) {
            for (const sub of subs) {
                const r = checkCommand(sub, Object.create(shell));
                if (r) return r;
            }
        }
        if (inBody || again || shell.leftCheckout === undefined) {
            const r = checkSegment(words, shell);
            if (r && (inBody || again)) return r;
        }
        const name = commandWord(words[0] === 'function' ? words.slice(3) : words);
        const body = shell.functionBodies?.get(name);
        const running = shell.runningFunctions ?? [];
        if (!body || running.includes(name)) continue;
        const call = Object.assign(Object.create(shell), {
            leftCheckout: shell.leftCheckout,
            runningFunctions: [...running, name],
        });
        const r = checkAfterDirectoryChange(body, call, true);
        if (r) return r;
        shell.leftCheckout = call.leftCheckout;
    }
    return null;
}

/** Analyse a command line. Returns null if allowed, else { blocked, reason }. */
export function checkCommand(command, state = {}) {
    // A redirection on the eval that runs this text applies to every command in
    // it; taken off the state first, so a substitution in the text does not take it.
    const carried = state.carriedRedirects;
    state.carriedRedirects = undefined;
    // A line that mentions CDPATH anywhere has a cd that searches it, whichever
    // statement sets it (`export CDPATH=...`, `declare`, `readonly`, an array)
    // and wherever the cd stands, a substitution before the assignment included.
    if (command.includes('CDPATH')) state.cdpath = true;
    // POSIX mode has several spellings: `set -o posix`, `shopt -so posix`, POSIXLY_CORRECT.
    if (/posix/i.test(command)) state.posix = true;
    const arithmetic = checkArithmeticAssignments(command);
    if (arithmetic) return arithmetic;
    // tokenize() reads a line holding an extended glob group both ways: Claude
    // Code runs a command line by line, so after `shopt -s extglob` (or in a
    // shell started with it on) `/usr/bin/g@(i)t push --force` runs git.
    const segments = tokenize(command);
    const inputTargets = inputTargetsOf(command);
    // Quoted `>` is text, not a redirect; a target goes only to the statement
    // that holds it. When the statements and segments do not line up, every
    // segment takes every target (more refusals, never fewer).
    const byStatement = numericOutputTargetsByStatement(command);
    const allNumeric = byStatement === null ? numericOutputTargetsOf(command) : byStatement.flat();
    const aligned = byStatement !== null && byStatement.length === segments.length;
    const processBodies = processSubstitutions(command);
    segments.forEach((words, at) => {
        words.processBodies = processBodies;
        words.inputTargets = inputTargets;
        words.numericOuts = aligned ? byStatement[at] : allNumeric;
    });
    if (carried) for (const words of segments) attachRedirects(words, carried);
    const assigned = checkWordAssignments(command, segments, state);
    if (assigned) return assigned;
    // The functions the line defines (also inside eval text, which runs in this
    // shell) and every segment a call of one may run, kept on the state so an
    // eval's text and a substitution see the ones around them.
    const defined = definedFunctions(command);
    state.functions = new Set([...(state.functions ?? []), ...defined]);
    state.knownSegments = [...(state.knownSegments ?? []), ...segments, ...evalTextSegments(segments)];
    // Kept on the state so a substitution sees it: `ln -s /tmp t; x="$(cd t && git log -1)"`.
    state.linking = Boolean(state.linking) || mentionsLinker(command);
    const exporting = state.allexport;
    const exported = () => String(Object.entries(state.exportedEnv ?? {}));
    const exportedBefore = exported();
    const leftBefore = state.leftCheckout;
    const substitutions = extractSubstitutions(command);
    // The line in running order is read as one text, the arithmetic reading
    // (see arithmeticAsText()): tokenize() and walkExpanded() read a line with a
    // `(( y = 1 << 2 ))` twice, which would put what runs before a `cd` after it.
    const placed = () => {
        const text = arithmeticAsText(command);
        if (text === command) return placeSubstitutions(command, segments, substitutions);
        return placeSubstitutions(text, tokenize(text), extractSubstitutions(text));
    };
    let line;
    if (defined.size) {
        line = placed();
        state.functionBodies = new Map([...(state.functionBodies ?? []), ...functionBodies(line, defined)]);
    }
    for (const sub of substitutions) {
        const r = checkCommand(sub, state);
        if (r) return r;
    }
    state.allexport = exporting; // a substitution runs in a shell of its own
    spreadGroupRedirects(segments);
    markPipedGroups(command, segments);
    if (!state.rechecking) {
        for (const words of segments) {
            const r = checkFunctionCall(words, state);
            if (r) return r;
        }
    }
    for (const words of segments) {
        const r = checkSegment(words, state);
        if (r) return r;
    }
    // Substitutions, function bodies and loops were read without the `cd` that
    // runs before them. On a line that started outside the checkout only a call
    // is left to read: the rest was checked as outside already.
    const loops = segments.some(loopWord);
    if (
        state.leftCheckout !== undefined &&
        (state.functionBodies?.size || (leftBefore === undefined && (substitutions.length || loops)))
    ) {
        line ??= placed();
        const runs = line
            .filter((part) => !part.defines)
            .map(({ words, subs }) => ({ words, subs: leftBefore === undefined ? subs : [] }));
        // `rechecking`: calls with a redirection or a variable in front were read above.
        const shell = Object.assign(Object.create(state), { leftCheckout: leftBefore, rechecking: true });
        const r = checkAfterDirectoryChange(runs, shell);
        if (r) return r;
    }
    // A trap action runs wherever the shell is by then, so after any `cd` on the line.
    if (state.leftCheckout !== undefined && leftBefore === undefined) {
        for (const words of state.knownSegments.filter(setsTrap)) {
            const r = checkSegment(words, state);
            if (r) return r;
        }
    }
    if ((!state.allexport || exporting) && exported() === exportedBefore) return null;
    // This line turned allexport on or exported a variable. A substitution was
    // read before that, and a function body, a loop body or a trap action written
    // earlier can still run after it, so those are read once more. Where each
    // stands is not tracked: with a loop, function or trap on the line, every
    // segment is read again, one that ran before the export included. The reading
    // starts in the directory the line started in, or git that ran before a `cd`
    // would be refused as though it ran after it.
    const leftAfter = state.leftCheckout;
    state.leftCheckout = leftBefore;
    for (const sub of substitutions) {
        const r = checkCommand(sub, state);
        if (r) return r;
    }
    // An eval's text is one word in `segments`, so its trap is looked up in knownSegments.
    if (
        loops ||
        state.functions.size ||
        state.knownSegments.some(setsTrap) ||
        segments.some((words) => words.includes('do') || words.includes('trap'))
    ) {
        for (const words of segments) {
            const r = checkSegment(words, state);
            if (r) return r;
        }
    }
    // Text that follows an eval still sees the eval's `cd`.
    state.leftCheckout = leftAfter;
    return null;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * The state a command starts in. Claude Code keeps the shell's directory
 * between Bash calls and reports it as the payload's `cwd`, so an earlier
 * call's `cd` outside the checkout counts as one in this command line: git
 * there runs outside any repository and every operand check here reads paths
 * against the checkout. A directory that cannot be read counts as outside.
 */
export function startState(cwd) {
    if (typeof cwd !== 'string') return {};
    try {
        const root = projectRoot();
        const dir = realpathSync(resolve(root, cwd));
        if (isInside(root, dir)) return {};
    } catch {
        // Cannot tell: fall through and treat it as outside.
    }
    return { leftCheckout: EARLIER_CD };
}

/**
 * Decide on one hook invocation. Returns the exit code and stderr text.
 * Claude Code only blocks on exit 2; any other non-zero code (such as the 1 Node
 * uses for an uncaught exception) lets the command run, so every failure path
 * here must map to 2. `check` and `budgetMs` are injectable so those paths can
 * be tested.
 */
export function decide(raw, check = checkCommand, budgetMs = BUDGET_MS) {
    let payload;
    try {
        payload = JSON.parse(raw);
    } catch {
        return { code: 2, stderr: 'guard-bash: could not parse hook input as JSON; blocking (fail closed).\n' };
    }
    try {
        if (payload?.tool_name && payload.tool_name !== 'Bash') return { code: 0, stderr: '' };
        const command = payload?.tool_input?.command;
        if (typeof command !== 'string' || !command.trim()) return { code: 0, stderr: '' };

        startBudget(budgetMs);
        const result = check(command, startState(payload.cwd));
        if (result) return { code: 2, stderr: `guard-bash: ${result.reason}\n` };
        return { code: 0, stderr: '' };
    } catch (err) {
        if (err instanceof OverBudget) return { code: 2, stderr: `guard-bash: ${err.message}\n${LOCAL_GUIDANCE}\n` };
        return {
            code: 2,
            stderr: `guard-bash: internal error (${err?.message ?? err}); blocking (fail closed).\n`,
        };
    } finally {
        startBudget(Infinity); // no deadline between decisions
    }
}

function main() {
    let raw = '';
    try {
        raw = readFileSync(0, 'utf8');
    } catch {
        // fall through: empty input fails JSON parsing and blocks
    }
    const { code, stderr } = decide(raw);
    if (stderr) process.stderr.write(stderr);
    process.exit(code);
}

/**
 * True when this file is the script being run. Node resolves symlinks for
 * import.meta.url but leaves process.argv[1] as typed, so a hook invoked through
 * a symlinked path (e.g. /home -> /var/home on Fedora Atomic) must be compared
 * after realpath. If resolution itself fails, run anyway: a guard that silently
 * does nothing is worse than one that runs when imported.
 */
function isMainModule() {
    if (!process.argv[1]) return false;
    try {
        return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return true;
    }
}

if (isMainModule()) main();
