import { ListEnd, type PagedList } from '../components/ui/list-end';

export type { PagedList };

/**
 * The end of an Email list. Thin wrapper over `ListEnd` preserving Mail's
 * error copy and `.mail-list-end` class hook.
 */
export function MailListEnd({
  list,
  loading,
  end,
}: {
  list: PagedList;
  loading: string;
  end: string | undefined;
}) {
  return (
    <ListEnd
      list={list}
      loading={loading}
      error="Older mail could not be loaded."
      end={end}
      className="mail-list-end"
    />
  );
}
