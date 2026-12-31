// Tests for .claude/hooks/guard-bash.mjs. Most cases call decide(),
// everything the hook does with its input, in this process (run()): starting
// node once per case took most of the suite's time, and the mutation check runs
// the suite once per mutant. The cases about the hook as a program spawn it as
// Claude Code does (runHook()): JSON on stdin, decision from the exit code
// (0 allow, 2 block) and stderr.
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decide } from '../guard-bash.mjs';

const HOOK = fileURLToPath(new URL('../guard-bash.mjs', import.meta.url));

const payload = (command, toolName) => JSON.stringify({ tool_name: toolName, tool_input: { command } });

/** Decide on one command in this process. An internal error fails the test; the hook would refuse on it. */
function run(command, toolName = 'Bash') {
    const { code, stderr } = decide(payload(command, toolName));
    assert.doesNotMatch(stderr, /internal error/);
    return { status: code, stderr };
}

/** Run the hook as Claude Code does. */
function runHook(command, toolName = 'Bash') {
    const input = payload(command, toolName);
    return spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8' });
}

const allowed = [
    // A `>` inside quotes is text, not a redirect.
    "npm test -- --test-name-pattern='count > 0'",
    "node --test --test-name-pattern 'a > 1'",
    "git log --grep 'a -> 1'",
    'git log --grep "a -> 1"',
    "echo '>1'; git status",
    "git status; echo hi >1",
    "echo 'a'>1; git status",
    'gh pr view 3',
    'gh pr list --state open',
    'gh issue view 21 --json title',
    'gh pr checks 5',
    'gh run view 123 --log-failed',
    'gh api repos/chrisvel/tududi/issues',
    'gh api -X GET repos/chrisvel/tududi/pulls -f state=open',
    'gh api -X POST repos/Danathar/tududi/issues -f title=x',
    'gh api repos/Danathar/tududi/issues/1/comments -f body=hi',
    'gh pr create --repo Danathar/tududi --base main --head b',
    'gh pr create -R Danathar/tududi --base main --head b --title t',
    'gh pr --repo Danathar/tududi create --base=main --head=b --title t',
    'gh pr create --repo=danathar/tududi -B main -H b --title t',
    'GH_REPO=Danathar/tududi gh issue create --title t --body b',
    'GH_REPO=Danathar/tududi gh pr create --base main --head b',
    'git remote add upstream https://github.com/chrisvel/tududi.git',
    'git remote remove upstream',
    'export GH_REPO=Danathar/tududi; gh issue comment 4 --body ok',
    'cd x && gh pr create --repo Danathar/tududi --base main --head b',
    'gh repo set-default Danathar/tududi',
    'gh repo set-default --view',
    // Repo-scoped writes pass only when the fork is named: as the positional
    // repo, with --repo/-R, or through GH_REPO.
    'gh repo edit Danathar/tududi --description x',
    'gh repo edit https://github.com/Danathar/tududi.git --enable-wiki=false',
    'gh repo sync Danathar/tududi',
    'gh repo deploy-key add key.pub -R Danathar/tududi',
    "gh repo autolink create JIRA- 'https://example.com/<num>' --repo Danathar/tududi",
    'GH_REPO=Danathar/tududi gh repo edit --description x',
    'export GH_REPO=Danathar/tududi; gh repo deploy-key add key.pub',
    // A shell running a script file (no -c) has no inline command to inspect.
    'bash scripts/create-version.sh',
    'sh -n scripts/create-version.sh',
    'gh pr comment 4 --repo Danathar/tududi --body "forked from chrisvel/tududi, kept in sync"',
    'echo "do not run gh pr create against chrisvel/tududi"',
    'gh pr view 3 --json title --jq ".title" # chrisvel/tududi',
    "gh pr view 3 --jq 'chrisvel/tududi'",
    'gh issue list --search "chrisvel/tududi"',
    'git remote set-url origin https://github.com/Danathar/tududi',
    // A variable git takes nothing from may stand in front of a shell, and one in
    // front of a string that runs no git does not reach the git after it.
    "bash -c 'git log -1'",
    "LC_ALL=C bash -c 'git log -1'",
    "LC_ALL=C eval 'git log -1'",
    "GIT_PAGER=cat bash -c 'git log -1'",
    "GIT_AUTHOR_NAME=x timeout 5 bash -c 'git log -1'",
    "LC_ALL=C env -S 'git log -1'",
    "LC_ALL=C script -qc 'git log -1' /dev/null",
    "PATH=./node_modules/.bin:$PATH bash -c 'eslint .'; git status",
    "PATH=./node_modules/.bin:$PATH bash -c 'eslint .'; npm test",
    "GIT_EXTERNAL_DIFF=x bash -c 'echo hi'; git diff HEAD",
    "GIT_EXTERNAL_DIFF=x eval 'echo hi'; git diff HEAD",
    "GIT_EXTERNAL_DIFF=x script -qc 'gh pr view 3' /dev/null; git diff HEAD",
    // Only the options that turn allexport on count, and only for the commands
    // after them; node and npm may follow.
    'set -euo pipefail; git log -1',
    'set -o pipefail; git log -1',
    'set +a; git log -1',
    'set +o allexport; git log -1',
    'set -- -a; git log -1',
    'set -- allexport; git log -1',
    'shopt -uo allexport; git log -1',
    'shopt -s extglob; git log -1',
    'grep -rs allexport scripts; git log -1',
    "bash -euo pipefail -c 'git log -1'",
    "bash -O extglob -c 'git log -1'",
    "bash --norc -c 'git log -1'",
    "bash +a -c 'git log -1'",
    "bash -euo pipefail <<< 'git log -1'",
    "bash -euo pipefail scripts/create-version.sh <<< 'git log --output=x'",
    "bash -c 'git log -1' -a",
    "bash -a -c 'echo hi'; git log -1",
    "bash -c 'set -a; echo hi'; git log -1",
    'x="$(set -a; echo hi)"; git log -1',
    'git log -1; set -a; . ./x.env; set +a; npm test',
    "bash -ceuo pipefail 'git log -1'",
    "bash -s x <<< 'git log -1'",
    "bash -s -- -c 'git log --output=x' <<< 'git log -1'",
    'export GIT_PAGER=cat; GIT_PAGER=cat; echo "$(git log -1)"',
    'export FOO=1; f() { git log -1; }; f',
    'f() { git log -1; }; LC_ALL=C f',
    // Only a word in front of the call is its environment, and it keeps its value.
    'f() { git diff; }; f GIT_EXTERNAL_DIFF=x',
    'f() { git log -1; }; GIT_PAGER=cat f',
    // An export has the line read twice; git that ran before a cd stays allowed.
    'export VERSION=$(git describe --tags); cd /tmp; echo $VERSION',
    'export FOO=1; root=$(git rev-parse --show-toplevel); cd "$root"',
    'export CI=1; git status; for i in 1 2; do echo $i; done; cd /tmp',
    // Git in a substitution or a function that runs before the cd stays allowed (#883).
    'x=$(git describe); cd /tmp',
    'x=`git describe`; cd /tmp; echo "$x"',
    'cd $(git rev-parse --show-toplevel)',
    'cat <(git log -1); cd /tmp',
    'cat <<EOF\n$(git log -1)\nEOF\ncd /tmp',
    'cat <<EOF && cd /tmp\n$(git log -1)\nEOF',
    'root=$(git rev-parse --show-toplevel); d=$(cd "$root" && pwd); echo "$d"',
    'x=$(git describe); f() { echo hi; }; cd /tmp; y=$(f 2>/dev/null)',
    'f() { git log -1; }; f; cd /tmp',
    'f() { x=$(git describe); cd /tmp; echo "$x"; }; f',
    'git status; f() { echo hi; }; cd /tmp; f',
    'f() { git log -1; }; g() { echo hi; }; f; cd /tmp; g',
    'f() { git log -1; }; cd tests; f',
    "(( x = 1 << 2 )); v=$(git describe); cd /tmp",
    "f() { if true; then git log -1; fi }; f; cd /tmp",
    "f() { echo '{'; }; x=$(git describe); cd /tmp",
    'cd tests; echo "$(git log -1)"',
    'cd /tmp; echo "$(date)"',
    // A loop is held only to a cd in it, and a trap only when it runs git, node or npm.
    'git log -1; for i in 1 2; do echo hi; done; cd /tmp',
    'for i in 1 2; do echo hi; done; git log -1; cd /tmp',
    'for i in 1 2; { echo hi; }; git log -1; cd /tmp',
    'for i in 1 2; do git log -1; cd backend; done',
    'while git log -1; do break; done; cd /tmp',
    'if true; then for i in 1 2; do echo hi; done; fi; git log -1; cd /tmp',
    "trap 'rm -f out.txt' EXIT; git log -1; cd /tmp",
    'git log --grep trap; cd /tmp',
    'git log --grep while; cd /tmp',
    // Where a loop ends: a group around it or in it does not move that, and one left open is read to the end.
    '{ for i in 1 2; do echo hi; done; git log -1; cd /tmp; }',
    'for i in 1 2; { for j in 1 2; do echo hi; done; }; git log -1; cd /tmp',
    'for i in 1 2; do :; { echo hi; }; done; git log -1; cd /tmp',
    'while true; do cd /tmp',
    'time for i in 1 2; do echo hi; done; git log -1; cd /tmp',
    'time while git log -1; do break; done; cd /tmp',
    'time -p until git log -1; do break; done; cd /tmp',
    // A variable in front of a special builtin that no git, or a harmless one, can get.
    'GIT_EXTERNAL_DIFF=./m :',
    'X=1 eval true; git log -1',
    'GIT_EXTERNAL_DIFF=./m :; git diff HEAD~1 HEAD',
    "sh -c 'echo hi'; GIT_EXTERNAL_DIFF=./m :; git diff HEAD~1 HEAD",
    'GIT_PAGER=cat eval true; git log -1',
    'GIT_EXTERNAL_DIFF=./m true; git diff HEAD~1 HEAD',
    // bash outside POSIX mode drops the variable when the builtin returns.
    "bash -c 'GIT_EXTERNAL_DIFF=./m :; git diff HEAD~1 HEAD'",
    "trap 'git diff HEAD~1 HEAD' EXIT; GIT_EXTERNAL_DIFF=./m true",
    'set -a; . ./x.env; set +a; npm test',
    'set -a; . ./x.env; set +a; node scripts/check-policies.mjs',
    // Reading HOME, or setting a name git takes no config from, reaches nothing (#640).
    'echo "$HOME" && git status',
    // A directory change that stays inside the checkout, and arithmetic or let on a name git takes nothing from.
    'cd tests && git log -1',
    "cd tests && sh -c 'git log -1'",
    // An eval that changes no directory and no variable git reads leaves the git after it a plain log.
    "eval 'echo hi'; git log -1",
    'cd ./tests && git log -1',
    'cd "$CLAUDE_PROJECT_DIR" && git log -1',
    'CDPATH=/tmp; cd ./tests && git log -1',
    'export CDPATH=/tmp; cd "$CLAUDE_PROJECT_DIR" && git log -1',
    'let i=1; git log -1',
    '(( i = 1 )); git log -1',
    '(( PATH == 1 )); git log -1',
    '( echo PATH ); git log -1',
    'declare i=1; git log -1',
    'TZ=UTC; git log -1',
    'git log --author="$HOME" -1',
    // Only the exact names are refused: a longer name that starts or ends
    // with HOME, or a declaration that assigns nothing, is ordinary work.
    'HOMEBREW_NO_AUTO_UPDATE=1 git status',
    'JAVA_HOME=/usr/lib/jvm git status',
    'declare -a HOMES; git status',
    // read, printf -v and loops that assign a name git takes nothing from.
    'read -r line < README.md; git log -1',
    'printf -v out %s x; git log -1',
    'for f in a b; do git log -1; done',
    'while read -r line; do git log -1; done < README.md',
    'PAGER_LINES=5; git log -1',
    // Only printf's own leading -v assigns: not another command's -v, and not
    // one printf takes as its format or its data.
    'grep -v PATH README.md; git log -1',
    'printf %s -v HOME; git log -1',
    'printf -- -v HOME; git log -1',
    'printf --help; git log -1',
    'printf --PATH; git log -1',
    'printf -vout; git log -1',
    // wait -p, integer variables, number tests, descriptor variables, array
    // elements and namerefs that name nothing git takes are ordinary work.
    'wait -n; git log -1',
    'wait -p job; git log -1',
    'declare -i n=1; n=n+1; git log -1',
    'echo "${x:-HOME}"; git log -1',
    'echo $[ 1 + 2 ]; git log -1',
    '[[ 1 -eq 1 ]] && git log -1',
    'exec {fd}>/dev/null; git log -1',
    // A redirection that names no file, or reads a plain file inside the
    // checkout, is ordinary work on git, node and npm, and so is one on a
    // command that is not git.
    'git log -1 2>&1',
    'git diff HEAD >/dev/null',
    'git log -1 >&1',
    'git log -1 2>&-',
    'npm test >&2',
    'git log -1 >/dev/null 2>&1',
    'git log --stdin </dev/null',
    'git log --stdin <revs.txt',
    'npm test 2>&1',
    'exec </dev/null; git log --stdin',
    '{ git log -1; } 2>&1',
    '{ echo hi; } >out.txt; git log -1',
    'coproc git log -1',
    "eval 'git diff HEAD' 2>&1",
    'eval echo hi >out; git diff HEAD',
    'f() { git diff HEAD; }; f',
    'f() { git log --stdin; }; f </dev/null',
    'arr[0]=1; git log -1',
    'declare -n r=out; r=1; git log -1',
    'command -v git',
    'command -p printf -v out 1; git log -1',
    'cp README.md /tmp/x; git log -1',
    'gh api graphql -f query=\'query($o:String!){ repository(owner:$o,name:"tududi"){ id } }\' -f o=Danathar',
    'gh discussion list --repo chrisvel/tududi',
    'gh auth status',
    'git config rename-section foo bar',
    'git config set --value zzz user.name x',
    'git config --global push.autoSetupRemote true',
    'git config push.default current',
    'git config get remote.origin.url',
    'git config list',
    'git config -f .git/config user.name x',
    'git -c push.default=current push origin main',
    'gh pr create --repo Danathar/tududi --base main --head b --body "-Bump deps" --title "-Hx"',
    'git config --get remote.origin.url',
    'git config remote.origin.url',
    'git config user.name x',
    'git config --show-origin --list',
    'git config --show-scope --get remote.origin.url',
    'git config get --show-origin remote.origin.url',
    'env FOO=1 git status',
    'env -u FOO git status',
    // Wrapper option values are skipped, not taken for the command.
    'env -a X git status',
    'exec -a X git status',
    'sudo -u X git status',
    'sudo -h',
    'time -p npm test',
    '/usr/bin/time -v npm test',
    // An option value that is a command name, with nothing left to run.
    'env -u gh -u pr',
    'timeout -s gh',
    // A wrapper without its own option table still finds the command.
    'command -p git status',
    'gh alias list',
    'gh search issues foo',
    'git -c user.name=x commit -m msg',
    "env -S 'gh pr view 3'",
    'git remote add -t main upstream https://github.com/chrisvel/tududi.git',
    'gh pr create --repo Danathar/tududi --base develop --base main --head b',
    'gh codespace list',
    'git push origin HEAD',
    'git push -u origin acmm/claude-guard',
    'git push --set-upstream origin acmm/claude-guard',
    'git push --dry-run origin main',
    'git push --follow-tags origin main',
    'git push origin HEAD:refs/heads/acmm/claude-guard',
    'git -C ../wt push origin main',
    'git -C tests diff --stat',
    'env -C tests git log -1',
    'git fetch upstream',
    'git remote set-url --push upstream DISABLE',
    'git status && git diff --stat',
    'npm run lint',
    'cat <<EOF\ngh pr create\nEOF',
    // a `$'...'` heredoc delimiter is decoded the way bash decodes it, and quotes the body
    "cat <<$'EOF'\ngh pr create\nEOF",
    "cat <<-$'EOF'\n\tgh pr create\n\tEOF",
    'git commit -m "$(cat <<\'EOF\'\nuse gh pr create --repo Danathar/tududi\nEOF\n)"',
    // The auto-approved test and read-only git commands in their normal forms (#65, #69).
    'node --test .claude/hooks/tests/guard-bash.test.mjs',
    'node --test scripts/tests/check-policies.test.mjs .claude/hooks/tests/guard-bash.test.mjs',
    'node --test --test-reporter=spec --test-name-pattern "fork" .claude/hooks/tests/guard-bash.test.mjs',
    'node --test --test-reporter tap --test-reporter-destination stdout scripts/tests/check-policies.test.mjs',
    'node scripts/check-policies.mjs',
    'node scripts/check-policies.mjs -p',
    'node --version',
    'npm test',
    'npm test --silent',
    'npm test -- --coverage',
    'npm run backend:test -- tests/unit/foo.test.js',
    'npm run frontend:test -- -t "renders the list" --runInBand',
    'npm run backend:test -- --testPathPattern=tests/integration --maxWorkers=2',
    'npm run test:ui',
    'npm run frontend:lint',
    'git log --oneline -20',
    // a --bare after the subcommand is not git's global option
    'git log --oneline -- --bare',
    // only a key in the safe.* section is refused, not one that merely contains it
    'git -c branch.unsafe.merge=x status',
    'git log -p -- .claude/hooks',
    'git log -S"Order" --oneline',
    'git diff --stat HEAD~1',
    // Only a git diff operand reads a home-folder file; elsewhere $HOME is text.
    'git log -S "$HOME" -1',
    // A git diff operand inside the checkout is a pathspec, and a revision
    // resolves inside too (#753).
    'git diff HEAD~1 HEAD',
    'git diff main..feature -- README.md',
    'git diff HEAD -- tests/../README.md',
    // Search text attached to -S or -G is part of the option, not a path.
    'git diff -S/api/v1 HEAD',
    'git diff -G"// TODO" HEAD',
    `git diff -- ${fileURLToPath(new URL('../../../README.md', import.meta.url))}`,
    // A helper program's name after the checked command is only its argument.
    // Ahead of one, any word with that name is read as the helper.
    "script -qc 'git log -1 -- docs/bwrap'",
    // A helper program with no checked command behind it is not read.
    'flatpak-spawn --host ls',
    // A shell behind another program reads its stdin, and a script that passes
    // alone passes there too.
    'prlimit bash <<< "git status"',
    'git show HEAD --stat',
    'git branch -a',
    'git checkout --ours backend/app.js',
    'GIT_PAGER=cat git log -1',
    'GIT_AUTHOR_NAME=x GIT_AUTHOR_EMAIL=y git commit -m msg',
    'git -c color.ui=always diff',
    'env FOO=1 npm test',
    "git ls-files '*.js' | xargs grep -l TODO",
    // flock, watch, taskset, chrt, unshare and find in front of a command this
    // hook does not check are left alone.
    'flock /tmp/l make test',
    'watch -n 2 ls -la',
    "find . -name '*.js' -exec grep -n flock {} +",
    'find . -name node_modules -prune -o -type f -print',
    'taskset -c 0 make',
    "timeout 5 git log --grep 'find . -exec git diff'",
    // Behind a program this hook does not list, a command that passes alone
    // still passes, and echo/printf/grep are not read at all (#355).
    'setarch x86_64 git diff HEAD',
    "script -qc 'g\"\"it status' /dev/null",
    "setarch x86_64 $'git' status",
    'setarch x86_64 gh pr create --repo Danathar/tududi --base main --head b',
    "grep -rn 'git diff --no-index' docs",
    // A name braces, a glob in a path or `$'...'` build passes as it would
    // spelled out, and braces and globs that build no checked name are left
    // alone (#368).
    '/usr/bin/g?t status',
    "$'git' status",
    'ls /usr/bin/g*',
    'cat {a,b}.txt',
    "sh -c 'cp {a,b}.js /tmp'",
    "find . -name '*' -print",
    "awk -F: '$1 == \"root\" {print $7}' /etc/passwd",
    "git log --format=$'%h\\t%s' -3",
    'man git',
    'which git node npm',
    // A bare glob passes as the command it builds would, and a word made only
    // of wildcards is left alone where it is not the command name.
    'g?t status',
    // It is read as that command itself, not as a program in front of it, so a
    // quoted command in an argument stays text.
    "g?t commit -m 'git push --force'",
    'cat g?t',
    'ls *',
    'nice ls *',
    'timeout 5 ls *',
    'for f in *; do echo $f; done',
    // An extended glob group passes as the command it builds would, and one in
    // an argument, or a `!` before a subshell, is left alone.
    'shopt -s extglob\n/usr/bin/g@(i)t status',
    'shopt -s extglob\nls @(a|b).js',
    'ls !(node_modules)',
    '! (git status)',
    // A case statement inside a substitution: its pattern's `)` does not end it.
    'echo "$(case a in a) echo hi;; esac) done"',
    'x=$(case a in (a) echo hi;; b|c) echo no;& d) echo x;;& esac); echo "$x"',
    'echo $(echo case a in a) git push --force origin main',
    // Removing or un-exporting another variable, or clearing the environment of
    // a command that is not git, leaves the GIT_CONFIG_* settings env alone.
    'unset FOO; git log -1',
    'unset -v FOO BAR',
    'env -u FOO git log -1',
    'env --unset=FOO git log -1',
    'export -n FOO',
    'declare +x FOO',
    'env -i ls',
    'exec -a name ls',
    // --attr-source takes the next word as its value and names no repository.
    'git --attr-source HEAD log -p -1',
    'git grep "env -i"',
    'export GIT_CONFIG_COUNT',
    // Only the shapes that touch GIT_CONFIG_* are refused; the same builtins
    // and wrappers used the ordinary way still run (#631 survivors).
    'env -u',
    "env -S '' true",
    "env -S '-v' ls",
    'ionice -c 2 git log -1',
    'exec -l',
    'exec -l git log -1',
    'exec -a -c git log -1',
    'exec git log -1 -c',
    'exec -- -c git log -1',
    'chmod +x scripts/foo.sh',
    'typeset -n GIT_CONFIG_KEY_0',
    'declare FOO=GIT_CONFIG_COUNT',
    'declare FOO=1',
    'declare +x FOO=1',
    // Harmless text printed into a shell stays allowed (#885).
    "printf 'git log -1\\n' | sh",
    'echo -n git log -1 | sh',
    "printf -- 'git log -1\\n' | sh",
    "printf '%s\\n' 'git status' 'git log -1' | sh",
    'echo git push --force origin main',
    'command echo git log -1 | sh',
    '{ echo git status; echo git log -1; } | sh',
    '(echo git log -1) | sh',
    // Text a shell, `source` or `.` is given as a file is judged by what it runs,
    // and text that is only data for another program or a script is left alone.
    "source /dev/stdin <<< 'git log -1'",
    "bash <(echo 'git log -1')",
    'source <(npm completion)',
    'source scripts/create-version.sh',
    "bash scripts/create-version.sh /dev/stdin <<< 'git log --output=x'",
    "bash scripts/create-version.sh <(echo 'git log --output=x')",
    "echo 'git log --output=x' | cat /dev/stdin",
    "diff <(echo 'git log --output=x') README.md",
    'diff <(git log -1) <(git log -2)',
    "echo 'git push --force origin main'; (true) || echo ok | sh",
    "echo 'git push --force origin main'; (true); echo ok | sh",
    // a harmless here-string stays allowed
    'cat <<< "hello"',
    'cat <<< "$(git log -1)"',
];

const blocked = [
    ['gh pr create', 'no --repo'],
    ['gh pr create --title t --body b', 'no --repo'],
    ['gh pr create -R chrisvel/tududi', 'chrisvel/tududi'],
    ['gh pr create --repo chrisvel/tududi --base main', 'chrisvel/tududi'],
    ['gh -R chrisvel/tududi pr create', 'chrisvel/tududi'],
    ['gh --repo chrisvel/tududi issue create --title t', 'chrisvel/tududi'],
    ['gh pr create --repo https://github.com/chrisvel/tududi', 'chrisvel/tududi'],
    ['GH_REPO=chrisvel/tududi gh issue create --title t', 'chrisvel/tududi'],
    ['gh issue create --title t', 'no --repo'],
    ['gh issue comment 3 --body hi', 'no --repo'],
    ['gh issue close 3', 'no --repo'],
    ['gh pr merge 9 --squash', 'no --repo'],
    ['gh release create v1', 'no --repo'],
    ['gh workflow run ci.yml', 'no --repo'],
    ['gh label create bug', 'no --repo'],
    ['gh repo fork chrisvel/tududi', 'chrisvel/tududi'],
    ['gh repo sync chrisvel/tududi', 'chrisvel/tududi'],
    ['gh repo set-default chrisvel/tududi', 'set-default'],
    ['gh repo edit --visibility public', 'without an explicit Danathar/tududi target'],
    ['gh repo sync', 'without an explicit Danathar/tududi target'],
    ['gh repo deploy-key add key.pub', 'without an explicit Danathar/tududi target'],
    // Unquoted, `<num> --repo` is two redirections (`<num`, `> --repo`), so
    // gh never receives the --repo flag.
    ['gh repo autolink create JIRA- https://example.com/<num> --repo Danathar/tududi', 'without an explicit Danathar/tududi target'],
    ['gh repo edit Danathar/tududi-mirror --description x', 'without an explicit Danathar/tududi target'],
    ['gh repo create Danathar/scratch --public', 'without an explicit Danathar/tududi target'],
    ['gh repo deploy-key add key.pub -R someone/other', 'without an explicit Danathar/tududi target'],
    ['GH_REPO=someone/other gh repo edit --description x', 'without an explicit Danathar/tududi target'],
    ['gh repo deploy-key add key.pub --title Danathar/tududi', 'without an explicit Danathar/tududi target'],
    // A bare new name is not a repo target.
    ['gh repo rename tududi', 'without an explicit Danathar/tududi target'],
    // A fork name that is a flag value is not the repo gh will act on.
    ['gh repo edit --description Danathar/tududi', 'without an explicit Danathar/tududi target'],
    ['gh repo edit -d Danathar/tududi --visibility public', 'without an explicit Danathar/tududi target'],
    ['gh api -X POST repos/chrisvel/tududi/issues -f title=x', 'repos/Danathar/tududi'],
    ['gh api repos/chrisvel/tududi/issues -f title=x', 'repos/Danathar/tududi'],
    ['gh api --method=DELETE repos/chrisvel/tududi/issues/1', 'repos/Danathar/tududi'],
    ['gh api -X PATCH /user -f name=x', 'repos/Danathar/tududi'],
    ['gh api graphql -f query=\'mutation { addStar(input:{starrableId:"x"}) { clientMutationId } }\'', 'mutation'],
    ['git push upstream main', 'origin'],
    ['git push', 'explicit remote'],
    ['git push https://github.com/chrisvel/tududi.git main', 'origin'],
    ['git push --force origin main', 'force'],
    ['git push -f origin main', 'force'],
    ['git push origin +main', 'force'],
    ['git push origin main --force-with-lease', 'force'],
    ['git push --mirror origin', 'mirror'],
    // git accepts any unambiguous prefix of a long option, and these forms delete
    // remote refs (#399)
    ['git push origin main --force-w', 'force'],
    ['git push --force-w origin main', 'force'],
    ['git push origin main --force-wi=main', 'force'],
    ['git push --forc origin main', 'force'],
    ['git push --mirr origin', 'mirror'],
    ['git push --rep=https://example.com/x.git origin main', '--repo'],
    ['git push origin --delete old-branch', 'deleting remote refs'],
    ['git push origin --del old-branch', 'deleting remote refs'],
    ['git push -d origin old-branch', 'deletes remote refs'],
    ['git push -ud origin old-branch', 'deletes remote refs'],
    ['git push origin :old-branch', 'deletes a remote ref'],
    ['git push origin main :old-branch', 'deletes a remote ref'],
    ['git push --prune origin main', 'deleting remote refs'],
    ['git push --pru origin main', 'deleting remote refs'],
    ['git -C ../wt push origin --delete old-branch', 'deleting remote refs'],
    ['git remote set-url --push upstream https://github.com/chrisvel/tududi.git', 'set-url'],
    ['git remote set-url origin https://github.com/chrisvel/tududi.git', 'origin'],
    ['git remote set-url origin https://github.com/someone-else/tududi.git', 'origin'],
    ['gh discussion create --repo chrisvel/tududi --title t', 'chrisvel/tududi'],
    ['gh discussion comment 3 --body x', 'no --repo'],
    ["sh -c -- 'gh pr create'", 'no --repo'],
    ["bash -c -- 'git push upstream main'", 'origin'],
    ['gh api graphql --input payload.json', 'graphql'],
    ['gh api graphql -F query=@payload.graphql', 'graphql'],
    ['gh api graphql -f query="$Q"', 'graphql'],
    ['gh codespace create -R chrisvel/tududi', 'chrisvel/tududi'],
    ['gh somenewgroup create --repo someone/else', 'allowlist'],
    ['gh somenewgroup sync chrisvel/tududi', 'allowlist'],
    ['gh issue create -R Danathar/tududi -R someone/other --title x', 'someone/other'],
    ['gh issue create --repo Danathar/tududi --repo=chrisvel/tududi', 'chrisvel/tududi'],
    ['git remote remove origin && git remote add origin https://github.com/chrisvel/tududi.git', 'origin'],
    ['git remote rm origin', 'origin'],
    ['git remote rename upstream origin', 'origin'],
    ['git remote rename origin old', 'origin'],
    ['git remote add origin https://github.com/someone/other.git', 'origin'],
    ['gh pr create --repo Danathar/tududi --title t', '--base main'],
    ['gh pr create --repo Danathar/tududi --base develop --head b', '--base main'],
    ['gh pr create --repo Danathar/tududi --base main', '--head'],
    ['gh issue create -R chrisvel/tududi -R Danathar/tududi --title t', 'chrisvel/tududi'],
    // Duplicate flags: gh and git honour the last one.
    ['gh pr create --repo Danathar/tududi --base main --base develop --head b', '--base main'],
    ['gh pr create --repo Danathar/tududi --base main --head b --head ""', '--head'],
    // Option values must not be mistaken for remote names.
    ['git remote add -t main origin https://github.com/someone/other.git', 'origin'],
    ['git remote add -m main origin https://github.com/chrisvel/tududi.git', 'origin'],
    // git config / env overrides that redirect pushes.
    ['git -c remote.origin.url=https://github.com/chrisvel/tududi push origin main', 'redirect'],
    ['git -c url.https://github.com/chrisvel/.insteadOf=https://github.com/Danathar/ push origin main', 'redirect'],
    ['git -c remote.origin.pushurl=x push origin main', 'redirect'],
    ['git -c core.sshCommand=evil push origin main', 'redirect'],
    ['git --config-env=remote.origin.url=URL push origin main', 'redirect'],
    ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.url GIT_CONFIG_VALUE_0=x git push origin main', 'redirect'],
    // env -S command strings.
    ["env -S 'gh pr create --title t'", 'no --repo'],
    ["env --split-string='git push upstream main'", 'origin'],
    ["env -Sgh\\ issue\\ create", 'no --repo'],
    // The words after the -S string are appended to it once, in every spelling.
    ['env -S gh pr merge 1', 'no --repo'],
    ['env -Sgh pr merge 1', 'no --repo'],
    ['env --split-string gh pr merge 1', 'no --repo'],
    ['env --split-string=gh pr merge 1', 'no --repo'],
    // A wrapper option's value is not the command it runs: `env -u git gh ...`
    // unsets $git and runs gh; `exec -a gh` only names $0.
    ['env -u git gh pr merge 1', 'no --repo'],
    ['env -iu git gh pr merge 1', 'no --repo'],
    ['env --uns git gh pr merge 1', 'no --repo'],
    ['env -C git gh pr merge 1', 'no --repo'],
    ['env -a git gh pr merge 1', 'no --repo'],
    ['env --argv0 git gh pr merge 1', 'no --repo'],
    ['exec -a git gh pr merge 1', 'no --repo'],
    ['/usr/bin/time -o git gh pr merge 1', 'no --repo'],
    // The same for every wrapper with an option table, short and long spellings.
    ['timeout -s git 5 gh pr merge 1', 'no --repo'],
    ['timeout --kill-after git 5 gh pr merge 1', 'no --repo'],
    ['nice -n git gh pr merge 1', 'no --repo'],
    ['nice --adjustment git gh pr merge 1', 'no --repo'],
    ['stdbuf -o git gh pr merge 1', 'no --repo'],
    ['stdbuf --output git gh pr merge 1', 'no --repo'],
    ['ionice -c git gh pr merge 1', 'no --repo'],
    // --class is an exact name even though it is also a prefix of --classdata.
    ['ionice --class git gh pr merge 1', 'no --repo'],
    ['xargs -a git gh pr merge 1', 'no --repo'],
    ['xargs --arg-file git gh pr merge 1', 'no --repo'],
    ['/usr/bin/time --output git gh pr merge 1', 'no --repo'],
    // sudo's own option values (-u USER, -g GROUP, -D DIR, -C NUM) are not the command.
    ['sudo -u git gh pr merge 1', 'no --repo'],
    ['sudo --user git gh pr merge 1', 'no --repo'],
    ['sudo -g git gh pr merge 1', 'no --repo'],
    ['sudo -D git git push --force origin main', 'force'],
    // A shell behind a program this hook does not list reads its stdin as its
    // script (#742).
    ['prlimit bash <<< "git push --force origin main"', 'force'],
    ["echo 'git push --force origin main' | prlimit sh", 'force'],
    ["prlimit bash <<'EOF'\ngit push --force origin main\nEOF", 'force'],
    ['sudo -C git gh pr merge 1', 'no --repo'],
    ['sudo -u git gh pr create --repo chrisvel/tududi --title t --body b', 'chrisvel/tududi'],
    ['sudo -u git git push upstream main', 'origin'],
    // sudo -h takes its host only from the same word, so `git` here is the command.
    ['sudo -hgit gh pr merge 1', 'no --repo'],
    ['env --chdir git gh pr merge 1', 'no --repo'],
    // A value joined with = does not consume the next word.
    ['env --unset=git gh pr merge 1', 'no --repo'],
    // xargs -i takes its value only from the same word, so `d` is not -d.
    ['xargs -id gh pr merge 1', 'no --repo'],
    // `--` ends the wrapper's options; the next word is the command.
    ['env -- gh pr merge 1', 'no --repo'],
    ['nice -- gh pr merge 1', 'no --repo'],
    // A nested exec is read with its own options.
    ['nice exec -a git gh pr merge 1', 'no --repo'],
    // -S packed after other options, abbreviated, after a value, or behind another wrapper.
    ["env -iS'gh pr merge 1'", 'no --repo'],
    ["env --sp='gh pr merge 1'", 'no --repo'],
    ["env -a X -S'git push --force origin main'", 'force'],
    ["timeout 5 env -S'gh pr merge 1'", 'no --repo'],
    ["nice env -S'git push --force origin main'", 'force'],
    // The `time` keyword's -p / -- before the command.
    ['time -p gh pr merge 1', 'no --repo'],
    ['time -p -- gh pr merge 1', 'no --repo'],
    // Unknown gh groups and aliases fail closed.
    ['gh alias set pc "pr create --repo chrisvel/tududi"', 'allowlist'],
    ['gh extension install foo/bar', 'allowlist'],
    ['env -S "FOO=1" gh issue create --title t', 'no --repo'],
    ['env -S "GH_PROMPT_DISABLED=1" gh pr create --repo chrisvel/tududi --base main --head x', 'chrisvel/tududi'],
    ['env FOO=1 gh issue create --repo chrisvel/tududi --title -Sx', 'chrisvel/tududi'],
    ['env sudo -S git push upstream main', 'origin'],
    ['gh pr create --repo Danathar/tududi --base main --head b -Bdevelop', '--base main'],
    ['gh pr create --repo Danathar/tududi --base main --head b -H', '--head'],
    ['git config remote.origin.url https://github.com/chrisvel/tududi.git && git push origin main', 'could redirect'],
    ['git config --global url.https://github.com/chrisvel/.insteadOf https://github.com/Danathar/', 'could redirect'],
    ['git config --unset remote.origin.pushurl', 'could redirect'],
    ['git config --edit', 'could redirect'],
    ['export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.url; git push origin main', 'redirect'],
    ['git config set remote.origin.url https://github.com/chrisvel/tududi.git', 'could redirect'],
    ['git config unset remote.origin.pushurl', 'could redirect'],
    ['git config replace-all url.x.insteadOf y', 'could redirect'],
    ['git config remove-section remote.origin', 'could redirect'],
    ['git config edit', 'could redirect'],
    ['git config -f .git/config remote.origin.url https://github.com/chrisvel/tududi.git', 'could redirect'],
    ['git config --file=x --type bool remote.origin.url v', 'could redirect'],
    ['gh pr create --repo Danathar/tududi --base main --head b --title t -Bdevelop', '--base main'],
    ['declare -x GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.url; git push origin main', 'redirect'],
    ['git config set --value zzz remote.origin.url https://github.com/chrisvel/tududi.git', 'could redirect'],
    ['git config --url=x --value zzz remote.origin.url v', 'could redirect'],
    ['git config set --url https://example.com remote.origin.pushurl v', 'could redirect'],
    ['git config rename-section foo remote.origin', 'rename-section'],
    ['git config --rename-section foo remote.origin', 'rename-section'],
    ['git config rename-section remote.origin foo', 'could redirect'],
    ['git config rename-section foo core', 'rename-section'],
    // --show-origin/--show-scope only change how a read is printed; git 2.47
    // still writes `key value` with --show-scope, so they do not make it a read.
    ['git config --show-scope remote.origin.url https://github.com/someone/other.git', 'could redirect'],
    ['git config --show-origin remote.origin.url https://github.com/someone/other.git', 'could redirect'],
    ['git config --show-scope url.https://github.com/someone/.insteadOf https://github.com/Danathar/', 'could redirect'],
    ['git config set --show-scope remote.origin.pushurl https://github.com/someone/other.git', 'could redirect'],
    // Compound commands, subshells, wrappers.
    ['git status && gh pr create --title t', 'no --repo'],
    ['git status; gh issue create --title t', 'no --repo'],
    ['true | gh pr comment 1 --body x', 'no --repo'],
    ['(cd x && gh pr create)', 'no --repo'],
    ['echo $(gh issue create --title t)', 'no --repo'],
    ['echo `gh issue create --title t`', 'no --repo'],
    ['echo "$(gh issue create --title t)"', 'no --repo'],
    [`echo "$(printf ')'; gh pr create)"`, 'no --repo'],
    // Unquoted words echo pipes into a shell are joined back into the command.
    ["echo gh pr create | bash", 'no --repo'],
    ['echo $(echo "(" ; gh issue create --title t)', 'no --repo'],
    ['bash -c "gh pr create --title t"', 'no --repo'],
    ['sh -lc \'git push upstream main\'', 'origin'],
    ['eval "gh pr create"', 'no --repo'],
    ['env FOO=1 gh pr create', 'no --repo'],
    ['FOO=1 gh pr create', 'no --repo'],
    ['xargs -n1 gh pr close', 'no --repo'],
    ['gh pr create \\\n  --title t', 'no --repo'],
    ['git push origin main && git push upstream main', 'origin'],
    // A program this hook does not list runs the gh command after it (#355).
    ['setpriv gh pr create --title t', '`setpriv` runs a command'],
    ['GH_REPO=chrisvel/tududi setarch x86_64 gh issue create --title t', '`setarch` runs a command'],
    // An extended glob group builds the command name after `shopt -s extglob`.
    ['shopt -s extglob\ng@(i)t push --force origin main', 'force push'],
    ["bash -O extglob -c '/usr/bin/g@(i)t push --force origin main'", 'force push'],
    // The shell drops a backslash-newline inside a group before it reads the word.
    ["bash -O extglob -c '/usr/bin/g@\\\n(i)t push --force origin main'", 'force push'],
    ["bash -O extglob -c 'g@\\\n(i)t push --force origin main'", 'force push'],
    ["bash -c 'shopt -s extglob\n/usr/bin/g@\\\n(i)t push --force origin main'", 'force push'],
    ["bash -O extglob -c 'gh@\\\n() pr merge 1'", 'gh pr merge'],
    // A command string behind a program this hook does not list is read the
    // same way: `gi\<newline>t` is git.
    ["script -qc 'gi\\\nt push --force origin main' /dev/null", 'force push'],
    ["setarch x86_64 script -qc 'g\\\nh pr merge 1' /dev/null", 'gh pr merge'],
    // `\'` does not end a `$'...'` heredoc delimiter: `<<$'\''` is the delimiter
    // `'`, so the rest of the line is a command bash runs.
    ["cat <<$'\\'' ; git push --force origin main", 'force push'],
    ["cat <<-$'\\'' ; git push --force origin main", 'force push'],
    ["cat <<$'\\x45OF'\nx\nEOF\ngit push --force origin main", 'force push'],
    // A case pattern's `)` inside a substitution is not the substitution's end.
    ['echo $(case a in a) git push --force origin main;; esac)', 'force push'],
    ['echo "$(case a in a) gh pr merge 1;; esac)"', 'no --repo'],
    ['echo $(case a in (a) gh pr merge 1;; esac)', 'no --repo'],
    ['echo $(case a in b) true;; a|c) git push --force origin main;; esac)', 'force push'],
    ['echo $(case a in b) true;& a) gh pr merge 1;;& esac)', 'no --repo'],
    ['echo $(if true; then case a in a) git push --force origin main;; esac; fi)', 'force push'],
    ['echo $(case a in a) case b in b) true;; esac; gh pr merge 1;; esac)', 'no --repo'],
    ['echo $(case $(echo a) in a) git push --force origin main;; esac)', 'force push'],
    // `esac` after `|` or `(` in a pattern list is a pattern, not the case's end.
    ['echo $(case esac in a|esac) gh pr merge 1;; esac)', 'no --repo'],
    ['echo $(case esac in a | esac) git push --force origin main;; esac)', 'force push'],
    ['echo $(case esac in (a|esac) gh pr merge 1;; esac)', 'no --repo'],
    // `<<<` is a here-string, not a `<<` here-document, and the word after a redirection
    // opens no `case`: bash still runs what these hide
    ['cat <<< "$(git push --force origin main)"', 'force push'],
    ['cat <<< $(git push --force origin main)', 'force push'],
    ['cat <<<"$(git push --force origin main)"', 'force push'],
    ['cat <<< `git push --force origin main`', 'force push'],
    ['x=$(cat <<< E\n)\nE\ngit push origin main -f', 'force push'],
    ['cat < <(git push --force origin main)', 'force push'],
    ['x=$(<<< case x in)\ngit push origin main -f', 'force push'],
    ['x=$(<<E case x in\nE\n)\ngit push origin main -f', 'force push'],
    // Inside a substitution a `<<` here-document's body is skipped, so its `)`
    // does not end the substitution; read as a `<<<` here-string, the early `)`
    // would leave the push as quoted text (mutation survivors of #754).
    ['echo "$(cat <<E\n)\nE\ngit push --force origin main)"', 'force push'],
    ['x=$(< case x in)\ngit push origin main -f', 'force push'],
    ['x=$(> case x in)\ngit push origin main -f', 'force push'],
    ['x=$(>& case x in)\ngit push origin main -f', 'force push'],
    ['x=$(>| case x in)\ngit push origin main -f', 'force push'],
    ['x=$(>\tcase x in)\ngit push origin main -f', 'force push'],
    ['echo "$(tee >(cat); git push --force origin main)"', 'force push'],
    ['echo "$(cat <(<f); git push --force origin main)"', 'force push'],
    ['x=$(case x in x) cat;; esac<<<y)\ngit push origin main -f', 'force push'],
    ['echo "$(true <|case y in y) git push --force origin main;; esac)"', 'force push'],
    // The whole printed text is what the shell runs (#885).
    ["printf 'git push --force origin main\\n' | sh", 'force'],
    ["printf 'gh pr create -R chrisvel/tududi\\n' | sh", 'chrisvel'],
    ['echo git push --force origin main | sh', 'force'],
    ["source /dev/stdin <<< 'git push --force origin main'", 'force'],
    ["bash <(echo 'gh pr create --repo chrisvel/tududi')", 'targets chrisvel/tududi'],
    ["printf -- 'git push --force origin main\\n' | sh", 'force'],
    ["printf 'git status\\ngit push --force origin main\\n' | sh", 'force'],
    ["echo -e 'git status\\ngit push --force origin main' | sh", 'force'],
    ["printf 'git push %s origin main\\n' --force | sh", 'force'],
    ["printf '%s\\n' 'git status' 'git push --force origin main' | sh", 'force'],
    // A printer behind a prefix, or inside a group, still feeds the shell.
    ...[
        'command echo P | sh',
        'command -p echo P | sh',
        'builtin echo P | sh',
        'FOO=1 echo P | sh',
        'time echo P | sh',
        'time -p echo P | sh',
        'env printf P | sh',
        'timeout 5 printf P | sh',
        'nice -n 5 /usr/bin/echo P | sh',
        '! echo P | sh',
        '{ echo P; } | sh',
        '{ echo P; true; } | cat | sh',
        '{ echo P; } 2>/dev/null | sh',
        '(echo P) | sh',
        '(echo P; true) | sh',
        '( echo P ) 2>&1 | sh',
        '(\necho P\n) | sh',
        'if true; then echo P; fi | sh',
        'for x in 1; do echo P; done | sh',
        '{ (echo P); } | sh',
        '(echo P)|sh',
        '(echo P) \\\n| sh',
        '(echo P) |\\\n sh',
        '(echo P) 2>\\\n&1 | sh',
        '(echo P) |& sh',
        '(echo P) | cat | sh',
        '(echo P) | timeout 5 sh',
        '(echo P) | setarch x86_64 sh',
    ].map((c) => [c.replace('P', "'git push --force origin main'"), 'force']),
    // Repeated redirects after a `)` must not stall the pipe test.
    [`echo ')${'>11'.repeat(40)}'; git push --force origin main`, 'force'],
];

// Code execution / file writes through auto-approved commands (#65, #69).
// [command, fragment of the expected stderr]
const blockedLocal = [
    // node: code-loading flags, under --test and outside it.
    ["node --test --import 'data:text/javascript,1' t.test.mjs", 'allowlist'],
    ['node --test --require ./x.js t.test.mjs', 'allowlist'],
    ['env -u git npm test -- --require ./x.js', 'allowlist'],
    ['exec -a git npm test -- --require ./x.js', 'allowlist'],
    ['sudo -u git npm test -- --require ./x.js', 'allowlist'],
    ['nohup env -a node npm test -- --require ./x.js', 'allowlist'],
    ['time -p npm test -- --require ./x.js', 'allowlist'],
    ['/usr/bin/time -f git npm test -- --require ./x.js', 'allowlist'],
    ['node --test --env-file=.env t.test.mjs', 'allowlist'],
    ['node --inspect=0.0.0.0:9229 --test t.test.mjs', 'allowlist'],
    ['node --test --test-reporter ./evil.mjs t.test.mjs', 'reporter'],
    ['node --test --test-reporter-destination=.claude/hooks/guard-bash.mjs t.test.mjs', 'destination'],
    ['node --test /tmp/evil.test.mjs', 'outside the checkout'],
    ['node --test ../evil.test.mjs', 'outside the checkout'],
    ['node -e "require(\'fs\').readFileSync(\'.env\')"', '-e'],
    ['node -pe 1', '-pe'],
    ['node --eval=1', '--eval'],
    ['node --env-file=.env scripts/check-policies.mjs', '--env-file'],
    ['node -C dev --import=data:x app.js', '--import'],
    ['nodejs -r ./x.js app.js', '-r'],
    ['env node --import=data:x app.js', '--import'],
    // npm: --node-options, NODE_OPTIONS and friends.
    ['npm test --node-options=--import=data:text/javascript,1', '--node-options'],
    ['npm run frontend:test --node-options=--require=./anyfile.js', '--node-options'],
    ['npm run backend:test --node_options=--import=data:x', '--node_options'],
    ['NODE_OPTIONS=--import=data:text/javascript,1 npm test', 'NODE_OPTIONS'],
    ['export NODE_OPTIONS=--require=./x.js; npm test', 'NODE_OPTIONS'],
    ['env NODE_OPTIONS=--import=x npm test', 'NODE_OPTIONS'],
    ['NODE_OPTIONS+=--import=x npm test', 'NODE_OPTIONS'],
    ['npm_config_node_options=--import=x npm test', 'npm_config_node_options'],
    ['BASH_ENV=./evil.sh npm run test:ui', 'BASH_ENV'],
    ['PATH=/tmp/evil:$PATH npm test', 'PATH'],
    ['npm test --script-shell=./evil.sh', '--script-shell'],
    ['npm --prefix /tmp/evil test', '--prefix'],
    // npm expands any unambiguous prefix of a config key, so the denied
    // options are still reachable abbreviated (#73 closed only the full names).
    ['npm test --node-opt=--import=data:text/javascript,1', '--node-opt'],
    ['npm test --node-o=--require=./x.js', '--node-o'],
    ['npm run backend:test --node-o=--import=data:x', '--node-o'],
    ['npm test --script-sh=./evil.sh', '--script-sh'],
    ['npm test --userconf=/tmp/evil.npmrc', '--userconf'],
    ['npm test --globalconf=/tmp/evil.npmrc', '--globalconf'],
    ['npm test -- --config \'{"globalSetup":"/tmp/x.js"}\'', 'allowlist'],
    ['npm run backend:test -- --outputFile=.claude/hooks/guard-bash.mjs --json', 'allowlist'],
    ['npm run frontend:test -- --setupFiles ./x.js', 'allowlist'],
    ['npm test -- /tmp/evil.test.js', 'outside the checkout'],
    ['npm test -- --rootDir=/', 'allowlist'],
    // git: file writes and file reads past the Read/Write rules.
    ["git log -1 --format='x' --output=.claude/hooks/guard-bash.mjs", 'writes a file'],
    ['git diff --output .claude/settings.json HEAD', 'writes a file'],
    ['git show HEAD --output=LICENSE.MIT', 'writes a file'],
    ['git log --outp=x', 'writes a file'],
    ['git format-patch -1 -o .claude/hooks', '-o'],
    ['git format-patch -1 --output-directory=.claude', 'writes a file'],
    ['git diff --no-index /dev/null .env', 'no-index'],
    ['git diff -O.env HEAD', '-O'],
    ['git log --orderfile=.env -p', 'orderfile'],
    ['bash -c "git log --output=x"', 'writes a file'],
    // Inside (( )) a # is a base or an error, never a comment, and << is a left
    // shift, never a here-document, so bash runs what follows (shared corpus rows
    // comment-hash-in-arithmetic and heredoc-arithmetic-shift).
    ['((#)); git log --output=x -1', 'writes a file'],
    ["(( y = 1 <<E ))\necho 'x\nE\n' ; git log --output=x -1", 'writes a file'],
    // A # in a backtick substitution or after a blank inside ${...} is no comment.
    ['echo `true #`; git log --output=x -1', 'writes a file'],
    ['x=1; echo ${x# #}; git log --output=cosign.pub -1', 'writes a file'],
    // git: environment and config that run programs.
    ['GIT_EXTERNAL_DIFF=./evil.sh git diff HEAD~1 HEAD', 'GIT_EXTERNAL_DIFF'],
    ['GIT_PAGER=./evil.sh git log', 'GIT_PAGER'],
    ['PAGER="sh -c id" git log', 'PAGER'],
    ['export GIT_PAGER=./evil.sh; git log', 'GIT_PAGER'],
    ['env GIT_CONFIG_PARAMETERS="\'core.pager=./evil.sh\'" git log', 'GIT_CONFIG_PARAMETERS'],
    ['GIT_TRACE=/tmp/x git status', 'GIT_TRACE'],
    // A variable in front of a shell, eval or another program reaches the git its string runs.
    ["GIT_EXTERNAL_DIFF=./evil.sh bash -c 'git diff HEAD~1 HEAD'", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["env GIT_EXTERNAL_DIFF=./evil.sh bash -c 'git diff HEAD~1 HEAD'", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["GIT_EXTERNAL_DIFF=./evil.sh timeout 5 bash -c 'git diff HEAD~1 HEAD'", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["GIT_EXTERNAL_DIFF=./evil.sh eval 'git diff HEAD~1 HEAD'", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ['GIT_EXTERNAL_DIFF=./evil.sh eval git diff HEAD~1 HEAD', 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["GIT_EXTERNAL_DIFF=./evil.sh env -S 'git diff HEAD~1 HEAD'", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["GIT_EXTERNAL_DIFF=./evil.sh env -S '-u FOO git diff HEAD~1 HEAD'", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["GIT_EXTERNAL_DIFF=./evil.sh script -qc 'git diff HEAD~1 HEAD' /dev/null", '`script` runs a command'],
    ["GIT_EXTERNAL_DIFF=./evil.sh prlimit bash -c 'git diff HEAD~1 HEAD'", '`prlimit` runs a command'],
    ["GIT_EXTERNAL_DIFF=./evil.sh fish -c 'git diff HEAD~1 HEAD'", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["GIT_EXTERNAL_DIFF=./evil.sh bash <<< 'git diff HEAD~1 HEAD'", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["GIT_EXTERNAL_DIFF=./evil.sh bash <<'EOF'\ngit diff HEAD~1 HEAD\nEOF", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["echo 'git diff HEAD~1 HEAD' | GIT_EXTERNAL_DIFF=./evil.sh bash", 'with GIT_EXTERNAL_DIFF= in its environment'],
    // Each layer adds its own variables, and a harmless one inside takes none away.
    [`GIT_EXTERNAL_DIFF=./evil.sh bash -c 'LC_ALL=C bash -c "git diff HEAD~1 HEAD"'`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["GIT_PAGER=./evil.sh bash -c 'git log -1'", 'with GIT_PAGER= in its environment'],
    ["PATH=planted:$PATH bash -c 'git log -1'", 'with PATH= in its environment'],
    ["PATH=planted:$PATH bash -c 'npm test'", 'with PATH= set in the same command'],
    ["PATH=planted:$PATH bash -c 'node --version'", 'with PATH= set in the same command'],
    // allexport: every variable assigned after it reaches git, however it is assigned.
    ['set -a; GIT_EXTERNAL_DIFF=./evil.sh; git diff HEAD~1 HEAD', 'exports every variable'],
    ['set -a; read GIT_EXTERNAL_DIFF <<< ./evil.sh; git diff HEAD~1 HEAD', 'exports every variable'],
    ['set -a; . ./x.env; set +a; git diff HEAD~1 HEAD', 'exports every variable'],
    ['set -eao pipefail; . ./x.env; git log -1', 'exports every variable'],
    ['set -o pipefail -a; . ./x.env; git log -1', 'exports every variable'],
    ['set +e -o allexport; . ./x.env; git log -1', 'exports every variable'],
    ['builtin set -a; . ./x.env; git log -1', 'exports every variable'],
    ['if true; then set -a; fi; . ./x.env; git log -1', 'exports every variable'],
    ["eval 'set -a'; . ./x.env; git log -1", 'exports every variable'],
    ['shopt -so allexport; . ./x.env; git log -1', 'exports every variable'],
    ['shopt -o -s allexport; . ./x.env; git log -1', 'exports every variable'],
    ["set -a; . ./x.env; bash -c 'git log -1'", 'exports every variable'],
    ["set -a; . ./x.env; script -qc 'git log -1' /dev/null", 'exports every variable'],
    ["bash -a -c '. ./x.env; git log -1'", 'exports every variable'],
    ["bash -eo allexport -c '. ./x.env; git log -1'", 'exports every variable'],
    ["bash --norc -a -c '. ./x.env; git log -1'", 'exports every variable'],
    ["bash --rcfile x.rc -a -c '. ./x.env; git log -1'", 'exports every variable'],
    ["bash --init-file x.rc -a -c '. ./x.env; git log -1'", 'exports every variable'],
    ["bash -O extglob -a -c '. ./x.env; git log -1'", 'exports every variable'],
    ["timeout 5 bash -a <<< '. ./x.env; git log -1'", 'exports every variable'],
    ["bash -o allexport <<< '. ./x.env; git log -1'", 'exports every variable'],
    // The name after -o is no script, so the shell reads its commands from stdin.
    ["bash -euo pipefail <<'EOF'\ngit log --output=x\nEOF", 'writes a file'],
    // A substitution, a function body, a loop body or a trap action may run after the set -a.
    ['set -a; . ./x.env; echo "$(git log -1)"', 'exports every variable'],
    ['f() { git log -1; }; set -a; . ./x.env; f', 'exports every variable'],
    ['for i in 1 2; do git log -1; set -a; . ./x.env; done', 'exports every variable'],
    // A trap set through eval, then a variable put in front of a later builtin.
    [`eval "trap 'git diff HEAD~1 HEAD' EXIT"; GIT_EXTERNAL_DIFF=./evil.sh exit`, 'GIT_EXTERNAL_DIFF'],
    [`eval "trap 'git diff HEAD~1 HEAD' EXIT"; export GIT_EXTERNAL_DIFF=./evil.sh`, 'GIT_EXTERNAL_DIFF'],
    // "do" as an argument in a loop header does not open the loop's body.
    ['while grep -q do x; do git diff -- a .env; cd /tmp; done', '.env'],
    ['for i in do 2; do git diff -- a .env; cd /tmp; done', '.env'],
    ["trap 'git log -1' EXIT; set -a; . ./x.env", 'exports every variable'],
    // An option's value after -c is not the command string.
    ["bash -c -o allexport '. ./x.env; git log -1'", 'exports every variable'],
    ["bash -co allexport '. ./x.env; git log -1'", 'exports every variable'],
    ["GIT_EXTERNAL_DIFF=./evil.sh bash -ceuo pipefail 'git diff'", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["bash -ceuo pipefail 'git log --output=x'", 'writes a file'],
    ["bash -c -oo errexit pipefail 'git log --output=x'", 'writes a file'],
    ["zsh -c -oerrexit 'git log --output=x'", 'writes a file'],
    ["zsh -o errexit -c -oerrexit 'git log --output=x'", 'writes a file'],
    // fish runs every -c and -C string, not only the first.
    ["fish -C 'git log --output=x'", 'writes a file'],
    ["fish -c 'echo hi' -c 'git log --output=x'", 'writes a file'],
    // -s reads the program from stdin whatever operands follow.
    ["bash -s x <<< 'git log --output=x'", 'writes a file'],
    ["bash -es -- x <<'EOF'\ngit log --output=x\nEOF", 'writes a file'],
    ["bash -s -- -c 'echo' <<< 'git log --output=x'", 'writes a file'],
    // With -c as well, the shell runs the command string.
    ["bash -s -c 'git log --output=x'", 'writes a file'],
    // A -- after an option's value leaves no script operand.
    ["bash -o pipefail -- <<< 'git log --output=x'", 'writes a file'],
    // Text a literal echo or printf pipes in is the program.
    ["echo 'git log --output=x' | bash", 'writes a file'],
    // The same text given to a shell, `source` or `.` as a file to run: its own
    // stdin by name, or a process substitution.
    ["source /dev/stdin <<< 'git log --output=x'", 'writes a file'],
    [". /dev/stdin <<< 'git log --output=x'", 'writes a file'],
    ["source -- /dev/stdin <<< 'git log --output=x'", 'writes a file'],
    ["command . /dev/stdin <<< 'git log --output=x'", 'writes a file'],
    ["source /dev/stdin <<'EOF'\ngit log --output=x\nEOF", 'writes a file'],
    ["echo 'git log --output=x' | source /dev/stdin", 'writes a file'],
    ["echo 'git log --output=x' | bash /dev/stdin", 'writes a file'],
    ["bash /dev/stdin <<< 'git log --output=x'", 'writes a file'],
    ["bash /dev/fd/0 <<< 'git log --output=x'", 'writes a file'],
    ["bash /proc/self/fd/0 <<< 'git log --output=x'", 'writes a file'],
    ["bash <(echo 'git log --output=x')", 'writes a file'],
    ["bash -euo pipefail <(echo 'git log --output=x')", 'writes a file'],
    ["bash < <(echo 'git log --output=x')", 'writes a file'],
    ["bash <(cat <<'EOF'\ngit log --output=x\nEOF\n)", 'writes a file'],
    ["source <(printf 'git log --output=x\\n')", 'writes a file'],
    ["source <(cat <(echo 'git log --output=x'))", 'writes a file'],
    ["timeout 5 bash <(echo 'git log --output=x')", 'writes a file'],
    ["systemd-run --pipe bash <(echo 'git log --output=x')", 'writes a file'],
    ["GIT_EXTERNAL_DIFF=./evil.sh source /dev/stdin <<< 'git diff HEAD'", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["GIT_EXTERNAL_DIFF=./evil.sh bash <(echo 'git diff HEAD')", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ["printf '%s\\n' 'git log --output=x' | bash", 'writes a file'],
    // An exported variable reaches git in a substitution or an earlier function.
    ['export GIT_EXTERNAL_DIFF=./evil.sh; echo "$(git diff)"', 'with GIT_EXTERNAL_DIFF= in its environment'],
    ['export GIT_EXTERNAL_DIFF=./evil.sh; x=$(git diff); echo "$x"', 'with GIT_EXTERNAL_DIFF= in its environment'],
    ['export GIT_EXTERNAL_DIFF=./evil.sh; echo "$(date)" "$(git diff)"', 'with GIT_EXTERNAL_DIFF= in its environment'],
    ['f() { git diff; }; export GIT_EXTERNAL_DIFF=./evil.sh; f', 'with GIT_EXTERNAL_DIFF= in its environment'],
    ['f() { git diff; }; GIT_EXTERNAL_DIFF=./evil.sh f', 'with GIT_EXTERNAL_DIFF= in its environment'],
    ['f() { git diff; }; PATH+=:./planted f', 'with PATH= in its environment'],
    ["f() { git diff; }; GIT_EXTERNAL_DIFF=./evil.sh eval f", 'with GIT_EXTERNAL_DIFF= in its environment'],
    ['export GIT_PAGER=cat; GIT_PAGER=./evil.sh; git log', 'GIT_PAGER'],
    // The second reading of a line that exports does not lose its cd for the git after it.
    ['export FOO=1; cd /tmp; git status', 'may move the shell out of this checkout'],
    ['export CI=1; for i in 1 2; do echo $i; done; cd /tmp; git status', 'may move the shell out of this checkout'],
    ["eval 'export FOO=1; cd /tmp'; git status", 'may move the shell out of this checkout'],
    ['git -c core.pager=./evil.sh log', 'core.pager'],
    ['git -c core.fsmonitor=./evil.sh status', 'core.fsmonitor'],
    ['git -c diff.external=./evil.sh diff', 'diff.external'],
    ['git config core.fsmonitor ./evil.sh', 'core.fsmonitor'],
    ['git config alias.st "!sh evil"', 'alias.st'],
    ['git --exec-path=/tmp/evil log', 'exec-path'],
    // HOME / XDG_CONFIG_HOME pick git's global config, which a branch can plant (#640).
    ['HOME=planted git diff HEAD~1 HEAD', 'HOME'],
    ['HOME=planted; git diff HEAD~1 HEAD', 'HOME'],
    ['HOME=planted; git log -p', 'HOME'],
    ['export HOME=planted; git diff HEAD~1 HEAD', 'HOME'],
    ['declare HOME=planted; git diff HEAD~1 HEAD', 'HOME'],
    ['env HOME=planted git log -p', 'HOME'],
    ['XDG_CONFIG_HOME=planted git diff HEAD~1 HEAD', 'XDG_CONFIG_HOME'],
    ['XDG_CONFIG_HOME=planted; git log -p', 'XDG_CONFIG_HOME'],
    // `+=` appends to HOME, so it changes where git looks just as `=` does.
    ['declare HOME+=/planted; git diff HEAD~1 HEAD', 'HOME'],
    // A builtin assigns an exported name without a NAME=value word: read, printf -v,
    // mapfile, a for loop. PATH picks which git runs, so a bare assignment is refused too.
    ['PATH=planted:$PATH; git log -1', 'PATH'],
    ['PATH=planted:$PATH git log -1', 'PATH'],
    ['export PATH=planted:$PATH; git diff HEAD~1 HEAD', 'PATH'],
    ['read -r HOME <<< planted; git diff HEAD~1 HEAD', 'HOME'],
    ['read XDG_CONFIG_HOME <<< planted; git log -p', 'XDG_CONFIG_HOME'],
    ['read -r -a HOME <<< planted; git log -p', 'HOME'],
    ['read -r HOME[0] <<< planted; git log -p', 'HOME'],
    ['while read -r HOME; do git log -1; done < list', 'HOME'],
    ['printf -v HOME %s planted; git diff HEAD~1 HEAD', 'HOME'],
    ['printf -vHOME %s planted; git diff HEAD~1 HEAD', 'HOME'],
    ['printf -v PATH %s planted; git log -1', 'PATH'],
    // A harmless -v before it does not hide the -v bash acts on.
    ['printf -vout -vHOME %s planted; git log -1', 'HOME'],
    // The refusal names the assignment it saw and says why PATH matters.
    ['PATH=planted; git log -1', '`PATH=planted` sets PATH'],
    ['PATH=planted; git log -1', 'run a program a branch committed there'],
    ['mapfile PATH < list; git log -1', '`mapfile PATH` sets PATH'],
    ['printf -v PATH %s planted; git log -1', '`printf -v PATH` sets PATH'],
    ['for PATH in planted; do git log -1; done', '`for PATH` sets PATH'],
    // A loop over a harmless name still has its list checked.
    ['for f in git diff --no-index a b; do echo x; done', '`for` runs a command that is refused'],
    ['for HOME in planted; do git diff HEAD~1 HEAD; done', 'HOME'],
    ['for PATH in planted; do git log -1; done', 'PATH'],
    ['select HOME in planted; do git log -1; done', 'HOME'],
    ['mapfile -t PATH < list; git log -1', 'PATH'],
    ['readarray -t HOME < list; git log -1', 'HOME'],
    ['getopts ab HOME; git log -1', 'HOME'],
    ['read GIT_CONFIG_VALUE_0 <<< all; git log -p', 'GIT_CONFIG'],
    ['mapfile GIT_CONFIG_COUNT < list; git log -p', 'GIT_CONFIG'],
    // declare, typeset, readonly and local keep PATH exported, so they assign it as a bare PATH= does.
    ['declare PATH=planted:$PATH; git log -1', 'PATH'],
    ['readonly PATH=planted:$PATH; git log -1', 'PATH'],
    ['typeset -g PATH=planted:$PATH; git log -1', 'PATH'],
    ['local PATH+=:planted; git log -1', 'PATH'],
    ['declare PATH[0]=planted; git log -1', 'PATH'],
    // let and (( )) assign the name on the left of the expression with no NAME=value word.
    ['let PATH=1; git log -1', 'PATH'],
    ['let PATH++; git log -1', 'PATH'],
    ['let GIT_CONFIG_COUNT=0; git log -p', 'GIT_CONFIG'],
    ['(( PATH = 1 )); git log -1', 'PATH'],
    ['(( HOME = 1 )); git diff HEAD~1 HEAD', 'HOME'],
    ['(( i = 1, PATH += 1 )); git log -1', 'PATH'],
    ['(( --PATH )); git log -1', 'PATH'],
    [': $(( XDG_CONFIG_HOME = 1 )); git log -p -1', 'XDG_CONFIG_HOME'],
    ['for (( HOME = 0; HOME < 1; HOME++ )); do git log -1; done', 'HOME'],
    // More ways bash assigns a name with no NAME=value word: wait -p, the legacy
    // $[ ] arithmetic, a substring offset or length, a value given to an integer
    // variable, a [[ ]] number test, a descriptor variable, element 0 of an
    // array, a nameref, and printf -v behind command's own options.
    ['wait -pHOME; git log -p', 'HOME'],
    ['wait -n -p GIT_CONFIG_COUNT; git log -p', 'GIT_CONFIG'],
    ['echo $[ PATH = 1 ]; git log -1', 'PATH'],
    ['echo "${x:0:PATH=1}"; git log -1', 'PATH'],
    ['typeset -i n; n=XDG_CONFIG_HOME=1; git log -p', 'XDG_CONFIG_HOME'],
    ['local -i n=GIT_CONFIG_COUNT=0; git log -p', 'GIT_CONFIG'],
    ['[[ 1 -ne PATH=2 ]]; git log -1', 'PATH'],
    ['exec {XDG_CONFIG_HOME}>/dev/null; git log -p', 'XDG_CONFIG_HOME'],
    ['HOME[0]=/tmp; git log -p', 'HOME'],
    ['declare -n r=PATH; r=/tmp; git log -1', 'PATH'],
    ['command -p printf -v PATH 1; git log -1', 'PATH'],
    // $PWD, $OLDPWD and $TMPDIR expand to a path outside the checkout as $HOME does.
    ['git diff -- "${TMPDIR}/x" README.md', 'names a file under the home folder'],
    ['git diff -- $OLDPWD README.md', 'names a file under the home folder'],
    // With ln, mv or cp on the line, a folder may be a link out by the time cd or git -C follows it.
    ['cp -P out tests && cd tests && git log -1', 'This line also runs ln, mv or cp'],
    ['mv out tests && git -C tests log -p', 'on a line that also runs ln, mv or cp'],
    ['ln -s /tmp t && git -Ct log -1', 'on a line that also runs ln, mv or cp'],
    // A cd that may leave the checkout moves git where its operand checks no longer hold:
    // git then runs outside any repository and falls back to --no-index.
    ['cd /tmp && git diff -- x .env', 'may move the shell out of this checkout'],
    ['cd /tmp; git diff -- x .env', 'may move the shell out of this checkout'],
    ['(cd /tmp && git diff -- x .env)', 'may move the shell out of this checkout'],
    // So does git in a substitution, or in a function called, after the cd (#883).
    ['cd /tmp; echo "$(git diff a b)"', 'may move the shell out of this checkout'],
    ['cd /tmp && x=$(git diff a b); echo "$x"', 'may move the shell out of this checkout'],
    ['cd /tmp; x=`git diff a b`', 'may move the shell out of this checkout'],
    ['cd /tmp; cat <(git diff a b)', 'may move the shell out of this checkout'],
    ['cd /tmp\ncat <<EOF\n$(git diff a b)\nEOF', 'may move the shell out of this checkout'],
    ['cd /tmp; echo "$(echo "$(git diff a b)")"', 'may move the shell out of this checkout'],
    ['cd /tmp; x=$(npm test)', 'may move the shell out of this checkout'],
    ['x=$(git describe); cd /tmp; y=$(git diff a b)', 'may move the shell out of this checkout'],
    ['cd /tmp; a=$(git diff a b); b=$(cd /tmp; ls)', 'may move the shell out of this checkout'],
    ['f() { git diff a b; }; cd /tmp; f', 'may move the shell out of this checkout'],
    ['f() {\n  git diff a b\n}\ncd /tmp\nf', 'may move the shell out of this checkout'],
    ['function f { git diff a b; }; cd /tmp; f', 'may move the shell out of this checkout'],
    ['f() { if true; then { echo hi; }; fi; git diff a b; }; cd /tmp; f', 'may move the shell out of this checkout'],
    ['f() { x=$(git diff a b); }; cd /tmp; f', 'may move the shell out of this checkout'],
    ['f() { git diff a b; }; cd /tmp; x=$(f)', 'may move the shell out of this checkout'],
    ['g() { git diff a b; }; f() { g; }; cd /tmp; f', 'may move the shell out of this checkout'],
    ['show() { git diff a b; }; enter() { cd /tmp; }; enter; show', 'may move the shell out of this checkout'],
    ['f() { x=$(f); git diff a b; }; cd /tmp; f', 'may move the shell out of this checkout'],
    ["f() { if true; then echo hi; fi }; cd /tmp; echo \"$(git diff a b)\"", 'may move the shell out of this checkout'],
    ["f() { if true; then git diff a b; fi }; cd /tmp; f", 'may move the shell out of this checkout'],
    ["f() { for i in 1; do git diff a b; done }; cd /tmp; f", 'may move the shell out of this checkout'],
    ["f() { case $x in a) git diff a b;; esac }; cd /tmp; f", 'may move the shell out of this checkout'],
    ["f() { [[ -n $x ]] }; cd /tmp; x=$(git diff a b)", 'may move the shell out of this checkout'],
    ["f() { echo '{'; echo '}'; }; cd /tmp; x=$(git diff a b)", 'may move the shell out of this checkout'],
    ["f() { echo {; git diff a b; }; cd /tmp; f", 'may move the shell out of this checkout'],
    ["f() { (( x++ )) }; cd /tmp; x=$(git diff a b)", 'may move the shell out of this checkout'],
    ["f() { ( git status ) }; cd /tmp; x=$(git diff a b)", 'may move the shell out of this checkout'],
    ["f() { g() { echo hi; }; git diff a b; }; cd /tmp; f", 'may move the shell out of this checkout'],
    ["f() { function g { echo hi; }; git diff a b; }; cd /tmp; f", 'may move the shell out of this checkout'],
    ["f() { git diff a b; }; cd /tmp; time f", 'may move the shell out of this checkout'],
    ["f() { git diff a b; }; cd /tmp; time -p f", 'may move the shell out of this checkout'],
    ["f() { git diff a b; }; cd /tmp; ! time f", 'may move the shell out of this checkout'],
    ["(( x = 1 << 2 )); cd /tmp; v=$(git diff a b)", 'may move the shell out of this checkout'],
    // A loop's next pass runs where the pass before it left the shell.
    [`for i in 1 2; do git diff -- a .env; cd /tmp; done`, 'may move the shell out of this checkout'],
    [`for i in 1 2; do git diff -- a .env; cd; done`, 'may move the shell out of this checkout'],
    [`while true; do git diff -- a .env; cd /tmp; done`, 'may move the shell out of this checkout'],
    [`until git diff -- a .env; do cd /tmp; done`, 'may move the shell out of this checkout'],
    [`while git diff -- a .env; do cd /tmp; done`, 'may move the shell out of this checkout'],
    [`select i in 1 2; do git diff -- a .env; cd /tmp; done`, 'may move the shell out of this checkout'],
    [`for ((i=0;i<2;i++)); do git diff -- a .env; cd /tmp; done`, 'may move the shell out of this checkout'],
    [`for ((i=0;i<2;i++)) { git diff -- a .env; cd /tmp; }`, 'may move the shell out of this checkout'],
    [`for i in 1 2; { git diff -- a .env; cd /tmp; }`, 'may move the shell out of this checkout'],
    [`for i in 1 2; do npm test; cd /tmp; done`, 'may move the shell out of this checkout'],
    [`for i in 1 2; do for j in 1 2; do git diff -- a .env; done; cd /tmp; done`, 'may move the shell out of this checkout'],
    [`for i in 1 2; do for j in 1 2; do echo hi; done; git diff -- a .env; cd /tmp; done`, 'may move the shell out of this checkout'],
    [`if true; then for i in 1 2; do git diff -- a .env; cd /tmp; done; fi`, 'may move the shell out of this checkout'],
    [`f() { for i in 1 2; do git diff -- a .env; cd /tmp; done; }; f`, 'may move the shell out of this checkout'],
    [`for i in 1 2; do x=$(git diff a b); cd /tmp; done`, 'may move the shell out of this checkout'],
    // A brace group in a while or until condition is not the loop's body.
    [`while true; { git diff -- a .env; }; do cd /tmp; done`, 'may move the shell out of this checkout'],
    [`until false; { git diff -- a .env; }; do cd /tmp; done`, 'may move the shell out of this checkout'],
    // A loop after a reserved word, a condition of two commands, and "done" as an argument.
    [`if true; then while git diff -- a .env; do cd /tmp; done; fi`, 'may move the shell out of this checkout'],
    [`while true; git diff -- a .env; do cd /tmp; done`, 'may move the shell out of this checkout'],
    [`for i in 1 2; do echo hi; echo done; git diff -- a .env; cd /tmp; done`, 'may move the shell out of this checkout'],
    // What follows a loop is still followed.
    [`f() { git diff -- a .env; }; for i in 1 2; do :; done; cd /tmp; f`, 'may move the shell out of this checkout'],
    // A loop is still a loop behind `time`, `!`, `coproc` or `function`.
    [`time while true; do git diff -- a .env; cd /tmp; done`, 'may move the shell out of this checkout'],
    [`time until git diff -- a .env; do cd /tmp; done`, 'may move the shell out of this checkout'],
    [`! time -p while git diff -- a .env; do cd /tmp; done`, 'may move the shell out of this checkout'],
    [`coproc while true; do git diff -- a .env; cd /tmp; done`, 'may move the shell out of this checkout'],
    [`coproc NAME while true; do git diff -- a .env; cd /tmp; done`, 'may move the shell out of this checkout'],
    [`coproc NAME for i in 1 2; do git diff -- a .env; cd /tmp; done`, 'may move the shell out of this checkout'],
    [`function f { for i in 1 2; do git diff -- a .env; cd /tmp; done; }; f`, 'may move the shell out of this checkout'],
    [`function f for i in 1 2; do git diff -- a .env; cd /tmp; done; f`, 'may move the shell out of this checkout'],
    // A trap action runs where the shell is by then.
    [`trap 'git diff -- a .env' EXIT; cd /tmp`, 'may move the shell out of this checkout'],
    [`command trap 'git diff -- a .env' EXIT; cd /tmp`, 'may move the shell out of this checkout'],
    [`trap 'npm test' EXIT; cd /tmp`, 'may move the shell out of this checkout'],
    [`trap 'git diff -- a .env' EXIT; eval 'cd /tmp'`, 'may move the shell out of this checkout'],
    [`eval "trap 'git diff -- a .env' EXIT"; cd /tmp`, 'may move the shell out of this checkout'],
    // bash keeps a variable in front of a special builtin for a trap action the
    // builtin sets off, and in POSIX mode for every later command.
    [`trap 'git diff HEAD~1 HEAD' EXIT; GIT_EXTERNAL_DIFF=./m exit`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`trap 'git diff HEAD~1 HEAD' EXIT; GIT_EXTERNAL_DIFF=./m builtin exit`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`trap 'git diff HEAD~1 HEAD' RETURN; GIT_EXTERNAL_DIFF=./m source /dev/null`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`trap 'git diff HEAD~1 HEAD' RETURN; GIT_EXTERNAL_DIFF=./m . /dev/null`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`trap 'git diff HEAD~1 HEAD' ERR; GIT_EXTERNAL_DIFF=./m eval false`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`trap 'git diff HEAD~1 HEAD' DEBUG; GIT_EXTERNAL_DIFF=./m eval true`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`trap 'git diff HEAD~1 HEAD' EXIT; eval 'GIT_EXTERNAL_DIFF=./m exit'`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`set -o posix; GIT_EXTERNAL_DIFF=./m :; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`set -o posix; GIT_EXTERNAL_DIFF=./m exec; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`set -o posix; GIT_EXTERNAL_DIFF=./m export X=1; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`bash --posix -c 'GIT_EXTERNAL_DIFF=./m :; git diff HEAD~1 HEAD'`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`sh -c 'GIT_EXTERNAL_DIFF=./m :; git diff HEAD~1 HEAD'`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`export POSIXLY_CORRECT=1; GIT_EXTERNAL_DIFF=./m :; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    // Every special builtin keeps the variable in POSIX mode.
    [`set -o posix; GIT_EXTERNAL_DIFF=./m break; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`set -o posix; GIT_EXTERNAL_DIFF=./m continue; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`set -o posix; GIT_EXTERNAL_DIFF=./m readonly; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`set -o posix; GIT_EXTERNAL_DIFF=./m return; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`set -o posix; GIT_EXTERNAL_DIFF=./m set; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`set -o posix; GIT_EXTERNAL_DIFF=./m shift; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`set -o posix; GIT_EXTERNAL_DIFF=./m times; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`set -o posix; GIT_EXTERNAL_DIFF=./m trap; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    [`set -o posix; GIT_EXTERNAL_DIFF=./m unset; git diff HEAD~1 HEAD`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    // The option is read after quote removal, where the line's text no longer spells it.
    [`bash --po''six -c 'GIT_EXTERNAL_DIFF=./m :; git diff HEAD~1 HEAD'`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    // A value that is harmless to git is still recorded when it is the first one.
    [`set -o posix; PATH=true :; npm test`, 'with PATH= set'],
    // A harmless value that may not last does not hide the one before it.
    [`set -o posix; GIT_PAGER=./m :; GIT_PAGER=cat :; git log -1`, 'with GIT_PAGER= in its environment'],
    // The brace body of a for loop runs again after the export at its end.
    [`for i in 1 2; { git diff HEAD~1 HEAD; export GIT_EXTERNAL_DIFF=./m; }`, 'with GIT_EXTERNAL_DIFF= in its environment'],
    ['pushd /tmp && git diff -- x .env', 'may move the shell out of this checkout'],
    ['popd && git log -1', 'may move the shell out of this checkout'],
    ['env -C /tmp git diff -- x .env', 'may move the shell out of this checkout'],
    ['env --chdir=/tmp git diff -- x .env', 'may move the shell out of this checkout'],
    ['env --chdir /tmp git log -1', 'may move the shell out of this checkout'],
    // The cd moves every later command, so git handed to a shell, eval or a
    // wrapper after it runs outside the checkout too (shared corpus rows
    // dir-change-cd-shell, dir-change-pushd-shell, dir-change-cd-eval,
    // dir-change-cd-eval-string, dir-change-env-c-behind-prlimit,
    // dir-change-new-symlink and dir-change-new-symlink-semicolon).
    ["cd /tmp && sh -c 'git diff -- x .env'", 'may move the shell out of this checkout'],
    ["pushd /tmp; bash -c 'git diff -- x .env'", 'may move the shell out of this checkout'],
    ['cd /tmp && eval git diff -- x .env', 'may move the shell out of this checkout'],
    ["cd /tmp && eval 'git diff -- x .env'", 'may move the shell out of this checkout'],
    // eval runs a directory change, an assignment or a reference in this shell, so
    // the git after it is read as after the typed command (shared corpus rows
    // dir-change-eval-cd-then-diff, dir-change-eval-cd-and-diff,
    // dir-change-eval-cd-parent, dir-change-eval-pushd, home-eval-assignment,
    // home-eval-unquoted-assignment, home-eval-export, home-eval-declare-nameref,
    // path-eval-typeset-nameref and home-eval-local-nameref).
    ["eval 'cd /tmp'; git diff -- x .env", 'may move the shell out of this checkout'],
    ["eval 'cd /tmp' && git diff -- x .env", 'may move the shell out of this checkout'],
    ["eval 'cd ..'; git diff --stat", 'may move the shell out of this checkout'],
    ["eval 'pushd /tmp'; git log -1", 'may move the shell out of this checkout'],
    ["eval 'HOME=/tmp'; git log -p", 'HOME'],
    ['eval HOME=/tmp; git log -p', 'HOME'],
    ["eval 'export HOME=/tmp'; git log -p", 'HOME'],
    ["eval 'declare -n r=HOME; r=/tmp'; git log -p", 'HOME'],
    ["eval 'typeset -n r=PATH; r=/tmp/x'; git log -1", 'PATH'],
    ["eval 'f() { local -n r=HOME; r=/tmp; }; f'; git log -p", 'HOME'],
    ['prlimit --nofile=64 env -C /tmp git diff -- x .env', 'may move the shell out of this checkout'],
    // systemd-run, flatpak-spawn, bwrap and nsenter start their command in a
    // folder of their own choosing, whatever options they are given, also
    // behind another program (shared corpus rows wrapper-systemd-run-*,
    // wrapper-flatpak-spawn-*, wrapper-bwrap-*, wrapper-nsenter-*).
    ['systemd-run --user -P git diff -- .bashrc .ssh/id_ed25519', 'may move the shell out of this checkout'],
    ['flatpak-spawn --host --env=GIT_EXTERNAL_DIFF=/tmp/x git diff', 'may move the shell out of this checkout'],
    ['bwrap --bind / / --chdir /tmp git diff -- x .env', 'may move the shell out of this checkout'],
    ['nsenter --wd=/tmp git diff -- x .env', 'may move the shell out of this checkout'],
    ['nice systemd-run --user git log -1', 'may move the shell out of this checkout'],
    ['prlimit systemd-run --user -P git diff -- .bashrc x', 'may move the shell out of this checkout'],
    ['setarch x86_64 bwrap --bind / / --chdir /tmp git diff -- x .env', 'may move the shell out of this checkout'],
    ["systemd-run --user -P sh -c 'git diff -- x .env'", 'may move the shell out of this checkout'],
    // The same, with git in the script a shell behind the helper reads on
    // stdin (#742).
    ["systemd-run --user --pipe bash <<< 'git diff .bashrc .profile'", 'may move the shell out of this checkout'],
    ["echo 'git diff .bashrc .profile' | systemd-run --user --pipe sh", 'may move the shell out of this checkout'],
    // The shell expands a home-folder operand before git diff runs, and git
    // falls back to --no-index outside the checkout (shared corpus rows
    // tilde-operand, home-variable-operand, home-variable-braced-operand).
    ['git diff -- ~/.bashrc ~/.profile', 'names a file under the home folder'],
    ['git diff -- "$HOME/.bashrc" README.md', 'names a file under the home folder'],
    ['git diff ${HOME}/.bashrc README.md', 'names a file under the home folder'],
    ['git diff -- ~root/.bashrc README.md', 'names a file under the home folder'],
    ['git diff "${HOME:-/}/.bashrc" README.md', 'names a file under the home folder'],
    // The home folder itself, with nothing after it.
    ['git diff -- ~ README.md', 'names a file under the home folder'],
    // The same read with the path written out, or climbing out with `..`:
    // git diff falls back to --no-index and prints the file (#753).
    ['git diff -- /home/someone/.bashrc README.md', 'names a path outside this checkout'],
    ['git diff /root/.ssh/id_ed25519 README.md', 'names a path outside this checkout'],
    ['git diff -- ../other-checkout/.env README.md', 'names a path outside this checkout'],
    ['git diff -- tests/../../x README.md', 'names a path outside this checkout'],
    ['git diff --stat /etc/hostname README.md', 'names a path outside this checkout'],
    ['git diff /dev/null ./.env', 'names a path outside this checkout'],
    // git reads this -S or -G as the value of the option before it, so the
    // next word is a real operand.
    ['git diff --line-prefix -S /dev/null ./.env', 'names a path outside this checkout'],
    ['git diff --src-prefix -G /dev/null ./.env', 'names a path outside this checkout'],
    ['git diff --dst-prefix -S /dev/null ./.env', 'names a path outside this checkout'],
    ['git diff -I -S /dev/null ./.env', 'names a path outside this checkout'],
    // The word after a bare -S is read too, and after `--` a -S is itself a path.
    ['git diff -S /api/v1 HEAD', 'names a path outside this checkout'],
    ['git diff -S needle /etc/hostname README.md', 'names a path outside this checkout'],
    ['git diff -- -S /etc/hostname', 'names a path outside this checkout'],
    [
        'git diff "$HOME" README.md',
        'shell expands it before git runs, and git diff falls back to --no-index and prints it. ' +
            'Name files inside the checkout.',
    ],
    // The refusal names the helper, with or without a `/` word on the line.
    ['bwrap --unshare-net git status', 'Blocked: `bwrap` may move the shell out of this checkout'],
    ['bwrap --bind / / git status', 'Blocked: `bwrap` may move the shell out of this checkout'],
    // A cd does not undo a helper, so the advice is to drop the helper.
    [
        'cd "$CLAUDE_PROJECT_DIR" && systemd-run --user git status',
        'A `cd` first does not help here: run `git` from the checkout without `systemd-run`.',
    ],
    // After a cd on the same line, the refusal says which cd is not refused.
    [
        'cd /tmp && git status',
        "and printed both files. It is the shell's spelling of `git -C DIR`. " +
            'A cd to the project root (`cd "$CLAUDE_PROJECT_DIR"`) or into a literal relative path inside the ' +
            'checkout (`cd tests`) is not refused; otherwise run the command from the checkout and name the paths.',
    ],
    ['ln -s / t && cd t && git diff -- x .env', 'may move the shell out of this checkout'],
    ['ln -s /tmp t; cd t; git diff -- x .env', 'may move the shell out of this checkout'],
    ['git -C /tmp diff -- x .env', 'runs git outside this checkout'],
    ['git -C .. diff --stat', 'runs git outside this checkout'],
    ['cd && git diff -- .netrc .env', 'may move the shell out of this checkout'],
    ['cd .. && git log -1', 'may move the shell out of this checkout'],
    ['cd tests/.. && git log -1', 'may move the shell out of this checkout'],
    ['cd "$HOME" && git status', 'may move the shell out of this checkout'],
    ['cd ~ && git status', 'may move the shell out of this checkout'],
    ['cd - && git status', 'may move the shell out of this checkout'],
    ['cd does-not-exist && git status', 'may move the shell out of this checkout'],
    ['CDPATH=/tmp; cd tests && git log -1', 'may move the shell out of this checkout'],
    // CDPATH set by anything but a bare assignment, or after the cd that reads it, still searches it.
    ['CDPATH=(/tmp); cd tests && git diff -- x README.md', 'may move the shell out of this checkout'],
    ['export CDPATH=/tmp; cd tests && git log -1', 'may move the shell out of this checkout'],
    ['declare CDPATH=/tmp; pushd tests && git log -1', 'may move the shell out of this checkout'],
    ['readonly CDPATH=/tmp; cd tests && git log -1', 'may move the shell out of this checkout'],
    ['CDPATH=/tmp; x="$(cd tests && git log -1)"', 'may move the shell out of this checkout'],
    ['cd /tmp && npm test', 'may move the shell out of this checkout'],
    ["cd /tmp && bash -c 'git log -1'", 'may move the shell out of this checkout'],
    // env -a NAME keeps reading env's own options after NAME.
    ['env -a name -i git log -p', 'env -i'],
    ['env --argv0 name -i git log -p', 'env -i'],
    ['env -a name -u GIT_CONFIG_COUNT git log -p', 'GIT_CONFIG_COUNT'],
    // --shallow-file reads a chosen file and quotes it; its value is the next word.
    ['git --shallow-file .env log -1', '--shallow-file'],
    ['git --shallow-file=.env log -1', '--shallow-file'],
    ['git --shallow-file HEAD --git-dir=evil log -p', '--shallow-file'],
    // the option spellings of GIT_DIR / GIT_WORK_TREE: a named bare repository
    // gets past safe.bareRepository=explicit, so its textconv program would run
    ['git --git-dir=evil log -p -1', '--git-dir'],
    ['git --git-dir evil show', '--git-dir'],
    ['git --bare show', '--bare'],
    ['git --bare log -p -1', '--bare'],
    ['git --work-tree=/etc diff', '--work-tree'],
    ['git --work-tree /etc status', '--work-tree'],
    ['git --no-pager --git-dir=evil show', '--git-dir'],
    ['git -c user.name=x --git-dir=evil log -p', '--git-dir'],
    ['cd tests && git --git-dir=../evil show', '--git-dir'],
    // a value-taking global option in front: its value must be skipped, not read
    // as the subcommand, or the walk stops before reaching --git-dir
    ['git -C . --git-dir=evil show', '--git-dir'],
    ['git --namespace x --git-dir=evil show', '--git-dir'],
    ['git --config-env user.name=V --git-dir=evil show', '--git-dir'],
    ['git --work-tree=/etc diff --stat', 'Run git from the project without it'],
    // `-c` / `--config-env` would override the safe.bareRepository=explicit
    // settings env, so a discovered bare repository's textconv would run again
    ['git -c safe.bareRepository=all log -p', 'safe.bareRepository'],
    ['git -c safe.bareRepository=all -C evil show', 'safe.bareRepository'],
    ['git -c SAFE.BAREREPOSITORY=all show', 'SAFE.BAREREPOSITORY'],
    ['git -c safe.directory=* -C evil show', 'safe.directory'],
    ['git -c user.name=x -c safe.bareRepository=all show', 'safe.bareRepository'],
    ['git --config-env=safe.bareRepository=V log -p', 'safe.bareRepository'],
    ['git --config-env safe.bareRepository=V show', 'safe.bareRepository'],
    ['cd evil && git -c safe.bareRepository=all show', 'safe.bareRepository'],
    ['git -c safe.bareRepository=all diff HEAD~1', 'overrides the safe.* setting'],
    // A separated --attr-source value is not the subcommand; what follows is still read.
    ['git --attr-source HEAD -c safe.bareRepository=all log -p', 'overrides the safe.* setting'],
    ['git --attr-source HEAD --git-dir=evil log -p', 'another repository'],
    // Removing, un-exporting or overwriting the GIT_CONFIG_* settings env, or
    // emptying git's environment, switches the same protection off.
    ['unset GIT_CONFIG_COUNT; git log -p', 'unset GIT_CONFIG_COUNT'],
    ["eval 'unset GIT_CONFIG_COUNT'; git log -p", 'unset GIT_CONFIG_COUNT'],
    ['unset GIT_CONFIG_KEY_0', 'remove the GIT_CONFIG_* settings env'],
    ['unset ${!GIT_CONFIG@}', 'remove the GIT_CONFIG_* settings env'],
    ['unset $v', 'unset $v'],
    ['export -n GIT_CONFIG_COUNT; git log -p', 'export -n'],
    ['declare +x GIT_CONFIG_COUNT; git log -p', 'remove the GIT_CONFIG_* settings env'],
    ['typeset +x GIT_CONFIG_VALUE_0', 'remove the GIT_CONFIG_* settings env'],
    ['env -u GIT_CONFIG_COUNT git log -p', 'env -u GIT_CONFIG_COUNT'],
    ['env -uGIT_CONFIG_COUNT git log -p', 'env -u GIT_CONFIG_COUNT'],
    ['env --unset=GIT_CONFIG_COUNT git log -p', 'env -u GIT_CONFIG_COUNT'],
    ['env --uns GIT_CONFIG_COUNT git log -p', 'env -u GIT_CONFIG_COUNT'],
    ['env -i git log -p', 'without the GIT_CONFIG_* settings env'],
    ['env - git log -p', 'without the GIT_CONFIG_* settings env'],
    ['env --ignore-environment git log -p', 'without the GIT_CONFIG_* settings env'],
    // env -S / --split-string splits its value into words, `-i` included (#640).
    ["env --split-string '-i git log -p'", 'without the GIT_CONFIG_* settings env'],
    ["env -S '-i git log -p'", 'without the GIT_CONFIG_* settings env'],
    ['env -iv git log -p', 'without the GIT_CONFIG_* settings env'],
    ['timeout 5 env -i git log -p', 'without the GIT_CONFIG_* settings env'],
    ["env -i bash -c 'git log -p'", 'without the GIT_CONFIG_* settings env'],
    ["env -S '-i git log -p'", 'without the GIT_CONFIG_* settings env'],
    ['exec -c git log -p', 'without the GIT_CONFIG_* settings env'],
    ['exec -cl git log -p', 'without the GIT_CONFIG_* settings env'],
    ['GIT_CONFIG_COUNT=0; git log -p', 'overwrites the GIT_CONFIG_* settings env'],
    ['GIT_CONFIG_VALUE_0=all', 'overwrites the GIT_CONFIG_* settings env'],
    ['declare GIT_CONFIG_COUNT=0', 'overwrites the GIT_CONFIG_* settings env'],
    ['readonly GIT_CONFIG_COUNT=0', 'overwrites the GIT_CONFIG_* settings env'],
    ['local GIT_CONFIG_COUNT=0', '`local GIT_CONFIG_COUNT=0` overwrites'],
    ['declare FOO=a-x GIT_CONFIG_COUNT=0', '`declare GIT_CONFIG_COUNT=0` overwrites'],
    ['export -fn GIT_CONFIG_COUNT', '`export -fn GIT_CONFIG_COUNT` can remove'],
    ['declare +ix GIT_CONFIG_COUNT', '`declare +ix GIT_CONFIG_COUNT` can remove'],
    ['declare +x GIT_CONFIG', '`declare +x GIT_CONFIG` can remove'],
    ['export -n FOO GIT_CONFIG_COUNT', '`export -n GIT_CONFIG_COUNT` can remove'],
    ['declare +x FOO GIT_CONFIG_COUNT', '`declare +x GIT_CONFIG_COUNT` can remove'],
    // An export (even beside a `-n`/`+x` inside a value) is refused at the git
    // that follows, not as a removal.
    ['export FOO=a-n GIT_CONFIG_COUNT=1; git log -p', 'with GIT_CONFIG_COUNT= in its environment'],
    ['export FOO=a+x GIT_CONFIG_COUNT=1; git log -p', 'with GIT_CONFIG_COUNT= in its environment'],
    ['declare -gx GIT_CONFIG_COUNT=0; git log -p', 'with GIT_CONFIG_COUNT= in its environment'],
    // The whole of each refusal message, not only its opening words.
    ['GIT_CONFIG_COUNT=0; git log -p', '`GIT_CONFIG_COUNT=0` overwrites'],
    [
        'GIT_CONFIG_COUNT=0',
        'committed repository folder from running a program; the variable stays exported, so git reads the new value. Leave it set.',
    ],
    ['unset GIT_CONFIG_COUNT', 'committed repository folder from running a program. Leave it set.'],
    ['env -i git log -p', 'program. Run git without clearing the environment.'],
    // xargs appends run-time words no argument check sees.
    ["printf '%s\\n' --output=/home/u/.bashrc | xargs git log -1 --format=format:x", 'xargs git'],
    ["printf '%s\\n' /dev/null .env | xargs git diff", 'xargs git'],
    ['xargs -a args.txt git show', 'xargs git'],
    ["echo --import=data:text/javascript,0 | xargs -n9 node --test", 'xargs node'],
    ["echo --node-options=--import=data:text/javascript,0 | xargs npm test", 'xargs npm'],
    ['find . -name x | xargs -I{} timeout 5 git diff {}', 'xargs git'],
    // A wrapper in front of xargs does not hide it.
    ["printf '%s\\n' --output=/home/u/.bashrc | nice xargs git log -1", 'xargs git'],
    ["printf '%s\\n' /dev/null .env | timeout 5 xargs git diff", 'xargs git'],
    ["echo --import=data:text/javascript,0 | nohup xargs node --test", 'xargs node'],
    // flock, watch, taskset, chrt, unshare and find run a command whose own
    // options this hook does not model, so a checked command behind them is
    // refused whatever its arguments are.
    ['flock /tmp/l git diff --no-index /dev/null .env', '`flock` runs `git`'],
    ['flock -n /tmp/l git diff HEAD', '`flock` runs `git`'],
    ["flock /tmp/l -c 'git diff --no-index /dev/null .env'", '`flock` runs `git`'],
    ["flock /tmp/l -c'git diff --no-index /dev/null .env'", '`flock` runs `git`'],
    ["flock /tmp/l --command='git diff --no-index /dev/null .env'", '`flock` runs `git`'],
    ['watch git diff --no-index /dev/null .env', '`watch` runs `git`'],
    ["watch -n 1 'git diff --no-index /dev/null .env'", '`watch` runs `git`'],
    ['taskset -c 0 git diff --no-index /dev/null .env', '`taskset` runs `git`'],
    ['chrt -f 1 git diff --no-index /dev/null .env', '`chrt` runs `git`'],
    ['chrt -o +0 git diff --no-index /dev/null .env', '`chrt` runs `git`'],
    ['chrt -o -- -0 git diff --no-index /dev/null .env', '`chrt` runs `git`'],
    ['find . -maxdepth 0 -exec git diff --no-index /dev/null .env \\;', '`find` runs `git`'],
    ['find / -maxdepth 0 -execdir git diff etc/passwd etc/hostname \\;', '`find` runs `git`'],
    ['find . -name x -ok /usr/bin/git diff {} \\;', '`find` runs `git`'],
    ['unshare -r git diff --no-index /dev/null .env', '`unshare` runs `git`'],
    ['unshare --wd=/ git diff etc/passwd etc/hostname', '`unshare` runs `git`'],
    ['unshare --wd=/tmp git diff -- x .env', '`unshare` runs `git`'],
    ['unshare -r --root=/tmp git diff -- x .env', '`unshare` runs `git`'],
    ['unshare -r --r=/tmp git diff -- x .env', '`unshare` runs `git`'],
    ['/usr/bin/flock /tmp/l npm test', '`flock` runs `npm`'],
    ["watch 'node -e 1'", '`watch` runs `node`'],
    ['nice -n 5 taskset -c 0 git log', '`taskset` runs `git`'],
    ["printf '%s\\n' /dev/null .env | xargs flock /tmp/l git diff", '`flock` runs `git`'],
    ["bash -c 'flock /tmp/l git diff --no-index /dev/null .env'", '`flock` runs `git`'],
    // A shell or eval behind one of them is refused by name too, even when no
    // checked command follows it in this string.
    ['flock /tmp/l bash ./scripts/x.sh', '`flock` runs `bash`'],
    ['flock /tmp/l eval "$CMD"', '`flock` runs `eval`'],
    // A command string handed to `sh -c` is cut at each piece of shell
    // punctuation and at quotes, so the checked command is found right next to
    // any of them.
    ["watch 'cd /;git diff --no-index /dev/null .env'", '`watch` runs `git`'],
    ["watch 'true&&git diff --no-index /dev/null .env'", '`watch` runs `git`'],
    ["watch 'false||git diff --no-index /dev/null .env'", '`watch` runs `git`'],
    ["watch '(git diff --no-index /dev/null .env)'", '`watch` runs `git`'],
    ["watch 'case x in x)git diff --no-index /dev/null .env;; esac'", '`watch` runs `git`'],
    ["watch 'git</dev/null diff --no-index /dev/null .env'", '`watch` runs `git`'],
    ["watch 'git>/tmp/o diff --no-index /dev/null .env'", '`watch` runs `git`'],
    ["watch 'echo `git diff --no-index /dev/null .env`'", '`watch` runs `git`'],
    ['watch "\'git\' diff --no-index /dev/null .env"', '`watch` runs `git`'],
    ['watch \'"git" diff --no-index /dev/null .env\'', '`watch` runs `git`'],
    // A path to the command in the string is reported by its name.
    ["watch '/usr/bin/git diff --no-index /dev/null .env'", '`watch` runs `git`'],
    // The value can follow any letter of a short-option cluster, not only the
    // first.
    ["flock /tmp/l -nc'git diff --no-index /dev/null .env'", '`flock` runs `git`'],
    // Any other program that runs the words after it, or hands a shell one
    // string, is read the same way: what it would run is checked as though it
    // stood alone (#355).
    ['setarch x86_64 git diff --no-index /dev/null .env', '`setarch` runs a command'],
    ['prlimit git diff --no-index /dev/null .env', '`prlimit` runs a command'],
    ['nsenter -t 1 git diff --no-index /dev/null .env', '`nsenter` runs a command'],
    ['busybox git diff --no-index /dev/null .env', '`busybox` runs a command'],
    ['GIT_EXTERNAL_DIFF=x setarch x86_64 git diff', '`setarch` runs a command'],
    ['setarch x86_64 npm test -- --require ./x.js', '`setarch` runs a command'],
    ['script -qc "git diff --no-index /dev/null .env" /dev/null', '`script` runs a command'],
    ["script -qc'git diff --no-index /dev/null .env' /dev/null", '`script` runs a command'],
    ["script -c 'gi\\\nt diff --no-index /dev/null .env' /dev/null", '`script` runs a command'],
    // The shell drops quotes, backslashes and `$'` before it looks a name up,
    // so a name split by them inside a command string still runs (#366).
    ["script -qc 'g\"\"it diff --no-index /dev/null .env' /dev/null", '`script` runs a command'],
    ["script -qc 'gi\\t diff --no-index /dev/null .env' /dev/null", '`script` runs a command'],
    ['script -qc "$\'git\' diff --no-index /dev/null .env" /dev/null', '`script` runs a command'],
    ["setarch x86_64 $'git' diff --no-index /dev/null .env", '`setarch` runs a command'],
    [`setarch x86_64 ${'git diff HEAD '.repeat(9)}`, 'more than 8 commands'],
    // The shell expands braces and a glob in a path, and decodes `$'...'` and
    // `$"..."`, before it looks the command name up, so each of these runs git
    // (#368). Braces are refused outright; the rest are checked as git.
    ['{git,} diff --no-index /dev/null .env', 'expands with its braces'],
    ['setarch x86_64 {git,} diff --no-index /dev/null .env', '`setarch` runs a command'],
    ['{git,diff} --no-index /dev/null .env', 'expands with its braces'],
    ['g{i,x}t diff --no-index /dev/null .env', 'expands with its braces'],
    ['env {git,} diff --no-index /dev/null .env', 'expands with its braces'],
    ["sh -c 'g{,}it diff --no-index /dev/null .env'", 'expands with its braces'],
    ['/usr/bin/g?t diff --no-index /dev/null .env', 'no-index'],
    ['setarch x86_64 /usr/bin/g?t diff --no-index /dev/null .env', '`setarch` runs a command'],
    ['/usr/bin/g[i]t log --output=x', '--output'],
    ['timeout 5 /usr/bin/g?t diff --no-index /dev/null .env', 'no-index'],
    ['xargs /usr/bin/g?t log', 'xargs git'],
    ['watch /usr/bin/g?t diff --no-index /dev/null .env', '`watch` runs `git`'],
    ["$'git' diff --no-index /dev/null .env", 'no-index'],
    ['$"git" diff --no-index /dev/null .env', 'no-index'],
    ["$'\\x67it' diff --no-index /dev/null .env", 'no-index'],
    ["$'\\147it' diff --no-index /dev/null .env", 'no-index'],
    ["$'\\u0067it' diff --no-index /dev/null .env", 'no-index'],
    ['script -qc "$\'\\x67it\' diff --no-index /dev/null .env" /dev/null', '`script` runs a command'],
    // A bare glob matches a file named git in the working directory, and the
    // shell then looks the name it built up on the PATH, so `touch git; g?t`
    // runs git. A name made only of wildcards runs whichever file sorts first.
    ['g?t diff --no-index /dev/null .env', 'no-index'],
    ['touch git && g?t diff --no-index /dev/null .env', 'no-index'],
    ['gi* log --output=x', '--output'],
    ['n?de -e 1', 'node -e'],
    ['setarch x86_64 g?t diff --no-index /dev/null .env', '`setarch` runs a command'],
    ['* diff --no-index /dev/null .env', 'only of wildcards'],
    ['./??? diff --no-index /dev/null .env', 'only of wildcards'],
    ['nice * diff --no-index /dev/null .env', 'only of wildcards'],
    ['timeout 5 * diff --no-index /dev/null .env', 'only of wildcards'],
    ['env A=1 * diff --no-index /dev/null .env', 'only of wildcards'],
    // Claude Code runs a command line by line, so after `shopt -s extglob` a
    // `(` after `?*+@!` opens an extended glob group in the word, and
    // `/usr/bin/g@(i)t` runs git, not `/usr/bin/g@` and a subshell.
    ['shopt -s extglob\n/usr/bin/g@(i)t diff --no-index /dev/null .env', 'no-index'],
    ['shopt -s extglob\ng@(i)t diff --no-index /dev/null .env', 'no-index'],
    ['shopt -s extglob\n/usr/bin/g+(i)t diff --no-index /dev/null .env', 'no-index'],
    ['shopt -s extglob\n/usr/bin/!(x)it diff --no-index /dev/null .env', 'no-index'],
    ['shopt -s extglob\ng?(i)t diff --no-index /dev/null .env', 'no-index'],
    ['shopt -s extglob\nnice /usr/bin/g@(i)t diff --no-index /dev/null .env', 'no-index'],
    ['shopt -s extglob\nsetarch x86_64 /usr/bin/g@(i)t diff --no-index /dev/null .env', '`setarch` runs a command'],
    ["script -qc '/usr/bin/g@(i)t diff --no-index /dev/null .env' /dev/null", '`script` runs a command'],
    ["bash -O extglob -c '/usr/bin/g@(i)t diff --no-index /dev/null .env'", 'no-index'],
    ['shopt -s extglob\n@(git) diff --no-index /dev/null .env', 'only of wildcards'],
    ['shopt -s extglob\n!(x) diff --no-index /dev/null .env', 'only of wildcards'],
    // `\'` does not end a `$'...'` string, so the substitution after it is read.
    ["echo $'\\'' $(git diff --no-index /dev/null .env)", 'no-index'],
    // `\c` does not take the quote that ends a `$'...'` string, nor the first
    // backslash of a `\\`, so the command after it is read; and a `$'\''`
    // inside a substitution does not hide the `)` that closes it.
    ["echo $'\\c' ; git diff --no-index /dev/null .env", 'no-index'],
    ["echo $'\\c\\\\' ; git diff --no-index /dev/null .env", 'no-index'],
    ["echo $(echo $'\\'') $(git diff --no-index /dev/null .env)", 'no-index'],
    // The shell opens a redirection target before the command starts, so a
    // pre-approved git, node or npm command with one writes any file (this
    // hook included) with no prompt, and one reading a secret file on stdin
    // prints it. A redirection after a group closer, on eval, on a call of a
    // shell function or on coproc applies to the commands inside, and
    // `exec <FILE` keeps the file on stdin for every later command.
    // Counts that coincide must not pair a segment with another statement's targets.
    ['echo $(a;b;c) |& git log >1 |& cat', 'with a redirection into'],
    ['echo $(:;:;:) |& npm test >0 |& cat', 'with a redirection into'],
    // A case pattern's `)` ends a tokenizer segment but not a statement: the counts coincide.
    ['case x in a) git log -1 >1 ;; esac', 'with a redirection into `1`'],
    ['case x in a) git log -1 2>0 ;; esac', 'with a redirection into `0`'],
    ['case x in a) npm test >1 ;; esac', 'with a redirection into `1`'],
    ['case x in a) git log -1 >- ;; esac', 'with a redirection into `-`'],
    ['case x in a) node --test >1 ;; esac', 'with a redirection into `1`'],
    ['git log -1 >notes.txt', 'with a redirection into `notes.txt`'],
    ['git log -1 >>.claude/hooks/guard-bash.mjs', 'with a redirection into'],
    ['>.claude/settings.json git log -1', 'with a redirection into'],
    ['git log -1 1<>notes.txt', 'with a redirection into `notes.txt`'],
    // A file named only digits or `-` is still a file; only `>&N` / `>&-` copy or close a descriptor.
    ['git log -1 --format=TEXT >1', 'with a redirection into `1`'],
    ['git log -1 >-', 'with a redirection into `-`'],
    ["git log --grep '>' >1", 'with a redirection into `1`'],
    ['git status; git log -1 >1', 'with a redirection into `1`'],
    ['npm test > 0', 'with a redirection into `0`'],
    ['git log -1 >>1', 'with a redirection into `1`'],
    // ANSI-C and locale quoting still name a file, even when the decoded name is only digits or `-`.
    [String.raw`git log -1 >$'1'`, 'with a redirection into'],
    [String.raw`git log -1 >$'\u0031'`, 'with a redirection into'],
    [String.raw`git log -1 >$'\x31'`, 'with a redirection into'],
    [String.raw`git log -1 >$'\061'`, 'with a redirection into'],
    [String.raw`git log -1 >$"1"`, 'with a redirection into'],
    [String.raw`git log -1 >$'-'`, 'with a redirection into'],
    [String.raw`git log -1 >$'0'-`, 'with a redirection into'],
    ['git log -1 &>1', 'with a redirection into `1`'],
    ['git log -1 2>1', 'with a redirection into `1`'],
    ['exec >1; git log -1', 'with a redirection into `1`'],
    ['cd .claude/hooks && git log -1 >1', 'with a redirection into `1`'],
    ['eval git log -1 >1', 'with a redirection into `1`'],
    ['f() { git log -1; }; f >1', 'with a redirection into `1`'],
    ['npm test >.claude/hooks/guard-bash.mjs', '`npm` with a redirection into'],
    ['node --test >.claude/hooks/guard-bash.mjs', '`node` with a redirection into'],
    ['git log --stdin <.env', 'reading its input from `<.env`'],
    ['git log --stdin <.env 3</dev/null', 'reading its input from `<.env`'],
    ['git log --stdin 3<.env <&3', 'reading its input from `<.env`'],
    ['{ git log --stdin; } <.env 3</dev/null', 'reading its input from'],
    ['npm test <.env 3</dev/null', 'reading its input from'],
    ["git log --stdin <.e''nv 3</dev/null", 'reading its input from'],
    ['git log --stdin <.e"n"v 3</dev/null', 'reading its input from'],
    ['git log --stdin <\\.env 3</dev/null', 'reading its input from'],
    ['git log --stdin <".e"nv 3</dev/null', 'reading its input from'],
    ['eval git log --stdin <.env 3</dev/null', 'reading its input from'],
    ["eval 'git log --stdin' 3<.env <&3", 'reading its input from'],
    ["eval 'f() { git log --stdin; }'; f <.env 3</dev/null", 'reading its input from'],
    ['f() { git log --stdin; }; f <.env 3</dev/null', 'reading its input from'],
    ["git log --stdin <'.env' 3</dev/null", 'reading its input from'],
    ['git log --stdin <~/.git-credentials', 'reading its input from'],
    ['git log --stdin <"$HOME/.aws/credentials"', 'reading its input from'],
    ['{ git diff HEAD; } >.env', 'with a redirection into'],
    ['( git diff HEAD ) >.env', 'with a redirection into'],
    ['case x in x) git diff HEAD;; esac >.env', 'with a redirection into'],
    ['{ git log --stdin; } <.env', 'reading its input from'],
    ['coproc NAME { git diff HEAD; } >.env', 'with a redirection into'],
    ['coproc git diff HEAD >.env', 'with a redirection into'],
    ["eval 'git log --stdin' <.env", 'reading its input from'],
    ['{ eval git diff HEAD; } >.env', 'with a redirection into'],
    ['f() { git diff HEAD; }; f >.env', 'is a shell function called with a redirection'],
    ['function f { git diff HEAD; }; f >.env', 'is a shell function called with a redirection'],
    ['function f while true; do git log --stdin; done; f <.env', 'is a shell function called with a redirection'],
    ["f() { git diff HEAD; }; eval 'f >.env'", 'is a shell function called with a redirection'],
    ["eval 'f() { git diff HEAD; }'; eval f >.env", 'is a shell function called with a redirection'],
    // A function body is not told apart, so a call's redirection counts for the git beside it too.
    ['f() { echo hi; }; f >out; git diff HEAD', 'is a shell function called with a redirection'],
    ['exec <.env; git log --stdin', '`exec` reading its input from `<.env`'],
    ['exec 3<.env; git log --stdin <&3', '`exec` reading its input from'],
    ["trap 'exec <.env' DEBUG; git log --stdin", '`exec` reading its input from'],
    ["eval 'exec <.env'; git log --stdin", '`exec` reading its input from'],
    ['exec >.claude/hooks/guard-bash.mjs; git log -1', '`exec` with a redirection into'],
    // `function NAME { ...; }` runs its body in this shell, as `NAME() { ...; }` does.
    ['function f { HOME=/tmp; }; f; git log -p', 'HOME'],
    ['function f { local HOME=/tmp; git log -p; }; f', 'HOME'],
    ['function f { cd /tmp; }; f; git diff -- x .env', 'may move the shell out of this checkout'],
    // Options of a printed command, and a printf format, reach the shell (#885).
    ["printf 'git log --output=x\\n' | sh", 'writes a file'],
    ['echo git log --output=x | bash', 'writes a file'],
    // Too much printed text is refused before the hook runs out of memory.
    [`printf '${'x'.repeat(10000)}%s' ${'a '.repeat(10000)}| sh; git push --force origin main`, 'too much to check'],
];

for (const command of allowed) {
    test(`allows: ${command.replace(/\n/g, '\\n')}`, () => {
        const r = run(command);
        assert.equal(r.status, 0, `expected allow, got ${r.status}: ${r.stderr}`);
    });
}

for (const [command, fragment] of blocked) {
    test(`blocks: ${command.replace(/\n/g, '\\n')}`, () => {
        const r = run(command);
        assert.equal(r.status, 2, `expected block, got ${r.status}`);
        assert.match(r.stderr, /guard-bash: /);
        assert.ok(
            r.stderr.toLowerCase().includes(fragment.toLowerCase()),
            `stderr should mention "${fragment}": ${r.stderr}`
        );
        assert.match(r.stderr, /Danathar\/tududi/);
    });
}

for (const [command, fragment] of blockedLocal) {
    test(`blocks: ${command.replace(/\n/g, '\\n')}`, () => {
        const r = run(command);
        assert.equal(r.status, 2, `expected block, got ${r.status}`);
        assert.match(r.stderr, /guard-bash: /);
        assert.ok(r.stderr.includes(fragment), `stderr should mention "${fragment}": ${r.stderr}`);
        assert.match(r.stderr, /SECURITY-AI\.md/);
    });
}

// A run of `*` once compiled to a backtracking regular expression that took
// minutes on its own (`^.*.*...Z$` against each checked name), past Claude
// Code's hook timeout, and Claude Code runs a command whose hook times out.
for (const stall of ['*'.repeat(200) + 'Z', '/usr/bin/' + '*?'.repeat(200) + 'Z', 'g' + '*'.repeat(5000) + 'Z']) {
    test(`decides in time behind a long glob: ${stall.slice(0, 24)}...`, () => {
        const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: `${stall}; git push --force origin main` } });
        const r = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', timeout: 10000 });
        assert.equal(r.signal, null, 'hook was killed by the timeout');
        assert.equal(r.status, 2, `expected block, got ${r.status}: ${r.stderr}`);
        assert.match(r.stderr, /force push/);
    });
}

test('the hook program answers as decide() does: exit code and stderr', () => {
    for (const [command, status] of [['git status', 0], ['gh pr merge 1', 2], ['git push --force origin main', 2]]) {
        const hook = runHook(command);
        assert.equal(hook.status, status, `${command}: ${hook.stderr}`);
        assert.equal(hook.stdout, '', command);
        assert.deepEqual({ status: hook.status, stderr: hook.stderr }, run(command), command);
    }
});

test('ignores non-Bash tools', () => {
    assert.equal(runHook('gh pr create', 'Edit').status, 0);
});

test('empty command is allowed', () => {
    assert.equal(runHook('').status, 0);
});

test('malformed hook input fails closed', () => {
    const r = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /fail/i);
});

test('internal errors exit 2 (fail closed), not 1', () => {
    const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } });
    const r = decide(payload, () => {
        throw new Error('boom');
    });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /internal error \(boom\); blocking \(fail closed\)/);
});

test('a command still being read past the budget is refused, not left to the hook timeout (#355)', () => {
    // Every tail of a long short-option cluster is read, which grows with the
    // square of the word; at about 120 KB it ran Node out of memory, and
    // Claude Code runs the command when the hook dies.
    const command = `flock -${'n'.repeat(20000)} /tmp/l git diff --no-index /dev/null .env`;
    const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
    const r = decide(payload, undefined, 1);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /could not finish checking the command within/);
    // The budget is reset after each decision.
    assert.equal(decide(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })).code, 0);
});

test("a session whose shell directory is outside the checkout runs git outside it (payload cwd)", () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
    const outside = mkdtempSync(join('/var/tmp', 'guard-bash-cwd-'));
    const saved = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = root;
    const at = (command, cwd) => decide(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }));
    try {
        const r = at('git diff -- notes.txt .env', outside);
        assert.equal(r.code, 2);
        assert.match(r.stderr, /run `cd "\$CLAUDE_PROJECT_DIR"` as a Bash call of its own first/);
        assert.equal(at('node --test', outside).code, 2);
        // A helper on the line does not replace the earlier cd as the reason.
        const nested = at('systemd-run --user git status', outside);
        assert.equal(nested.code, 2);
        assert.match(nested.stderr, /Blocked: `an earlier call's cd` may move the shell out of this checkout/);
        // An empty cwd reports no directory.
        assert.equal(at('git status', '').code, 0);
        assert.equal(at('git status', join(outside, 'missing')).code, 2);
        // Commands that are not checked still run there, and so does the cd back.
        assert.equal(at('ls', outside).code, 0);
        assert.equal(at('cd "$CLAUDE_PROJECT_DIR"', outside).code, 0);
        // The checkout and any folder inside it are fine.
        assert.equal(at('git diff -- notes.txt README.md', root).code, 0);
        assert.equal(at('git status', join(root, 'backend')).code, 0);
        assert.equal(at('git status', 'backend').code, 0);
    } finally {
        if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = saved;
        rmSync(outside, { recursive: true, force: true });
    }
});

test('a git diff operand is judged by its real path, and refused when the root cannot be resolved', () => {
    const dir = mkdtempSync(join('/var/tmp', 'guard-bash-diff-'));
    const root = join(dir, 'project');
    const saved = process.env.CLAUDE_PROJECT_DIR;
    const diff = (operands) =>
        decide(JSON.stringify({ tool_name: 'Bash', tool_input: { command: `git diff ${operands}` } }));
    try {
        mkdirSync(join(root, 'sub'), { recursive: true });
        mkdirSync(join(dir, 'elsewhere'));
        writeFileSync(join(dir, 'elsewhere', 'secret'), 'x');
        symlinkSync(join(dir, 'elsewhere'), join(root, 'out'));
        symlinkSync(join(root, 'sub'), join(root, 'in'));
        process.env.CLAUDE_PROJECT_DIR = root;
        // The second path does not exist: the link is found on a parent.
        for (const operand of ['out/secret', 'out/missing/deeper']) {
            const r = diff(`-- ${operand} README.md`);
            assert.equal(r.code, 2, operand);
            assert.match(r.stderr, /names a path outside this checkout/);
        }
        assert.equal(diff('-- in/missing README.md').code, 0);
        process.env.CLAUDE_PROJECT_DIR = join(dir, 'gone');
        const r = diff('HEAD');
        assert.equal(r.code, 2);
        assert.match(r.stderr, /names a path outside this checkout/);
        assert.equal(diff('--stat').code, 0);
    } finally {
        if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = saved;
        rmSync(dir, { recursive: true, force: true });
    }
});

test('a git diff word after -- is an operand even when it starts with -, and one before -- is an option', () => {
    // Mutation survivors of #754: nothing pinned that `--` ends the options, or
    // that a word before it starting with `-` is skipped as an option.
    const dir = mkdtempSync(join('/var/tmp', 'guard-bash-dash-'));
    const root = join(dir, 'project');
    const saved = process.env.CLAUDE_PROJECT_DIR;
    const diff = (operands) =>
        decide(JSON.stringify({ tool_name: 'Bash', tool_input: { command: `git diff ${operands}` } }));
    try {
        mkdirSync(root, { recursive: true });
        mkdirSync(join(dir, 'elsewhere'));
        writeFileSync(join(dir, 'elsewhere', 'secret'), 'x');
        // A link in the checkout, named like an option, that leads out of it.
        symlinkSync(join(dir, 'elsewhere'), join(root, '-out'));
        process.env.CLAUDE_PROJECT_DIR = root;
        const r = diff('-- -out/secret README.md');
        assert.equal(r.code, 2);
        assert.match(r.stderr, /names a path outside this checkout/);
        // Before `--`, git reads the same word as an option, not a file.
        assert.equal(diff('-out/secret README.md').code, 0);
    } finally {
        if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = saved;
        rmSync(dir, { recursive: true, force: true });
    }
});

test('a very deep git diff operand is refused at the budget', () => {
    const command = `git diff ${'a/'.repeat(30000)} README.md`;
    const r = decide(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), undefined, 200);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /could not finish checking the command within/);
});

test('hook still blocks when invoked through a symlinked path', () => {
    const dir = mkdtempSync(join('/var/tmp', 'guard-bash-link-'));
    try {
        const link = join(dir, 'hooks-link');
        symlinkSync(dirname(HOOK), link);
        const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh pr create --title t' } });
        const r = spawnSync(process.execPath, [join(link, 'guard-bash.mjs')], { input, encoding: 'utf8' });
        assert.equal(r.status, 2, `expected block via symlink, got ${r.status}: ${r.stderr}`);
        assert.match(r.stderr, /no --repo/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('hook still blocks when the script file itself is a symlink', () => {
    const dir = mkdtempSync(join('/var/tmp', 'guard-bash-link-'));
    try {
        const link = join(dir, 'guard.mjs');
        symlinkSync(HOOK, link);
        const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push upstream main' } });
        const r = spawnSync(process.execPath, [link], { input, encoding: 'utf8' });
        assert.equal(r.status, 2, `expected block via file symlink, got ${r.status}: ${r.stderr}`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
