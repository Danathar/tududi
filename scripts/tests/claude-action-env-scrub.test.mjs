// The agent behind anthropics/claude-code-action reads text that strangers can
// write and can run the project's tests. CLAUDE_CODE_SUBPROCESS_ENV_SCRUB
// removes the Anthropic credential from the environment of the commands it
// starts (GitHub tokens stay). This pins it on every step that runs the action.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKFLOWS = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '.github',
    'workflows'
);

// One entry per step, comment lines dropped so a commented-out setting does
// not count.
const agentSteps = readdirSync(WORKFLOWS)
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) =>
        readFileSync(path.join(WORKFLOWS, name), 'utf8')
            .split('\n')
            .filter((line) => !line.trimStart().startsWith('#'))
            .join('\n')
            .split(/^(?= {6}- )/m)
            .filter((step) =>
                /uses:\s*anthropics\/claude-code-action@/.test(step)
            )
            .map((step) => ({ name, step }))
    );

test('every Claude action step scrubs credentials from subprocesses', () => {
    assert.deepEqual(agentSteps.map(({ name }) => name).sort(), [
        'ai-fix.yml',
        'claude.yml',
    ]);
    for (const { name, step } of agentSteps) {
        assert.match(
            step,
            /^ {8}env:\n(?: {10}.*\n)*? {10}CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1'$/m,
            `${name} does not set the scrub on its Claude action step`
        );
    }
});
