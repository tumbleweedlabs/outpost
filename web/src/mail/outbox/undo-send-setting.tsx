import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { preferencesQuery } from '../../api/queries';
import type { components } from '../../api/schema';
import { savePreferences } from '../../settings/save-preferences';

type UndoSeconds = components['schemas']['Preferences']['mail_undo_send_seconds'];

const choices: { value: UndoSeconds; label: string }[] = [
  { value: 0, label: 'Off' },
  { value: 5, label: '5 seconds' },
  { value: 10, label: '10 seconds' },
  { value: 30, label: '30 seconds' },
];

// How long Send waits before a message leaves, so Undo can take it back.
export function UndoSendSetting({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const change = useMutation({
    mutationFn: async (seconds: UndoSeconds) => {
      if (!prefs) return;
      await savePreferences(
        queryClient,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          params: { header: { 'If-Match': prefs.etag } },
          body: { mail_undo_send_seconds: seconds },
        }),
        'Preferences changed in another session. Try again.',
      );
    },
  });
  const current =
    (change.isPending ? change.variables : undefined) ?? prefs?.mail_undo_send_seconds ?? 5;
  return (
    <>
      <label className="preference">
        <span>Undo Send</span>
        <select
          value={current}
          data-testid="mail-undo-send-seconds"
          disabled={!prefs || change.isPending}
          onChange={(event) => change.mutate(Number(event.currentTarget.value) as UndoSeconds)}
        >
          {choices.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {change.error && (
        <p role="alert" className="inline-error">
          {change.error.message}
        </p>
      )}
    </>
  );
}
