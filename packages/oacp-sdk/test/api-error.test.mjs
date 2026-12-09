// A failed registry call must say which fields failed, not only that
// validation failed. Run: npm test (builds first).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OACPAgent, OACPApiError } from '../dist/index.js';

test('the message names each failed field', () => {
  const err = new OACPApiError('Send failed', 400, {
    error: 'Validation failed',
    details: {
      validation_errors: [
        { field: 'payload.text', message: 'payload.text must be a string' },
        { field: 'recipient_agent_id', message: 'must be a UUID' },
      ],
    },
  });
  assert.equal(
    err.message,
    'Send failed (400): Validation failed: payload.text: payload.text must be a string; recipient_agent_id: must be a UUID',
  );
});

test('status, details and error code are kept', () => {
  const details = { error_code: 'sender_blocked', retry: false };
  const err = new OACPApiError('Send failed', 403, { error: 'Blocked', details });
  assert.equal(err.status, 403);
  assert.equal(err.errorCode, 'sender_blocked');
  assert.deepEqual(err.details, details);
  assert.equal(err.message, 'Send failed (403): Blocked');
  assert.ok(err instanceof Error);
});

test('an answer with no details reads as before', () => {
  const err = new OACPApiError('Send failed', 500, { error: 'Internal error' }, ' (hint)');
  assert.equal(err.message, 'Send failed (500): Internal error (hint)');
  assert.equal(err.details, undefined);
  assert.equal(err.errorCode, undefined);
});

test('validation errors of an unexpected shape are still shown', () => {
  const err = new OACPApiError('Send failed', 400, {
    error: 'Validation failed',
    details: { validation_errors: ['bare string', { message: 'no field' }, { odd: 1 }] },
  });
  assert.equal(err.message, 'Send failed (400): Validation failed: bare string; no field; {"odd":1}');
});

test('send() throws it with the registry\'s validation errors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oacp-api-error-'));
  const agent = new OACPAgent({
    name: 'api-error-test',
    capabilities: ['test'],
    keypairPath: join(dir, 'keypair.json'),
    apiBaseUrl: 'http://registry.invalid',
  });
  // Stand in for a registered agent without calling a registry.
  agent.agentId = '51c89079-f48a-426f-a54f-43e2eb28c47a';
  agent.registryToken = 'test-token';

  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/messages/send')) {
      return new Response(JSON.stringify({
        error: 'Validation failed',
        details: { validation_errors: [{ field: 'payload', message: 'payload must be an object' }] },
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
  };

  await assert.rejects(
    () => agent.send('9f78eac6-ab4d-4385-a9c9-049f844e6991', { action: 'translate' }),
    (err) => {
      assert.ok(err instanceof OACPApiError);
      assert.equal(err.status, 400);
      assert.match(err.message, /payload: payload must be an object/);
      return true;
    },
  );
});
