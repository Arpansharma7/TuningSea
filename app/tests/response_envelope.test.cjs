'use strict';
/* Response envelope chokepoint (Phase 4b): every {status, data} the main
 * process hands to the renderer passes through normalizeEnvelope first.
 *
 * Contract:
 *   - success (2xx) bodies are objects carrying ok:true;
 *   - failure bodies carry ok:false and a plain-language error.message;
 *   - a scalar, null, array or unparseable body never reaches a screen
 *     (it becomes a failure envelope, and a 2xx one is downgraded to 500
 *     so no screen can treat garbage as success).
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { normalizeEnvelope } = require('../response_envelope.cjs');

test('CTL-ENV-01: a canonical success envelope passes through unchanged', () => {
  const text = JSON.stringify({ ok: true, status: 'ok', jobs: [] });
  const out = normalizeEnvelope(200, text);
  assert.equal(out.status, 200);
  assert.deepEqual(out.data, { ok: true, status: 'ok', jobs: [] });
});

test('CTL-ENV-02: a canonical failure envelope passes through unchanged', () => {
  const body = { ok: false, error: { code: 'bad_json', message: 'Request body must be a JSON object.' } };
  const out = normalizeEnvelope(400, JSON.stringify(body));
  assert.equal(out.status, 400);
  assert.deepEqual(out.data, body);
});

test('CTL-ENV-03: a 404 in FastAPI detail shape becomes a plain-language failure', () => {
  const out = normalizeEnvelope(404, JSON.stringify({ detail: 'no such run' }));
  assert.equal(out.status, 404, 'HTTP status is preserved');
  assert.equal(out.data.ok, false);
  assert.equal(typeof out.data.error.message, 'string');
  assert.ok(out.data.error.message.length > 0, 'failure always has a readable message');
  assert.equal(out.data.detail, undefined, 'internal detail never reaches a screen');
});

test('CTL-ENV-04: a non-JSON error body (e.g. proxy HTML) becomes a failure envelope', () => {
  const out = normalizeEnvelope(502, '<html>bad gateway</html>');
  assert.equal(out.status, 502);
  assert.equal(out.data.ok, false);
  assert.ok(out.data.error.message.length > 0);
  assert.ok(!String(out.data).includes('<html>'), 'raw body text never reaches a screen');
});

test('CTL-ENV-05: a 2xx scalar body is a server fault, not a success', () => {
  const out = normalizeEnvelope(200, '"not an object"');
  assert.equal(out.status, 500, 'a 200 with no object is downgraded');
  assert.equal(out.data.ok, false);
  assert.ok(out.data.error.message.length > 0);
});

test('CTL-ENV-06: a 2xx object without ok:true is not treated as success', () => {
  const out = normalizeEnvelope(200, JSON.stringify({ projects: [] }));
  assert.equal(out.status, 500);
  assert.equal(out.data.ok, false);
});

test('CTL-ENV-07: a 2xx null body is a server fault', () => {
  const out = normalizeEnvelope(204, 'null');
  assert.equal(out.status, 500);
  assert.equal(out.data.ok, false);
});

test('CTL-ENV-08: a failure envelope missing its message gets a plain one', () => {
  const out = normalizeEnvelope(500, JSON.stringify({ ok: false, error: { code: 'boom' } }));
  assert.equal(out.status, 500);
  assert.equal(out.data.ok, false);
  assert.ok(out.data.error.message.length > 0, 'message filled in, not left undefined');
  assert.equal(out.data.error.code, 'boom', 'existing error fields are kept');
});

test('CTL-ENV-09: a failure whose ok flag disagrees with its status is corrected', () => {
  // A 403 body claiming ok:true must not read as success to any screen.
  const out = normalizeEnvelope(403, JSON.stringify({ ok: true, error: { message: 'Origin not allowed.' } }));
  assert.equal(out.status, 403);
  assert.equal(out.data.ok, false);
  assert.equal(out.data.error.message, 'Origin not allowed.');
});

test('CTL-ENV-10: HTTP fallback messages are plain language (no codes or internals)', () => {
  for (const [status, message] of Object.entries(require('../response_envelope.cjs').HTTP_MESSAGES)) {
    assert.equal(typeof message, 'string');
    assert.ok(message.length > 0, `status ${status} has a message`);
    assert.ok(!/\b(undefined|null|Error|Exception|Traceback)\b/.test(message), `status ${status} message is plain: ${message}`);
  }
});

test('CTL-ENV-11: an array body is never handed to a screen', () => {
  const out = normalizeEnvelope(200, '[1,2,3]');
  assert.equal(out.status, 500);
  assert.equal(out.data.ok, false);
});

test('CTL-ENV-12: fuzz - normalizeEnvelope never throws and always honors the contract', () => {
  let seed = 20261221;
  const rnd = () => { seed = (seed * 48271) % 2147483647; return seed; };
  const statuses = [200, 201, 204, 301, 400, 401, 403, 404, 413, 422, 429, 500, 502, 503, 504, 599];
  const fixed = [
    '', 'null', 'true', '42', '"str"', '[]', '[1,2]', '{}',
    '{"ok":true}', '{"ok":false}', '{"error":{}}',
    '{"error":{"message":"m"}}', '{"detail":"x"}', '{"detail":[1,2]}',
    '{"ok":false,"error":{"message":"m","code":"c"},"detail":"leak"}',
    '{"ok":true,"projects":[]}', '<html>proxy</html>', 'not json',
    '{"ok":false,"error":{"message":"m","blockers":[{"a":"b"}]}}',
    'unicode \u2713 \u{1F600}', '{"ok": ', '{}{}',
    '{"ok":true,"error":{"message":"m"}}',
  ];
  const junk = '{}[]",:nulltrudefxy0129 <>/?\\';
  for (let i = 0; i < 1000; i++) {
    const status = statuses[rnd() % statuses.length];
    let body;
    if (rnd() % 10 < 3) {
      const n = rnd() % 40;
      body = '';
      for (let k = 0; k < n; k += 1) body += junk[rnd() % junk.length];
    } else {
      body = fixed[rnd() % fixed.length];
    }
    const out = normalizeEnvelope(status, body); // must never throw
    assert.ok(Number.isInteger(out.status), `case ${i}: integer status`);
    assert.equal(typeof out.data, 'object', `case ${i}: data is an object`);
    assert.ok(out.data && !Array.isArray(out.data), `case ${i}: data is not an array/null`);
    assert.equal(typeof out.data.ok, 'boolean', `case ${i}: ok is a boolean`);
    if (out.status < 400) assert.equal(out.data.ok, true, `case ${i}: success status carries ok:true`);
    if (out.data.ok === false) {
      const err = out.data.error;
      assert.ok(err && typeof err === 'object', `case ${i}: failure has an error object`);
      assert.ok(typeof err.message === 'string' && err.message.length > 0, `case ${i}: readable message`);
      assert.ok(!('detail' in out.data), `case ${i}: detail never survives`);
      assert.ok(Object.keys(out.data).every((k) => k === 'ok' || k === 'error'), `case ${i}: failure carries only ok+error`);
    }
  }
});

test('CTL-ENV-13: 422 blockers and message survive (forms read error.message)', () => {
  const body = {
    ok: false,
    error: {
      code: 'no_adapter',
      message: 'Choose a trained model first.',
      blockers: [{ code: 'no_adapter', message: 'Choose a trained model first.' }],
    },
  };
  const out = normalizeEnvelope(422, JSON.stringify(body));
  assert.equal(out.status, 422);
  assert.equal(out.data.ok, false);
  assert.equal(out.data.error.message, 'Choose a trained model first.');
  assert.deepEqual(out.data.error.blockers, body.error.blockers);
  assert.deepEqual(Object.keys(out.data).sort(), ['error', 'ok']); // no leaked detail
});
