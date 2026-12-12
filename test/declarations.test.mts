import { strict as assert } from 'node:assert';
import test from 'node:test';
import { parseDeclarations } from '../lib/declarations.mts';

test('distinguishes absent declarations from an empty manifest', () => {
  assert.deepEqual(parseDeclarations(undefined), { manifest: 'absent', provides: [], consumes: [] });
  assert.deepEqual(parseDeclarations('{}'), { manifest: 'present', provides: [], consumes: [] });
});

test('projects safe declarations with exact contract locations independent of field order or nesting', () => {
  const text = [
    '{',
    '  "consumes": [{',
    '    "contract": "@team/quote@1", "contractRange": "^1.2.0", "required": false',
    '  }],',
    '  "other": {"provides": [{"contract": "unrelated@1"}]},',
    '  "provides": [',
    '    {"id": "live", "args": ["private", "}\\"contract\\": \\"decoy@1\\""],',
    '     "exec": {"contract": "nested@1"},',
    '     "contract"',
    '       : "@team/quote@1", "contractVersion": "1.3.1",',
    '     "features": ["get-quote", "quote.v2"], "transports": ["exec", "ipc"]},',
    '    {"enabled": false, "contr\\u0061ct": "quote@0.2"}',
    '  ]',
    '}',
  ].join('\r\n');
  assert.deepEqual(parseDeclarations(text), {
    manifest: 'present',
    consumes: [{ contract: '@team/quote@1', contractRange: '^1.2.0', required: false, line: 3 }],
    provides: [
      { id: 'live', contract: '@team/quote@1', contractVersion: '1.3.1', enabled: true, line: 9,
        features: ['get-quote', 'quote.v2'], transports: ['exec', 'ipc'] },
      { id: null, contract: 'quote@0.2', contractVersion: null, enabled: false, line: 12 },
    ],
  });
});

test('invalid declarations fail without exposing offending values or parser diagnostics', () => {
  const invalid = [
    '', '{"token":"private" malformed}', ' '.repeat(1_048_577),
    JSON.stringify({ consumes: [{ contract: 'quote@1', required: 'yes' }] }),
    JSON.stringify({ consumes: [{ contract: 'quote@1', contractRange: 'invalid' }] }),
    JSON.stringify({ provides: Array.from({ length: 65 }, () => ({ contract: 'quote@1' })) }),
    ...[
      { id: '../private' }, { contractVersion: 'x' }, { enabled: 'no' }, { features: 'send' },
      { features: ['quote', 3] }, { features: ['private\ntext'] }, { transports: { exec: {} } },
      { transports: ['x'.repeat(101)] }, { transports: Array.from({ length: 65 }, () => 'ipc') },
    ].map(item => JSON.stringify({ provides: [{ contract: 'quote@1', ...item }] })),
  ];
  for (const text of invalid) {
    assert.throws(() => parseDeclarations(text), { message: 'Invalid or oversized contract declarations' });
  }
});
