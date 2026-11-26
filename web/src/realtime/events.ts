import { EventSourceParserStream, type EventSourceMessage } from 'eventsource-parser/stream';

export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'closed';

interface Connection {
  signal: AbortSignal;
  lastEventID?: string;
  onOpen: () => void;
  onEvent: (event: EventSourceMessage) => void;
}

type Connect = (connection: Connection) => Promise<void>;

interface EventStreamListener {
  status: (status: ConnectionStatus) => void;
  opened: (reconnected: boolean) => void;
  event: (event: EventSourceMessage) => void;
  ended: () => void;
}

const initialDelay = 1000;
const maximumDelay = 30_000;
// A stream can send headers successfully and still drop on every attempt.
const healthyConnectionTime = 30_000;

class SessionExpired extends Error {}

export async function connectEvents({ signal, lastEventID, onOpen, onEvent }: Connection) {
  const headers = new Headers({ Accept: 'text/event-stream' });
  if (lastEventID) headers.set('Last-Event-ID', lastEventID);
  const response = await fetch('/api/v1/events', {
    headers, signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });

  if (response.status === 401 || response.status === 403) throw new SessionExpired();
  if (!response.ok || !response.body ||
      response.headers.get('Content-Type')?.split(';', 1)[0]?.trim() !== 'text/event-stream') {
    await response.body?.cancel();
    throw new Error('Workspace events unavailable');
  }
  onOpen();
  const reader = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream({ maxBufferSize: 64 * 1024 }))
    .getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) return;
      onEvent(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function startEventStream(connect: Connect, listener: EventStreamListener): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = initialDelay;
  let status: ConnectionStatus = 'connecting';
  let lastEventID: string | undefined;

  function setStatus(next: ConnectionStatus) {
    if (status === next) return;
    status = next;
    listener.status(next);
  }

  function stop() {
    controller.abort();
    clearTimeout(timer);
  }

  function expire() {
    stop();
    setStatus('closed');
    listener.ended();
  }

  async function run() {
    let connectedAt: number | undefined;
    try {
      await connect({
        signal: controller.signal,
        lastEventID,
        onOpen() {
          if (controller.signal.aborted) return;
          const reconnected = status === 'reconnecting';
          connectedAt = performance.now();
          setStatus('connected');
          listener.opened(reconnected);
        },
        onEvent(event) {
          if (controller.signal.aborted) return;
          if (event.event === 'auth.expired') {
            expire();
            return;
          }
          if (event.event === 'resync.required') lastEventID = undefined;
          else if (event.id !== undefined && /^\d+$/u.test(event.id)) lastEventID = event.id;
          listener.event(event);
        },
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof SessionExpired) {
        expire();
        return;
      }
    }
    if (controller.signal.aborted) return;
    if (connectedAt !== undefined && performance.now() - connectedAt >= healthyConnectionTime) {
      delay = initialDelay;
    }
    setStatus('reconnecting');
    timer = setTimeout(run, delay);
    delay = Math.min(maximumDelay, delay * 2);
  }

  void run();
  return stop;
}
