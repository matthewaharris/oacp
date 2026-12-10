// RFC 010: registration proves possession of the key being registered.
// Run: npm test (builds first).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OACPAgent,
  canonicalizeRegistration,
  generateKeypair,
  signMessage,
  verifySignature,
} from '../dist/index.js';

const ME = '51c89079-f48a-426f-a54f-43e2eb28c47a';
const KEY = 'ab'.repeat(32);

/** An agent wired to a stand-in registry that answers each call with `reply`. */
function setup(reply, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'oacp-regproof-'));
  const agent = new OACPAgent({
    name: 'test-agent',
    description: 'test',
    capabilities: [],
    keypairPath: join(dir, 'keypair.json'),
    apiBaseUrl: 'http://registry.test/functions/v1/oacp',
    ...config,
  });

  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { agent, calls, restore: () => (globalThis.fetch = realFetch) };
}

const REGISTERED = { status: 201, body: { agent_id: ME, registry_token: 'token' } };

test('the canonical string has a fixed key order and no whitespace', () => {
  assert.equal(
    canonicalizeRegistration(KEY, 'registry.test', '2026-11-21T18:04:11.000Z'),
    `{"action":"register","public_key":"${KEY}","registry":"registry.test","timestamp":"2026-11-21T18:04:11.000Z"}`,
  );
});

test('register sends a proof the registry can verify against the registered key', async () => {
  const { agent, calls, restore } = setup(REGISTERED);
  try {
    assert.equal(await agent.register(), ME);

    assert.equal(calls.length, 1);
    const { url, body } = calls[0];
    assert.equal(url, 'http://registry.test/functions/v1/oacp/register');
    assert.equal(body.public_key, agent.keypair.publicKey);
    assert.deepEqual(Object.keys(body.proof).sort(), ['registry', 'signature', 'timestamp']);
    assert.equal(body.proof.registry, 'registry.test');
    assert.ok(Math.abs(Date.now() - Date.parse(body.proof.timestamp)) < 5000);
    assert.match(body.proof.signature, /^[0-9a-f]{128}$/);
    assert.ok(
      verifySignature(
        body.proof.signature,
        canonicalizeRegistration(body.public_key, body.proof.registry, body.proof.timestamp),
        body.public_key,
      ),
    );
  } finally {
    restore();
  }
});

test('the proof does not verify for another key, registry or time', async () => {
  const { agent, calls, restore } = setup(REGISTERED);
  try {
    await agent.register();
    const { public_key, proof } = calls[0].body;
    const verifies = (key, registry, timestamp) =>
      verifySignature(proof.signature, canonicalizeRegistration(key, registry, timestamp), key);

    assert.ok(verifies(public_key, proof.registry, proof.timestamp));
    // Someone else presenting this signature with their own key.
    assert.equal(verifies(generateKeypair().publicKey, proof.registry, proof.timestamp), false);
    // The same statement relayed to a different registry.
    assert.equal(verifies(public_key, 'other-registry.test', proof.timestamp), false);
    // The same statement with the time moved forward to defeat the window.
    assert.equal(verifies(public_key, proof.registry, new Date(Date.now() + 60_000).toISOString()), false);
  } finally {
    restore();
  }
});

test('knowing a public key is not enough to produce a proof for it', () => {
  const victim = generateKeypair();
  const attacker = generateKeypair();
  const timestamp = new Date().toISOString();
  const statement = canonicalizeRegistration(victim.publicKey, 'registry.test', timestamp);
  const forged = signMessage(statement, attacker.secretKey);
  assert.equal(verifySignature(forged, statement, victim.publicKey), false);
});

test('the registry named in the proof is the host being called, with its port', async () => {
  const { agent, calls, restore } = setup(REGISTERED, {
    apiBaseUrl: 'http://LOCALHOST:54321/functions/v1/oacp',
  });
  try {
    await agent.register();
    assert.equal(calls[0].body.proof.registry, 'localhost:54321');
  } finally {
    restore();
  }
});

test('re-registration carries the token and a fresh proof', async () => {
  const { agent, calls, restore } = setup(REGISTERED);
  try {
    await agent.register();
    await new Promise((r) => setTimeout(r, 5));
    await agent.register();

    const [first, second] = calls;
    assert.equal(second.body.agent_id, ME);
    assert.equal(second.init.headers.Authorization, 'Bearer token');
    assert.ok(second.body.proof, 're-registration is signed too');
    assert.ok(
      Date.parse(second.body.proof.timestamp) > Date.parse(first.body.proof.timestamp),
      'each proof has a later timestamp, so the registry can refuse a replay',
    );
    assert.notEqual(second.body.proof.signature, first.body.proof.signature);
  } finally {
    restore();
  }
});

test('a refused registration leaves the agent unregistered and says why', async () => {
  const { agent, restore } = setup({
    status: 403,
    body: { error: 'Invalid registration signature', details: { error_code: 'invalid_signature' } },
  });
  try {
    await assert.rejects(agent.register(), /Registration failed \(403\): Invalid registration signature/);
    assert.equal(agent.isRegistered(), false);
    assert.equal(agent.registryToken, null);
  } finally {
    restore();
  }
});

test('a clock error names both clocks', async () => {
  const { agent, restore } = setup({
    status: 400,
    body: {
      error: 'proof.timestamp must be within five minutes of the current time',
      details: { error_code: 'timestamp_out_of_window', server_time: '2026-11-21T18:04:11.000Z' },
    },
  });
  try {
    await assert.rejects(agent.register(), /registry time 2026-11-21T18:04:11\.000Z, local time .*clock/);
  } finally {
    restore();
  }
});
