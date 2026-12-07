import {
  Component,
  lazy,
  Suspense,
  type ComponentProps,
  type ComponentType,
  type ErrorInfo,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  clearChunkReloadGuard,
  isChunkLoadError,
  tryChunkReload,
  wrapChunkLoadError,
} from '../../routing/chunk-reload';
import { showToast } from './toast';

/**
 * Wraps React.lazy so a failed dynamic import (offline or post-deploy 404)
 * resets its lazy wrapper on rejection instead of caching a permanently broken
 * promise, and normalizes browser import errors into ChunkLoadError.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyComponent<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
): (props: ComponentProps<T>) => ReactElement {
  let current = lazy(wrapLoad);

  function wrapLoad() {
    return load().catch((error) => {
      current = lazy(wrapLoad);
      throw wrapChunkLoadError(error);
    });
  }

  return function LazyComponent(props: ComponentProps<T>) {
    const Target = current;
    return <Target {...props} />;
  };
}

export interface LazyBoundaryProps {
  /** Human-readable name shown in the error notice (e.g. "Drive picker"). */
  label: string;
  /** Suspense fallback while the lazy chunk downloads. Defaults to null. */
  fallback?: ReactNode;
  /** Fallback rendered in place if the chunk or overlay fails to load. Defaults to null. */
  errorFallback?: ReactNode;
  /** Changing this value clears a prior caught error so the user can retry. */
  resetKey?: unknown;
  /** Optional cleanup invoked when an error is caught (for example, closing a modal). */
  onError?: (error: unknown) => void;
  children: ReactNode;
}

interface LazyBoundaryState {
  hasError: boolean;
  lastResetKey: unknown;
}

/**
 * Local error + Suspense boundary for lazy shell widgets and feature overlays.
 *
 * When a lazy chunk fails to download after a deploy or while offline, this
 * attempts a one-shot reload via tryChunkReload(). If reload is suppressed
 * (offline, cooldown, or an active unsaved-draft unload blocker), it keeps the
 * Workspace and active Pillar intact and shows an error toast with a manual
 * Reload action instead of escalating to the full-page RouteError screen.
 */
export class LazyBoundary extends Component<LazyBoundaryProps, LazyBoundaryState> {
  state: LazyBoundaryState = {
    hasError: false,
    lastResetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(): Partial<LazyBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: LazyBoundaryProps,
    state: LazyBoundaryState,
  ): Partial<LazyBoundaryState> | null {
    if (props.resetKey !== state.lastResetKey) {
      return {
        hasError: false,
        lastResetKey: props.resetKey,
      };
    }
    return null;
  }

  componentDidCatch(error: unknown, _info: ErrorInfo) {
    if (isChunkLoadError(error)) {
      const reloaded = tryChunkReload();
      if (!reloaded) {
        showToast({
          id: 'lazy-chunk-error',
          tone: 'error',
          message: `Could not load ${this.props.label}.`,
          detail: 'Reload Outpost to get the latest version.',
          action: {
            label: 'Reload',
            run: () => {
              clearChunkReloadGuard();
              window.location.reload();
            },
          },
        });
      }
    } else {
      showToast({
        id: 'lazy-surface-error',
        tone: 'error',
        message: `Could not open ${this.props.label}.`,
      });
    }
    this.props.onError?.(error);
  }

  render() {
    if (this.state.hasError) {
      return this.props.errorFallback ?? null;
    }
    return <Suspense fallback={this.props.fallback ?? null}>{this.props.children}</Suspense>;
  }
}
