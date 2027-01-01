// ghcr.io sometimes refuses a push or says "not found" for an image it accepted
// a minute earlier. Without a retry, one such answer leaves :latest on the old
// build until the next merge to main. These tests run the real tagging step
// with stand-ins for docker and sleep, and read the build job's second attempt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const workflow = fs.readFileSync(
    path.resolve(here, '../../.github/workflows/docker-publish.yml'),
    'utf8'
);

// The text of one step, from its name to the next step or the end of the job.
function step(name) {
    const lines = workflow.split('\n');
    const start = lines.indexOf(`      - name: ${name}`);
    assert.notEqual(start, -1, `no step named ${name}`);
    const end = lines.findIndex(
        (l, i) => i > start && /^( {6}- | {2}\S)/.test(l)
    );
    return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

function runTagging(t, failures) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-retry-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const bin = path.join(dir, 'bin');
    const digests = path.join(dir, 'digests');
    fs.mkdirSync(bin);
    fs.mkdirSync(digests);
    for (const d of ['aaa', 'bbb']) fs.writeFileSync(path.join(digests, d), '');
    const calls = path.join(dir, 'calls');
    const sleeps = path.join(dir, 'sleeps');
    fs.writeFileSync(calls, '');
    fs.writeFileSync(sleeps, '');
    fs.writeFileSync(
        path.join(bin, 'docker'),
        `#!/bin/sh\necho "$*" >> "${calls}"\n[ "$(wc -l < "${calls}")" -gt ${failures} ]\n`,
        { mode: 0o755 }
    );
    fs.writeFileSync(
        path.join(bin, 'sleep'),
        `#!/bin/sh\necho "$1" >> "${sleeps}"\n`,
        { mode: 0o755 }
    );
    const script = step('Create and push the multi-platform tags')
        .split('        run: |\n')[1]
        .replace(/^ {10}/gm, '');
    const result = spawnSync('bash', ['-e', '-c', script], {
        cwd: digests,
        encoding: 'utf8',
        env: {
            PATH: `${bin}:${process.env.PATH}`,
            IMAGE: 'example.test/app',
            SHORT_TAG: 'sha-1234567',
            VERSIONED_TAG: 'v1.0.0-1234567',
        },
    });
    const linesOf = (f) =>
        fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
    return {
        status: result.status,
        calls: linesOf(calls),
        sleeps: linesOf(sleeps),
    };
}

const CREATE =
    'buildx imagetools create -t example.test/app:latest' +
    ' -t example.test/app:sha-1234567 -t example.test/app:v1.0.0-1234567' +
    ' example.test/app@sha256:aaa example.test/app@sha256:bbb';

test('tagging that works the first time runs once and does not wait', (t) => {
    const run = runTagging(t, 0);
    assert.deepEqual(run, { status: 0, calls: [CREATE], sleeps: [] });
});

test('tagging is tried again, with the same tags, when the registry fails', (t) => {
    const run = runTagging(t, 2);
    assert.equal(run.status, 0);
    assert.deepEqual(run.calls, [CREATE, CREATE, CREATE]);
    assert.deepEqual(run.sleeps, ['15', '30']);
});

test('tagging that never works still fails the job', (t) => {
    const run = runTagging(t, 99);
    assert.equal(run.status, 1);
    assert.equal(run.calls.length, 5);
    assert.deepEqual(run.sleeps, ['15', '30', '45', '60']);
});

test('a failed build is tried once more, and a second failure is not hidden', () => {
    const first = step('Build and push by digest');
    const second = step('Build and push by digest, second attempt');
    assert.match(first, /^ {8}continue-on-error: true$/m);
    assert.match(second, /^ {8}if: steps\.build\.outcome == 'failure'$/m);
    assert.doesNotMatch(second, /continue-on-error/);
    const wait = step('Wait before the second attempt');
    assert.match(wait, /^ {8}if: steps\.build\.outcome == 'failure'$/m);
    assert.match(wait, /^ {8}run: sleep 30$/m);

    // Same action and same inputs, so both attempts build the same image.
    const uses = (s) => /^ {8}uses: .+$/m.exec(s)?.[0];
    assert.equal(uses(second), uses(first));
    assert.match(first, /^ {8}with: &build-inputs$/m);
    assert.match(second, /^ {8}with: \*build-inputs$/m);

    for (const name of ['Smoke test the image', 'Export digest']) {
        assert.ok(
            step(name).includes(
                'DIGEST: ${{ steps.rebuild.outputs.digest || steps.build.outputs.digest }}'
            ),
            `${name} does not read the second attempt's digest`
        );
    }
});
