#!/usr/bin/env node
// Mutation check on the lines a pull request changes. Turns
// `git diff -U0 <base>...HEAD` into StrykerJS `--mutate file:start-end`
// ranges for the backend and frontend Jest suites and for the fork's own
// tooling (scripts/ and the Bash guard hook, tested with `node --test`), runs
// Stryker once per suite, and reports every mutant the tests did not notice
// (status Survived or NoCoverage) that is not an accepted survivor in
// .mutation-survivors.json. A backend file with a unit test of its own at the
// mirrored path (backend/services/x.js -> backend/tests/unit/services/x.test.js)
// goes to a `backend-unit` suite that runs those unit tests and the backend
// test files the branch changes; the rest of the backend runs every Jest test
// related to the file. When that run
// runs out of memory and the branch changes backend test files, the same
// lines are checked again in a `backend-changed` suite that runs only those
// test files.
// Exits 0 when there is nothing new, 1 on a new survivor, 2 when the check
// could not run (bad arguments, git or Stryker failure, unreadable ledger).
// A run stopped by --budget-minutes, or a suite whose Stryker run ran out of
// memory, exits 0 unless a run that finished found a new survivor.
// Usage: node scripts/mutation-check.mjs [--base <ref>] [--ledger <file>]
//        [--root <dir>] [--budget-minutes <n>] [--dry-run]
//        [--report <stryker json report>]...
// --dry-run prints the ranges and stops. --report skips git and Stryker and
// checks existing Stryker JSON reports against the ledger.
// --budget-minutes is a wall-clock limit for the Stryker runs together
// (#435). A change to a file most of the backend loads can keep Stryker busy
// past the CI job's timeout, and a job cut off by its timeout fails the check
// even though the job is advisory. At the budget the Stryker run in progress
// is stopped with its whole process group (SIGTERM, then SIGKILL after a
// grace period), the suites after it are not started, and a notice says the
// result is incomplete. The mutants the stopped suite finished are still
// checked, read from the files Stryker's event-recorder reporter writes as
// each mutant finishes. Without the option there is no limit.
import { Buffer } from 'node:buffer';
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { constants } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

export const LEDGER = '.mutation-survivors.json';
export const CONFIG = 'stryker.config.mjs';
export const SURVIVING = new Set(['Survived', 'NoCoverage']);

// Source the backend Jest suite (backend/jest.config.js) tests. Tests,
// migrations, seeders, scripts, config and models/index.js are not mutated.
const BACKEND_SOURCE = /^backend\/(?:modules|services|middleware|models|utils|shared)\/.+\.js$/;
// Source the frontend Jest suite (root jest.config.js) tests.
const FRONTEND_SOURCE = /^frontend\/.+\.(?:js|jsx|ts|tsx)$/;
// The fork's tooling. Stryker runs these with its built-in `command` test
// runner: a script against its own scripts/tests/<name>.test.mjs and
// <name>-cli.test.mjs, the guard hook against HOOK_TESTS (#437).
const SCRIPT_SOURCE = /^scripts\/([^/]+)\.m?js$/;
const HOOK_SOURCE = /^\.claude\/hooks\/[^/]+\.mjs$/;
// The tests that exercise the guard hook and its shared shell reader.
// .claude/hooks/tests/shell-reader.test.mjs is left out: it pins the
// reader's sha256, so it fails for every mutant and would count each one as
// killed.
export const HOOK_TESTS = [
    '.claude/hooks/tests/guard-bash.test.mjs',
    '.claude/hooks/tests/gate-refusal-corpus.test.mjs',
];
// The offline service worker. It is outside frontend/, and its Jest test
// reads the file rather than importing it, so Jest's related-test lookup
// cannot find the test: the `service-worker` suite names it instead.
const SERVICE_WORKER = 'public/sw.js';
export const SERVICE_WORKER_TESTS = ['frontend/__tests__/serviceWorker.test.ts'];
// The suites Stryker runs with Jest. The backend ones run with NODE_ENV=test.
const JEST_SUITES = new Set(['backend', 'backend-unit', 'backend-changed', 'frontend', 'service-worker']);
const NOT_SOURCE = [
    /(?:^|\/)__tests__\//,
    /(?:^|\/)__mocks__\//,
    /(?:^|\/)tests?\//,
    /\.(?:test|spec)\.[jt]sx?$/,
    /\.d\.ts$/,
    // Translation strings, including upstream's landing-site copy under
    // backend/modules/landing/locales/ that AGENTS.md says to leave alone.
    /(?:^|\/)locales\//,
    /^backend\/models\/index\.js$/,
    /^frontend\/index\.tsx$/,
];

/**
 * Which suite mutates this file, or null when it is not source Stryker
 * should touch.
 * @param {string} file repository-relative path
 * @returns {string|null} `backend`, `frontend` or `service-worker` (Jest),
 *   `hooks`, or `scripts-<name>` for scripts/<name>.mjs
 */
export function projectFor(file) {
    if (NOT_SOURCE.some((re) => re.test(file))) return null;
    if (file === SERVICE_WORKER) return 'service-worker';
    if (BACKEND_SOURCE.test(file)) return 'backend';
    if (FRONTEND_SOURCE.test(file)) return 'frontend';
    if (HOOK_SOURCE.test(file)) return 'hooks';
    const script = file.match(SCRIPT_SOURCE);
    if (script) return `scripts-${script[1]}`;
    return null;
}

/**
 * The backend unit test of a backend source file, at the mirrored path under
 * backend/tests/unit/, whether or not it exists; null for any other file.
 * @param {string} file repository-relative path
 * @returns {string|null}
 */
export function unitTestFor(file) {
    if (projectFor(file) !== 'backend') return null;
    return `backend/tests/unit/${file.slice('backend/'.length, -'.js'.length)}.test.js`;
}

/**
 * The tests the `backend-unit` suite runs: the own unit test of every file it
 * mutates, then the backend test files the branch changes, once each and in
 * that order; the service worker's test for `service-worker`. Null for every
 * other suite. A change often adds its tests in a new file next to the own
 * unit test, and without it those tests would not run (#624).
 * @param {string} project from mutateRanges
 * @param {string[]} mutate that suite's `file:start-end` entries
 * @param {string[]} [changedTests] from changedBackendTests
 * @returns {string[]|null}
 */
export function jestTestsFor(project, mutate, changedTests = []) {
    if (project === 'service-worker') return [...SERVICE_WORKER_TESTS];
    if (project !== 'backend-unit') return null;
    const own = mutate.map((m) => unitTestFor(m.slice(0, m.lastIndexOf(':'))));
    return [...new Set([...own, ...changedTests])];
}

// The backend Jest test files (backend/jest.config.js testMatch).
const BACKEND_TEST = /^backend\/tests\/.+\.test\.js$/;

/**
 * The backend Jest test files a branch changes, sorted: what the
 * `backend-changed` suite runs when the `backend` suite runs out of memory.
 * @param {Iterable<string>} files repository-relative paths, such as the
 *   keys of parseDiff
 * @returns {string[]}
 */
export function changedBackendTests(files) {
    return [...files].filter((f) => BACKEND_TEST.test(f)).sort();
}

/**
 * The test files a tooling suite runs, or null for a Jest suite. A script
 * with no test file of its own runs every scripts/tests file, since another
 * script's tests may still load it.
 * @param {string} project from projectFor
 * @param {string[]} scriptTests the scripts/tests/*.test.mjs files that exist
 * @returns {string[]|null}
 */
export function testsFor(project, scriptTests) {
    if (JEST_SUITES.has(project)) return null;
    if (project === 'hooks') return [...HOOK_TESTS];
    const name = project.slice('scripts-'.length);
    const own = [`scripts/tests/${name}.test.mjs`, `scripts/tests/${name}-cli.test.mjs`].filter((f) =>
        scriptTests.includes(f)
    );
    return own.length ? own : [...scriptTests];
}

function unquote(path) {
    if (!path.startsWith('"')) return path;
    return JSON.parse(path);
}

/**
 * Added or changed line ranges per file from `git diff -U0` output. Hunks
 * that only delete lines add nothing: there is no new line to mutate.
 * Adjacent or overlapping ranges are merged.
 * @param {string} diff
 * @returns {Map<string, {start: number, end: number}[]>} 1-based, inclusive
 */
export function parseDiff(diff) {
    const out = new Map();
    let file = null;
    // Lines still owed to the current hunk, so an added line that itself
    // starts with "++ " or "@@ " is read as content, not as a header.
    let oldLeft = 0;
    let newLeft = 0;
    for (const line of diff.split('\n')) {
        if (oldLeft > 0 || newLeft > 0) {
            if (line.startsWith('-')) oldLeft--;
            else if (line.startsWith('+')) newLeft--;
            else if (line.startsWith(' ')) {
                oldLeft--;
                newLeft--;
            }
            continue;
        }
        if (line.startsWith('+++ ')) {
            const target = unquote(line.slice(4));
            file = target === '/dev/null' ? null : target.replace(/^b\//, '');
            continue;
        }
        const hunk = line.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
        if (!hunk) continue;
        oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
        newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
        if (file === null) continue;
        const start = Number(hunk[2]);
        const count = newLeft;
        if (count === 0) continue;
        const ranges = out.get(file) ?? [];
        ranges.push({ start, end: start + count - 1 });
        out.set(file, ranges);
    }
    for (const [f, ranges] of out) {
        ranges.sort((a, b) => a.start - b.start);
        const merged = [];
        for (const r of ranges) {
            const last = merged.at(-1);
            if (last && r.start <= last.end + 1) {
                last.end = Math.max(last.end, r.end);
            } else {
                merged.push({ ...r });
            }
        }
        out.set(f, merged);
    }
    return out;
}

/**
 * Stryker `--mutate` entries per suite, for the files that suite tests. The
 * backend and frontend suites are always present; `backend-unit` and a
 * tooling suite only when they have entries.
 * @param {Map<string, {start: number, end: number}[]>} changed from parseDiff
 * @param {(test: string) => boolean} [hasTest] whether a repository-relative
 *   test file exists; a backend file whose unitTestFor exists goes to
 *   `backend-unit`
 * @returns {{backend: string[], frontend: string[], [suite: string]: string[]}}
 */
export function mutateRanges(changed, hasTest) {
    const out = { backend: [], frontend: [] };
    for (const [file, ranges] of [...changed].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
    )) {
        let project = projectFor(file);
        if (!project) continue;
        // A file most of the backend loads has nearly every backend test
        // related to it. Run as one in-band Jest process, those ran out of
        // memory before any mutant ran, so a file with its own unit test is
        // checked against that test alone.
        if (project === 'backend' && hasTest?.(unitTestFor(file))) project = 'backend-unit';
        out[project] ??= [];
        for (const r of ranges) out[project].push(`${file}:${r.start}-${r.end}`);
    }
    return out;
}

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/**
 * The source text a mutant replaced. Report locations are 1-based lines and
 * 1-based columns, end exclusive.
 */
export function originalText(source, location) {
    const lines = source.split('\n');
    const { start, end } = location;
    if (start.line === end.line) {
        return lines[start.line - 1]?.slice(start.column - 1, end.column - 1) ?? '';
    }
    const parts = [lines[start.line - 1]?.slice(start.column - 1) ?? ''];
    for (let l = start.line; l < end.line - 1; l++) parts.push(lines[l] ?? '');
    parts.push(lines[end.line - 1]?.slice(0, end.column - 1) ?? '');
    return parts.join('\n');
}

/**
 * Surviving mutants in a Stryker JSON report (mutation-testing-report-schema).
 * @param {object} report parsed JSON report
 * @param {string} root repository root, to make absolute report paths relative
 */
export function survivors(report, root = process.cwd()) {
    const out = [];
    for (const [key, entry] of Object.entries(report?.files ?? {})) {
        const file = (isAbsolute(key) ? relative(root, key) : key).replace(/\\/g, '/');
        for (const m of entry.mutants ?? []) {
            if (!SURVIVING.has(m.status)) continue;
            out.push({
                file,
                line: m.location.start.line,
                column: m.location.start.column,
                status: m.status,
                mutator: m.mutatorName,
                original: originalText(entry.source ?? '', m.location),
                replacement: m.replacement ?? '',
            });
        }
    }
    return out.sort((a, b) =>
        a.file === b.file ? a.line - b.line || a.column - b.column : a.file < b.file ? -1 : 1
    );
}

/**
 * Check the ledger's shape. Every entry names the file, mutator, original and
 * replacement text, and a reason it is accepted.
 * @returns {string[]} problems; empty when the ledger is usable
 */
export function validateLedger(ledger) {
    if (!ledger || !Array.isArray(ledger.survivors)) {
        return ['ledger has no "survivors" array'];
    }
    const problems = [];
    ledger.survivors.forEach((e, i) => {
        for (const key of ['file', 'mutator', 'original', 'replacement', 'reason']) {
            if (typeof e?.[key] !== 'string' || (key !== 'replacement' && !e[key].trim())) {
                problems.push(`survivors[${i}]: "${key}" must be a non-empty string`);
            }
        }
    });
    return problems;
}

/**
 * A ledger entry accepts a survivor when file, mutator, original text and
 * replacement all match (whitespace collapsed). Line numbers are not part of
 * the match, so an entry survives edits elsewhere in the file.
 */
export function isAccepted(survivor, ledger) {
    return ledger.survivors.some(
        (e) =>
            e.file === survivor.file &&
            e.mutator === survivor.mutator &&
            norm(e.original) === norm(survivor.original) &&
            norm(e.replacement) === norm(survivor.replacement)
    );
}

/**
 * @returns {{fresh: object[], accepted: object[]}}
 */
export function evaluate(found, ledger) {
    const fresh = [];
    const accepted = [];
    for (const s of found) (isAccepted(s, ledger) ? accepted : fresh).push(s);
    return { fresh, accepted };
}

export function formatSurvivor(s) {
    const one = (t) => norm(t).slice(0, 80);
    return `${s.file}:${s.line}:${s.column} ${s.mutator} (${s.status}): \`${one(s.original)}\` -> \`${one(s.replacement)}\``;
}

export function ledgerEntry(s) {
    return {
        file: s.file,
        mutator: s.mutator,
        original: s.original,
        replacement: s.replacement,
        reason: 'TODO: why this survivor is equivalent or harmless',
    };
}

// What Stryker prints when its test runner process dies for lack of memory.
// It restarts the runner twice and then fails the whole run.
const OUT_OF_MEMORY = /ran out of memory/;

// What Stryker prints once its initial test run has passed.
const INITIAL_RUN_PASSED = /Initial test run succeeded/;

/**
 * The one-line notice for suites whose Stryker run ran out of memory.
 * @param {string[]} suites
 */
export function memoryNotice(suites) {
    return (
        `mutation check incomplete — ${suites.join(', ')} ran out of memory, no result; ` +
        'none of its mutants are counted'
    );
}

/**
 * The one-line notice for a `backend` run that ran out of memory and was
 * checked again against the backend test files the branch changes.
 * @param {string[]} tests what the `backend-changed` suite runs
 */
export function changedTestsNotice(tests) {
    return (
        'backend ran out of memory running every related test; its lines were checked ' +
        `against the ${tests.length} backend test file(s) this change edits instead (backend-changed)`
    );
}

/**
 * A Stryker JSON report built from the `*-onMutantTested.json` files that
 * Stryker's event-recorder reporter writes as each mutant finishes, for a run
 * the time budget stopped before Stryker wrote its own report. Each event is
 * the mutant as the report schema has it (1-based location, absolute
 * fileName). A file the kill left half written is skipped.
 * @param {string} dir the event-recorder directory
 * @param {string} root repository root, to read the mutated sources
 * @returns {{report: object, tested: number}}
 */
export function partialReport(dir, root = process.cwd()) {
    const files = {};
    let tested = 0;
    if (!existsSync(dir)) return { report: { files }, tested };
    for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith('-onMutantTested.json')) continue;
        let m;
        try {
            m = JSON.parse(readFileSync(resolve(dir, name), 'utf8'));
        } catch {
            continue;
        }
        const key = isAbsolute(m.fileName) ? relative(root, m.fileName) : m.fileName;
        if (!files[key]) files[key] = { source: readFileSync(resolve(root, key), 'utf8'), mutants: [] };
        files[key].mutants.push({
            id: m.id,
            mutatorName: m.mutatorName,
            replacement: m.replacement,
            status: m.status,
            location: m.location,
        });
        tested++;
    }
    return { report: { files }, tested };
}

/**
 * The one-line notice for a run that hit its time budget.
 * @param {{minutes: number, cut: string|null, tested?: number, skipped: string[]}} stopped
 *   the budget, the suite stopped part way (if any) with the number of its
 *   mutants that finished, and the suites never started
 */
export function budgetNotice(stopped) {
    const left = [];
    if (stopped.cut) {
        left.push(
            stopped.tested
                ? `${stopped.cut} was stopped part way and only the ${stopped.tested} mutant(s) it finished are counted`
                : `${stopped.cut} was stopped part way and none of its mutants are counted`
        );
    }
    if (stopped.skipped.length) left.push(`${stopped.skipped.join(', ')} not run`);
    return (
        `mutation check incomplete — time budget (${stopped.minutes} min) reached, no result` +
        (left.length ? `: ${left.join('; ')}` : '')
    );
}

function fail(message) {
    console.error(`mutation-check: ${message}`);
    process.exit(2);
}

function parseArgs(argv) {
    const opts = {
        base: 'origin/main',
        ledger: LEDGER,
        root: process.cwd(),
        budgetMinutes: null,
        dryRun: false,
        reports: [],
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const value = () => {
            const v = argv[++i];
            if (v === undefined || v.startsWith('--')) fail(`${a} needs a value`);
            return v;
        };
        if (a === '--base') opts.base = value();
        else if (a === '--ledger') opts.ledger = value();
        else if (a === '--root') opts.root = value();
        else if (a === '--budget-minutes') {
            const v = value();
            opts.budgetMinutes = Number(v);
            if (!/^\d+(\.\d+)?$/.test(v) || !(opts.budgetMinutes > 0)) {
                fail(`--budget-minutes needs a positive number of minutes, got ${v}`);
            }
        } else if (a === '--report') opts.reports.push(value());
        else if (a === '--dry-run') opts.dryRun = true;
        else fail(`unknown argument ${a}`);
    }
    opts.root = resolve(opts.root);
    return opts;
}

function readJson(path, what) {
    try {
        return JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
        fail(`cannot read ${what} ${path}: ${e.message}`);
    }
}

function changedRanges(root, base) {
    try {
        const diff = execFileSync(
            'git',
            ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', '--diff-filter=AM', `${base}...HEAD`],
            { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
        );
        const changed = parseDiff(diff);
        return {
            ranges: mutateRanges(changed, (t) => existsSync(resolve(root, t))),
            backendTests: changedBackendTests(changed.keys()),
        };
    } catch (e) {
        fail(`git diff against ${base} failed: ${e.message}`);
    }
}

// How long Stryker gets to stop by itself after SIGTERM before SIGKILL.
const KILL_GRACE_MS = 5000;

/**
 * Stryker for one suite. With a limit (milliseconds) it runs in a process
 * group of its own and is stopped with that group, the Jest workers it starts
 * included, if it is still running when the limit is up.
 * @param {string[]|null} [jestTests] the Jest test files to run, by default
 *   jestTestsFor; null runs the tests related to the mutated files
 * @returns {Promise<{report: object, cut: boolean, tested?: number, outOfMemory?: boolean}>}
 *   `cut` when the limit stopped it, the report then holding only the
 *   `tested` mutants that finished before the stop; `outOfMemory` when it
 *   failed after its test runner ran out of memory, none of its mutants
 *   counted then
 */
async function runStryker(root, project, mutate, limitMs = null, jestTests = jestTestsFor(project, mutate)) {
    const bin = resolve(root, 'node_modules/@stryker-mutator/core/bin/stryker.js');
    if (!existsSync(bin)) fail(`StrykerJS is not installed (${bin}); run npm install`);
    const report = resolve(root, `reports/mutation/${project}.json`);
    const events = `reports/mutation/${project}-events`;
    rmSync(report, { force: true });
    rmSync(resolve(root, events), { recursive: true, force: true });
    console.log(`\n== ${project}: mutating ${mutate.length} range(s)`);
    for (const m of mutate) console.log(`   ${m}`);
    const env = { ...process.env, MUTATION_PROJECT: project, MUTATION_EVENTS: events };
    if (JEST_SUITES.has(project) && project.startsWith('backend')) env.NODE_ENV = 'test';
    const scriptTests = existsSync(resolve(root, 'scripts/tests'))
        ? readdirSync(resolve(root, 'scripts/tests'))
              .filter((f) => f.endsWith('.test.mjs'))
              .map((f) => `scripts/tests/${f}`)
        : [];
    const tests = testsFor(project, scriptTests);
    // A bare `node --test` would run every test file it finds instead.
    if (tests && !tests.length) fail(`no node --test files to run for ${project}`);
    // Set for a tooling suite only; a Jest suite never inherits one.
    if (tests) env.MUTATION_TEST_COMMAND = `node --test ${tests.join(' ')}`;
    else delete env.MUTATION_TEST_COMMAND;
    // Set for the backend-unit and backend-changed suites only, as a JSON list
    // of repository-relative paths that stryker.config.mjs turns into Jest's
    // testMatch.
    if (jestTests) env.MUTATION_JEST_TESTS = JSON.stringify(jestTests);
    else delete env.MUTATION_JEST_TESTS;
    // Without a limit Stryker stays in our process group, so Ctrl-C in a
    // terminal reaches it as usual.
    const detached = limitMs !== null;
    let child;
    let timer = null;
    let cut = false;
    let interrupted = null;
    const killGroup = (signal) => {
        try {
            process.kill(-child.pid, signal);
        } catch {
            // The group is already gone.
        }
    };
    const stop = (signal) => {
        killGroup(signal);
        clearTimeout(timer);
        timer = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS);
    };
    // A group of its own no longer gets the terminal's Ctrl-C or the
    // runner's cancel, so pass those on.
    const onSignal = (signal) => {
        interrupted = signal;
        stop(signal);
    };
    let status;
    let signal;
    // Stryker's output is passed through as it comes and read for the
    // out-of-memory message. `tail` keeps the end of the previous chunk, so a
    // message split between two chunks is still found.
    let outOfMemory = false;
    let initialRunPassed = false;
    let gaveUp = false;
    let tail = Buffer.alloc(0);
    const watch = (to) => (chunk) => {
        to.write(chunk);
        const text = Buffer.concat([tail, chunk]);
        if (INITIAL_RUN_PASSED.test(text.toString())) initialRunPassed = true;
        if (OUT_OF_MEMORY.test(text.toString())) outOfMemory = true;
        // Stryker starts the initial run over once. The same tests in the
        // same memory run out again, so do not spend the budget on that.
        // Once mutants are being tested a restart does recover.
        if (detached && outOfMemory && !initialRunPassed && !gaveUp) {
            gaveUp = true;
            stop('SIGTERM');
        }
        tail = text.subarray(-64);
    };
    try {
        child = spawn(process.execPath, [bin, 'run', CONFIG, '--mutate', mutate.join(',')], {
            cwd: root,
            env,
            stdio: ['inherit', 'pipe', 'pipe'],
            detached,
        });
        child.stdout.on('data', watch(process.stdout));
        child.stderr.on('data', watch(process.stderr));
        if (detached) {
            timer = setTimeout(() => {
                cut = true;
                stop('SIGTERM');
            }, limitMs);
            process.on('SIGINT', onSignal);
            process.on('SIGTERM', onSignal);
        }
        [status, signal] = await once(child, 'close');
    } catch (e) {
        // spawn throws for some failures (E2BIG: the ranges do not fit in one
        // argument), and `once` rejects on the 'error' event of the others.
        fail(`cannot start Stryker (${project}): ${e.message}`);
    } finally {
        clearTimeout(timer);
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
    }
    // Processes Stryker started can outlive it; end what is left of the group.
    if (detached) killGroup('SIGKILL');
    if (interrupted) {
        console.error(`mutation-check: stopped by ${interrupted}`);
        process.exit(128 + constants.signals[interrupted]);
    }
    // Stryker writes its report at the end, so a run that was cut off has
    // none; the mutants it finished are in the event-recorder files.
    if (cut) {
        const partial = partialReport(resolve(root, events), root);
        return { report: partial.report, cut, tested: partial.tested };
    }
    // A suite too big for one test runner process says nothing about the
    // change; report it as incomplete, like a run the budget stopped.
    if (gaveUp || (status !== 0 && outOfMemory)) return { report: { files: {} }, cut, outOfMemory };
    if (status !== 0) fail(`Stryker (${project}) exited with ${status ?? signal}`);
    // Stryker writes no report when the ranges hold no mutable code.
    return { report: existsSync(report) ? readJson(report, 'Stryker report') : { files: {} }, cut };
}

/**
 * The step-summary text: the new survivors and how to resolve them, the
 * budget notice when the time budget stopped the run, the memory notice
 * for suites that ran out of memory, and the notice for a backend run
 * checked again against the backend test files the branch changes.
 */
export function summarize(fresh, accepted, stopped = null, outOfMemory = [], changedTests = null) {
    const lines = ['## Mutation check on changed lines', ''];
    if (stopped) lines.push(`**${budgetNotice(stopped)}**`, '');
    if (outOfMemory.length) lines.push(`**${memoryNotice(outOfMemory)}**`, '');
    if (changedTests) lines.push(`**${changedTestsNotice(changedTests)}**`, '');
    if (!fresh.length) {
        lines.push(
            stopped || outOfMemory.length
                ? `No new surviving mutants in the runs that finished (${accepted.length} accepted in the ledger).`
                : `No new surviving mutants (${accepted.length} accepted in the ledger).`
        );
    } else {
        lines.push(
            `${fresh.length} changed line(s) can be broken without any test failing:`,
            '',
            ...fresh.map((s) => `- ${formatSurvivor(s)}`),
            '',
            `Add a test that fails on each, or, if a survivor is equivalent or harmless, add it to \`${LEDGER}\` with a reason.`
        );
    }
    return lines.join('\n');
}

async function main(argv) {
    const started = Date.now();
    const opts = parseArgs(argv);
    const ledgerPath = resolve(opts.root, opts.ledger);
    const ledger = existsSync(ledgerPath) ? readJson(ledgerPath, 'ledger') : { survivors: [] };
    const problems = validateLedger(ledger);
    if (problems.length) fail(`${opts.ledger} is malformed:\n  ${problems.join('\n  ')}`);

    const reports = [];
    let stopped = null;
    const outOfMemory = [];
    // Whether backend-changed was queued, and the backend test files it ran
    // once that run gave a result.
    let checkingChanged = false;
    let changedTests = null;
    if (opts.reports.length) {
        for (const p of opts.reports) reports.push(readJson(resolve(opts.root, p), 'Stryker report'));
    } else {
        const { ranges, backendTests } = changedRanges(opts.root, opts.base);
        const queue = Object.keys(ranges).filter((p) => ranges[p].length);
        if (opts.dryRun) {
            console.log(JSON.stringify(ranges, null, 2));
            return;
        }
        if (!queue.length) {
            console.log(`No source lines changed against ${opts.base}; nothing to mutate.`);
            return;
        }
        const budgetMs = opts.budgetMinutes === null ? null : opts.budgetMinutes * 60_000;
        while (queue.length) {
            const project = queue.shift();
            const left = budgetMs === null ? null : started + budgetMs - Date.now();
            if (left !== null && left <= 0) {
                stopped = { minutes: opts.budgetMinutes, cut: null, skipped: [project, ...queue] };
                break;
            }
            const jestTests =
                project === 'backend-changed' ? backendTests : jestTestsFor(project, ranges[project], backendTests);
            const result = await runStryker(opts.root, project, ranges[project], left, jestTests);
            reports.push(result.report);
            // Every backend test related to a file most of the backend loads
            // is too much for one Jest process (#444). The test files the
            // branch changes are the ones it says cover the change, so check
            // the same lines against those before giving up on them.
            if (result.outOfMemory && project === 'backend' && backendTests.length) {
                ranges['backend-changed'] = ranges.backend;
                queue.unshift('backend-changed');
                checkingChanged = true;
            } else if (result.outOfMemory) outOfMemory.push(project);
            if (project === 'backend-changed' && !result.outOfMemory && !result.cut) changedTests = backendTests;
            if (result.cut) {
                stopped = { minutes: opts.budgetMinutes, cut: project, tested: result.tested, skipped: [...queue] };
                break;
            }
        }
        // The backend stays out of memory unless backend-changed gave a
        // result in its place.
        if (checkingChanged && !changedTests) outOfMemory.unshift('backend');
    }

    const { fresh, accepted } = evaluate(
        reports.flatMap((r) => survivors(r, opts.root)),
        ledger
    );
    const text = summarize(fresh, accepted, stopped, outOfMemory, changedTests);
    console.log(`\n${text}`);
    const notices = [
        ...(stopped ? [budgetNotice(stopped)] : []),
        ...(outOfMemory.length ? [memoryNotice(outOfMemory)] : []),
        ...(changedTests ? [changedTestsNotice(changedTests)] : []),
    ];
    for (const notice of notices) {
        console.log(`\n${notice}`);
        if (process.env.GITHUB_ACTIONS === 'true') console.log(`::warning::${notice}`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
        try {
            appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
        } catch {
            // The summary is a convenience; the exit status is the result.
        }
    }
    if (fresh.length) {
        console.log('\nLedger entries for these survivors, if they are accepted:');
        console.log(JSON.stringify(fresh.map(ledgerEntry), null, 4));
        process.exit(1);
    }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    await main(process.argv.slice(2));
}
