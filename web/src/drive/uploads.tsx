import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronUp, Upload } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { sendUpload, uploadAttempt, type Collision, type CollisionChoice, type UploadAttempt, type UploadProgress } from './upload-request';

const MiB = 1024 * 1024;
const initialProgress: UploadProgress = { bytes: 0, bytesPerSecond: 0 };

type UploadJob = {
  id: string;
  batch: string;
  name: string;
  file?: File;
  parent?: string;
  status: 'queued' | 'collision' | 'complete' | 'failed' | 'skipped' | 'canceled';
  attempt: UploadAttempt;
  preferred?: CollisionChoice;
  conflict?: Collision;
  detail?: string;
};

const Uploads = createContext<{ limit?: number; loading: boolean; enqueue: (files: File[], parent?: string) => void } | null>(null);

export function useDriveUploads() {
  const uploads = useContext(Uploads);
  if (!uploads) throw new Error('Drive uploads require the Workspace upload provider');
  return uploads;
}

export function DriveUploads({ userID, children }: { userID: string; children: ReactNode }) {
  const client = useQueryClient();
  const { data: capabilities, isPending: loading } = useQuery({
    queryKey: ['capabilities', userID],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/me/capabilities', { signal })),
  });
  const limit = capabilities?.features.uploads ? capabilities.limits.max_simple_upload_bytes : undefined;
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const [open, setOpen] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [progress, setProgress] = useState<{ attempt: UploadAttempt; value: UploadProgress }>();
  const panelID = useId();
  const next = jobs.find((job) => job.status === 'queued' || job.status === 'collision');
  const active = next?.status === 'queued' ? next : undefined;

  const enqueue = useCallback((files: File[], parent?: string) => {
    if (!limit || files.length === 0) return;
    const batch = uploadAttempt().key;
    const queued = files.map((file): UploadJob => {
      const attempt = uploadAttempt();
      const tooLarge = file.size > limit;
      return {
        id: attempt.key, batch, name: file.name, parent, attempt,
        file: tooLarge ? undefined : file, status: tooLarge ? 'failed' : 'queued',
        detail: tooLarge ? 'File exceeds the ' + formatUploadLimit(limit) + ' simple upload limit.' : undefined,
      };
    });
    setJobs((current) => [...current, ...queued]);
    setOpen(true);
  }, [limit]);
  const controls = useMemo(() => ({ limit, loading, enqueue }), [limit, loading, enqueue]);

  function update(job: UploadJob, patch: Partial<UploadJob>) {
    setJobs((current) => current.map((entry) => entry === job ? { ...entry, ...patch } : entry));
  }

  useEffect(() => {
    if (!active?.file) return;
    return sendUpload(active.file, active.parent, active.attempt, (value) => {
      setProgress({ attempt: active.attempt, value });
    }, (outcome) => {
      setProgress(undefined);
      switch (outcome.kind) {
        case 'success':
          update(active, { name: outcome.result.name, status: 'complete', file: undefined });
          setAnnouncement('Uploaded ' + outcome.result.name + '.');
          void client.invalidateQueries({ queryKey: ['drive', userID] });
          break;
        case 'error':
          update(active, { status: 'failed', detail: outcome.detail, file: outcome.retryable ? active.file : undefined });
          setAnnouncement('Upload failed for ' + active.name + '.');
          break;
        case 'collision':
          if (!outcome.conflict.stale && active.preferred && (active.preferred !== 'replace' || outcome.conflict.etag)) {
            update(active, resolveCollision(active.preferred, outcome.conflict));
            break;
          }
          update(active, { status: 'collision', conflict: outcome.conflict });
          setAnnouncement('Choose how to upload ' + active.name + '.');
          break;
      }
    });
  }, [active, client, userID]);

  const hasPending = next !== undefined;
  useEffect(() => {
    if (!hasPending) return;
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [hasPending]);

  function resolve(job: UploadJob, choice: CollisionChoice, apply: boolean) {
    const resolution = resolveCollision(choice, job.conflict!);
    setJobs((current) => current.map((entry) => {
      if (entry.id === job.id) return { ...entry, ...resolution };
      if (apply && entry.batch === job.batch && entry.status === 'queued') return { ...entry, preferred: choice };
      return entry;
    }));
  }

  return (
    <Uploads.Provider value={controls}>
      {children}
      <aside className="upload-tray" aria-label="Activity and uploads">
        <span className="sr-only" role="status">{announcement}</span>
        <button className="upload-tray-toggle" type="button" onClick={() => setOpen(!open)}
          aria-label="Activity & Uploads" aria-expanded={open} aria-controls={panelID}>
          <Upload size={16} aria-hidden="true" />
          Activity &amp; Uploads
          {next?.status === 'collision' && <span className="upload-attention">Needs a choice</span>}
          {active && <span className="upload-attention">Uploading</span>}
          {open ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronUp size={16} aria-hidden="true" />}
        </button>
        <div id={panelID} className="upload-tray-panel" hidden={!open}>
          {jobs.length === 0 ? <p>No upload activity.</p> : (
            <ul aria-label="Uploads">
              {jobs.map((job) => <UploadRow key={job.id} job={job}
                progress={job === active ? (progress?.attempt === job.attempt ? progress.value : initialProgress) : undefined}
                canApply={jobs.some((entry) => entry.id !== job.id && entry.batch === job.batch && entry.status === 'queued')}
                cancel={() => update(job, { status: 'canceled', file: undefined })}
                retry={() => {
                  setJobs((current) => [...current.filter((entry) => entry.id !== job.id), { ...job, status: 'queued', detail: undefined }]);
                }}
                resolve={(choice, apply) => resolve(job, choice, apply)} />)}
            </ul>
          )}
          {jobs.some((job) => job.status !== 'queued' && job.status !== 'collision') && (
            <button type="button" className="text-button" onClick={() => setJobs((current) => current.filter((job) =>
              job.status === 'queued' || job.status === 'collision'))}>Clear finished</button>
          )}
        </div>
      </aside>
    </Uploads.Provider>
  );
}

export function formatUploadLimit(bytes: number) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes / MiB) + ' MiB';
}

function resolveCollision(choice: CollisionChoice, conflict: Collision): Partial<UploadJob> {
  if (choice === 'skip') return { status: 'skipped', file: undefined, conflict: undefined };
  return {
    status: 'queued', conflict: undefined,
    attempt: uploadAttempt(choice, choice === 'replace' ? conflict.etag : undefined),
  };
}

function UploadRow({ job, progress, canApply, cancel, retry, resolve }: {
  job: UploadJob; progress?: UploadProgress; canApply: boolean; cancel: () => void; retry: () => void;
  resolve: (choice: CollisionChoice, apply: boolean) => void;
}) {
  const labels = { queued: 'Queued', collision: 'Name conflict', complete: 'Uploaded', failed: 'Failed', skipped: 'Skipped', canceled: 'Canceled' };
  const size = job.file?.size ?? 0;
  const sent = progress !== undefined && progress.bytes >= size;
  const rate = progress?.bytesPerSecond ?? 0;
  return (
    <li className="upload-entry">
      <div className="upload-entry-heading">
        <bdi>{job.name}</bdi>
        <span>{progress ? (sent ? 'Saving…' : 'Uploading…') : labels[job.status]}</span>
      </div>
      {progress && (
        <>
          <progress aria-label={'Upload progress for ' + job.name} max={Math.max(1, size)}
            value={sent ? undefined : progress.bytes} />
          {!sent && rate > 0 && <small>{formatUploadLimit(rate)}/s · {Math.max(1, Math.ceil((size - progress.bytes) / rate))} sec left</small>}
        </>
      )}
      {job.status === 'collision' && job.conflict && <UploadCollision conflict={job.conflict} canApply={canApply} resolve={resolve} />}
      {job.detail && <p className="upload-error">{job.detail}</p>}
      {job.status === 'queued' && !sent && <button type="button" className="secondary-button" onClick={cancel}>Cancel</button>}
      {job.status === 'failed' && job.file && <button type="button" className="secondary-button" onClick={retry}>Retry</button>}
    </li>
  );
}

function UploadCollision({ conflict, canApply, resolve }: {
  conflict: Collision; canApply: boolean; resolve: (choice: CollisionChoice, apply: boolean) => void;
}) {
  const [apply, setApply] = useState(false);
  return (
    <div className="upload-collision">
      <p>{conflict.stale ? 'The destination changed. Choose again.' : (
        conflict.existing_name ? <><bdi>{conflict.existing_name}</bdi> already exists.</> : 'This name was taken during upload.'
      )}</p>
      {canApply && <label><input type="checkbox" checked={apply} onChange={(event) => setApply(event.currentTarget.checked)} /> Apply to all remaining conflicts in this batch</label>}
      <div className="upload-collision-actions">
        <button type="button" className="primary-button" onClick={() => resolve('keep_both', apply)}>Keep both</button>
        {conflict.etag && <button type="button" className="secondary-button" onClick={() => resolve('replace', apply)}>Replace</button>}
        <button type="button" className="secondary-button" onClick={() => resolve('skip', apply)}>Skip</button>
      </div>
    </div>
  );
}
