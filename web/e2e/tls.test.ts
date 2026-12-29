import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { startHTTPSProxy, type LocalHTTPSProxy } from './tls';

function listenHTTP(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  return once(server, 'listening').then(() => {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('HTTP server did not bind a TCP port');
    return `http://127.0.0.1:${addr.port}`;
  });
}

describe('startHTTPSProxy', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('preserves completed-body POST keepalive requests when the client closes before the upstream responds', async () => {
    let releaseUpstreamResponse!: () => void;
    const upstreamResponseGate = new Promise<void>((resolve) => {
      releaseUpstreamResponse = resolve;
    });
    let upstreamAborted = false;
    let upstreamReceived!: (info: {
      method?: string;
      url?: string;
      tabID?: string;
      body: string;
    }) => void;
    const upstreamReceivedPromise = new Promise<{
      method?: string;
      url?: string;
      tabID?: string;
      body: string;
    }>((resolve) => {
      upstreamReceived = resolve;
    });
    let upstreamFinished!: () => void;
    const upstreamFinishedPromise = new Promise<void>((resolve) => {
      upstreamFinished = resolve;
    });

    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        upstreamReceived({
          method: req.method,
          url: req.url,
          tabID:
            typeof req.headers['x-outpost-tab-id'] === 'string'
              ? req.headers['x-outpost-tab-id']
              : undefined,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        void upstreamResponseGate.then(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(204).end();
          }
          upstreamFinished();
        });
      });
      res.on('close', () => {
        if (!res.writableEnded) {
          upstreamAborted = true;
        }
      });
    });
    cleanups.push(async () => {
      const closed = once(upstream, 'close');
      upstream.close();
      upstream.closeAllConnections();
      await closed;
    });
    const upstreamURL = await listenHTTP(upstream);

    let clientDisconnected!: () => void;
    const clientDisconnectedPromise = new Promise<void>((resolve) => {
      clientDisconnected = resolve;
    });
    const proxy: LocalHTTPSProxy = await startHTTPSProxy(undefined, {
      onClientDisconnect: () => clientDisconnected(),
    });
    cleanups.push(() => proxy.close());
    proxy.setUpstream(upstreamURL);

    const proxyURL = new URL(proxy.origin);
    const socket = connect({
      host: proxyURL.hostname,
      port: Number(proxyURL.port),
      rejectUnauthorized: false,
    });
    await once(socket, 'secureConnect');

    // Send a complete POST request (matching fetch(..., { keepalive: true }) on pagehide)
    // and immediately destroy the client TLS socket before upstream responds.
    const rawRequest = [
      'POST /api/v1/auth/shared-session/closing HTTP/1.1',
      `Host: ${proxyURL.host}`,
      'X-Outpost-Tab-ID: tab-keepalive-123',
      'Content-Length: 0',
      'Connection: close',
      '',
      '',
    ].join('\r\n');
    await new Promise<void>((resolve, reject) => {
      socket.write(rawRequest, (err) => (err ? reject(err) : resolve()));
    });
    const received = await upstreamReceivedPromise;
    expect(received).toEqual({
      method: 'POST',
      url: '/api/v1/auth/shared-session/closing',
      tabID: 'tab-keepalive-123',
      body: '',
    });

    socket.destroy();
    await clientDisconnectedPromise;

    releaseUpstreamResponse();
    await upstreamFinishedPromise;
    expect(upstreamAborted).toBe(false);
  });

  it('preserves completed-body POST requests with a payload when the client closes early', async () => {
    let releaseUpstreamResponse!: () => void;
    const upstreamResponseGate = new Promise<void>((resolve) => {
      releaseUpstreamResponse = resolve;
    });
    let upstreamAborted = false;
    let upstreamReceived!: (body: string) => void;
    const upstreamReceivedPromise = new Promise<string>((resolve) => {
      upstreamReceived = resolve;
    });
    let upstreamFinished!: () => void;
    const upstreamFinishedPromise = new Promise<void>((resolve) => {
      upstreamFinished = resolve;
    });

    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        upstreamReceived(Buffer.concat(chunks).toString('utf8'));
        void upstreamResponseGate.then(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
          }
          upstreamFinished();
        });
      });
      res.on('close', () => {
        if (!res.writableEnded) {
          upstreamAborted = true;
        }
      });
    });
    cleanups.push(async () => {
      const closed = once(upstream, 'close');
      upstream.close();
      upstream.closeAllConnections();
      await closed;
    });
    const upstreamURL = await listenHTTP(upstream);

    let clientDisconnected!: () => void;
    const clientDisconnectedPromise = new Promise<void>((resolve) => {
      clientDisconnected = resolve;
    });
    const proxy = await startHTTPSProxy(undefined, {
      onClientDisconnect: () => clientDisconnected(),
    });
    cleanups.push(() => proxy.close());
    proxy.setUpstream(upstreamURL);

    const proxyURL = new URL(proxy.origin);
    const socket = connect({
      host: proxyURL.hostname,
      port: Number(proxyURL.port),
      rejectUnauthorized: false,
    });
    await once(socket, 'secureConnect');

    const payload = '{"reason":"close"}';
    const rawRequest = [
      'POST /api/v1/keepalive HTTP/1.1',
      `Host: ${proxyURL.host}`,
      'Content-Type: application/json',
      `Content-Length: ${Buffer.byteLength(payload)}`,
      'Connection: close',
      '',
      payload,
    ].join('\r\n');
    await new Promise<void>((resolve, reject) => {
      socket.write(rawRequest, (err) => (err ? reject(err) : resolve()));
    });
    expect(await upstreamReceivedPromise).toBe(payload);
    socket.destroy();
    await clientDisconnectedPromise;

    releaseUpstreamResponse();
    await upstreamFinishedPromise;
    expect(upstreamAborted).toBe(false);
  });

  it('aborts streaming POST text/event-stream responses when the client disconnects', async () => {
    let upstreamClosed!: () => void;
    const upstreamClosedPromise = new Promise<void>((resolve) => {
      upstreamClosed = resolve;
    });

    const upstream = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(': stream-open\n\n');
        res.on('close', () => {
          upstreamClosed();
        });
      });
    });
    cleanups.push(async () => {
      const closed = once(upstream, 'close');
      upstream.close();
      upstream.closeAllConnections();
      await closed;
    });
    const upstreamURL = await listenHTTP(upstream);

    const proxy = await startHTTPSProxy();
    cleanups.push(() => proxy.close());
    proxy.setUpstream(upstreamURL);

    const proxyURL = new URL(proxy.origin);
    const socket = connect({
      host: proxyURL.hostname,
      port: Number(proxyURL.port),
      rejectUnauthorized: false,
    });
    await once(socket, 'secureConnect');

    const payload = '{"jsonrpc":"2.0"}';
    const rawRequest = [
      'POST /mcp HTTP/1.1',
      `Host: ${proxyURL.host}`,
      'Accept: text/event-stream',
      'Content-Type: application/json',
      `Content-Length: ${Buffer.byteLength(payload)}`,
      '',
      payload,
    ].join('\r\n');
    socket.write(rawRequest);
    await once(socket, 'data');
    socket.destroy();

    await upstreamClosedPromise;
  });

  it('aborts incomplete POST uploads when the client disconnects before finishing the body', async () => {
    let upstreamAborted!: () => void;
    const upstreamAbortedPromise = new Promise<void>((resolve) => {
      upstreamAborted = resolve;
    });
    let upstreamHeadersArrived!: () => void;
    const upstreamHeadersArrivedPromise = new Promise<void>((resolve) => {
      upstreamHeadersArrived = resolve;
    });

    const upstream = createServer((req, res) => {
      upstreamHeadersArrived();
      req.resume();
      req.on('close', () => {
        if (!req.complete) {
          upstreamAborted();
        }
      });
      res.on('close', () => {
        if (!res.writableEnded) {
          upstreamAborted();
        }
      });
    });
    cleanups.push(async () => {
      const closed = once(upstream, 'close');
      upstream.close();
      upstream.closeAllConnections();
      await closed;
    });
    const upstreamURL = await listenHTTP(upstream);

    const proxy = await startHTTPSProxy();
    cleanups.push(() => proxy.close());
    proxy.setUpstream(upstreamURL);

    const proxyURL = new URL(proxy.origin);
    const socket = connect({
      host: proxyURL.hostname,
      port: Number(proxyURL.port),
      rejectUnauthorized: false,
    });
    await once(socket, 'secureConnect');

    const partialRequest = [
      'POST /api/v1/upload HTTP/1.1',
      `Host: ${proxyURL.host}`,
      'Content-Length: 100',
      '',
      'partial',
    ].join('\r\n');
    await new Promise<void>((resolve, reject) => {
      socket.write(partialRequest, (err) => (err ? reject(err) : resolve()));
    });
    await upstreamHeadersArrivedPromise;
    socket.destroy();

    await upstreamAbortedPromise;
  });

  it('aborts streaming SSE GET requests when the client disconnects', async () => {
    let upstreamClosed!: () => void;
    const upstreamClosedPromise = new Promise<void>((resolve) => {
      upstreamClosed = resolve;
    });

    const upstream = createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': ping\n\n');
      res.on('close', () => {
        upstreamClosed();
      });
    });
    cleanups.push(async () => {
      const closed = once(upstream, 'close');
      upstream.close();
      upstream.closeAllConnections();
      await closed;
    });
    const upstreamURL = await listenHTTP(upstream);

    const proxy = await startHTTPSProxy();
    cleanups.push(() => proxy.close());
    proxy.setUpstream(upstreamURL);

    const proxyURL = new URL(proxy.origin);
    const socket = connect({
      host: proxyURL.hostname,
      port: Number(proxyURL.port),
      rejectUnauthorized: false,
    });
    await once(socket, 'secureConnect');

    const sseRequest = [
      'GET /api/v1/events HTTP/1.1',
      `Host: ${proxyURL.host}`,
      'Accept: text/event-stream',
      '',
      '',
    ].join('\r\n');
    socket.write(sseRequest);
    await once(socket, 'data');
    socket.destroy();

    await upstreamClosedPromise;
  });

  it('aborts non-SSE GET requests when the client disconnects before response headers arrive', async () => {
    let upstreamStarted!: () => void;
    const upstreamStartedPromise = new Promise<void>((resolve) => {
      upstreamStarted = resolve;
    });
    let upstreamClosed!: () => void;
    const upstreamClosedPromise = new Promise<void>((resolve) => {
      upstreamClosed = resolve;
    });

    const upstream = createServer((req, res) => {
      req.resume();
      upstreamStarted();
      res.on('close', () => {
        if (!res.writableEnded) upstreamClosed();
      });
    });
    cleanups.push(async () => {
      const closed = once(upstream, 'close');
      upstream.close();
      upstream.closeAllConnections();
      await closed;
    });
    const upstreamURL = await listenHTTP(upstream);

    const proxy = await startHTTPSProxy();
    cleanups.push(() => proxy.close());
    proxy.setUpstream(upstreamURL);

    const proxyURL = new URL(proxy.origin);
    const socket = connect({
      host: proxyURL.hostname,
      port: Number(proxyURL.port),
      rejectUnauthorized: false,
    });
    await once(socket, 'secureConnect');

    socket.write(['GET /api/v1/slow HTTP/1.1', `Host: ${proxyURL.host}`, '', ''].join('\r\n'));
    await upstreamStartedPromise;
    socket.destroy();

    await upstreamClosedPromise;
  });

  it('destroys preserved upstream requests when proxy.close() is called', async () => {
    let upstreamStarted!: () => void;
    const upstreamStartedPromise = new Promise<void>((resolve) => {
      upstreamStarted = resolve;
    });
    let upstreamAborted!: () => void;
    const upstreamAbortedPromise = new Promise<void>((resolve) => {
      upstreamAborted = resolve;
    });
    let clientDisconnected!: () => void;
    const clientDisconnectedPromise = new Promise<void>((resolve) => {
      clientDisconnected = resolve;
    });

    const upstream = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        upstreamStarted();
      });
      res.on('close', () => {
        if (!res.writableEnded) upstreamAborted();
      });
    });
    cleanups.push(async () => {
      const closed = once(upstream, 'close');
      upstream.close();
      upstream.closeAllConnections();
      await closed;
    });
    const upstreamURL = await listenHTTP(upstream);

    const proxy = await startHTTPSProxy(undefined, {
      onClientDisconnect: () => clientDisconnected(),
    });
    proxy.setUpstream(upstreamURL);

    const proxyURL = new URL(proxy.origin);
    const socket = connect({
      host: proxyURL.hostname,
      port: Number(proxyURL.port),
      rejectUnauthorized: false,
    });
    await once(socket, 'secureConnect');

    socket.write(
      [
        'POST /api/v1/auth/shared-session/closing HTTP/1.1',
        `Host: ${proxyURL.host}`,
        'Content-Length: 0',
        'Connection: close',
        '',
        '',
      ].join('\r\n'),
    );
    await upstreamStartedPromise;
    socket.destroy();
    await clientDisconnectedPromise;

    await proxy.close();
    await upstreamAbortedPromise;
  });
});
