import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
    mkdtempSync,
    mkdirSync,
    rmSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    addedRows,
    compare,
    lastSyncedUpstream,
    parseDelta,
    parseLedger,
    unrecorded,
} from '../check-fork-delta.mjs';

const SCRIPT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'check-fork-delta.mjs'
);

const ledger = (rows) =>
    [
        '# Fork delta',
        '',
        '| PR | Files | Reason | Upstream |',
        '| -- | ----- | ------ | -------- |',
        ...rows.map(
            ([pr, files]) =>
                `| [#${pr}](https://github.com/Danathar/tududi/pull/${pr}) | ${files
                    .map((f) => `\`${f}\``)
                    .join(', ')} | why | fork only |`
        ),
        '',
    ].join('\n');

test('parseLedger maps each file to every row that names it', () => {
    const files = parseLedger(
        ledger([
            [1, ['README.md', 'package.json']],
            [5, ['README.md']],
        ])
    );
    assert.deepEqual(Object.fromEntries(files), {
        'README.md': ['#1', '#5'],
        'package.json': ['#1'],
    });
});

test('parseLedger reads only table rows, not backticks in the prose', () => {
    const text = 'Run `node x.mjs` here.\n' + ledger([[2, ['a.js']]]);
    assert.deepEqual([...parseLedger(text).keys()], ['a.js']);
});

test('parseDelta keeps modified and deleted files and drops the fork’s own', () => {
    assert.deepEqual(
        parseDelta(
            'M\tREADME.md\nD\t.github/FUNDING.yml\nA\tdocs/fork-delta.md\n'
        ),
        ['README.md', '.github/FUNDING.yml']
    );
});

test('compare reports unlisted changes and rows upstream has caught up with', () => {
    const files = parseLedger(
        ledger([
            [1, ['README.md']],
            [151, ['frontend/utils/inboxTokens.ts']],
        ])
    );
    assert.deepEqual(
        compare(files, ['README.md', 'scripts/release-notes.sh']),
        {
            missing: ['scripts/release-notes.sh'],
            stale: ['frontend/utils/inboxTokens.ts (#151)'],
        }
    );
    assert.deepEqual(
        compare(files, ['README.md', 'frontend/utils/inboxTokens.ts']),
        {
            missing: [],
            stale: [],
        }
    );
});

test('lastSyncedUpstream reads the subject, not a PR merge body', () => {
    // `git log --merges --format=%P%x09%s`: the PR merge that lands a sync
    // comes first and its second parent is the fork's sync commit.
    const log = [
        'aaa fff\tMerge pull request #348 from Danathar/scanner/fix-344',
        'bbb up1\tchore: sync upstream c2059f73..96b51073',
        'ccc up0\tchore: sync upstream v1.9.5',
    ].join('\n');
    assert.equal(lastSyncedUpstream(log), 'up1');
    assert.equal(
        lastSyncedUpstream('aaa fff\tMerge pull request #1'),
        undefined
    );
});

test('addedRows reads only the rows a ledger diff adds or edits', () => {
    const diff = [
        '--- a/docs/fork-delta.md',
        '+++ b/docs/fork-delta.md',
        '@@ -1,2 +1,3 @@',
        ' | [#1](u) | `README.md` | why | fork only |',
        '-| [#2](u) | `old.js` | why | fork only |',
        '+| [#2](u) | `old.js`, `app.js` | why | fork only |',
        '+| [#9](u) | `lib.js` | why | fork only |',
        '+Prose that names `prose.js`.',
    ].join('\n');
    assert.deepEqual(Object.fromEntries(addedRows(diff)), {
        'old.js': ['#2'],
        'app.js': ['#2'],
        'lib.js': ['#9'],
    });
});

test('unrecorded names the pull request’s changes no new row covers', () => {
    const rows = addedRows('+| [#9](u) | `lib.js` | why | fork only |');
    // README.md differs from upstream but only an older row names it;
    // back.js is back to upstream's content; own.js is not upstream's.
    assert.deepEqual(
        unrecorded(
            ['README.md', 'lib.js', 'back.js', 'own.js'],
            ['README.md', 'lib.js'],
            rows
        ),
        ['README.md']
    );
    assert.deepEqual(unrecorded(['lib.js'], ['lib.js'], rows), []);
});

test('unrecorded lists each file once, in sorted order', () => {
    assert.deepEqual(
        unrecorded(
            ['z.js', 'a.js', 'm.js', 'a.js'],
            ['a.js', 'm.js', 'z.js'],
            new Map()
        ),
        ['a.js', 'm.js', 'z.js']
    );
});

// The script end to end, in a throwaway repository: an upstream commit, a
// fork commit on top of it, and the ledger the fork keeps.
function repo() {
    const dir = mkdtempSync(path.join(tmpdir(), 'fork-delta-'));
    const git = (...args) =>
        execFileSync('git', args, {
            cwd: dir,
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 't',
                GIT_AUTHOR_EMAIL: 't@example.com',
                GIT_COMMITTER_NAME: 't',
                GIT_COMMITTER_EMAIL: 't@example.com',
            },
        }).trim();
    const write = (rel, body) => {
        mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        writeFileSync(path.join(dir, rel), body);
    };
    git('init', '-q', '-b', 'main');
    write('README.md', 'upstream\n');
    write('app.js', 'upstream\n');
    write('release.sh', 'upstream\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'upstream');
    const upstream = git('rev-parse', 'HEAD');
    write('README.md', 'fork\n');
    unlinkSync(path.join(dir, 'release.sh'));
    git('add', '-A');
    git('commit', '-q', '-m', 'fork');
    return { dir, write, upstream, git };
}

const run = (dir, args, env = {}) => {
    const base = { ...process.env };
    delete base.GITHUB_EVENT_NAME;
    return spawnSync(process.execPath, [SCRIPT, ...args], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...base, ...env },
    });
};

test('the script passes when every change has a row and fails when one has none', (t) => {
    const { dir, write, upstream } = repo();
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    write('docs/fork-delta.md', ledger([[1, ['README.md', 'release.sh']]]));
    const ok = run(dir, [upstream]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /covers all 2 upstream files/);

    write('docs/fork-delta.md', ledger([[1, ['README.md', 'app.js']]]));
    const bad = run(dir, [upstream]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /not in any row .*: release\.sh/);
    assert.match(bad.stderr, /same as upstream .*: app\.js \(#1\)/);
});

test('the script asks for a ref when no sync merge is in the history', (t) => {
    const { dir, write } = repo();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    write('docs/fork-delta.md', ledger([]));
    const res = run(dir, []);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /pass the upstream ref/);
});

// A pull request as actions/checkout sees it: HEAD is the merge of main and
// the branch. Main's ledger already has a row for README.md (#1).
function pullRequest(branch) {
    const r = repo();
    const { dir, write, git } = r;
    write('docs/fork-delta.md', ledger([[1, ['README.md', 'release.sh']]]));
    git('add', '-A');
    git('commit', '-q', '-m', 'ledger');
    git('checkout', '-q', '-b', 'pr');
    branch(write);
    git('add', '-A');
    git('commit', '-q', '-m', 'pr');
    git('checkout', '-q', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'main moves on');
    git('merge', '-q', '--no-ff', '-m', 'merge pr', 'pr');
    return r;
}

const PR = { GITHUB_EVENT_NAME: 'pull_request' };

test('on a pull request a second change to a listed file needs its own row', (t) => {
    const { dir, upstream } = pullRequest((write) => {
        write('README.md', 'fork, changed again\n');
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const pushed = run(dir, [upstream]);
    assert.equal(pushed.status, 0, pushed.stderr);

    const res = run(dir, [upstream], PR);
    assert.equal(res.status, 1);
    assert.match(
        res.stderr,
        /^This pull request changes upstream-owned files that no row it adds to docs\/fork-delta\.md names:$/m
    );
    assert.match(
        res.stderr,
        /add a row for this pull request naming: README\.md/
    );
});

test('on a pull request a row the pull request adds satisfies the check', (t) => {
    const { dir, upstream } = pullRequest((write) => {
        write('README.md', 'fork, changed again\n');
        write(
            'docs/fork-delta.md',
            ledger([
                [1, ['README.md', 'release.sh']],
                [2, ['README.md']],
            ])
        );
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const res = run(dir, [upstream], PR);
    assert.equal(res.status, 0, res.stderr);
});

test('on a pull request the fork’s own files need no row', (t) => {
    const { dir, upstream } = pullRequest((write) => {
        write('own.js', 'fork only\n');
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const res = run(dir, [upstream], PR);
    assert.equal(res.status, 0, res.stderr);
});

test('on a sync pull request upstream’s changes need no row', (t) => {
    const { dir, upstream, git } = pullRequest((write) => {
        write('README.md', 'fork, changed again\n');
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    // Rebuild the merge so the branch holds a merge of upstream whose
    // subject starts `chore: sync upstream`.
    git('reset', '-q', '--hard', 'HEAD^1');
    git('checkout', '-q', '-b', 'up', upstream);
    git('commit', '-q', '--allow-empty', '-m', 'upstream moves on');
    git('checkout', '-q', 'pr');
    git('merge', '-q', '--no-ff', '-m', 'chore: sync upstream x..y', 'up');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', '-m', 'merge pr', 'pr');
    const res = run(dir, [upstream], PR);
    assert.equal(res.status, 0, res.stderr);
});

test('on a pull request whose HEAD is not a merge commit the check says it is skipped', (t) => {
    const { dir, upstream, write } = repo();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    write('docs/fork-delta.md', ledger([[1, ['README.md', 'release.sh']]]));
    const res = run(dir, [upstream], PR);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Per-pull-request row check skipped/);
});
