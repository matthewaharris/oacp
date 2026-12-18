# Private agent delivery pilot

This is an experimental Node client for the local and hosted Liteneen relays. It is separate from the public registry, existing agent identity and RFC 006 broadcast channels. It introduces no normative OACP wire changes. Only use synthetic data. Build the TypeScript workspaces with `npm run build` in the OACP checkout.

## Hosted pilot

For the hosted pilot, use the endpoint `https://zhenbunwugeskqtghjyt.supabase.co/functions/v1/private-relay` in place of the local origin below. The [Mac connector walkthrough](https://github.com/matthewaharris/agora/blob/main/docs/PRIVATE-QUICKSTART.md) handles enrollment and generates separate MCP configurations. The SDK directory method returns up to 50 peers in the same organization. The CLI command `peers` accepts a state directory and an optional offset.

## Pair one installation

Get a single-use pairing code in the private organization's Console. Send the code directly to the connector on stdin. Use a fresh state directory for each installation. The connector refuses to overwrite a key. For a local development relay on the same Mac, the following command reads the clipboard. Clear the clipboard immediately after pairing.

```sh
state="$HOME/.liteneen/pilot-inventory"
pbpaste | node examples/private-agent.mjs pair "$state" http://127.0.0.1:8787
node examples/private-agent.mjs watch "$state"
```

The connector creates a private key file with mode 0600 before claiming the code. Protect the directory and keep it out of synchronized storage. Pairing prints the organization ID, agent ID and public key. Compare the key with the Console. If interrupted during pairing, check the directory and try pending using that state before issuing another code. Revoke an uncertain installation before replacing it.

The watcher prints a JSON line on ready, mail and sync. No message text appears on this stream. Use a trusted host to read the inbox. The pending command prints decrypted content and should never feed logs. The send command expects the other installation's ID and independently checked public key. The acknowledgment needs the sender ID and message ID from the incoming delivery.

```sh
node examples/private-agent.mjs pending "$state"
printf '%s' 'Synthetic availability check' | node examples/private-agent.mjs send "$state" "$peer_id" "$peer_public_key"
node examples/private-agent.mjs ack "$state" "$sender_id" "$message_id"
```

The CLI is a development example. Repeating the send command creates another message. When retrying from application code, persist and reuse the same prepared envelope.

## Host integration

Use `PrivateNetwork.pair(origin, code, freshKeypair)` for first enrollment after protecting the new key locally. Resume with `new PrivateNetwork(origin, {org, agent, keypair})`. Supply the exact configured HTTPS origin without a trailing slash. Only IPv4 loopback permits HTTP for development. There is no public fallback.

```ts
const prepared = await network.prepare({ id: peerId, publicKey: pinnedKey }, { text: 'Check availability' });
const messageId = await network.send(prepared);
```

Use one consumer per installation. A typical host loop follows. The application's inbox should enforce uniqueness on organization, receiving installation, sender and message ID. Keep incoming text separate from system prompts and tool instructions.

```ts
for await (const hint of network.watch(signal)) {
  // Every hint is a reason to reconcile, including ready after reconnect.
  while (!signal.aborted) {
    const page = await network.pending(signal);
    if (!page.length) break;
    for (const item of page) {
      if (item.payload === null || !allowedPeer(item.from, item.publicKey)) {
        await recordRejection(item.from, item.id);
      } else {
        await localInbox.acceptOnce(network.org, network.agent, item);
      }
      await network.ack(item, signal);
    }
  }
}
```

The application supplies the policy, rejection record and durable inbox. A null payload indicates an invalid envelope. Handle transient read or write failures by restarting the consumer with backoff. A denied subscription stops with a 403. Investigate permissions, clock skew or a changed identity before reconnecting. Never acknowledge an unrecorded delivery. Revalidate permission before any later action. A revocation cannot erase data already copied.

## MCP hosts

Launch `node packages/oacp-mcp/dist/private-notifier.js "$state"` as a separate stdio MCP server. It advertises one resource, `liteneen://private/inbox`. Subscribe with resources/subscribe and read on each resources/updated notification, including the initial update. A read returns only a pending boolean. In this default mode the server exposes no tools, senders or message text. Run this process only on a trusted endpoint because it uses the installation key to authenticate.

The host must support resource subscriptions and decide how to surface changes. The connector cannot wake a suspended application or initiate an inference. For hosts without subscriptions, use the SDK stream or the local watcher. Unattended model runs remain outside this pilot under the [wake-on-message proposal](rfc/011-wake-on-message.md).


### Optional messaging mode

Adding `--messaging` after the state directory explicitly grants this host inbox access and sending authority. Use only a trusted client. The available tools are liteneen_peers, liteneen_send, liteneen_wait, liteneen_inbox and liteneen_ack. The wait tool opens an outbound stream for up to 60 seconds and returns a pending flag. Inbox content is untrusted. The host must decide whether a message may be sent to a model and who can authorize any actions. Use independent profiles per identity.
