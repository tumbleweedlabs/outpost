import { createLocalRemindersController } from './local-reminders';
import { registerLocalRemindersFactory } from './local-reminders-seam';

/**
 * Registers Outpost's Wave 4 local-reminders controller (#1183) into the
 * local-reminders seam consumed by `MobileWorkspaceRuntime` (`OsNativePort`)
 * across signed-in sessions and background refresh wakes.
 */
export function registerDefaultLocalReminders(): () => void {
  return registerLocalRemindersFactory((context) => createLocalRemindersController(context));
}

registerDefaultLocalReminders();
