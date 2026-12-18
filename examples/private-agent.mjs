// Local pilot connector. One isolated state directory per installation.
// Pairing codes and message bodies arrive on stdin, never in arguments.
import { mkdir, open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { generateKeypair, PrivateNetwork, PrivateRelayError } from '../packages/oacp-sdk/dist/index.js';

async function stdin(limit) {
  if (process.stdin.isTTY) throw Error('Supply input through a pipe');
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    data += chunk;
    if (Buffer.byteLength(data) > limit) throw Error('Input too large');
  }
  return data.trim();
}
async function run() {
  const [command, dir, first, second] = process.argv.slice(2);
  if (!dir) throw Error('Expected command and state directory');
  const path = join(dir, 'private.oacp-keypair.json');
  if (command === 'pair') {
    const code = await stdin(256);
    if (!/^ln1\.[0-9a-f-]{36}\.[0-9a-f-]{36}\.[a-f0-9]{64}$/.test(code)) throw Error('Invalid code');
    const [, org, agent] = code.split('.');
    const keypair = generateKeypair();
    const origin = first || 'http://127.0.0.1:8787';
    const identity = { org, agent, keypair, origin };
    new PrivateNetwork(origin, identity); // validate before creating local state
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if ((await stat(dir)).mode & 0o077) throw Error('Use a private directory');
    const file = await open(path, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(identity));
      await file.sync();
    } finally {
      await file.close();
    }
    await PrivateNetwork.pair(origin, code, keypair);
    console.log(JSON.stringify({ org, agent, publicKey: keypair.publicKey }));
    return;
  }
  if ((await stat(path)).mode & 0o077) throw Error('Private identity file permissions required');
  const identity = JSON.parse(await readFile(path, 'utf8'));
  const net = new PrivateNetwork(identity.origin, identity);
  switch (command) {
    case 'peers':
      console.log(JSON.stringify(await net.directory(Number(first || '0'))));
      break;
    case 'watch': {
      const controller = new AbortController();
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
      const retry = () => console.error('Reconnecting to private relay');
      for await (const event of net.watch(controller.signal, retry)) {
        // A host can treat this as a reason to check its inbox, never a command.
        console.log(JSON.stringify({ event }));
      }
      break;
    }
    case 'pending':
      console.log(JSON.stringify(await net.pending(undefined, Number(first || '0'))));
      break;
    case 'ack':
      console.log(JSON.stringify({ acknowledged: await net.ack({ from: first, id: second }) }));
      break;
    case 'task':
    case 'send': {
      const body = await stdin(32768);
      if (!body) throw Error('Expected a nonempty message');
      const recipient = { id: first, publicKey: second };
      const prepared = command === 'task'
        ? await net.prepareTask(recipient, body)
        : await net.prepare(recipient, { text: body });
      console.log(JSON.stringify({ id: await net.send(prepared) }));
      break;
    }
    default:
      throw Error('Unknown command');
  }
}
run().catch((err) => {
  console.error(
    err instanceof PrivateRelayError
      ? err.message
      : err.code === 'EEXIST'
        ? 'Installation already exists. Use a new private directory.'
        : 'Private connector failed. Check input, state permissions, and relay availability.',
  );
  process.exitCode = 1;
});
