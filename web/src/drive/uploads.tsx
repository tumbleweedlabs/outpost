import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronUp, Upload } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { sendTusUpload, terminateTusUpload } from './tus-upload';
import { sendUpload, uploadAttempt, type Collision, type CollisionChoice, type UploadAttempt, type UploadOutcome, type UploadProgress } from './upload-request';

const MiB = 1024 * 1024;
const defaultTusChunkBytes = 16 * MiB;

type UploadJob = {
  id: string;
  batch: string;
  name: string;
  file?: File;
  parent?: string;
  status: 'queued' | 'paused' | 'collision' | 'complete' | 'failed' | 'skipped' | 'canceled';
  resumable: boolean;
  attempt: UploadAttempt;
  runSeq: number;
  tusURL?: string;
  offset: number;
  preferred?: CollisionChoice;
  conflict?: Collision;
  detail?: string;
};

const Uploads = createContext<{
  limit?: number;
  loading: boolean;
  readOnly: boolean;
  canWrite: boolean;
  backend?: 'local' | 's3';
  enqueue: (files: File[], parent?: string) => void;
} | null>(null);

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
  const backend = capabilities?.drive.backend;
  const readOnly = Boolean(capabilities && (capabilities.drive.read_only || !capabilities.features.drive_write));
  const canWrite = Boolean(capabilities?.features.drive_write && !capabilities?.drive.read_only);
  const limit = canWrite && capabilities?.features.uploads ? capabilities.limits.max_simple_upload_bytes : undefined;
  const chunkBytes = capabilities?.limits.tus_chunk_bytes ?? defaultTusChunkBytes;
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const [open, setOpen] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [progress, setProgress] = useState<{ jobID: string; runKey: string; value: UploadProgress }>();
  const panelID = useId();
  const next = jobs.find((job) => job.status === 'queued' || job.status === 'collision');
  const active = next?.status === 'queued' ? next : undefined;
  const activeRunKey = active ? active.id + ':' + active.attempt.key + ':' + active.runSeq : undefined;
  const activeRef = useRef<UploadJob | undefined>(active);
  activeRef.current = active;
  const jobsRef = useRef<UploadJob[]>(jobs);
  jobsRef.current = jobs;

  const enqueue = useCallback((files: File[], parent?: string) => {
    if (!limit || files.length === 0) return;
    const batch = uploadAttempt().key;
    const queued = files.map((file): UploadJob => {
      const attempt = uploadAttempt();
      return {
        id: attempt.key,
        batch,
        name: file.name,
        parent,
        attempt,
        file,
        status: 'queued',
        resumable: file.size > limit,
        runSeq: 0,
        offset: 0,
      };
    });
    setJobs((current) => [...current, ...queued]);
    setOpen(true);
  }, [limit]);
  const controls = useMemo(
    () => ({ limit, loading, readOnly, canWrite, backend, enqueue }),
    [limit, loading, readOnly, canWrite, backend, enqueue],
  );

  const updateByID = useCallback((id: string, patch: Partial<UploadJob> | ((entry: UploadJob) => Partial<UploadJob>)) => {
    setJobs((current) => current.map((entry) => {
      if (entry.id !== id) return entry;
      const changes = typeof patch === 'function' ? patch(entry) : patch;
      return { ...entry, ...changes };
    }));
  }, []);

  useEffect(() => {
    const job = activeRef.current;
    if (!activeRunKey || !job?.file) return;
    const jobID = job.id;
    const jobName = job.name;
    const runKey = activeRunKey;

    const handleProgress = (value: UploadProgress) => {
      setProgress({ jobID, runKey, value });
    };

    const handleOutcome = (outcome: UploadOutcome) => {
      setProgress(undefined);
      switch (outcome.kind) {
        case 'success':
          updateByID(jobID, {
            name: outcome.result.name,
            status: 'complete',
            file: undefined,
            tusURL: undefined,
            offset: job.file?.size ?? 0,
            detail: undefined,
          });
          setAnnouncement('Uploaded ' + outcome.result.name + '.');
          void client.invalidateQueries({ queryKey: ['drive', userID] });
          break;
        case 'error':
          updateByID(jobID, (entry) => ({
            status: 'failed',
            detail: outcome.detail,
            file: outcome.retryable ? entry.file : undefined,
            tusURL: outcome.resetSession ? undefined : entry.tusURL,
            offset: outcome.resetSession ? 0 : entry.offset,
            attempt: outcome.resetSession ? uploadAttempt(entry.attempt.policy, entry.attempt.etag) : entry.attempt,
          }));
          setAnnouncement('Upload failed for ' + jobName + '.');
          break;
        case 'collision': {
          const current = jobsRef.current.find((entry) => entry.id === jobID);
          const autoResolve = !outcome.conflict.stale && current?.preferred &&
            (current.preferred !== 'replace' || outcome.conflict.etag);
          if (autoResolve && current?.tusURL) {
            terminateTusUpload(current.tusURL);
          }
          updateByID(jobID, (entry) => {
            if (!outcome.conflict.stale && entry.preferred && (entry.preferred !== 'replace' || outcome.conflict.etag)) {
              return resolveCollision(entry.preferred, outcome.conflict);
            }
            return { status: 'collision', conflict: outcome.conflict };
          });
          setAnnouncement('Choose how to upload ' + jobName + '.');
          break;
        }
      }
    };

    if (job.resumable) {
      return sendTusUpload({
        file: job.file,
        parentID: job.parent,
        attempt: job.attempt,
        chunkBytes,
        initialURL: job.tusURL,
        initialOffset: job.offset,
        onSession: (url, offset) => {
          updateByID(jobID, { tusURL: url, offset });
        },
        onProgress: handleProgress,
        onOutcome: handleOutcome,
      });
    }

    return sendUpload(job.file, job.parent, job.attempt, handleProgress, handleOutcome);
  }, [activeRunKey, chunkBytes, client, updateByID, userID]);

  const hasPaused = jobs.some((job) => job.status === 'paused');
  const hasPending = next !== undefined || hasPaused;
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
    if (job.tusURL) terminateTusUpload(job.tusURL);
    const resolution = resolveCollision(choice, job.conflict!);
    setJobs((current) => current.map((entry) => {
      if (entry.id === job.id) return { ...entry, ...resolution };
      if (apply && entry.batch === job.batch && entry.status === 'queued') return { ...entry, preferred: choice };
      return entry;
    }));
  }

  function pause(job: UploadJob) {
    if (!job.resumable || job.status !== 'queued') return;
    setProgress((current) => current?.jobID === job.id ? undefined : current);
    updateByID(job.id, { status: 'paused', detail: undefined });
    setAnnouncement('Paused ' + job.name + '.');
  }

  function resume(job: UploadJob) {
    if (!job.resumable || job.status !== 'paused' || !job.file) return;
    updateByID(job.id, (entry) => ({ status: 'queued', detail: undefined, runSeq: entry.runSeq + 1 }));
    setAnnouncement('Resumed ' + job.name + '.');
  }

  function retry(job: UploadJob) {
    if (job.status !== 'failed' || !job.file) return;
    setJobs((current) => [
      ...current.filter((entry) => entry.id !== job.id),
      { ...job, status: 'queued', detail: undefined, runSeq: job.runSeq + 1 },
    ]);
    setAnnouncement('Retrying ' + job.name + '.');
  }

  function cancel(job: UploadJob) {
    if (job.tusURL) terminateTusUpload(job.tusURL);
    setProgress((current) => current?.jobID === job.id ? undefined : current);
    updateByID(job.id, { status: 'canceled', file: undefined, tusURL: undefined, detail: undefined });
    setAnnouncement('Canceled ' + job.name + '.');
  }

  function clearFinished() {
    for (const job of jobs) {
      if (job.status !== 'queued' && job.status !== 'paused' && job.status !== 'collision' && job.tusURL) {
        terminateTusUpload(job.tusURL);
      }
    }
    setJobs((current) => current.filter((job) =>
      job.status === 'queued' || job.status === 'paused' || job.status === 'collision'));
  }

  const showTray = !readOnly || jobs.length > 0;

  return (
    <Uploads.Provider value={controls}>
      {children}
      {showTray && <aside className="upload-tray" aria-label="Activity and uploads">
        <span className="sr-only" role="status">{announcement}</span>
        <button className="upload-tray-toggle" type="button" onClick={() => setOpen(!open)}
          aria-label="Activity & Uploads" aria-expanded={open} aria-controls={panelID}>
          <Upload size={16} aria-hidden="true" />
          Activity &amp; Uploads
          {next?.status === 'collision' && <span className="upload-attention">Needs a choice</span>}
          {active && <span className="upload-attention">Uploading</span>}
          {!active && next?.status !== 'collision' && hasPaused && <span className="upload-attention">Paused</span>}
          {open ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronUp size={16} aria-hidden="true" />}
        </button>
        <div id={panelID} className="upload-tray-panel" hidden={!open}>
          {jobs.length === 0 ? <p>No upload activity.</p> : (
            <ul aria-label="Uploads">
              {jobs.map((job) => <UploadRow key={job.id} job={job}
                progress={job.id === active?.id ? (progress && progress.runKey === activeRunKey ? progress.value : { bytes: job.offset, bytesPerSecond: 0 }) : undefined}
                canApply={jobs.some((entry) => entry.id !== job.id && entry.batch === job.batch && entry.status === 'queued')}
                pause={() => pause(job)}
                resume={() => resume(job)}
                cancel={() => cancel(job)}
                retry={() => retry(job)}
                resolve={(choice, apply) => resolve(job, choice, apply)} />)}
            </ul>
          )}
          {jobs.some((job) => job.status !== 'queued' && job.status !== 'paused' && job.status !== 'collision') && (
            <button type="button" className="text-button" onClick={clearFinished}>Clear finished</button>
          )}
        </div>
      </aside>}
    </Uploads.Provider>
  );
}

export function formatUploadLimit(bytes: number) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes / MiB) + ' MiB';
}

function resolveCollision(choice: CollisionChoice, conflict: Collision): Partial<UploadJob> {
  if (choice === 'skip') return { status: 'skipped', file: undefined, conflict: undefined, tusURL: undefined, offset: 0 };
  return {
    status: 'queued',
    conflict: undefined,
    tusURL: undefined,
    offset: 0,
    attempt: uploadAttempt(choice, choice === 'replace' ? conflict.etag : undefined),
  };
}

function UploadRow({ job, progress, canApply, pause, resume, cancel, retry, resolve }: {
  job: UploadJob;
  progress?: UploadProgress;
  canApply: boolean;
  pause: () => void;
  resume: () => void;
  cancel: () => void;
  retry: () => void;
  resolve: (choice: CollisionChoice, apply: boolean) => void;
}) {
  const labels = {
    queued: 'Queued',
    paused: 'Paused',
    collision: 'Name conflict',
    complete: 'Uploaded',
    failed: 'Failed',
    skipped: 'Skipped',
    canceled: 'Canceled',
  };
  const size = job.file?.size ?? 0;
  const sent = progress !== undefined && progress.bytes >= size;
  const rate = progress?.bytesPerSecond ?? 0;
  const showPausedProgress = job.status === 'paused' && size > 0;
  const activeProgress = progress ?? (showPausedProgress ? { bytes: job.offset, bytesPerSecond: 0 } : undefined);
  return (
    <li className="upload-entry">
      <div className="upload-entry-heading">
        <bdi>{job.name}</bdi>
        <span>{progress ? (sent ? 'Saving…' : 'Uploading…') : labels[job.status]}</span>
      </div>
      {activeProgress && (
        <>
          <progress aria-label={'Upload progress for ' + job.name} max={Math.max(1, size)}
            value={progress && sent ? undefined : activeProgress.bytes} />
          {progress && !sent && rate > 0 && (
            <small>{formatUploadLimit(rate)}/s · {Math.max(1, Math.ceil((size - progress.bytes) / rate))} sec left</small>
          )}
        </>
      )}
      {job.status === 'collision' && job.conflict && <UploadCollision conflict={job.conflict} canApply={canApply} resolve={resolve} />}
      {job.detail && <p className="upload-error">{job.detail}</p>}
      <div className="upload-entry-actions">
        {job.status === 'queued' && job.resumable && !sent && (
          <button type="button" className="secondary-button" aria-label={'Pause ' + job.name} onClick={pause}>Pause</button>
        )}
        {job.status === 'paused' && job.file && (
          <button type="button" className="primary-button" aria-label={'Resume ' + job.name} onClick={resume}>Resume</button>
        )}
        {(job.status === 'queued' && !sent || job.status === 'paused' || (job.status === 'failed' && job.tusURL)) && (
          <button type="button" className="secondary-button" aria-label={'Cancel ' + job.name} onClick={cancel}>Cancel</button>
        )}
        {job.status === 'failed' && job.file && (
          <button type="button" className="secondary-button" aria-label={'Retry ' + job.name} onClick={retry}>Retry</button>
        )}
      </div>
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
