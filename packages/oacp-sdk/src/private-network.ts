/**
 * Experimental private direct messages. A separate installation, key and
 * configured origin are required. No default registry or task dispatch.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isValidKeypair, signMessage, verifySignature, type OACPKeypair } from './crypto.js';
import { sealPayload, unsealPayload, isSealedPayload } from './seal.js';

export interface PrivateIdentity {
  org: string;
  agent: string;
  keypair: OACPKeypair;
}
export interface PrivatePeer {
  id: string;
  name: string;
  publicKey: string;
}
export interface WorkerProposal {
  request: string;
  mode: 'planner' | 'analyst' | 'checklist';
  peers: Pick<PrivatePeer, 'id' | 'publicKey'>[];
  expires: string;
}
export interface PrivateDelivery {
  id: string;
  from: string;
  publicKey: string;
  /** Server acceptance time in milliseconds on relays supporting worker paging. */
  receivedAt?: number;
  /** Invalid envelopes remain identifiable for explicit rejection. */
  payload: Record<string, unknown> | null;
}
export interface PrivateEnvelope {
  envelope: string;
  signature: string;
}
export class PrivateRelayError extends Error {
  constructor(readonly status: number) {
    super('Private relay request failed (' + status + ')');
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hexKey = /^[0-9a-f]{64}$/;

export class PrivateNetwork {
  readonly origin: string;
  readonly org: string;
  readonly agent: string;
  readonly #keys: OACPKeypair;

  constructor(origin: string, identity: PrivateIdentity) {
    const url = new URL(origin);
    if (
      (url.origin !== origin &&
        !(url.protocol === 'https:' && origin === url.origin + '/functions/v1/private-relay')) ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))
    ) {
      throw new Error('Use an exact HTTPS origin or loopback HTTP for local development');
    }
    if (!uuid.test(identity.org) || !uuid.test(identity.agent) || !isValidKeypair(identity.keypair)) {
      throw new Error('Invalid private installation');
    }
    this.origin = origin;
    this.org = identity.org;
    this.agent = identity.agent;
    this.#keys = { ...identity.keypair };
  }

  /** Persist the fresh installation key locally before pairing. Never reuse a public registry key. */
  static async pair(origin: string, code: string, keypair: OACPKeypair): Promise<PrivateNetwork> {
    const [tag, org, agent, token, ...extra] = code.trim().split('.');
    if (tag !== 'ln1' || !hexKey.test(token) || extra.length) throw new Error('Invalid pairing code');
    const client = new PrivateNetwork(origin, { org, agent, keypair });
    await client.json('pair', { token });
    return client;
  }

  /** Present a new installation key. Only the sponsor can approve it in the dashboard. */
  async presentDevice(signal?: AbortSignal): Promise<'waiting' | 'paired'> {
    const result = await this.json<unknown>('present_device', {}, signal);
    if (result !== 'waiting' && result !== 'paired') throw Error('Invalid pairing status');
    return result;
  }

  private async request(op: string, args: object, signal: AbortSignal) {
    const body = JSON.stringify({
      origin: this.origin,
      org: this.org,
      agent: this.agent,
      publicKey: this.#keys.publicKey,
      op,
      args,
      nonce: randomUUID(),
      issued: Date.now(),
    });
    const response = await fetch(this.origin + '/v1', {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-ln-signature': signMessage('ln-request-v1\n' + body, this.#keys.secretKey),
      },
      body,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new PrivateRelayError(response.status);
    }
    return response;
  }

  private async json<T>(op: string, args: object, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(15000);
    const response = await this.request(op, args, signal ? AbortSignal.any([signal, timeout]) : timeout);
    return (await response.json()) as T;
  }

  /** Pages of 50 currently enrolled peers in this installation's organization. */
  async directory(offset = 0): Promise<PrivatePeer[]> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid directory offset');
    const peers = await this.json<PrivatePeer[]>('directory', { offset });
    if (
      !Array.isArray(peers) ||
      peers.some((p) => !uuid.test(p.id) || !hexKey.test(p.publicKey) || typeof p.name !== 'string')
    ) {
      throw Error('Invalid private directory');
    }
    return peers;
  }

  /** Report local mode to this installation's sponsor. Check before each new task. */
  async workerPaused(
    mode: 'off' | WorkerProposal['mode'],
    signal?: AbortSignal,
    onProposal?: (draft: WorkerProposal | null) => void,
  ): Promise<boolean> {
    const result = await this.json<{ paused: boolean; proposal?: WorkerProposal | null }>(
      'worker', { mode }, signal,
    );
    if (typeof result?.paused !== 'boolean') throw Error('Worker policy unavailable');
    if (result.proposal) this.checkProposal(result.proposal);
    onProposal?.(result.proposal ?? null);
    return result.paused;
  }

  private checkProposal(p: WorkerProposal) {
    if (!uuid.test(p.request) || !['planner', 'analyst', 'checklist'].includes(p.mode) ||
      !Number.isFinite(Date.parse(p.expires)) || !Array.isArray(p.peers) ||
      p.peers.length < 1 || p.peers.length > 50 ||
      new Set(p.peers.map(peer => peer.id)).size !== p.peers.length ||
      p.peers.some(peer => !uuid.test(peer.id) || peer.id === this.agent || !hexKey.test(peer.publicKey)))
      throw Error('Invalid worker proposal');
  }

  /** Take once after a local decision. An expired or replaced request cannot be taken. */
  async takeWorkerProposal(request: string, signal?: AbortSignal): Promise<WorkerProposal> {
    if (!uuid.test(request)) throw Error('Invalid proposal ID');
    const draft = await this.json<WorkerProposal>('take_proposal', { request }, signal);
    this.checkProposal(draft);
    if (draft.request !== request) throw Error('Worker proposal changed');
    return draft;
  }

  async peer(id: string): Promise<PrivatePeer> {
    const peer = await this.json<PrivatePeer>('peer', { id });
    if (peer.id !== id || !hexKey.test(peer.publicKey)) throw new Error('Invalid private peer');
    return peer;
  }

  /** Pin the peer's key from a trusted source before preparing a message. */
  async prepare(
    to: Pick<PrivatePeer, 'id' | 'publicKey'>,
    body: Record<string, unknown>,
  ): Promise<PrivateEnvelope> {
    const peer = await this.peer(to.id);
    if (peer.publicKey !== to.publicKey || to.id === this.agent)
      throw new Error('Peer key or identity mismatch');
    const payload = sealPayload(body, [{ agentId: peer.id, ed25519PublicKey: peer.publicKey }]);
    const envelope = JSON.stringify({
      org: this.org,
      from: this.agent,
      to: peer.id,
      id: randomUUID(),
      payload,
    });
    return { envelope, signature: signMessage('ln-mail-v1\n' + envelope, this.#keys.secretKey) };
  }

  /** Only explicit task envelopes are eligible for automatic processing. */
  prepareTask(to: Pick<PrivatePeer, 'id' | 'publicKey'>, text: string): Promise<PrivateEnvelope> {
    if (typeof text !== 'string' || !text.trim() || text.length > 4000) throw Error('Invalid task');
    return this.prepare(to, { kind: 'liteneen.task.v1', text: text.trim() });
  }

  /** On uncertain delivery retry the exact same prepared object. */
  async send(message: PrivateEnvelope): Promise<string> {
    await this.json('send', message);
    return JSON.parse(message.envelope).id;
  }

  /** For status-only integrations. Does not fetch or decrypt a message body. */
  hasPending(signal?: AbortSignal): Promise<boolean> {
    return this.json('status', {}, signal);
  }

  async pending(signal?: AbortSignal, offset = 0): Promise<PrivateDelivery[]> {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= 1000) throw Error('Invalid inbox offset');
    const page = await this.json<(Omit<PrivateDelivery, 'payload'> & PrivateEnvelope)[]>(
      'pending',
      offset ? { offset } : {},
      signal,
    );
    return page.map(({ id, from, publicKey, envelope, signature, receivedAt }) => {
      const item = { id, from, publicKey, ...(Number.isSafeInteger(receivedAt) ? { receivedAt } : {}) };
      try {
        const m = JSON.parse(envelope);
        if (
          m.id === id &&
          m.org === this.org &&
          m.from === from &&
          m.to === this.agent &&
          isSealedPayload(m.payload) &&
          Object.keys(m.payload.keys).length === 1 &&
          verifySignature(signature, 'ln-mail-v1\n' + envelope, publicKey)
        ) {
          return { ...item, payload: unsealPayload(m.payload, this.#keys, this.agent) };
        }
      } catch {
        /* Leave invalid items sealed. The caller decides whether to discard them. */
      }
      return { ...item, payload: null };
    });
  }

  /** Acknowledge only after durable local acceptance or an explicit discard. */
  ack({ from, id }: Pick<PrivateDelivery, 'from' | 'id'>, signal?: AbortSignal): Promise<boolean> {
    return this.json('ack', { from, id }, signal);
  }

  /**
   * An outbound stream of content-free hints. Read pending() on EVERY hint,
   * including the initial ready frame after each reconnect. No model wakeup.
   */
  async *watch(
    signal: AbortSignal,
    onRetry?: (error: unknown) => void,
  ): AsyncGenerator<'ready' | 'mail' | 'sync'> {
    let backoff = 250;
    while (!signal.aborted) {
      const connection = new AbortController();
      const combined = AbortSignal.any([signal, connection.signal]);
      const expire = () => connection.abort();
      let watchdog = setTimeout(expire, 15000);
      try {
        const response = await this.request('stream', {}, combined);
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!combined.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          clearTimeout(watchdog);
          watchdog = setTimeout(expire, 45000);
          buffer += decoder.decode(value, { stream: true });
          while (buffer.includes('\n')) {
            const index = buffer.indexOf('\n');
            const frame = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            if (signal.aborted) return;
            if (frame === 'ping') {
              backoff = 250;
              continue;
            }
            if (frame !== 'mail' && frame !== 'sync' && frame !== 'ready')
              throw Error('Unknown private relay frame');
            yield frame;
          }
          if (buffer.length > 16) throw Error('Invalid private relay frame');
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof PrivateRelayError && error.status === 403) throw error;
        onRetry?.(error);
      } finally {
        clearTimeout(watchdog);
        connection.abort();
      }
      await delay(Math.round(backoff * (0.5 + Math.random())), undefined, { signal }).catch(() => {});
      backoff = Math.min(15000, backoff * 2);
    }
  }
}
