'use strict';

// docs/14-mcp-integration.md repeats every tool's inputSchema as a parameter
// table. This keeps the two in step.
const fs = require('fs');
const path = require('path');
const { registerAllTools } = require('../../../../modules/mcp/toolRegistry');

const DOC_PATH = path.join(
    __dirname,
    '../../../../../docs/14-mcp-integration.md'
);

function registeredTools() {
    const tools = [];
    registerAllTools(null, { userId: 1 }, tools);
    return tools;
}

// The text under each "#### `tool_name`" heading, up to the next heading.
function documentedSections() {
    const sections = [];
    let current = null;
    for (const line of fs.readFileSync(DOC_PATH, 'utf8').split(/\r?\n/)) {
        const tool = line.match(/^#### `([a-z_]+)`$/);
        if (tool) {
            current = { name: tool[1], lines: [] };
            sections.push(current);
        } else if (/^#{1,4} /.test(line)) {
            current = null;
        } else if (current) {
            current.lines.push(line);
        }
    }
    return sections;
}

// Rows of the parameter table as "name: Yes" / "name: No" (the Required
// column), sorted. A section without a table documents no parameters.
function documentedParameters(lines) {
    let requiredColumn = -1;
    const parameters = [];
    for (const line of lines) {
        if (!line.startsWith('|')) {
            requiredColumn = -1;
            continue;
        }
        const cells = line.split('|').map((cell) => cell.trim());
        if (cells[1] === 'Parameter') {
            requiredColumn = cells.indexOf('Required');
            continue;
        }
        const name = cells[1].match(/^`(\w+)`$/);
        if (requiredColumn > 0 && name) {
            parameters.push(`${name[1]}: ${cells[requiredColumn]}`);
        }
    }
    return parameters.sort();
}

function schemaParameters({ inputSchema }) {
    const required = inputSchema.required || [];
    return Object.keys(inputSchema.properties || {})
        .map((name) => `${name}: ${required.includes(name) ? 'Yes' : 'No'}`)
        .sort();
}

describe('MCP help page', () => {
    it('has one section for each registered tool', () => {
        const documented = documentedSections().map((section) => section.name);
        const registered = registeredTools().map((tool) => tool.name);

        expect(documented.sort()).toEqual(registered.sort());
    });

    it('lists the parameters each tool takes and which are required', () => {
        const sections = new Map(
            documentedSections().map((section) => [section.name, section.lines])
        );
        const documented = {};
        const expected = {};
        for (const tool of registeredTools()) {
            documented[tool.name] = documentedParameters(
                sections.get(tool.name) || []
            );
            expected[tool.name] = schemaParameters(tool);
        }

        expect(documented).toEqual(expected);
    });
});
