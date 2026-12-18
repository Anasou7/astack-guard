import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { validateSessionId, resolveDataDir, runHook } from '../lib/hookio.mjs';

function makeStream(text) {
  return Readable.from([Buffer.from(text, 'utf8')]);
}

function makeSink() {
  let buf = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString('utf8');
      cb();
    },
  });
  return { stream, text: () => buf };
}

test('validateSessionId accepts safe ids and rejects path traversal', () => {
  assert.equal(validateSessionId('sess_123-abc'), 'sess_123-abc');
  assert.equal(validateSessionId('00000000-0000-4000-8000-0000000000aa'), '00000000-0000-4000-8000-0000000000aa');
  assert.equal(validateSessionId('../escape'), null);
  assert.equal(validateSessionId('a/b'), null);
  assert.equal(validateSessionId('a\\b'), null);
  assert.equal(validateSessionId('has space'), null);
  assert.equal(validateSessionId(''), null);
  assert.equal(validateSessionId(null), null);
});

test('resolveDataDir prefers CLAUDE_PLUGIN_DATA and falls back to tmpdir', () => {
  assert.equal(resolveDataDir({ CLAUDE_PLUGIN_DATA: 'C:\\custom\\data' }), 'C:\\custom\\data');
  assert.match(resolveDataDir({}), /astack-guard$/);
});

test('runHook fails open on malformed JSON stdin', async () => {
  const out = makeSink();
  const err = makeSink();
  let called = false;
  await runHook(
    'test-hook',
    () => { called = true; return { ok: true }; },
    { env: {}, stdin: makeStream('{not valid json'), stdout: out.stream, stderr: err.stream },
  );
  assert.equal(called, false);
  assert.equal(out.text(), '');
  assert.match(err.text(), /aStack Guard test-hook:/);
  assert.equal(process.exitCode, 0);
});

test('runHook fails open when handler throws', async () => {
  const out = makeSink();
  const err = makeSink();
  await runHook(
    'test-hook',
    () => { throw new Error('boom\nmultiline'); },
    { env: {}, stdin: makeStream('{"session_id":"s1"}'), stdout: out.stream, stderr: err.stream },
  );
  assert.equal(out.text(), '');
  assert.match(err.text(), /aStack Guard test-hook: boom multiline/);
  assert.equal(process.exitCode, 0);
});

