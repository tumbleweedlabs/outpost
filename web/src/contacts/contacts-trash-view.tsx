import { ArrowLeft, BookUser, RotateCcw, Tags, Trash2, UserRound } from 'lucide-react';
import { useState } from 'react';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { IconButton } from '../components/ui/icon-button';
import { PillarBar } from '../shell/pillar-frame';

export interface TrashedContactSummary {
  id: string;
  address_book_id: string;
  address_book_name: string;
  display_name: string;
  first_name?: string;
  last_name?: string;
  organization?: string;
  has_photo?: boolean;
  deleted_at: string;
}

export interface TrashedContactDetail extends TrashedContactSummary {
  title?: string;
  nickname?: string;
  birthday?: string;
  notes?: string;
  emails?: Array<{ value: string; type?: string }>;
  phones?: Array<{ value: string; type?: string }>;
  addresses?: Array<{
    street?: string;
    city?: string;
    region?: string;
    postal_code?: string;
    country?: string;
    type?: string;
  }>;
  urls?: Array<{ value: string; type?: string }>;
  groups?: Array<{ id: string; name: string }>;
}

function formatDeletedDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(date);
  } catch {
    return iso.slice(0, 10);
  }
}

export function ContactsTrashListPane({
  items,
  selectedID,
  retentionDays,
  phone,
  loading,
  error,
  hasNextPage,
  fetchingNextPage,
  pendingEmptyTrash,
  busy,
  onRetry,
  onLoadMore,
  onSelect,
  onOpenLists,
  onEmptyTrash,
}: {
  items: readonly TrashedContactSummary[];
  selectedID: string;
  retentionDays: number;
  phone: boolean;
  loading: boolean;
  error: Error | null;
  hasNextPage: boolean;
  fetchingNextPage: boolean;
  pendingEmptyTrash: boolean;
  busy: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
  onSelect: (id: string) => void;
  onOpenLists: () => void;
  onEmptyTrash: () => Promise<void>;
}) {
  const [confirmEmpty, setConfirmEmpty] = useState(false);

  return (
    <section className="contacts-list contacts-trash-list-pane" aria-label="Contacts Trash">
      <PillarBar className="contacts-list-bar">
        {phone && (
          <IconButton icon={BookUser} label="Address Books" onClick={onOpenLists} />
        )}
        <h2 className="contacts-bar-title">Trash</h2>
        {items.length > 0 && (
          <button
            type="button"
            className="secondary-button contacts-empty-trash-btn"
            data-tone="danger"
            data-testid="contacts-empty-trash"
            disabled={busy || pendingEmptyTrash}
            onClick={() => setConfirmEmpty(true)}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>Empty Trash</span>
          </button>
        )}
      </PillarBar>

      <div className="contacts-list-body contacts-trash-list-body">
        <p className="contacts-trash-note">
          Items in Trash are permanently deleted after {retentionDays} days.
        </p>

        {loading && <p className="contacts-trash-empty" role="status">Loading Trash…</p>}
        {error && (
          <div className="contacts-trash-empty" role="alert">
            <p>Could not load Trash.</p>
            <button type="button" className="secondary-button" onClick={onRetry}>
              Try again
            </button>
          </div>
        )}
        {!loading && !error && items.length === 0 && (
          <div className="contacts-trash-empty" data-testid="contacts-trash-empty">
            <Trash2 size={28} strokeWidth={1.5} aria-hidden="true" />
            <p>Trash is empty.</p>
          </div>
        )}
        {!loading && !error && items.length > 0 && (
          <div className="contacts-trash-scroll">
            <ul className="contacts-trash-list" data-testid="contacts-trash-list">
              {items.map((item) => {
                const name = item.display_name.trim() || '(No name)';
                const selected = item.id === selectedID;
                const deletedLabel = formatDeletedDate(item.deleted_at);
                const subtitle = [item.organization, item.address_book_name, deletedLabel ? `Deleted ${deletedLabel}` : '']
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <li key={item.id} data-testid={`contacts-trash-row-${item.id}`}>
                    <button
                      type="button"
                      className="contacts-trash-item"
                      aria-current={selected ? 'true' : undefined}
                      onClick={() => onSelect(item.id)}
                    >
                      <span className="contacts-trash-item-name">{name}</span>
                      {subtitle && <span className="contacts-trash-item-meta">{subtitle}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
            {hasNextPage && (
              <div className="contacts-trash-load-more">
                <button
                  type="button"
                  className="secondary-button"
                  data-testid="contacts-trash-load-more"
                  disabled={fetchingNextPage}
                  onClick={onLoadMore}
                >
                  {fetchingNextPage ? 'Loading…' : 'Load more'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {confirmEmpty && (
        <ConfirmDialog
          title="Empty Contacts Trash?"
          message="Every contact in Contacts Trash will be permanently deleted. This cannot be undone."
          confirmLabel="Empty Trash"
          destructive
          pending={pendingEmptyTrash}
          testID="contacts-empty-trash-confirm"
          onConfirm={async () => {
            try {
              await onEmptyTrash();
              setConfirmEmpty(false);
            } catch {
              // Caller displays error toast.
            }
          }}
          close={() => setConfirmEmpty(false)}
        />
      )}
    </section>
  );
}

export function ContactsTrashDetailPane({
  detail,
  loading,
  error,
  phone,
  pendingRestore,
  pendingPermanentDelete,
  onBack,
  onRestore,
  onPermanentDelete,
}: {
  detail?: TrashedContactDetail;
  loading: boolean;
  error: Error | null;
  phone: boolean;
  pendingRestore: boolean;
  pendingPermanentDelete: boolean;
  onBack: () => void;
  onRestore: (detail: TrashedContactDetail) => void;
  onPermanentDelete: (detail: TrashedContactDetail) => Promise<void>;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const busy = pendingRestore || pendingPermanentDelete;

  const title = detail?.display_name.trim() || '(No name)';
  const deletedLabel = detail ? formatDeletedDate(detail.deleted_at) : '';

  return (
    <section className="contacts-detail" aria-label="Trashed contact details" data-testid="contacts-trash-detail">
      <PillarBar className="contacts-detail-bar">
        {phone && detail && (
          <IconButton icon={ArrowLeft} label="Back to Trash" onClick={onBack} />
        )}
        {detail && (
          <div className="contacts-trash-detail-actions">
            <button
              type="button"
              className="primary-button"
              data-testid="contacts-trash-restore"
              disabled={busy}
              onClick={() => onRestore(detail)}
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>Restore</span>
            </button>
            <button
              type="button"
              className="secondary-button"
              data-tone="danger"
              data-testid="contacts-trash-delete-permanent"
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={14} aria-hidden="true" />
              <span>Delete permanently</span>
            </button>
          </div>
        )}
      </PillarBar>

      <div className="contacts-detail-body">
        {loading && <p className="contacts-trash-empty" role="status">Loading contact…</p>}
        {error && <p className="contacts-trash-empty" role="alert">Could not load this trashed contact.</p>}
        {!loading && !error && !detail && (
          <div className="contacts-empty">
            <UserRound size={32} strokeWidth={1.5} aria-hidden="true" />
            <p>Select a trashed contact to preview it before restoring or deleting permanently.</p>
          </div>
        )}
        {!loading && !error && detail && (
          <article className="contacts-trash-card">
            <header className="contacts-trash-card-header">
              <h1>{title}</h1>
              {(detail.title || detail.organization) && (
                <p className="contacts-trash-card-org">
                  {[detail.title, detail.organization].filter(Boolean).join(' · ')}
                </p>
              )}
              <p className="contacts-trash-card-status">
                <span>In Trash</span>
                {detail.address_book_name && <span>· From {detail.address_book_name}</span>}
                {deletedLabel && <span>· Deleted {deletedLabel}</span>}
              </p>
            </header>

            {detail.groups && detail.groups.length > 0 && (
              <div className="contacts-trash-groups">
                <span className="contacts-trash-groups-label">
                  <Tags size={13} aria-hidden="true" />
                  Former groups:
                </span>
                <ul>
                  {detail.groups.map((group) => (
                    <li key={group.id} className="contacts-trash-group-pill">{group.name}</li>
                  ))}
                </ul>
              </div>
            )}

            <dl className="contacts-trash-fields">
              {detail.emails?.map((email, idx) => (
                <div key={`email-${idx}`} className="contacts-trash-field">
                  <dt>{email.type ? `Email (${email.type})` : 'Email'}</dt>
                  <dd>{email.value}</dd>
                </div>
              ))}
              {detail.phones?.map((phoneItem, idx) => (
                <div key={`phone-${idx}`} className="contacts-trash-field">
                  <dt>{phoneItem.type ? `Phone (${phoneItem.type})` : 'Phone'}</dt>
                  <dd>{phoneItem.value}</dd>
                </div>
              ))}
              {detail.addresses?.map((addr, idx) => {
                const formatted = [addr.street, addr.city, addr.region, addr.postal_code, addr.country]
                  .filter(Boolean)
                  .join(', ');
                if (!formatted) return null;
                return (
                  <div key={`addr-${idx}`} className="contacts-trash-field">
                    <dt>{addr.type ? `Address (${addr.type})` : 'Address'}</dt>
                    <dd>{formatted}</dd>
                  </div>
                );
              })}
              {detail.urls?.map((url, idx) => (
                <div key={`url-${idx}`} className="contacts-trash-field">
                  <dt>{url.type ? `Website (${url.type})` : 'Website'}</dt>
                  <dd>{url.value}</dd>
                </div>
              ))}
              {detail.nickname && (
                <div className="contacts-trash-field">
                  <dt>Nickname</dt>
                  <dd>{detail.nickname}</dd>
                </div>
              )}
              {detail.birthday && (
                <div className="contacts-trash-field">
                  <dt>Birthday</dt>
                  <dd>{detail.birthday}</dd>
                </div>
              )}
              {detail.notes && (
                <div className="contacts-trash-field">
                  <dt>Notes</dt>
                  <dd>{detail.notes}</dd>
                </div>
              )}
            </dl>
          </article>
        )}
      </div>

      {confirmDelete && detail && (
        <ConfirmDialog
          title="Delete permanently?"
          message={`"${title}" will be removed permanently. This cannot be undone.`}
          confirmLabel="Delete permanently"
          destructive
          pending={pendingPermanentDelete}
          testID="contacts-trash-delete-confirm"
          onConfirm={async () => {
            try {
              await onPermanentDelete(detail);
              setConfirmDelete(false);
            } catch {
              // Caller displays error toast.
            }
          }}
          close={() => setConfirmDelete(false)}
        />
      )}
    </section>
  );
}
