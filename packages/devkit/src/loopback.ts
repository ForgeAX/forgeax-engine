import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:net';

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) =>
    server.close((error) => (error === undefined ? resolve() : reject(error))),
  );
}

/** Vite treats port zero as its default port; ask the OS for a loopback port. */
export async function materializeViteDevPort(port = 0): Promise<number> {
  return port === 0 ? probeLoopbackPort(port) : port;
}

export async function probeLoopbackPort(port: number): Promise<number> {
  const reservation = createServer();
  await once(reservation.listen(port, '127.0.0.1'), 'listening');
  const address = reservation.address();
  await closeServer(reservation);
  if (address === null || typeof address === 'string' || address.port === 0)
    throw new Error('OS did not assign an ephemeral loopback port');
  return address.port;
}

export async function readLoopbackJson(
  request: IncomingMessage,
  {
    maxBytes = Infinity,
    emptyObject = false,
  }: { maxBytes?: number | undefined; emptyObject?: boolean } = {},
): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const bytes = Buffer.concat(chunks);
  if (bytes.length > maxBytes) throw new Error('request body is too large');
  const text = bytes.toString('utf8');
  return emptyObject && text.trim().length === 0 ? {} : JSON.parse(text);
}

export function writeLoopbackJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  trailingNewline = false,
): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  const encoded = JSON.stringify(body);
  response.end(trailingNewline ? `${encoded}\n` : encoded);
}
