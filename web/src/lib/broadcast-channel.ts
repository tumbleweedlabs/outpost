export interface BroadcastChannelLike {
  readonly name?: string;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

export type BroadcastChannelFactory = (name: string) => BroadcastChannelLike | null;

export function createBroadcastChannel(name: string): BroadcastChannelLike | null {
  try {
    return typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(name) : null;
  } catch {
    return null;
  }
}

export const defaultCreateBroadcastChannel: BroadcastChannelFactory = createBroadcastChannel;
