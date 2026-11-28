// The Workspace event stream is shared by every pillar. An open editor only
// needs signals for its own item, Note Folder membership, and reconnection.
const noteRefresh = new EventTarget();

type NoteRefresh = { userID: string; itemID?: string; reconnect?: boolean };

export function notifyNoteRefresh(detail: NoteRefresh) {
  noteRefresh.dispatchEvent(new CustomEvent<NoteRefresh>('refresh', { detail }));
}

export function listenForNoteRefresh(userID: string, itemID: string, refresh: (reconnect: boolean) => void) {
  const listener = (event: Event) => {
    const signal = (event as CustomEvent<NoteRefresh>).detail;
    if (signal.userID === userID && (!signal.itemID || signal.itemID === itemID)) {
      refresh(Boolean(signal.reconnect));
    }
  };
  noteRefresh.addEventListener('refresh', listener);
  return () => noteRefresh.removeEventListener('refresh', listener);
}
