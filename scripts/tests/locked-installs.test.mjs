// `npm ci` stops when package.json and package-lock.json disagree. A plain
// `npm install` resolves the difference on its own, so the build succeeds with
// packages that are not the ones in the lock file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

// Dockerfile and YAML comment lines may name either command.
const commands = (rel) =>
    fs
        .readFileSync(path.join(repoRoot, rel), 'utf8')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('#'))
        .join('\n');

// `npm install -g <tool>` installs a tool, not the project's dependencies.
const UNLOCKED = /\bnpm (?:install|i)\b(?! -g\b)/g;

test('Dockerfile installs dependencies from the lock file only', () => {
    const text = commands('Dockerfile');

    assert.deepEqual(text.match(UNLOCKED) ?? [], []);
    assert.equal(text.match(/\bnpm ci\b/g)?.length, 2);
});

test('ci.yml installs dependencies from the lock file only', () => {
    const text = commands('.github/workflows/ci.yml');

    assert.deepEqual(text.match(UNLOCKED) ?? [], []);
    assert.equal(text.match(/\bnpm ci\b/g)?.length, 3);
});
