import type {
  RegisterTerminalWipeOptions,
  TerminalWipeCallback,
  TerminalWipeCoordinator,
  TerminalWipeEvent,
  TerminalWipeReason,
  TerminalWipeStage,
} from '../contracts';

export const WIPE_STAGE_ORDER: Readonly<Record<TerminalWipeStage, number>> = {
  credentials: 0,
  storage: 1,
  cache: 2,
  cleanup: 3,
};

interface RegisteredWipeParticipant {
  readonly callback: TerminalWipeCallback;
  readonly stage: TerminalWipeStage;
  readonly order: number;
}

export interface CreateTerminalWipeCoordinatorOptions {
  /** Optional root terminal-wipe callback invoked after all registered participants finish. */
  readonly onTerminalWipe?: TerminalWipeCallback;
}

export interface ManagedTerminalWipeCoordinator extends TerminalWipeCoordinator {
  /** Updates or clears the root terminal-wipe callback invoked after registered participants. */
  readonly setOnTerminalWipe: (callback: TerminalWipeCallback | undefined) => void;
}

/**
 * Pure, React-free terminal-wipe coordinator:
 * - Orders participants by stage (`credentials -> storage -> cache -> cleanup`)
 *   so credentials and the shared sign-in marker are always cleared first.
 * - Coalesces concurrent triggers into a single active pass while recording every
 *   observed reason in `coalescedReasons`.
 * - Runs all participants (and the optional root callback) even if one throws so
 *   no wipe step is skipped.
 */
export function createTerminalWipeCoordinator(
  options?: CreateTerminalWipeCoordinatorOptions,
): ManagedTerminalWipeCoordinator {
  const participants = new Map<string, RegisteredWipeParticipant>();
  let nextRegistrationOrder = 0;
  let rootCallback: TerminalWipeCallback | undefined = options?.onTerminalWipe;
  let activeWipe: {
    readonly promise: Promise<void>;
    readonly reasons: TerminalWipeReason[];
  } | null = null;

  const setOnTerminalWipe = (callback: TerminalWipeCallback | undefined): void => {
    rootCallback = callback;
  };

  const registerParticipant = (
    id: string,
    callback: TerminalWipeCallback,
    registerOptions?: RegisterTerminalWipeOptions,
  ): (() => void) => {
    const stage: TerminalWipeStage = registerOptions?.stage ?? 'storage';
    const order = nextRegistrationOrder++;
    participants.set(id, { callback, stage, order });
    return () => {
      if (participants.get(id)?.callback === callback) {
        participants.delete(id);
      }
    };
  };

  const triggerWipe = (event: TerminalWipeEvent): Promise<void> => {
    if (activeWipe) {
      if (!activeWipe.reasons.includes(event.reason)) {
        activeWipe.reasons.push(event.reason);
      }
      return activeWipe.promise;
    }

    const reasons: TerminalWipeReason[] = [event.reason];
    const run = (async () => {
      const ordered = [...participants.values()].sort(
        (a, b) => WIPE_STAGE_ORDER[a.stage] - WIPE_STAGE_ORDER[b.stage] || a.order - b.order,
      );

      const errors: unknown[] = [];
      for (const participant of ordered) {
        try {
          await participant.callback({
            ...event,
            coalescedReasons: [...reasons],
          });
        } catch (error) {
          errors.push(error);
        }
      }

      if (rootCallback) {
        try {
          await rootCallback({
            ...event,
            coalescedReasons: [...reasons],
          });
        } catch (error) {
          errors.push(error);
        }
      }

      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Multiple errors occurred during terminal wipe.');
      }
    })().finally(() => {
      activeWipe = null;
    });

    activeWipe = { promise: run, reasons };
    return run;
  };

  return { triggerWipe, registerParticipant, setOnTerminalWipe };
}
