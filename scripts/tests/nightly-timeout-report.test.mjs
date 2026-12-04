// A job stopped by its own `timeout-minutes` ends `cancelled`, not `failure`.
// .github/workflows/nightly-compliance.yml has to report that for a scheduled
// run, or a nightly that hangs every night opens no tracking issue. These
// tests evaluate the `if:` of its `report` job and run that job's script
// against a stub `gh`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const workflow = fs.readFileSync(
    path.resolve(
        here,
        '..',
        '..',
        '.github',
        'workflows',
        'nightly-compliance.yml'
    ),
    'utf8'
);

// The lines of one job: from its two-space key to the next one.
function job(id) {
    const lines = workflow.split('\n');
    const start = lines.indexOf(`  ${id}:`);
    assert.notEqual(start, -1, `nightly-compliance.yml has no ${id} job`);
    const end = lines.findIndex(
        (l, i) => i > start && /^ {0,2}[\w-]+:/.test(l)
    );
    return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

// Evaluates the report job's `if:`. It knows only what that condition uses;
// anything else is a syntax or reference error, which fails the test.
function reports(event, result) {
    const found = /^ {4}if: \$\{\{ (.+) \}\}$/m.exec(job('report'));
    assert.ok(found, 'the report job has no ${{ }} if:');
    const expression = found[1]
        .replaceAll('always()', 'true')
        .replaceAll('needs.compliance.result', JSON.stringify(result))
        .replaceAll('github.event_name', JSON.stringify(event))
        .replaceAll('==', '===');
    return new Function(`'use strict'; return (${expression});`)();
}

for (const [event, result, expected] of [
    // What GitHub calls a job stopped by its `timeout-minutes`.
    ['schedule', 'cancelled', true],
    ['schedule', 'failure', true],
    ['schedule', 'success', false],
    ['schedule', 'skipped', false],
    ['workflow_dispatch', 'failure', true],
    ['workflow_dispatch', 'cancelled', false],
    ['workflow_dispatch', 'success', false],
    ['push', 'cancelled', false],
    ['pull_request', 'cancelled', false],
]) {
    test(`a ${event} run whose checks end ${result} ${expected ? 'is' : 'is not'} reported`, () => {
        assert.equal(reports(event, result), expected);
    });
}

test('the report job waits for the timed job and is told how it ended', () => {
    const report = job('report');
    assert.match(report, /^ {4}needs: compliance$/m);
    assert.match(report, /RESULT: \$\{\{ needs\.compliance\.result \}\}$/m);
    assert.match(
        report,
        /FAILED: \$\{\{ needs\.compliance\.outputs\.failed \}\}$/m
    );
    const compliance = job('compliance');
    assert.match(compliance, /^ {4}timeout-minutes: \d+$/m);
    assert.match(
        compliance,
        /^ {4}outputs:\n {6}failed: \$\{\{ steps\.verdict\.outputs\.failed \}\}$/m
    );
});

// The report job's only `run:` block, run with a `gh` that finds no open issue
// and records the body of whatever it is asked to create.
function issueBody(result, failed) {
    const block = /^ {8}run: \|\n((?: {10}.*\n?)+)/m.exec(job('report'));
    assert.ok(block, 'the report job has no run: block');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-report-'));
    try {
        const out = path.join(dir, 'created');
        fs.writeFileSync(
            path.join(dir, 'gh'),
            '#!/usr/bin/env bash\n[ "$2" = create ] && printf \'%s\\n\' "$@" > "$OUT"\nexit 0\n',
            { mode: 0o755 }
        );
        const run = spawnSync(
            'bash',
            ['-eo', 'pipefail', '-c', block[1].replace(/^ {10}/gm, '')],
            {
                encoding: 'utf8',
                env: {
                    PATH: `${dir}:${process.env.PATH}`,
                    OUT: out,
                    GH_REPO: 'Danathar/tududi',
                    TITLE: 'Nightly compliance failing',
                    RESULT: result,
                    FAILED: failed,
                    GITHUB_SERVER_URL: 'https://github.com',
                    GITHUB_REPOSITORY: 'Danathar/tududi',
                    GITHUB_RUN_ID: '123',
                },
            }
        );
        assert.equal(run.status, 0, run.stderr);
        return fs.readFileSync(out, 'utf8');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('the issue for a cancelled run says it was cancelled', () => {
    const body = issueBody('cancelled', '');
    assert.match(
        body,
        /The nightly compliance run was cancelled \(it ran past its time limit, or somebody stopped it\) on /
    );
    assert.match(body, /Failed checks: unknown \(see run\)/);
    assert.match(body, /Danathar\/tududi\/actions\/runs\/123/);
});

test('the issue for a failed run names the failed checks', () => {
    const body = issueBody('failure', ' lint;');
    assert.match(body, /The nightly compliance run failed on /);
    assert.match(body, /Failed checks: lint;/);
});
