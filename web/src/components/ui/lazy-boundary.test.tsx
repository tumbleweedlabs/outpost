import { describe, expect, it, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { LazyBoundary, lazyComponent } from './lazy-boundary';
import {
  CHUNK_RELOAD_STORAGE_KEY,
  clearChunkReloadGuard,
  isChunkLoadError,
} from '../../routing/chunk-reload';
import { unloadGuardRegistry } from '../../shell/unload-guard';

vi.mock('./toast', () => ({
  showToast: vi.fn(),
}));

import { showToast } from './toast';

afterEach(() => {
  vi.clearAllMocks();
  clearChunkReloadGuard();
});

describe('LazyBoundary and lazyComponent', () => {
  it('renders children cleanly when there is no error', () => {
    const html = renderToStaticMarkup(
      <LazyBoundary label="Drive picker">
        <div>Ready</div>
      </LazyBoundary>,
    );
    expect(html).toBe('<div>Ready</div>');
  });

  it('keeps the error local, shows a reload toast, and calls onError when chunk reload is blocked by an active draft', () => {
    const release = unloadGuardRegistry.register(() => true);
    const onError = vi.fn();
    const boundary = new LazyBoundary({
      label: 'Drive picker',
      onError,
      children: null,
    });
    const chunkErr = new TypeError(
      'Failed to fetch dynamically imported module: https://example/assets/item-picker.js',
    );

    try {
      boundary.componentDidCatch(chunkErr, { componentStack: '' });
      expect(onError).toHaveBeenCalledWith(chunkErr);
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'lazy-chunk-error',
          tone: 'error',
          message: 'Could not load Drive picker.',
          action: expect.objectContaining({ label: 'Reload' }),
        }),
      );
    } finally {
      release();
    }
  });

  it('shows a non-reload notice for non-chunk errors and calls onError', () => {
    const onError = vi.fn();
    const boundary = new LazyBoundary({
      label: 'Task List',
      onError,
      children: null,
    });
    const err = new Error('Unexpected render crash');

    boundary.componentDidCatch(err, { componentStack: '' });
    expect(onError).toHaveBeenCalledWith(err);
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'lazy-surface-error',
        tone: 'error',
        message: 'Could not open Task List.',
      }),
    );
  });

  it('resets error state when resetKey changes', () => {
    const next = LazyBoundary.getDerivedStateFromProps(
      { label: 'Drive picker', resetKey: 2, children: null },
      { hasError: true, lastResetKey: 1 },
    );
    expect(next).toEqual({ hasError: false, lastResetKey: 2 });

    const unchanged = LazyBoundary.getDerivedStateFromProps(
      { label: 'Drive picker', resetKey: 2, children: null },
      { hasError: true, lastResetKey: 2 },
    );
    expect(unchanged).toBeNull();
  });

  it('wraps failed dynamic imports in ChunkLoadError and retries on subsequent loads', async () => {
    let attempts = 0;
    const loader = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new TypeError('Failed to fetch dynamically imported module: /assets/picker.js');
      }
      return { default: () => <span>Loaded</span> };
    });

    const Comp = lazyComponent(loader);
    const firstElement = Comp({}) as unknown as {
      type: { _init: (p: unknown) => unknown; _payload: unknown };
    };
    try {
      firstElement.type._init(firstElement.type._payload);
    } catch (thrown) {
      await expect(thrown).rejects.toSatisfy((err: unknown) => isChunkLoadError(err));
    }

    // After the first failure, the wrapper replaced its internal React.lazy instance
    // so a subsequent render triggers a fresh import attempt.
    const secondElement = Comp({}) as unknown as {
      type: { _init: (p: unknown) => unknown; _payload: unknown };
    };
    expect(secondElement.type).not.toBe(firstElement.type);
    try {
      secondElement.type._init(secondElement.type._payload);
    } catch (thrown) {
      await thrown;
    }
    expect(loader).toHaveBeenCalledTimes(2);
    expect(CHUNK_RELOAD_STORAGE_KEY).toBe('outpost:chunk-reload');
  });
});
