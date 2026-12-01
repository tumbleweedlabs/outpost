import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { ActionError, Field, submit, SubmitButton, useAction } from '../account/controls';
import { configuredShortcuts, parseBinding, shortcuts, shortcutScopes, validateBindings } from '../shortcuts/registry';
import type { ShortcutActionId } from '../shortcuts/registry';
import { savePreferences } from './save-preferences';

type Draft = { etag: string; overrides: Partial<Record<ShortcutActionId, string>> };

export function ShortcutSettings({ userID }: { userID: string }) {
  const options = preferencesQuery(userID);
  const { data: prefs } = useSuspenseQuery(options);
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Draft>();
  const [notice, setNotice] = useState('');
  const action = useAction();
  const configured = configuredShortcuts(prefs.shortcuts);
  const groups = shortcutScopes
    .map((scope) => ({ scope, entries: configured.filter((entry) => entry.scope === scope) }))
    .filter(({ entries }) => entries.length > 0);
  const problems = validateBindings(draft?.overrides ?? {});
  const stale = draft && draft.etag !== prefs.etag;

  function save(bindings: Record<string, string>, etag: string) {
    setNotice('');
    void action.run(async () => {
      await savePreferences(queryClient, userID,
        await apiClient.PUT('/api/v1/me/preferences/shortcuts', {
          params: { header: { 'If-Match': etag } }, body: { shortcuts: bindings },
        }),
        'Shortcuts changed in another session. Review the latest saved shortcuts before trying again.',
      );
      setDraft(undefined);
      setNotice('Shortcuts saved.');
    });
  }

  return (
    <section className="settings-group" aria-labelledby="keyboard-title" data-testid="shortcut-settings">
      <h2 id="keyboard-title">Keyboard shortcuts</h2>
      <p>Use a key such as <kbd>/</kbd>, a combination such as <kbd>mod+k</kbd>, or two keys in sequence such as <kbd>g e</kbd>. <kbd>mod</kbd> means Ctrl or Command. Shortcuts in different pillars can share a key, and only work while that pillar is open.</p>
      <form className="account-form shortcut-form" method="post" aria-labelledby="keyboard-title" onSubmit={submit(() => {
        if (!draft || stale || Object.keys(problems).length) return;
        const bindings = { ...prefs.shortcuts };
        for (const { id, binding } of shortcuts) {
          const normalized = parseBinding(draft.overrides[id] ?? binding)!.join(' ');
          if (normalized === binding) delete bindings[id];
          else bindings[id] = normalized;
        }
        save(bindings, draft.etag);
      })}>
        {groups.map(({ scope, entries }) => (
          <fieldset key={scope} className="shortcut-fieldset">
            <legend>{scope}</legend>
            {entries.map(({ id, label, binding }) => (
              <Field key={id} name={id} label={label} value={draft?.overrides[id] ?? binding} disabled={action.pending}
                aria-invalid={Boolean(draft && problems[id])} hint={draft ? problems[id] : undefined}
                autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={128}
                onChange={(event) => {
                  setNotice('');
                  const startingBindings = draft?.overrides ?? Object.fromEntries(configured.map(({ id, binding }) => [id, binding]));
                  setDraft({ etag: draft?.etag ?? prefs.etag, overrides: { ...startingBindings, [id]: event.currentTarget.value } });
                }} />
            ))}
          </fieldset>
        ))}
        {stale && <p role="alert">Preferences changed while you were editing. Reload saved shortcuts to continue.</p>}
        <div className="account-actions">
          <SubmitButton pending={action.pending} disabled={!draft || stale || Object.keys(problems).length > 0}>Save shortcuts</SubmitButton>
          {draft && <button type="button" className="secondary-button" disabled={action.pending}
            onClick={() => { setDraft(undefined); action.clearError(); }}>{stale ? 'Reload saved shortcuts' : 'Discard edits'}</button>}
          <button type="button" className="secondary-button" disabled={action.pending || !draft && !Object.keys(prefs.shortcuts ?? {}).length}
            onClick={() => save({}, prefs.etag)}>Reset to defaults</button>
        </div>
        <ActionError error={action.error} />
        {notice && <p role="status">{notice}</p>}
      </form>
    </section>
  );
}
