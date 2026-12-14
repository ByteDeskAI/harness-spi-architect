export type Access = 'inspect' | 'write' | 'execute' | 'full';
export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: object;
  readonly access: Access;
  readonly _meta?: object;
}
export function permitted(access: Access, required: Access): boolean {
  return required === 'inspect' || access === 'full' || access === required;
}
export function isWriteAccess(access: Access): boolean {
  return access === 'write' || access === 'full';
}
interface Shape {
  readonly type: 'object';
  readonly required: readonly string[];
  readonly additionalProperties: false;
  readonly properties: object;
}
function shape(properties: object = {}, required: readonly string[] = []): Shape {
  return { type: 'object', properties, required, additionalProperties: false };
}
const text = { type: 'string' };
const name = { type: 'string', pattern: '^[a-z][a-z0-9-]{1,62}$' };
const named = shape({ name }, ['name']);
const fields = {
  type: 'object',
  minProperties: 1,
};
const spec = shape(
  {
    name,
    symbol: text,
    source: text,
    candidate: text,
    caller: text,
    consumers: { type: 'array', items: text },
    boundary: { enum: ['internal', 'external'] },
    timeoutMs: { type: 'integer', minimum: 1, maximum: 60000 },
    fixtures: {
      type: 'array',
      minItems: 1,
      maxItems: 100,
      items: shape({ input: fields, output: fields }, ['input', 'output']),
    },
  },
  ['name', 'symbol', 'fixtures'],
);
const rules = shape(
  {
    rules: {
      type: 'array',
      minItems: 1,
      maxItems: 128,
      items: shape({ from: text, to: text, reason: text }, ['from', 'to']),
    },
  },
  ['rules'],
);
function tool(
  name: string,
  description: string,
  inputSchema: Shape = shape(),
  access: Access = 'inspect',
): Tool {
  return {
    name: 'architect_' + name,
    description,
    inputSchema,
    access,
    ...(name === 'studio'
      ? { _meta: { ui: { resourceUri: 'ui://harness-spi-architect/studio.html' } } }
      : {}),
  };
}
export const tools: readonly Tool[] = [
  tool(
    'analyze',
    'Map dependencies, integrations, cycles and declared capabilities. Rank contract candidates without executing workspace code.',
  ),
  tool(
    'extract',
    'Infer a private draft from a TypeScript async export. Replace placeholder examples before use.',
    shape({ name, source: text, symbol: text }, ['name', 'source', 'symbol']),
  ),
  tool(
    'generate',
    'Generate a typed SDK and examples in memory from a local contract specification.',
    shape({ spec, language: { enum: ['ts', 'py', 'go', 'bridge'] } }, ['spec', 'language']),
  ),
  tool(
    'portfolio',
    'Inspect explicitly named direct child checkouts and compare contract declarations.',
    shape({ projects: { type: 'array', items: text, minItems: 1, maxItems: 16 } }, ['projects']),
  ),
  tool('map', 'Generate Mermaid dependency and context diagrams with scan warnings.'),
  tool('assess', 'Rank contract opportunities and summarize evidence and coverage.'),
  tool('design', 'Compare internal and isolated integration designs using observed source evidence.'),
  tool('catalog', 'List pinned SPI contracts and operations offline.'),
  tool('studio', 'Open an interactive dependency map and explore trust boundaries.'),
  tool(
    'document',
    'Write an offline report at .harness-spi/report.html. Refuses to overwrite.',
    shape(),
    'write',
  ),
  tool('govern', 'Check forbidden direct imports. Partial scans fail the check.', rules),
  tool('contract', 'Build a private contract and linked TCK from bounded synthetic JSON fixtures.', spec),
  tool(
    'plan',
    'Preview a guarded kernel and optional import rewrites. Review the returned planId before applying.',
    spec,
  ),
  tool(
    'apply',
    'Write a previously reviewed spec and planId in this workspace. Does not run providers.',
    shape({ spec, planId: text }, ['spec', 'planId']),
    'write',
  ),
  tool('status', 'Check kernel policy, active provider and managed file drift.', named),
  tool(
    'verify',
    'Run trusted application code and validate the active binding against synthetic cases.',
    named,
    'execute',
  ),
  tool(
    'compare',
    'Execute both trusted providers on fixtures. Use only side-effect-safe code.',
    named,
    'execute',
  ),
  tool('benchmark', 'Repeat trusted, side-effect-safe fixture runs and measure durations.', named, 'execute'),
  tool(
    'switch',
    'Compare both providers, switch the binding, test and restore if the check fails.',
    shape({ name, target: { enum: ['baseline', 'candidate'] } }, ['name', 'target']),
    'full',
  ),
  tool(
    'rollback',
    'Reverse reviewed import edits and remove unchanged generated files. Refuses drift.',
    named,
    'write',
  ),
];
