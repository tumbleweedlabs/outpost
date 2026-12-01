import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Standalone } from '../../account/standalone';
import { APIError } from '../../api/result';
import { ComposeSheet } from './compose-sheet';
import { fieldsFromDraft, getDraft } from './drafts';
import type { ComposeSession } from './store';
import './compose.css';

// A draft popped out of the docked sheet into its own browser window.
// Sending, closing or discarding closes the window.
export function ComposeWindow({ userID, draftID }: { userID: string; draftID: string }) {
  const [finished, setFinished] = useState(false);
  const { data, error } = useQuery({
    queryKey: ['mail', 'drafts', draftID],
    queryFn: () => getDraft(draftID),
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });

  useEffect(() => {
    document.title = 'New message · Outpost';
  }, []);

  if (finished) {
    return <Standalone title="This message is closed">You can close this window.</Standalone>;
  }
  if (error) {
    const gone = error instanceof APIError && error.status === 404;
    return <Standalone title={gone ? 'This draft is gone' : 'Could not open this draft'}>{gone ? 'It was sent or discarded.' : error.message}</Standalone>;
  }
  if (!data) return <Standalone title="Opening draft…" />;

  const session: ComposeSession = { key: 0, seed: { ...fieldsFromDraft(data), draft: { id: data.id, etag: data.etag } } };
  return (
    <ComposeSheet userID={userID} session={session} mode="window"
      onDone={() => {
        setFinished(true);
        window.close();
      }} />
  );
}
