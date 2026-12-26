// .github/dependabot.yml is the only thing that suggests newer versions of the
// actions the workflows pin (#907). Nothing else reads it, so a change that
// dropped the schedule, added another ecosystem (npm follows upstream syncs) or
// let major versions through would pass unnoticed. Read-only and
// dependency-free: the file is small enough to compare line by line, ignoring
// comments and blank lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const config = path.resolve(here, '..', '..', '.github', 'dependabot.yml');

const lines = fs
    .readFileSync(config, 'utf8')
    .split('\n')
    .map((line) => line.replace(/(^|\s+)#.*$/, '').trimEnd())
    .filter(Boolean);

test('Dependabot updates GitHub Actions only, weekly, without major versions', () => {
    assert.deepEqual(lines, [
        'version: 2',
        'updates:',
        '  - package-ecosystem: github-actions',
        '    directory: /',
        '    schedule:',
        '      interval: weekly',
        '    groups:',
        '      github-actions:',
        '        patterns:',
        '          - "*"',
        '    ignore:',
        '      - dependency-name: "*"',
        '        update-types:',
        '          - version-update:semver-major',
        '    commit-message:',
        '      prefix: "ci"',
    ]);
});
