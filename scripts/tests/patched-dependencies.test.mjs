// Overrides in package.json hold these libraries past published advisories,
// above what the packages that use them ask for. An upstream sync or a
// regenerated lock file could put an older copy back without anyone noticing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const lock = JSON.parse(
    fs.readFileSync(path.join(here, '..', '..', 'package-lock.json'), 'utf8')
);

const olderThan = (version, floor) =>
    version.localeCompare(floor, 'en', { numeric: true }) < 0;

// [name, fixed version, oldest affected version]
const FLOORS = [
    // GHSA-ph72-6qx5-m2gq, GHSA-w4g8-mp59-hhc3
    ['glob', '15.0.14', '9.2.0'],
    // GHSA-w5hq-g745-h8pq
    ['uuid', '11.1.1', '0.0.0'],
    // GHSA-wp8c-jm64-5g84
    ['parse5', '8.1.1', '7.0.0'],
];

for (const [name, fixed, affected] of FLOORS) {
    test(`the lock file holds no affected copy of ${name}`, () => {
        const copies = Object.entries(lock.packages).filter(([key]) =>
            key.endsWith(`node_modules/${name}`)
        );

        assert.ok(copies.length > 0, `${name} is no longer installed`);
        assert.deepEqual(
            copies
                .filter(
                    ([, { version }]) =>
                        !olderThan(version, affected) &&
                        olderThan(version, fixed)
                )
                .map(([key, { version }]) => `${key}@${version}`),
            []
        );
    });
}
