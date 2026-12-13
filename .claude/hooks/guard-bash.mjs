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
//     editors other than cat/true, and `-c`/config writes of keys that run
//     programs (core.pager, core.fsmonitor, diff.*, alias.*, include.*, ...).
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
//     `(( ))` and `$(( ))` arithmetic, and declare/typeset/readonly/local PATH=.
//   - the same names assigned by something other than a NAME=value word:
//     `wait -p NAME`; arithmetic in the legacy `$[ ]`, in a substring offset or
//     length (`${x:HOME=1}`) or in a subscript; a value given to an integer
//     variable (`declare -i n=HOME=1`, `declare -i n; n=HOME=5`); an integer
//     test inside `[[ ]]`; a descriptor variable (`exec {HOME}>/dev/null`);
//     element 0 (`PATH[0]=x`); and a reference (`declare -n r=HOME; r=/tmp`).
//   - git, node or npm run after a `cd`, `pushd` or `popd` that may leave the
//     checkout (the shell's spelling of `git -C DIR`); a cd to the project root
//     or into a literal relative path inside the checkout is fine. On a line
//     that mentions CDPATH a relative name must start with `./`, and on a line
//     that runs ln, mv or cp every cd, pushd, popd, `env -C` and `git -C`
//     counts as leaving, since the folder may have become a link out of the
//     checkout first (`ln -s /tmp t && cd t`, `mv out tests && git -C tests log`).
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
//     expands it to a path outside the checkout, and git diff falls back to
//     --no-index and prints the file.
//   - any other `git diff` operand that resolves outside the checkout (a
//     full path such as `/dev/null` or `/etc/hostname`, or one that climbs
//     out with `..`), for the same reason (#753).
//   - a script a shell would run that is refused on its own: a `-c` string,
//     fish's -c/--command/-C/--init-command strings, and, for a shell with no
//     script operand, the heredoc, here-string or echo/printf text fed to it
//     on stdin (`bash <<'EOF'`, `echo '...' | sh`), also when the shell runs
//     behind another program (`systemd-run --pipe bash <<< '...'`).
//   - a command name built with braces (`{git,}`, `g{i,x}t`) that can expand
//     to a checked command. A glob (`/usr/bin/g?t`, or `g?t` beside a file
//     named git) is checked as each checked command it can match, and
//     `$'\x67it'` and `$"git"` are read as the git they decode to.
//   - a command name made only of wildcards (`*`, `./???`), which runs
//     whichever file it matches first.
//   - any command still being checked after BUDGET_MS: Claude Code runs a
//     command whose hook times out or dies.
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
    ARGUMENT_ONLY_PROGRAMS, braceForms, BUDGET_MS, CHDIR, commandNameReader, commandStrings, COMMAND_STRING_SEPARATORS,
    EXEC_GIT_CONFIG, expandWrapperOptions, extractSubstitutions, fishScripts, GIT_EXEC_OPTION,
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
    return null;
}

/** `n`, `n+` and `n[0]` all assign the variable n. */
function variableName(word) {
    const open = word.indexOf('[');
    return open === -1 ? word.replace(/\+$/, '') : word.slice(0, open);
}

/** The refusal for a name some statement assigns without a NAME=value word, or null. */
const checkAssigned = (name, what) => checkAssignedName(variableName(name), what);

// The index of the bracket that closes the one opened just before `j`, or the end of the text.
function closeDelimiter(text, j, open, close) {
    // each call can scan to the end of the text, and a line can hold many unclosed brackets
    spend();
    let depth = 1;
    for (; j < text.length; j++) {
        if (text[j] === open) depth++;
        else if (text[j] === close && --depth === 0) return j;
    }
    return text.length;
}

/**
 * The refusal for a name assigned inside the `[...]` that opens at `from` in
 * `text`, or null. A subscript is arithmetic, so `a[HOME=1]` assigns HOME.
 */
function subscriptRefusal(text, from, what) {
    return checkArithmeticNames(text.slice(from, closeDelimiter(text, from, '[', ']')), () => what);
}

/** The variables `wait -p NAME` assigns, also spelled `-pNAME` or `-fnp NAME`. */
function waitAssigns(args) {
    const names = [];
    for (let i = 0; i < args.length && args[i].startsWith('-') && args[i] !== '--'; i++) {
        const p = args[i].indexOf('p');
        if (p === -1) continue;
        const name = args[i].slice(p + 1) || args[++i];
        if (name !== undefined) names.push(name);
    }
    return names;
}

/**
 * The names a builtin assigns with no NAME=value word, each with how the
 * refusal names the statement: `read -r HOME`, `printf -v PATH ...`,
 * `mapfile -t PATH < list`, `for HOME in planted`, `wait -p PATH`. Every
 * operand of read, mapfile, readarray and getopts is a candidate, option values
 * included (`read -p HOME x` is refused too): only over-refusing is guessed at.
 */
function assignedNames(cmd, args) {
    if (['read', 'mapfile', 'readarray', 'getopts'].includes(cmd)) return args.map((a) => [a, `${cmd} ${a}`]);
    if (cmd === 'printf') {
        // `printf -v NAME` (or `-vNAME`) assigns NAME the formatted text.
        const names = [];
        for (let k = 0; k < args.length; k++) {
            if (args[k] === '--' || !args[k].startsWith('-')) break;
            const named = args[k] === '-v' ? args[k + 1] : args[k].startsWith('-v') ? args[k].slice(2) : undefined;
            if (named !== undefined) names.push([named, `printf -v ${named}`]);
        }
        return names;
    }
    // `for NAME in ...` and `select NAME in ...` assign NAME before the body runs.
    if ((cmd === 'for' || cmd === 'select') && args.length) return [[args[0], `${cmd} ${args[0]}`]];
    if (cmd === 'wait') return waitAssigns(args).map((name) => [name, `wait -p ${name}`]);
    return [];
}

// The `${` and parameter of an expansion: a name, a positional or a special
// parameter, with an optional `!` or `#` in front.
const EXPANDED_PARAMETER = /\$\{(?:[!#](?=[A-Za-z0-9_@*?$#!-]))?(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*?$#!-])/y;

/**
 * Where the offset of `${name:offset}` or `${name:offset:length}` starts, for
 * the `${` at `i`, or -1. Both are arithmetic, also inside double quotes, so
 * `${x:HOME=1}` assigns HOME. `:-`, `:=`, `:+` and `:?` are default-value forms
 * whose word is not arithmetic.
 */
function substringOffset(text, i) {
    EXPANDED_PARAMETER.lastIndex = i;
    if (!EXPANDED_PARAMETER.test(text)) return -1;
    let j = EXPANDED_PARAMETER.lastIndex;
    if (text[j] === '[') j = closeDelimiter(text, j + 1, '[', ']') + 1;
    return text[j] === ':' && !'-=+?'.includes(text[j + 1]) ? j + 1 : -1;
}

/**
 * The refusal for a name assigned in an arithmetic expansion other than
 * `$(( ))`: the legacy `$[ HOME = 1 ]`, the offset and length of a substring
 * (`${x:HOME=1}`, `${x:0:HOME=1}`) and the subscript of an element
 * (`${a[HOME=1]}`), all also inside double quotes.
 */
function expansionArithmeticRefusal(command) {
    const texts = [];
    walkExpanded(command, (text, i) => {
        if (text[i] !== '$') return undefined;
        if (text[i + 1] === '[') {
            texts.push(text.slice(i + 2, closeDelimiter(text, i + 2, '[', ']')));
        } else if (text[i + 1] === '{') {
            EXPANDED_PARAMETER.lastIndex = i;
            if (EXPANDED_PARAMETER.test(text) && text[EXPANDED_PARAMETER.lastIndex] === '[') {
                const open = EXPANDED_PARAMETER.lastIndex + 1;
                texts.push(text.slice(open, closeDelimiter(text, open, '[', ']')));
            }
            const offset = substringOffset(text, i);
            if (offset !== -1) texts.push(text.slice(offset, closeDelimiter(text, i + 2, '{', '}')));
        }
        return undefined; // read on, so an expansion nested inside is found too
    });
    for (const text of texts) {
        const refusal = checkArithmeticNames(text, (name) => `an arithmetic expansion that assigns ${name}`);
        if (refusal) return refusal;
    }
    return null;
}

// Every value given to an integer variable (`declare -i n`) is arithmetic, so
// `declare -i n=HOME=1` and `declare -i n; n=HOME=5` assign HOME. The names are
// collected from the whole line first and every `name=value` word for one is
// read wherever it stands, so the order the line runs in does not matter. A
// substitution is checked with the outer line's state, so it sees those names.
// Bash's own integer variables need no declare: `OPTIND=HOME=5` assigns HOME.
const BUILTIN_INTEGERS = ['HISTCMD', 'OPTIND', 'RANDOM', 'SRANDOM'];
const DECLARERS = new Set(['declare', 'typeset', 'local']);
// builtins that also give a name an attribute and a value (`readonly -a a=...`, `export -a a=...`)
const ATTRIBUTE_BUILTINS = new Set([...DECLARERS, 'readonly', 'export']);

function integerNames(segments, outer = BUILTIN_INTEGERS) {
    const names = new Set(outer);
    for (const words of segments) {
        const at = words.findIndex((x) => DECLARERS.has(x));
        if (at === -1) continue;
        const args = words.slice(at + 1);
        if (!args.some((a) => /^-[a-zA-Z]*i/.test(a))) continue;
        for (const a of args) {
            if (a.startsWith('-') || a.startsWith('+')) continue;
            const eq = a.indexOf('=');
            names.add(variableName(eq === -1 ? a : a.slice(0, eq)));
        }
    }
    return names;
}

// `declare -n r=HOME` makes r a reference, and `for r in HOME` then points it at
// each word in turn, so a later `r=/tmp` changes HOME. The names are collected
// from the whole line, as the integer names are.
function namerefNames(segments, outer = []) {
    const names = new Set(outer);
    for (const words of segments) {
        const at = words.findIndex((x) => DECLARERS.has(x));
        if (at === -1) continue;
        const args = words.slice(at + 1);
        if (!args.some((a) => /^-[a-zA-Z]*n/.test(a))) continue;
        for (const a of args) {
            if (!a.startsWith('-') && !a.startsWith('+')) names.add(a.split('=', 1)[0]);
        }
    }
    return names;
}

/** Whether `for NAME` may retarget a nameref; a declared name the shell rewrites may be any name. */
function loopsOverNameref(name, namerefs) {
    return namerefs.has(name) || [...namerefs].some((declared) => /[$`*?[{]/.test(declared));
}

/** The options of declare and its like: bash reads none after the first name or `--`. */
function leadingOptions(args) {
    const end = args.findIndex((a) => a === '--' || !/^[-+]/.test(a));
    return end === -1 ? args : args.slice(0, end);
}

// Builtins that assign a variable from input the hook does not read as a
// `name=value` word, and the variable each assigns without naming it.
const INPUT_ASSIGNERS = new Map([
    ['read', 'REPLY'],
    ['mapfile', 'MAPFILE'],
    ['readarray', 'MAPFILE'],
    ['printf', null],
    ['for', null],
    ['select', 'REPLY'],
    ['getopts', 'OPTARG'],
]);

/** The first integer variable these words fill from input, or undefined. */
function filledInteger(words, integers) {
    const at = words.findIndex((x) => INPUT_ASSIGNERS.has(basename(x)));
    if (at === -1) return undefined;
    const cmd = basename(words[at]);
    let operands = words.slice(at + 1);
    if (cmd === 'for' || cmd === 'select') operands = operands.slice(0, 1);
    if (cmd === 'printf') {
        if (!operands[0]?.startsWith('-v')) return undefined;
        operands = [operands[0] === '-v' ? (operands[1] ?? '') : operands[0].slice(2)];
    }
    // `read -an` attaches the array name to its option
    const names = operands.map((a) => variableName(a.replace(/^-[a-zA-Z]*?a(?=.)/, '')));
    return [...names, INPUT_ASSIGNERS.get(cmd)].find((name) => integers.has(name));
}

/** The first integer variable a `${name=word}` or `${name:=word}` assigns, or undefined. */
function defaultedInteger(command, integers) {
    const text = command.replace(/\\\n/g, '');
    for (const m of text.matchAll(/\$\{(!?)([A-Za-z_][A-Za-z0-9_]*)/g)) {
        let j = m.index + m[0].length;
        if (text[j] === '[') j = closeDelimiter(text, j + 1, '[', ']') + 1;
        if (text[j] === ':') j++;
        // `${!r:=x}` assigns whatever r names, which may be an integer variable
        if (text[j] === '=' && (m[1] || integers.has(m[2]))) return m[2];
    }
    return undefined;
}

function blockIntegerInput(what) {
    return blockLocal(
        `Blocked: \`${what}\` may give an integer variable (\`declare -i\`) a value this hook cannot read, ` +
            'and bash evaluates it as arithmetic, which can assign any variable. Use a variable without -i.'
    );
}

function blockCompoundInput(what) {
    return blockLocal(
        `Blocked: \`${what}\` gives an array a compound value this hook cannot read, ` +
            'and bash evaluates the subscript of each element as arithmetic, which can assign any variable ' +
            '(where git reads its global config, for one). Fill the array with a literal list instead.'
    );
}

/**
 * True for the words before a value when they declare an array: `declare -a`, `local -A`,
 * `typeset -a`, `readonly -a` and `export -a`, also in a cluster such as `-ar`.
 */
function arrayDeclaration(before) {
    const at = before.findIndex((w) => ATTRIBUTE_BUILTINS.has(w));
    return at !== -1 && leadingOptions(before.slice(at + 1)).some((w) => /^-[A-Za-z]*[aA]/.test(w));
}

/**
 * Whether the line may make `name` an array before a later `declare name=$x`
 * reads `$x` as a compound list. Every spelling that could is counted, which
 * only refuses more: `name` followed by `[` or `=(` (`a[0]=1`,
 * `a=()`, `printf -va[0]`, `read a[0]`), any word holding it after `read`,
 * `mapfile` or `readarray` (`read -aarr`), and a name in a `-a`/`-A` declaration.
 */
function mayBeArray(name, command, segments) {
    // `name` is a plain identifier here, so it needs no escaping; it may follow an option (`-va[0]`)
    if (new RegExp(`(?:(?<![A-Za-z0-9_])|(?<=-[A-Za-z]*))${name}(?:\\[|\\+?=\\()`).test(command)) return true;
    for (const words of segments) {
        const at = words.findIndex((w) => ['read', 'mapfile', 'readarray'].includes(basename(w)));
        if (at !== -1 && words.slice(at + 1).some((w) => w.includes(name))) return true;
        const declarer = words.findIndex((w) => ATTRIBUTE_BUILTINS.has(w));
        if (declarer !== -1 && arrayDeclaration(words)) {
            if (words.slice(declarer + 1).some((w) => variableName(w.split('=', 1)[0]) === name)) return true;
        }
    }
    return false;
}

// Inside `[[ ]]` both sides of -eq, -ne, -lt, -le, -gt and -ge are arithmetic,
// so `[[ x=HOME=1 -eq 1 ]]` assigns HOME. The reader ends a segment at `&&`,
// `||` and parens, so the words next to the operator are read on any line that
// holds `[[`.
const NUMBER_TEST = /^-(?:eq|ne|lt|le|gt|ge)$/;

// A descriptor variable (`exec {HOME}>/dev/null`, `: {PATH}<<<x`) is assigned
// the number of the descriptor bash opens, and its subscript is arithmetic.
// The reader keeps `{NAME}` as a word of its own; one that is not before a
// redirection is plain text, and refusing it only refuses more.
const DESCRIPTOR_VARIABLE = /^\{([A-Za-z_][A-Za-z0-9_]*)(?:\[([\s\S]*)\])?\}$/;

/**
 * The refusal for an integer variable's value, an integer test, an array
 * element 0, a subscript, a value that holds an assigning expression, an
 * array filled from an expansion or a descriptor variable that names a gated
 * variable, or null.
 */
function assignedArithmeticRefusal(command, segments, integers) {
    const unread = [...integers].find((name) => /[$`]/.test(name));
    if (unread !== undefined) return blockIntegerInput(`declare -i ${unread}`);
    const defaulted = defaultedInteger(command, integers);
    if (defaulted !== undefined) return blockIntegerInput(`\${${defaulted}:=...}`);
    const tests = command.includes('[[');
    for (const words of segments) {
        const filled = filledInteger(words, integers);
        if (filled !== undefined) return blockIntegerInput(words.join(' '));
        for (let k = 0; k < words.length; k++) {
            spend();
            const word = words[k];
            // `name=value`, `name+=value` or `name[sub]=value`
            const assigned = /^([A-Za-z_][A-Za-z0-9_]*)(?=[+=[])/.exec(word);
            const eq = !assigned ? -1 : isAssignment(word) ? word.indexOf('=') : word.search(/(?<=\]\+?)=/);
            if (eq > 0 && integers.has(assigned[1])) {
                const value = word.slice(eq + 1);
                // a value with an expansion, or an empty one that may open a `(...)` list, cannot be read here
                if (value === '' || /[$`]/.test(value)) return blockIntegerInput(word);
                const refusal = checkArithmeticNames(value, () => word);
                if (refusal) return refusal;
            }
            // `PATH[0]=10` assigns element 0, which is PATH itself; the reader does not
            // take a word with a subscript before its `=` as an assignment.
            const element = /^([A-Za-z_][A-Za-z0-9_]*)\[/.exec(word);
            if (element && /\]\+?=/.test(word)) {
                const r = checkAssigned(element[1], word);
                if (r) return r;
            }
            // The subscript of `a[HOME=1]=x`, `read a[HOME=1]` or `[[ -v a[HOME=1] ]]` is
            // arithmetic, so it assigns HOME. A subscript with spaces spans several words.
            if (element) {
                const text = word.includes(']') ? word : words.slice(k).join(' ');
                const r = subscriptRefusal(text, element[0].length, word);
                if (r) return r;
            }
            // The `[sub]=value` elements of `a=([HOME=1]=x)`, `a+=(...)` and `declare -a a=(...)`:
            // the reader ends the segment at the `(`, so each element is a word of its own.
            if (/^\[[^[]/.test(word) || word === '[') {
                const text = words.slice(k).join(' ');
                const close = closeDelimiter(text, 1, '[', ']');
                if (/^\+?=/.test(text.slice(close + 1))) {
                    const r = subscriptRefusal(text, 1, word);
                    if (r) return r;
                }
            }
            if (eq > 0) {
                const value = word.slice(eq + 1);
                // A value bash may later read as arithmetic: `i=HOME=1; : $((i))`, `${a[i]}` and
                // `a[i]=y` all assign HOME, and so does a quoted compound list such as
                // `declare -a a='([HOME=1]=x)'`. A value that would assign a gated name is refused.
                const r = checkArithmeticNames(value, () => word);
                if (r) return r;
                // `declare -a a=$(cat f)`: the value of an array's declaration is read as a
                // compound list, and one from an expansion may hold `[HOME=1]=x`. The same holds
                // for `readonly -a`, `export -a` and redeclaring a name the line may make an array.
                const before = words.slice(0, k);
                if (/[$`]/.test(value) && before.some((w) => ATTRIBUTE_BUILTINS.has(w))) {
                    if (arrayDeclaration(before) || mayBeArray(assigned[1], command, segments)) {
                        return blockCompoundInput(word);
                    }
                }
            }
            if (tests && NUMBER_TEST.test(word)) {
                for (const side of [words[k - 1], words[k + 1]]) {
                    const r = checkArithmeticNames(side ?? '', () => `[[ ${side} ${word} ]]`);
                    if (r) return r;
                }
            }
            const fd = DESCRIPTOR_VARIABLE.exec(word);
            if (fd) {
                const r = checkAssigned(fd[1], word) ?? checkArithmeticNames(fd[2] ?? '', () => word);
                if (r) return r;
            }
        }
    }
    return null;
}

// `ln` makes or replaces a link before a later `cd` or `git -C` on the same line
// follows it (`ln -s /tmp t && cd t`), so the folder the hook finds on disk is
// not the one the shell enters. `mv` and `cp` do the same with a committed link
// (`mv out tests && cd tests`, `rm -rf tests && cp -P out tests`). On a line that
// mentions any of them every cd, pushd, popd and `git -C` counts as leaving the
// checkout. The raw text is read with quotes, backslashes and `$` removed, and
// the words by their base name and each brace form (`/bin/ln`, `l{n,}`); a word
// with too many brace forms to list counts as naming one.
const MENTIONS_LINKER = /(?:^|[^\w.+-])(?:ln|mv|cp)(?:$|[^\w.+-])/;
const LINKERS = new Set(['ln', 'mv', 'cp']);

function mentionsLink(command, segments) {
    if (MENTIONS_LINKER.test(command.replace(/\\\n/g, '').replace(/[$"'\\]/g, ''))) return true;
    return segments.some((words) => words.some((w) => (braceForms(w) ?? ['ln']).some((f) => LINKERS.has(basename(f)))));
}

// git's global options whose value is the next word.
const GIT_GLOBAL_VALUE_OPTIONS = ['-C', '-c', '--namespace', '--config-env', '--attr-source'];

/** Whether git's global options before the subcommand include `-C`. */
function gitChangesFolder(args) {
    for (let i = 0; i < args.length && args[i].startsWith('-'); i += GIT_GLOBAL_VALUE_OPTIONS.includes(args[i]) ? 2 : 1) {
        if (args[i] === '-C' || /^-C./.test(args[i])) return true;
    }
    return false;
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
// `$OLDPWD` and `$TMPDIR` count too: they expand to absolute paths (or to
// nothing, `/x` when unset), so `"$PWD/../x"` climbs out of the checkout while
// it reads like a path inside it.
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
                `Blocked: \`git diff ... ${home}\` names a file under the home folder, outside this checkout; the ` +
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
 * `to`, carrying the stdin the tokenizer found for the segment `from`: a
 * heredoc body, a here-string, a `< file` and the segment piped into it. A
 * command read out of a segment keeps them, so a shell there reads them as its
 * script (`systemd-run --pipe bash <<< '...'`, `echo '...' | prlimit sh`).
 */
function carryInput(from, to) {
    const { pipedFrom, stdinFrom, hereString, heredocBody } = from;
    return Object.assign(to, { pipedFrom, stdinFrom, hereString, heredocBody });
}

/**
 * For a segment whose command is a program this hook neither checks nor steps
 * over (`setarch x86_64 git diff ...`, `prlimit ...`, `script -qc '...'`), the
 * refusal for the checked command it would run, or null. Each later word where
 * a checked command starts is checked from there to the end, with the
 * assignments in front of the program, and each command string a later word
 * carries is checked as a command line of its own. A command that passes alone
 * still passes behind a program, unless a word ahead of it names one in
 * LEAVES_CHECKOUT (see leavingState()). Only over-refusing is guessed at: an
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
                    refusal = checkCommand(candidate, leavingState(w, n, state));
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
            `and printed both files. It is the shell's spelling of \`git -C DIR\`. ${advice}`
    );
}

function checkSegment(words, state) {
    spend();
    // What the tokenizer found feeding this segment's stdin (see carryInput()).
    const { pipedFrom, hereString, heredocBody } = words;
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
        while (w.length && (isAssignment(w[0]) || KEYWORDS.has(w[0]))) {
            if (isAssignment(w[0])) assign(w[0]);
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
                    const left = state.linking
                        ? `env ${a} ${chdirTarget}`
                        : directoryChangeLeaves(`env ${a}`, [chdirTarget], false);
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
                const alone = checkCommand(script, state);
                if (alone) return alone;
                const head = tokenize(script).flat();
                // An option at the start of the string is an env option
                // (`env -S "-i git log"`), so check it with env in front.
                if (head.length && head[0].startsWith('-')) {
                    return checkSegment(carryInput(words, ['env', ...head, ...w.slice(rest)]), state);
                }
                return checkSegment(carryInput(words, [...head, ...w.slice(rest)]), state);
            }
        }
        // bash's `exec -c` clears the environment just as `env -i` does. The
        // options are already one letter each (`exec -cl` is `-c -l`).
        if (cmd === 'exec') {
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
        const idx = cmd === 'sudo' ? sudoTarget(w) : wrapperTarget(w);
        for (const x of w.slice(1, idx === -1 ? w.length : idx)) if (isAssignment(x)) assign(x);
        if (idx === -1) return checkCodeEnv(Object.keys(inlineEnv));
        // Any xargs on the way to the real command counts, so an outer wrapper
        // (`nice xargs git log`, `timeout 5 xargs git log`) does not hide it.
        if (cmd === 'xargs') xargsFed = true;
        w = w.slice(idx);
    }

    const cmd = basename(w[0]);
    const args = w.slice(1);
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
        // On a line that runs ln, mv or cp, the folder may be a link out of the checkout by now.
        const left = state.linking
            ? [cmd, ...args].join(' ')
            : directoryChangeLeaves(cmd, args, state.cdpath || 'CDPATH' in inlineEnv || 'CDPATH' in process.env);
        if (left !== null) state.leftCheckout = left;
    }
    // `let NAME=1` assigns NAME, with no NAME=value word.
    if (cmd === 'let') {
        const refusal = checkArithmeticNames(args.join(' '), (name) => `let ${name}=...`);
        if (refusal) return refusal;
    }

    // Builtins that assign a variable named by an operand rather than by a
    // `NAME=value` word (see assignedNames()), and the subscript of an operand
    // such as `read a[HOME=1]`, which is arithmetic.
    for (const [name, what] of assignedNames(cmd, args)) {
        const refusal = checkAssignedName(name, what);
        if (refusal) return refusal;
        const open = name.indexOf('[');
        if (open !== -1) {
            const text = name.includes(']') ? name : args.slice(args.indexOf(name)).join(' ');
            const subscript = subscriptRefusal(text, open + 1, what);
            if (subscript) return subscript;
        }
    }
    // `for r in HOME` over a reference (`declare -n r`) points it at each word in turn.
    if (cmd === 'for' && args.length && loopsOverNameref(args[0], state.namerefs ?? new Set())) {
        return blockLocal(
            `Blocked: \`for ${args[0]}\` over a reference (\`declare -n\`) points it at each word in turn, so a later ` +
                'assignment through it can change any variable. Use another loop variable.'
        );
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
            // `declare -n r=HOME; r=/tmp` assigns HOME through the reference.
            const nameref = cmd !== 'export' && cmd !== 'readonly' && args.some((o) => /^-[a-zA-Z]*n/.test(o));
            // With no target here, a later `r=HOME` or `for r in HOME` picks one. -p only prints,
            // but after a name it is just a bad name and the reference is still made.
            if (nameref && eq === -1 && !leadingOptions(args).some((o) => /^-[a-zA-Z]*p/.test(o))) {
                return blockLocal(
                    `Blocked: \`${cmd} -n ${a}\` makes a reference with no target, so this hook cannot know which variable ` +
                        `a later assignment through it changes. Name the target (\`${cmd} -n ${a}=name\`).`
                );
            }
            if (nameref && eq !== -1) {
                const target = a.slice(eq + 1);
                // `declare -n r=HO; declare -n r+=ME` appends to the target's name, and only the piece is seen here.
                if (a.slice(0, eq).endsWith('+')) {
                    return blockLocal(
                        `Blocked: \`${cmd} -n ${a}\` appends to the name a reference points at, so this hook cannot know which ` +
                            `variable a later assignment through it changes. Name the whole target (\`${cmd} -n name=target\`).`
                    );
                }
                const through = checkAssigned(target, `${cmd} -n ${a}`);
                if (through) return through;
                if (removesSettingsEnv(target)) return blockSettingsEnvOverwrite(`${cmd} -n ${a}`);
                // `declare -n r=n; r=HOME=5` is arithmetic when n is an integer variable.
                if (state.integers?.has(variableName(target))) return blockIntegerInput(`${cmd} -n ${a}`);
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
        if ('PATH' in inlineEnv || 'PATH' in (state.exportedEnv ?? {})) {
            return blockLocal(`Blocked: \`${cmd}\` with PATH= set in the same command can run a different program.`);
        }
        const refusal = cmd === 'npm' ? checkNpm(args) : checkNode(args);
        return refusal ?? blockAfterDirectoryChange(cmd, state);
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
                    'which can make it run a program. Run ln, mv and cp in a call of their own.'
            );
        }
        const refusal = checkGit(args, inlineEnv, state.exportedEnv ?? {}) ?? blockAfterDirectoryChange(cmd, state);
        if (refusal || !state.envCleared) return refusal;
        return blockLocal(
            'Blocked: `env -i` (`--ignore-environment`, a lone `-`) and `exec -c` run git without the GIT_CONFIG_* ' +
                'settings env in .claude/settings.json that stops a committed repository folder from running a ' +
                'program. Run git without clearing the environment.'
        );
    }
    if (SHELLS.has(cmd)) {
        let scripts;
        if (cmd === 'fish') {
            // fish takes code from -c/--command and -C/--init-command (each may repeat,
            // with the value attached or in the next word); every one of them runs.
            scripts = fishScripts(args);
        } else {
            const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
            // The script is the first non-option word after -c (`sh -c -- 'cmd'`, `sh -c -x 'cmd'`).
            const script = c === -1 ? undefined : args.slice(c + 1).find((a) => !a.startsWith('-'));
            scripts = script === undefined ? [] : [script];
        }
        if (scripts.length) {
            for (const script of scripts) {
                const r = checkCommand(script, state);
                if (r) return r;
            }
            return null;
        }
        // No script operand: the shell reads its program from stdin. A heredoc
        // or here-string fed to it is a script it runs, and so is the text piped
        // in from a heredoc, a here-string or a literal echo/printf
        // (`cat <<'EOF' | bash`, `echo 'git push ...' | sh`).
        if (!args.some((a) => !a.startsWith('-'))) {
            const feeders = [];
            for (let p = pipedFrom; p; p = p.pipedFrom) feeders.push(p);
            const literal = (f) => {
                const name = basename(f[0] ?? '');
                if (name !== 'echo' && name !== 'printf') return undefined;
                const rest = f.slice(1).filter((a) => !a.startsWith('-'));
                if (name === 'printf') rest.shift(); // the format string
                return rest.join(' ');
            };
            for (const text of [heredocBody, hereString, ...feeders.flatMap((f) => [f.heredocBody, f.hereString, literal(f)])]) {
                if (text === undefined) continue;
                const r = checkCommand(text, state);
                if (r) return r;
            }
        }
        return null;
    }
    if (cmd === 'eval') return checkCommand(args.join(' '), state);
    return checkUnlistedProgram(carryInput(words, w), inlineEnv, state);
}

/** Analyse a command line. Returns null if allowed, else { blocked, reason }. */
export function checkCommand(command, state = {}) {
    const arithmetic = checkArithmeticAssignments(command);
    if (arithmetic) return arithmetic;
    // tokenize() reads a line holding an extended glob group both ways: Claude
    // Code runs a command line by line, so after `shopt -s extglob` (or in a
    // shell started with it on) `/usr/bin/g@(i)t push --force` runs git.
    const segments = tokenize(command);
    // A line that mentions CDPATH anywhere has a cd that searches it, whichever
    // statement sets it (`export CDPATH=...`, `declare`, `readonly`, an array).
    if (command.includes('CDPATH')) state.cdpath = true;
    // With ln, mv or cp on the line a folder may have become a link out of the
    // checkout, so every cd, pushd, popd and `git -C` counts as leaving it. Kept
    // on the state so a substitution sees it: `ln -s /tmp t; x="$(cd t && git log -1)"`.
    state.linking = Boolean(state.linking) || mentionsLink(command, segments);
    const expansion = expansionArithmeticRefusal(command);
    if (expansion) return expansion;
    // Integer variables, `[[ ]]` number tests, array element 0, subscripts,
    // values that hold an assigning expression, arrays filled from an expansion
    // and descriptor variables. The names are kept on the state too, so a
    // substitution sees them: `declare -i n; x="$(read n; git log -1)"`.
    state.integers = integerNames(segments, state.integers);
    state.namerefs = namerefNames(segments, state.namerefs);
    const assigned = assignedArithmeticRefusal(command, segments, state.integers);
    if (assigned) return assigned;
    for (const sub of extractSubstitutions(command)) {
        const r = checkCommand(sub, state);
        if (r) return r;
    }
    for (const words of segments) {
        const r = checkSegment(words, state);
        if (r) return r;
    }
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
