import { useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import {
  CalendarDays,
  ContactRound,
  FolderOpen,
  Keyboard,
  Mail,
  NotebookPen,
  RotateCcw,
  Search,
  SquareCheckBig,
} from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery, profileQuery } from '../api/queries';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { KeyChips, keyChipText } from '../components/ui/key-chips';
import { showToast } from '../components/ui/toast';
import { keyboardLayout, refreshKeyboardLayout } from '../shortcuts/keyboard-layout';
import {
  configuredShortcuts,
  deleteLegacyShortcutAliases,
  isSharedShortcutScope,
  parseBinding,
  recordedKeyboardStroke,
  shortcuts,
  shortcutScopes,
  validateBindings,
  type PillarShortcutScope,
  type ShortcutActionId,
  type ShortcutDefinition,
  type ShortcutScope,
} from '../shortcuts/registry';
import { savePreferences } from './save-preferences';
import './shortcuts.css';

/** What each group is called on this page. */
const groupNames: Record<ShortcutScope, string> = {
  Global: 'Everywhere',
  Shell: 'Layout',
  Navigation: 'Go to',
  Email: 'Mail',
  Calendar: 'Calendar',
  Contacts: 'Contacts',
  Tasks: 'Tasks',
  Drive: 'Drive',
  Notes: 'Notes',
};

/** Each app section's icon, matching the navigation rail. */
const appIcons: Record<PillarShortcutScope, typeof Mail> = {
  Email: Mail,
  Calendar: CalendarDays,
  Contacts: ContactRound,
  Tasks: SquareCheckBig,
  Drive: FolderOpen,
  Notes: NotebookPen,
};

/** How long the recorder waits for the second key of a sequence such as Q then N. */
const sequenceWait = 1200;
const modifierKeys = new Set([
  'Control',
  'Meta',
  'Alt',
  'Shift',
  'AltGraph',
  'CapsLock',
  'Fn',
  'OS',
]);

function isApple() {
  return /Mac|iPhone|iPad/u.test(navigator.platform);
}

/**
 * A recorded key press in the registry's syntax, with Ctrl (or ⌘ on a Mac) written as mod.
 * With Alt held it names the key itself, not the character Alt made of it (Î for Option+Shift+D).
 */
function recordedStroke(event: ReactKeyboardEvent) {
  const stroke = recordedKeyboardStroke(event.nativeEvent, keyboardLayout());
  const mod = isApple() ? 'meta+' : 'ctrl+';
  return stroke.startsWith(mod) ? 'mod+' + stroke.slice(mod.length) : stroke;
}

type Recording = { id: ShortcutActionId; first?: string };

export function ShortcutSettings({ userID }: { userID: string }) {
  const options = preferencesQuery(userID);
  const { data: prefs } = useSuspenseQuery(options);
  const { data: profile } = useQuery(profileQuery);
  const queryClient = useQueryClient();
  const isAdmin = Boolean(profile?.is_admin);
  const visibleBase = isAdmin ? shortcuts : shortcuts.filter((entry) => entry.id !== 'nav.admin');
  const configured = configuredShortcuts(prefs.shortcuts, visibleBase);
  const [filter, setFilter] = useState('');
  const [recording, setRecording] = useState<Recording>();
  const [errors, setErrors] = useState<Partial<Record<ShortcutActionId, string>>>({});
  const [saving, setSaving] = useState(false);
  const [resettingAll, setResettingAll] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const resetAllButton = useRef<HTMLButtonElement>(null);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const overridden = (id: ShortcutActionId) =>
    configured.find((entry) => entry.id === id)?.binding !==
    shortcuts.find((entry) => entry.id === id)?.binding;
  const anyOverridden = configured.some(({ id }) => overridden(id));

  async function save(bindings: Record<string, string>) {
    setSaving(true);
    try {
      await savePreferences(
        queryClient,
        userID,
        await apiClient.PUT('/api/v1/me/preferences/shortcuts', {
          params: { header: { 'If-Match': prefs.etag } },
          body: { shortcuts: bindings },
        }),
        'Shortcuts changed in another session. Try again on the latest ones.',
      );
      return true;
    } catch (error) {
      showToast({
        message: 'Could not save the shortcut',
        detail: error instanceof Error ? error.message : undefined,
        tone: 'error',
      });
      return false;
    } finally {
      setSaving(false);
    }
  }

  /** Saves `binding` for one shortcut, or its default when `binding` is undefined. */
  async function change(entry: ShortcutDefinition, binding: string | undefined) {
    const base = shortcuts.find(({ id }) => id === entry.id)!.binding;
    const next = binding ?? base;
    const current = Object.fromEntries(
      configured.map(({ id, binding: value }) => [id, value]),
    ) as Record<ShortcutActionId, string>;
    const problem = parseBinding(next)
      ? validateBindings({ ...current, [entry.id]: next }, visibleBase)[entry.id]
      : 'That key can’t be used for a shortcut.';
    if (problem) {
      setErrors((all) => ({
        ...all,
        [entry.id]: (binding ? keyChipText(next) + ': ' : '') + problem,
      }));
      return;
    }
    setErrors((all) => ({ ...all, [entry.id]: undefined }));
    const normalized = parseBinding(next)!.join(' ');
    const bindings: Record<string, string> = { ...prefs.shortcuts };
    deleteLegacyShortcutAliases(bindings, entry.id);
    if (normalized === base) delete bindings[entry.id];
    else bindings[entry.id] = normalized;
    if (await save(bindings)) showToast({ message: `${entry.label}: ${keyChipText(normalized)}` });
  }

  function stopRecording() {
    window.clearTimeout(timer.current);
    setRecording(undefined);
  }

  function record(entry: ShortcutDefinition, event: ReactKeyboardEvent) {
    // Tab always moves focus, so the recorder never traps the keyboard.
    if (event.key === 'Tab') {
      stopRecording();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      stopRecording();
      return;
    }
    if (modifierKeys.has(event.key) || event.repeat || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    window.clearTimeout(timer.current);
    const first = recording?.id === entry.id ? recording.first : undefined;
    // Enter keeps a single key without waiting for a second one.
    if (event.key === 'Enter' && first) {
      stopRecording();
      void change(entry, first);
      return;
    }
    const stroke = recordedStroke(event);
    if (first) {
      stopRecording();
      void change(entry, first + ' ' + stroke);
      return;
    }
    // A key with Ctrl, ⌘ or Alt is complete; a plain key may start a sequence.
    if (/^(mod|ctrl|meta|alt)\+/u.test(stroke)) {
      stopRecording();
      void change(entry, stroke);
      return;
    }
    setRecording({ id: entry.id, first: stroke });
    timer.current = window.setTimeout(() => {
      setRecording(undefined);
      void change(entry, stroke);
    }, sequenceWait);
  }

  const query = filter.trim().toLowerCase();
  const groups = shortcutScopes
    .map((scope) => ({
      scope,
      entries: configured.filter(
        (entry) =>
          entry.scope === scope &&
          (!query ||
            [
              entry.label,
              entry.description,
              groupNames[scope],
              isSharedShortcutScope(scope) ? 'General' : '',
              keyChipText(entry.binding),
            ]
              .join(' ')
              .toLowerCase()
              .includes(query)),
      ),
    }))
    .filter(({ entries }) => entries.length > 0);
  const generalGroups = groups.filter(({ scope }) => isSharedShortcutScope(scope));
  const appGroups = groups.filter(
    (group): group is { scope: PillarShortcutScope; entries: ShortcutDefinition[] } =>
      !isSharedShortcutScope(group.scope),
  );

  function renderTable(
    scope: ShortcutScope,
    entries: readonly ShortcutDefinition[],
    hideCaption: boolean,
  ) {
    return (
      <table key={scope} className="shortcut-table" aria-label={groupNames[scope]}>
        <caption className={hideCaption ? 'sr-only' : undefined}>{groupNames[scope]}</caption>
        <tbody>
          {entries.map((entry) => {
            const listening = recording?.id === entry.id;
            const error = errors[entry.id];
            return (
              <tr key={entry.id} data-testid={'shortcut-' + entry.id}>
                <th scope="row">
                  <span>{entry.label}</span>
                  <small className="muted">{entry.description}</small>
                  {error && (
                    <small role="alert" className="inline-error shortcut-error">
                      {error}
                    </small>
                  )}
                </th>
                <td className="shortcut-keys-cell">
                  {/* Never disabled while saving, so keyboard focus stays on the row. */}
                  <button
                    type="button"
                    className="shortcut-keys"
                    data-listening={listening || undefined}
                    aria-disabled={saving || undefined}
                    aria-label={
                      listening
                        ? `Recording a shortcut for ${entry.label}. Press the keys, or Escape to cancel.`
                        : `Change shortcut for ${entry.label}, now ${keyChipText(entry.binding)}`
                    }
                    onClick={() => {
                      if (saving) return;
                      window.clearTimeout(timer.current);
                      setErrors((all) => ({ ...all, [entry.id]: undefined }));
                      if (!listening) refreshKeyboardLayout();
                      setRecording(listening ? undefined : { id: entry.id });
                    }}
                    onBlur={() => {
                      if (listening) stopRecording();
                    }}
                    onKeyDown={(event) => {
                      if (listening) record(entry, event);
                    }}
                  >
                    {listening ? (
                      recording.first ? (
                        <>
                          <KeyChips binding={recording.first} />
                          <span className="shortcut-listening">then… · Enter for one key</span>
                        </>
                      ) : (
                        <span className="shortcut-listening">Press keys · Esc to cancel</span>
                      )
                    ) : (
                      <KeyChips binding={entry.binding} />
                    )}
                  </button>
                </td>
                <td className="shortcut-reset-cell">
                  {overridden(entry.id) && (
                    <button
                      type="button"
                      className="icon-button"
                      disabled={saving}
                      aria-label={`Reset ${entry.label} to ${keyChipText(shortcuts.find(({ id }) => id === entry.id)!.binding)}`}
                      title="Reset to default"
                      onClick={(event) => {
                        // The button goes away once the default is back, so keep focus on the row's keys.
                        event.currentTarget
                          .closest('tr')
                          ?.querySelector<HTMLButtonElement>('.shortcut-keys')
                          ?.focus();
                        void change(entry, undefined);
                      }}
                    >
                      <RotateCcw size={15} aria-hidden="true" />
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    );
  }

  return (
    <div className="shortcut-settings" data-testid="shortcut-settings">
      <header className="shortcut-settings-header">
        <div className="settings-group-header">
          <h2 id="keyboard-title">Keyboard shortcuts</h2>
          {anyOverridden && (
            <button
              ref={resetAllButton}
              type="button"
              className="secondary-button"
              disabled={saving}
              onClick={() => setResettingAll(true)}
            >
              Reset all
            </button>
          )}
        </div>
        <p className="muted">
          Click a shortcut, then press the new keys. Each app can reuse a key that another app uses,
          because a shortcut only works while its app is open.
        </p>
        <p className="shortcut-keyboard-note" data-testid="shortcut-keyboard-note">
          <Keyboard size={16} aria-hidden="true" />
          Changing a shortcut needs a keyboard. Connect one, then tap a shortcut and press the new
          keys.
        </p>
        <label className="shortcut-filter">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)}
            placeholder="Filter shortcuts"
            aria-label="Filter shortcuts"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
      </header>
      {groups.length === 0 && (
        <p className="muted" role="status">
          No shortcuts match “{filter.trim()}”.
        </p>
      )}
      {generalGroups.length > 0 && (
        <section
          className="settings-group shortcut-group"
          aria-labelledby="shortcuts-general-title"
        >
          <h3 id="shortcuts-general-title" className="shortcut-group-title">
            General
          </h3>
          {generalGroups.map(({ scope, entries }) => renderTable(scope, entries, false))}
        </section>
      )}
      {appGroups.map(({ scope, entries }) => {
        const Icon = appIcons[scope];
        const titleID = `shortcuts-${scope.toLowerCase()}-title`;
        return (
          <section key={scope} className="settings-group shortcut-group" aria-labelledby={titleID}>
            <div className="shortcut-group-header">
              <Icon size={17} aria-hidden="true" />
              <h3 id={titleID} className="shortcut-group-title">
                {groupNames[scope]}
              </h3>
            </div>
            {renderTable(scope, entries, true)}
          </section>
        );
      })}
      {resettingAll && (
        <ConfirmDialog
          title="Reset all shortcuts?"
          confirmLabel="Reset all"
          message="Every shortcut goes back to its default keys."
          pending={saving}
          onConfirm={async () => {
            setErrors({});
            if (await save({})) showToast({ message: 'All shortcuts are back to their defaults' });
          }}
          close={() => {
            setResettingAll(false);
            resetAllButton.current?.focus();
          }}
        />
      )}
    </div>
  );
}
