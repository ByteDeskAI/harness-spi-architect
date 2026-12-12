import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analyze } from '../lib/analysis.mts';
import { embedAnalysis, placeholder } from '../studio/embed.mts';
import { isSnapshot } from '../studio/model.ts';

const html = readFileSync(new URL('../studio/index.html', import.meta.url), 'utf8');

test('Studio accepts a real analysis and rejects malformed view models', () => {
  const sample = analyze(import.meta.dirname);
  assert.ok(sample.files.length > 0);
  assert.equal(isSnapshot(sample), true);
  assert.equal(isSnapshot({ ...sample, edges: [{ kind: 'local', from: 'a', to: 'b', line: 'wrong' }] }), false);
  assert.equal(isSnapshot({ ...sample, recommendations: [{ id: 'a', title: 'b', score: 1, rationale: '', evidence: [null] }] }), false);
  assert.equal(isSnapshot({ ...sample, files: [null] }), false);
  assert.equal(isSnapshot(null), false);
});

test('Studio export treats embedded data as inert JSON, including script terminators and replacement tokens', () => {
  const hostile = { label: '</ScRiPt><script>throw 1</script> $& $1 & $\' <!--' };
  const rendered = embedAnalysis(html, hostile);
  assert.ok(!rendered.includes(hostile.label));
  assert.equal(rendered.match(/<\/script>/gi)?.length, 2);
  const contents = /<script id="snapshot" type="application\/json">([^<]*)<\/script>/.exec(rendered)?.[1];
  assert.ok(contents);
  assert.deepEqual(JSON.parse(contents), hostile);
  assert.throws(() => embedAnalysis(rendered, {}), /one empty/);
  assert.throws(() => embedAnalysis(placeholder + placeholder, {}), /one empty/);
});

test('published Studio asset is offline and its CSP hashes match exact executable and stylesheet bytes', () => {
  assert.ok(html.includes("default-src 'none'"));
  assert.doesNotMatch(html, /<(?:script|img|link)\s+[^>]*(?:src|href)=/i);
  for (const kind of ['script', 'style']) {
    const text = new RegExp('<' + kind + '>([\\s\\S]*?)</' + kind + '>').exec(html)?.[1];
    assert.ok(text);
    const digest = createHash('sha256').update(text).digest('base64');
    assert.ok(html.includes(kind + "-src 'sha256-" + digest + "'"));
  }
});
