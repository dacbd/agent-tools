import { createServer, type Socket } from 'node:net';

/**
 * As much of Redis as Argo CD needs: a cache and publish/subscribe. Argo CD
 * keeps the state of applications there, and does not work without it.
 */
export async function startRedis(): Promise<{ port: number; stop(): void }> {
  const values = new Map<string, Buffer>();
  const subscribers = new Map<string, Set<Socket>>();
  const sockets = new Set<Socket>();

  function run(socket: Socket, [command, ...args]: Buffer[]): string | Buffer {
    const names = args.map(String);
    const [key = ''] = names;
    switch (command?.toString().toUpperCase()) {
      case 'PING':
        return '+PONG\r\n';
      case 'GET':
        return bulk(values.get(key));
      case 'SET': {
        if (names.slice(2).some((option) => option.toUpperCase() === 'NX') && values.has(key))
          return '$-1\r\n';
        values.set(key, args[1] ?? Buffer.alloc(0));
        return '+OK\r\n';
      }
      case 'DEL':
        return `:${names.filter((name) => values.delete(name)).length}\r\n`;
      case 'EXISTS':
        return `:${names.filter((name) => values.has(name)).length}\r\n`;
      case 'RENAME': {
        const value = values.get(key);
        if (!value) return '-ERR no such key\r\n';
        values.delete(key);
        values.set(names[1] ?? '', value);
        return '+OK\r\n';
      }
      case 'EXPIRE':
        return `:${values.has(key) ? 1 : 0}\r\n`;
      case 'SUBSCRIBE':
        return Buffer.concat(
          names.map((channel, index) => {
            subscribers.set(channel, (subscribers.get(channel) ?? new Set()).add(socket));
            return Buffer.from(`*3\r\n${text('subscribe')}${text(channel)}:${index + 1}\r\n`);
          }),
        );
      case 'UNSUBSCRIBE':
        for (const channel of names) subscribers.get(channel)?.delete(socket);
        return `*3\r\n${text('unsubscribe')}${text(key)}:0\r\n`;
      case 'PUBLISH': {
        const receivers = subscribers.get(key) ?? new Set();
        const message = Buffer.concat([
          Buffer.from(`*3\r\n${text('message')}${text(key)}`),
          Buffer.from(bulk(args[1])),
        ]);
        for (const receiver of receivers) receiver.write(message);
        return `:${receivers.size}\r\n`;
      }
      default:
        // Clients probe for newer features and carry on without them.
        return `-ERR unknown command '${command}'\r\n`;
    }
  }

  const server = createServer((socket) => {
    sockets.add(socket);
    let pending: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (let parsed = parse(pending); parsed; parsed = parse(pending)) {
        pending = pending.subarray(parsed.length);
        socket.write(run(socket, parsed.command));
      }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
      for (const receivers of subscribers.values()) receivers.delete(socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('No port');
  return {
    port: address.port,
    stop() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

function text(value: string): string {
  return `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
}

function bulk(value: Buffer | undefined): Buffer {
  if (!value) return Buffer.from('$-1\r\n');
  return Buffer.concat([Buffer.from(`$${value.length}\r\n`), value, Buffer.from('\r\n')]);
}

/** Reads one command, an array of strings, if all of it has arrived. */
function parse(input: Buffer): { command: Buffer[]; length: number } | undefined {
  let offset = 0;
  const readNumber = () => {
    const end = input.indexOf('\r\n', offset);
    if (end < 0) return undefined;
    const value = Number(input.toString('latin1', offset + 1, end));
    offset = end + 2;
    return value;
  };
  const count = readNumber();
  if (count === undefined) return undefined;
  const command: Buffer[] = [];
  for (let index = 0; index < count; index++) {
    const length = readNumber();
    if (length === undefined || input.length < offset + length + 2) return undefined;
    command.push(input.subarray(offset, offset + length));
    offset += length + 2;
  }
  return { command, length: offset };
}
