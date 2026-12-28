// renovate.json is the only thing that suggests newer versions of the actions
// the workflows pin. Nothing else reads it, so a change that turned it off on
// this fork, added npm (which follows upstream syncs) or let major versions
// through would pass unnoticed. Read-only and dependency-free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..'
);

function readConfig() {
    return JSON.parse(
        fs.readFileSync(path.join(root, 'renovate.json'), 'utf8')
    );
}

function ruleFor(...types) {
    const found = readConfig().packageRules.filter(
        (rule) =>
            JSON.stringify(rule.matchUpdateTypes) === JSON.stringify(types)
    );
    assert.equal(found.length, 1);
    return found[0];
}

test('Renovate runs on this fork and updates GitHub Actions only', () => {
    const config = readConfig();
    assert.equal(config.forkProcessing, 'enabled');
    assert.deepEqual(config.enabledManagers, ['github-actions']);
    const nonActions = config.packageRules.filter((rule) => rule.matchDepTypes);
    assert.equal(nonActions.length, 1);
    assert.equal(nonActions[0].enabled, false);
    assert.deepEqual(nonActions[0].matchDepTypes, [
        'container',
        'docker',
        'service',
        'github-runner',
        'uses-with',
    ]);
});

test('routine updates come weekly in one pull request, after three days', () => {
    assert.ok(readConfig().extends.includes('schedule:weekly'));
    const rule = ruleFor('minor', 'patch', 'digest');
    assert.equal(rule.groupName, 'GitHub Actions');
    assert.equal(rule.minimumReleaseAge, '3 days');
    assert.deepEqual(rule.labels, ['hive-review']);
});

test('major versions stay a manual step', () => {
    assert.equal(ruleFor('major').enabled, false);
});

test('Dependabot is gone, so no action gets two pull requests', () => {
    assert.equal(
        fs.existsSync(path.join(root, '.github', 'dependabot.yml')),
        false
    );
});
