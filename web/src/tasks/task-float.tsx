/*
 * Workspace-wide floating Task List surface, phone + quick-add capture,
 * and /tasks/float pop-out window (ADR-0029, Spec #575 Stories 5–6, 8, 54–58, 89).
 *
 * Lazy-loaded by TaskFloatBar once a mount trigger activates; TaskFloatWindow
 * remains exported for the standalone /tasks/float route.
 */
export { TaskFloatSurface, TaskFloatSurface as default, type TaskFloatSurfaceProps } from './float/surface';
export { TaskFloatWindow } from './float/window';
