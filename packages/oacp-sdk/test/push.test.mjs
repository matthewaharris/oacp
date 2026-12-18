import test, { after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { generateKeypair, OACPAgent, PrivateNetwork } from '../dist/index.js';

const dir = mkdtempSync(join(tmpdir(), 'oacp-push-'));
after(() => rmSync(dir, { recursive: true, force: true }));
function setup() {
  const agent = new OACPAgent({
    keypairPath: join(dir, 'agent.json'),
    name: 'push-test',
    capabilities: [],
    keypair: generateKeypair(),
    apiBaseUrl: 'https://fixture.invalid',
  });
  agent.agentId = crypto.randomUUID();
  agent.registryToken = 'fixture-token';
  const channels = [];
  agent.supabaseClient = {
    channel(name) {
      const channel = {
        name,
        on(_, filter, cb) {
          this.broadcast = cb;
          return this;
        },
        subscribe(cb) {
          this.status = cb;
          cb('SUBSCRIBED');
          return this;
        },
      };
      channels.push(channel);
      return channel;
    },
    removeChannel(channel) {
      channel.removed = true;
    },
  };
  return { agent, channels };
}

test('concurrent handlers share a channel and stops invalidate in-flight starts and stale callbacks', async () => {
  await import('@supabase/supabase-js');
  const { agent, channels } = setup();
  agent.on('*', () => {});
  agent.off('*');
  await tick();
  assert.equal(channels.length, 0);
  agent.on('*', () => {});
  agent.on('chat', () => {});
  await tick();
  assert.equal(channels.length, 1);
  assert.equal(agent.isRealtimeConnected(), true);
  await agent.shutdown();
  assert.equal(channels[0].removed, true);
  channels[0].status('SUBSCRIBED');
  assert.equal(agent.isRealtimeConnected(), false);
});

test('push uses authenticated exact lookup beyond the first page, deduplicates and respects held messages', async (t) => {
  const { agent, channels } = setup();
  const inbox = Array.from({ length: 40 }, () => ({
    message_id: crypto.randomUUID(),
    message_type: 'chat',
    sender_agent_id: crypto.randomUUID(),
    recipient_agent_id: agent.agentId,
    delivery_status: 'delivered',
    payload: { text: 'from inbox' },
  }));
  const handled = [];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls++;
    assert.equal(init.headers.Authorization, 'Bearer fixture-token');
    const params = new URL(url).searchParams;
    assert.equal(params.get('agent_id'), agent.agentId);
    const messages = inbox.filter((m) => m.message_id === params.get('message_id')).slice(0, 20);
    return Response.json({ messages, total: messages.length });
  });
  agent.on('chat', (m) => handled.push(m.payload.text));
  await tick();
  const push = (m) =>
    channels[0].broadcast({ payload: { message_id: m.message_id, text: 'untrusted hint' } });
  push(inbox[33]);
  push(inbox[33]);
  await tick();
  assert.equal(calls, 1);
  assert.deepEqual(handled, ['from inbox']);
  inbox[25].delivery_status = 'quarantined';
  push(inbox[25]);
  await tick();
  assert.deepEqual(handled, ['from inbox']);
  push(inbox[5]);
  agent.off('chat');
  agent.on('chat', () => handled.push('stale'));
  await tick();
  assert.deepEqual(handled, ['from inbox']);
  await agent.shutdown();
});

test('older registries ignoring message_id never substitute another message', async (t) => {
  const { agent } = setup();
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ messages: [{ message_id: crypto.randomUUID() }], total: 1 }),
  );
  assert.deepEqual(await agent.getMessages({ messageId: crypto.randomUUID() }), {
    messages: [],
    total: 0,
  });
});

test('private connector accepts only an explicit HTTPS origin or loopback, never follows redirects', async (t) => {
  const identity = { org: crypto.randomUUID(), agent: crypto.randomUUID(), keypair: generateKeypair() };
  for (const url of ['http://registry.invalid', 'https://example.org/v1', 'https://login@example.org']) {
    assert.throws(() => new PrivateNetwork(url, identity));
  }
  const net = new PrivateNetwork('https://example.org', identity);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://example.org/v1');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body.includes(identity.keypair.secretKey), false);
    return new Response(null, { status: 403 });
  });
  await assert.rejects(net.watch(AbortSignal.timeout(1000)).next(), { status: 403 });
});

test('private stream handles split and batched frames and never treats a heartbeat as mail', async (t) => {
  const net = new PrivateNetwork('http://127.0.0.1', {
    org: crypto.randomUUID(),
    agent: crypto.randomUUID(),
    keypair: generateKeypair(),
  });
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          start(ctrl) {
            for (const chunk of ['rea', 'dy\nping\nma', 'il\nsync\n']) ctrl.enqueue(Buffer.from(chunk));
            ctrl.close();
          },
        }),
      ),
  );
  const controller = new AbortController();
  const stream = net.watch(controller.signal);
  for (const expected of ['ready', 'mail', 'sync']) assert.equal((await stream.next()).value, expected);
  controller.abort();
  assert.ok((await stream.next()).done);
});
