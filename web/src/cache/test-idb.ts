/**
 * Deterministic in-memory IndexedDB test harness for Vitest (Node environment).
 * Implements the exact IDBFactory / IDBDatabase / IDBTransaction / IDBObjectStore /
 * IDBIndex surface used by `web/src/cache/idb-store.ts`, plus fault-injection
 * hooks for QuotaExceededError, blocked/failed opens, slow open/read barriers,
 * and cross-tab generation bumps.
 */

export interface FakeIDBController {
  readonly factory: IDBFactory;
  failNextPutWithQuotaExceeded: number;
  failAllPutsWithQuotaExceeded: boolean;
  failNextPutWithError: DOMException | null;
  failNextTxWithInvalidState: boolean;
  failOpenWith: Error | null;
  blockOpen: boolean;
  openGate: Promise<void> | null;
  readGate: Promise<void> | null;
  writeGate: Promise<void> | null;
  onReadComplete: (() => void) | null;
  putCount: number;
  listDatabases(): string[];
  bumpGenerationExternally(dbName: string): number;
  getRawStoreEntries(dbName: string, storeName: string): Map<string, unknown> | undefined;
}

interface StoreBacking {
  keyPath: string | null;
  rows: Map<string, unknown>;
  rawKeys: Map<string, unknown>;
  indexes: Map<string, string | string[]>;
}

/**
 * Minimal IndexedDB key ordering (number < string < array) matching the W3C
 * IndexedDB key comparison algorithm for Vitest Node tests.
 */
function compareIDBKeys(a: unknown, b: unknown): number {
  const rank = (v: unknown) =>
    typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : Array.isArray(v) ? 2 : 3;
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (Array.isArray(a) && Array.isArray(b)) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
      const cmp = compareIDBKeys(a[i], b[i]);
      if (cmp !== 0) return cmp;
    }
    return a.length - b.length;
  }
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

export class FakeIDBKeyRange {
  constructor(
    readonly lower: unknown,
    readonly upper: unknown,
    readonly lowerOpen = false,
    readonly upperOpen = false,
  ) {}

  includes(key: unknown): boolean {
    if (this.lower !== undefined) {
      const cmp = compareIDBKeys(key, this.lower);
      if (cmp < 0 || (this.lowerOpen && cmp === 0)) return false;
    }
    if (this.upper !== undefined) {
      const cmp = compareIDBKeys(key, this.upper);
      if (cmp > 0 || (this.upperOpen && cmp === 0)) return false;
    }
    return true;
  }

  static bound(
    lower: unknown,
    upper: unknown,
    lowerOpen = false,
    upperOpen = false,
  ): FakeIDBKeyRange {
    return new FakeIDBKeyRange(lower, upper, lowerOpen, upperOpen);
  }

  static upperBound(upper: unknown, open = false): FakeIDBKeyRange {
    return new FakeIDBKeyRange(undefined, upper, false, open);
  }

  static lowerBound(lower: unknown, open = false): FakeIDBKeyRange {
    return new FakeIDBKeyRange(lower, undefined, open, false);
  }

  static only(value: unknown): FakeIDBKeyRange {
    return new FakeIDBKeyRange(value, value, false, false);
  }
}

interface DatabaseBacking {
  version: number;
  stores: Map<string, StoreBacking>;
  openConnections: Set<FakeIDBDatabase>;
}

function makeQuotaError(): DOMException {
  return new DOMException('The quota has been exceeded.', 'QuotaExceededError');
}

function extractKey(value: unknown, keyPath: string | string[]): string {
  if (typeof keyPath === 'string') {
    const record = value as Record<string, unknown>;
    return String(record[keyPath]);
  }
  const record = value as Record<string, unknown>;
  return JSON.stringify(keyPath.map((k) => record[k]));
}

function normalizeQueryKey(query: unknown): string {
  if (Array.isArray(query)) return JSON.stringify(query);
  return String(query);
}

function cloneValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (typeof Blob !== 'undefined' && value instanceof Blob) return value;
  if (value instanceof ArrayBuffer) return value.slice(0) as T;
  if (ArrayBuffer.isView(value)) {
    const view = value as unknown as Uint8Array;
    return new Uint8Array(
      view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength),
    ) as unknown as T;
  }
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      return value;
    }
  }
  return value;
}

class FakeIDBRequest<T = unknown> {
  result!: T;
  error: DOMException | null = null;
  readyState: IDBRequestReadyState = 'pending';
  onsuccess: ((this: IDBRequest<T>, ev: Event) => unknown) | null = null;
  onerror: ((this: IDBRequest<T>, ev: Event) => unknown) | null = null;
  onupgradeneeded: ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown) | null = null;
  onblocked: ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown) | null = null;

  _succeed(value: T): void {
    this.result = value;
    this.readyState = 'done';
    this.onsuccess?.call(this as unknown as IDBRequest<T>, new Event('success'));
  }

  _fail(error: DOMException): void {
    this.error = error;
    this.readyState = 'done';
    this.onerror?.call(this as unknown as IDBRequest<T>, new Event('error'));
  }
}

class FakeIDBIndex {
  constructor(
    private readonly tx: FakeIDBTransaction,
    private readonly store: StoreBacking,
    private readonly keyPath: string | string[],
  ) {}

  getAll(query?: unknown): IDBRequest<unknown[]> {
    const req = new FakeIDBRequest<unknown[]>();
    this.tx._enqueueOp(() => {
      const target = query === undefined ? undefined : normalizeQueryKey(query);
      const out: unknown[] = [];
      for (const row of this.store.rows.values()) {
        if (target === undefined || extractKey(row, this.keyPath) === target) {
          out.push(cloneValue(row));
        }
      }
      req._succeed(out);
    });
    return req as unknown as IDBRequest<unknown[]>;
  }

  openCursor(query?: unknown): IDBRequest<IDBCursorWithValue | null> {
    const req = new FakeIDBRequest<IDBCursorWithValue | null>();
    this.tx._enqueueOp(() => {
      const range = query instanceof FakeIDBKeyRange ? query : null;
      const matches: Array<{ normKey: string; rawKey: unknown; value: unknown }> = [];
      for (const [normKey, row] of this.store.rows.entries()) {
        const idxVal =
          typeof this.keyPath === 'string'
            ? (row as Record<string, unknown>)[this.keyPath]
            : this.keyPath.map((k) => (row as Record<string, unknown>)[k]);
        if (
          range
            ? range.includes(idxVal)
            : query === undefined || compareIDBKeys(idxVal, query) === 0
        ) {
          matches.push({ normKey, rawKey: this.store.rawKeys.get(normKey) ?? normKey, value: row });
        }
      }
      let idx = 0;
      const step = () => {
        if (idx >= matches.length) {
          req._succeed(null);
          return;
        }
        const cur = matches[idx]!;
        const cursor = {
          key: cur.rawKey,
          primaryKey: cur.rawKey,
          value: cloneValue(cur.value),
          delete: () => {
            this.tx._recordSnapshot(this.store);
            this.store.rows.delete(cur.normKey);
            this.store.rawKeys.delete(cur.normKey);
            const delReq = new FakeIDBRequest<undefined>();
            delReq._succeed(undefined);
            return delReq as unknown as IDBRequest<undefined>;
          },
          continue: () => {
            idx += 1;
            step();
          },
        } as unknown as IDBCursorWithValue;
        req._succeed(cursor);
      };
      step();
    });
    return req as unknown as IDBRequest<IDBCursorWithValue | null>;
  }
}

class FakeIDBObjectStore {
  constructor(
    private readonly tx: FakeIDBTransaction | null,
    private readonly backing: StoreBacking,
    private readonly controller: FakeIDBControllerState,
  ) {}

  createIndex(name: string, keyPath: string | string[]): IDBIndex {
    this.backing.indexes.set(name, keyPath);
    return {} as IDBIndex;
  }

  index(name: string): IDBIndex {
    const keyPath = this.backing.indexes.get(name);
    if (!keyPath) throw new DOMException(`Index "${name}" not found`, 'NotFoundError');
    return new FakeIDBIndex(this.tx!, this.backing, keyPath) as unknown as IDBIndex;
  }

  get(key: IDBValidKey): IDBRequest<unknown> {
    const req = new FakeIDBRequest<unknown>();
    this.tx!._enqueueOp(() => {
      const val = this.backing.rows.get(normalizeQueryKey(key));
      req._succeed(val === undefined ? undefined : cloneValue(val));
    });
    return req as unknown as IDBRequest<unknown>;
  }

  getAll(): IDBRequest<unknown[]> {
    const req = new FakeIDBRequest<unknown[]>();
    this.tx!._enqueueOp(() => {
      req._succeed([...this.backing.rows.values()].map(cloneValue));
    });
    return req as unknown as IDBRequest<unknown[]>;
  }

  getAllKeys(query?: IDBValidKey | IDBKeyRange): IDBRequest<IDBValidKey[]> {
    const req = new FakeIDBRequest<IDBValidKey[]>();
    this.tx!._enqueueOp(() => {
      const range = query instanceof FakeIDBKeyRange ? query : null;
      const out: IDBValidKey[] = [];
      for (const rawKey of this.backing.rawKeys.values()) {
        if (range) {
          if (range.includes(rawKey)) out.push(cloneValue(rawKey) as IDBValidKey);
        } else if (query === undefined || compareIDBKeys(rawKey, query) === 0) {
          out.push(cloneValue(rawKey) as IDBValidKey);
        }
      }
      req._succeed(out);
    });
    return req as unknown as IDBRequest<IDBValidKey[]>;
  }

  put(value: unknown, explicitKey?: IDBValidKey): IDBRequest<IDBValidKey> {
    const req = new FakeIDBRequest<IDBValidKey>();
    const snapshot = cloneValue(value);
    this.tx!._enqueueOp(() => {
      this.controller.putCount += 1;
      if (this.controller.failNextPutWithError) {
        const err = this.controller.failNextPutWithError;
        this.controller.failNextPutWithError = null;
        throw err;
      }
      if (
        this.controller.failAllPutsWithQuotaExceeded ||
        this.controller.failNextPutWithQuotaExceeded > 0
      ) {
        if (this.controller.failNextPutWithQuotaExceeded > 0) {
          this.controller.failNextPutWithQuotaExceeded -= 1;
        }
        const err = makeQuotaError();
        req._fail(err);
        this.tx!._abortWithError(err);
        return;
      }
      const rawKey =
        explicitKey !== undefined
          ? explicitKey
          : this.backing.keyPath !== null
            ? extractKey(snapshot, this.backing.keyPath)
            : String(this.backing.rows.size + 1);
      const normKey = normalizeQueryKey(rawKey);
      this.tx!._recordSnapshot(this.backing);
      this.backing.rows.set(normKey, snapshot);
      this.backing.rawKeys.set(normKey, rawKey);
      req._succeed(rawKey as IDBValidKey);
    });
    return req as unknown as IDBRequest<IDBValidKey>;
  }

  delete(key: IDBValidKey | IDBKeyRange): IDBRequest<undefined> {
    const req = new FakeIDBRequest<undefined>();
    this.tx!._enqueueOp(() => {
      this.tx!._recordSnapshot(this.backing);
      if (key instanceof FakeIDBKeyRange) {
        for (const [normKey, rawKey] of [...this.backing.rawKeys.entries()]) {
          if (key.includes(rawKey)) {
            this.backing.rows.delete(normKey);
            this.backing.rawKeys.delete(normKey);
          }
        }
      } else {
        const normKey = normalizeQueryKey(key);
        this.backing.rows.delete(normKey);
        this.backing.rawKeys.delete(normKey);
      }
      req._succeed(undefined);
    });
    return req as unknown as IDBRequest<undefined>;
  }

  clear(): IDBRequest<undefined> {
    const req = new FakeIDBRequest<undefined>();
    this.tx!._enqueueOp(() => {
      this.tx!._recordSnapshot(this.backing);
      this.backing.rows.clear();
      this.backing.rawKeys.clear();
      req._succeed(undefined);
    });
    return req as unknown as IDBRequest<undefined>;
  }
}

class FakeIDBTransaction {
  error: DOMException | null = null;
  oncomplete: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
  onabort: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
  onerror: ((this: IDBTransaction, ev: Event) => unknown) | null = null;

  private aborted = false;
  private finished = false;
  private readonly ops: Array<() => void> = [];
  private readonly rollback = new Map<
    StoreBacking,
    { rows: Map<string, unknown>; rawKeys: Map<string, unknown> }
  >();
  private scheduled = false;

  constructor(
    private readonly dbBacking: DatabaseBacking,
    private readonly mode: IDBTransactionMode,
    private readonly controller: FakeIDBControllerState,
  ) {}

  objectStore(name: string): IDBObjectStore {
    const store = this.dbBacking.stores.get(name);
    if (!store) throw new DOMException(`Object store "${name}" not found`, 'NotFoundError');
    return new FakeIDBObjectStore(this, store, this.controller) as unknown as IDBObjectStore;
  }

  abort(): void {
    this._abortWithError(new DOMException('Transaction aborted', 'AbortError'));
  }

  _recordSnapshot(store: StoreBacking): void {
    if (!this.rollback.has(store)) {
      this.rollback.set(store, { rows: new Map(store.rows), rawKeys: new Map(store.rawKeys) });
    }
  }

  _abortWithError(error: DOMException): void {
    if (this.finished) return;
    this.aborted = true;
    this.finished = true;
    this.error = error;
    for (const [store, original] of this.rollback.entries()) {
      store.rows = original.rows;
      store.rawKeys = original.rawKeys;
    }
    queueMicrotask(() => {
      this.onabort?.call(this as unknown as IDBTransaction, new Event('abort'));
    });
  }

  _enqueueOp(op: () => void): void {
    if (this.aborted || this.finished) return;
    this.ops.push(op);
    if (!this.scheduled) {
      this.scheduled = true;
      void this._drain();
    }
  }

  private async _drain(): Promise<void> {
    if (this.mode === 'readonly' && this.controller.readGate) {
      await this.controller.readGate;
    }
    if (this.mode === 'readwrite' && this.controller.writeGate) {
      await this.controller.writeGate;
    }
    await Promise.resolve();
    while (this.ops.length > 0) {
      if (this.aborted || this.finished) return;
      const op = this.ops.shift()!;
      try {
        op();
      } catch (err) {
        const domErr =
          err instanceof DOMException
            ? err
            : new DOMException(err instanceof Error ? err.message : String(err), 'UnknownError');
        this._abortWithError(domErr);
        return;
      }
      // Yield a microtask so onsuccess callbacks can queue follow-up ops in the same tx.
      await Promise.resolve();
    }
    if (!this.aborted && !this.finished) {
      this.finished = true;
      this.oncomplete?.call(this as unknown as IDBTransaction, new Event('complete'));
      if (this.mode === 'readonly') {
        this.controller.onReadComplete?.();
      }
    }
  }
}

class FakeIDBDatabase {
  onversionchange: ((this: IDBDatabase, ev: IDBVersionChangeEvent) => unknown) | null = null;
  private closed = false;

  constructor(
    readonly name: string,
    private readonly backing: DatabaseBacking,
    private readonly controller: FakeIDBControllerState,
  ) {
    backing.openConnections.add(this);
  }

  get version(): number {
    return this.backing.version;
  }

  get objectStoreNames(): DOMStringList {
    const names = [...this.backing.stores.keys()];
    return {
      length: names.length,
      contains: (name: string) => this.backing.stores.has(name),
      item: (index: number) => names[index] ?? null,
      [Symbol.iterator]: () => names[Symbol.iterator](),
    } as unknown as DOMStringList;
  }

  createObjectStore(name: string, options?: IDBObjectStoreParameters): IDBObjectStore {
    const keyPath = typeof options?.keyPath === 'string' ? options.keyPath : null;
    const store: StoreBacking = {
      keyPath,
      rows: new Map(),
      rawKeys: new Map(),
      indexes: new Map(),
    };
    this.backing.stores.set(name, store);
    return new FakeIDBObjectStore(null, store, this.controller) as unknown as IDBObjectStore;
  }

  transaction(
    _storeNames: string | string[],
    mode: IDBTransactionMode = 'readonly',
    _options?: IDBTransactionOptions,
  ): IDBTransaction {
    if (this.controller.failNextTxWithInvalidState) {
      this.controller.failNextTxWithInvalidState = false;
      throw new DOMException('The database connection is closing.', 'InvalidStateError');
    }
    if (this.closed) {
      throw new DOMException('The database connection is closing.', 'InvalidStateError');
    }
    return new FakeIDBTransaction(this.backing, mode, this.controller) as unknown as IDBTransaction;
  }

  close(): void {
    this.closed = true;
    this.backing.openConnections.delete(this);
  }
}

interface FakeIDBControllerState {
  failNextPutWithQuotaExceeded: number;
  failAllPutsWithQuotaExceeded: boolean;
  failNextPutWithError: DOMException | null;
  failNextTxWithInvalidState: boolean;
  failOpenWith: Error | null;
  blockOpen: boolean;
  openGate: Promise<void> | null;
  readGate: Promise<void> | null;
  writeGate: Promise<void> | null;
  onReadComplete: (() => void) | null;
  putCount: number;
}

export function createFakeIndexedDB(): FakeIDBController {
  const databases = new Map<string, DatabaseBacking>();
  const state: FakeIDBControllerState = {
    failNextPutWithQuotaExceeded: 0,
    failAllPutsWithQuotaExceeded: false,
    failNextPutWithError: null,
    failNextTxWithInvalidState: false,
    failOpenWith: null,
    blockOpen: false,
    openGate: null,
    readGate: null,
    writeGate: null,
    onReadComplete: null,
    putCount: 0,
  };

  const factory: IDBFactory = {
    open(name: string, version = 1): IDBOpenDBRequest {
      const req = new FakeIDBRequest<IDBDatabase>();
      void (async () => {
        if (state.openGate) {
          await state.openGate;
        }
        await Promise.resolve();
        if (state.blockOpen) {
          req.onblocked?.call(
            req as unknown as IDBOpenDBRequest,
            new Event('blocked') as IDBVersionChangeEvent,
          );
          return;
        }
        if (state.failOpenWith) {
          const err =
            state.failOpenWith instanceof DOMException
              ? state.failOpenWith
              : new DOMException(state.failOpenWith.message, 'UnknownError');
          req._fail(err);
          return;
        }

        let backing = databases.get(name);
        const needsUpgrade = !backing || backing.version < version;
        if (!backing) {
          backing = { version: 0, stores: new Map(), openConnections: new Set() };
          databases.set(name, backing);
        }
        const conn = new FakeIDBDatabase(name, backing, state);
        if (needsUpgrade) {
          backing.version = version;
          req.result = conn as unknown as IDBDatabase;
          req.onupgradeneeded?.call(
            req as unknown as IDBOpenDBRequest,
            new Event('upgradeneeded') as IDBVersionChangeEvent,
          );
        }
        req._succeed(conn as unknown as IDBDatabase);
      })();
      return req as unknown as IDBOpenDBRequest;
    },

    deleteDatabase(name: string): IDBOpenDBRequest {
      const req = new FakeIDBRequest<undefined>();
      queueMicrotask(() => {
        const backing = databases.get(name);
        if (backing) {
          for (const conn of [...backing.openConnections]) {
            conn.onversionchange?.call(
              conn as unknown as IDBDatabase,
              new Event('versionchange') as IDBVersionChangeEvent,
            );
          }
          databases.delete(name);
        }
        req._succeed(undefined);
      });
      return req as unknown as IDBOpenDBRequest;
    },

    cmp(a: unknown, b: unknown): number {
      return a === b ? 0 : String(a) < String(b) ? -1 : 1;
    },

    databases: async () =>
      [...databases.entries()].map(([name, db]) => ({ name, version: db.version })),
  };

  return {
    factory,
    get failNextPutWithQuotaExceeded() {
      return state.failNextPutWithQuotaExceeded;
    },
    set failNextPutWithQuotaExceeded(v: number) {
      state.failNextPutWithQuotaExceeded = v;
    },
    get failAllPutsWithQuotaExceeded() {
      return state.failAllPutsWithQuotaExceeded;
    },
    set failAllPutsWithQuotaExceeded(v: boolean) {
      state.failAllPutsWithQuotaExceeded = v;
    },
    get failNextPutWithError() {
      return state.failNextPutWithError;
    },
    set failNextPutWithError(v: DOMException | null) {
      state.failNextPutWithError = v;
    },
    get failNextTxWithInvalidState() {
      return state.failNextTxWithInvalidState;
    },
    set failNextTxWithInvalidState(v: boolean) {
      state.failNextTxWithInvalidState = v;
    },
    get failOpenWith() {
      return state.failOpenWith;
    },
    set failOpenWith(v: Error | null) {
      state.failOpenWith = v;
    },
    get blockOpen() {
      return state.blockOpen;
    },
    set blockOpen(v: boolean) {
      state.blockOpen = v;
    },
    get openGate() {
      return state.openGate;
    },
    set openGate(v: Promise<void> | null) {
      state.openGate = v;
    },
    get readGate() {
      return state.readGate;
    },
    set readGate(v: Promise<void> | null) {
      state.readGate = v;
    },
    get writeGate() {
      return state.writeGate;
    },
    set writeGate(v: Promise<void> | null) {
      state.writeGate = v;
    },
    get onReadComplete() {
      return state.onReadComplete;
    },
    set onReadComplete(v: (() => void) | null) {
      state.onReadComplete = v;
    },
    get putCount() {
      return state.putCount;
    },
    set putCount(v: number) {
      state.putCount = v;
    },
    listDatabases() {
      return [...databases.keys()].sort();
    },
    bumpGenerationExternally(dbName: string): number {
      const backing = databases.get(dbName);
      if (!backing) return 0;
      const meta = backing.stores.get('meta');
      if (!meta) return 0;
      const row = meta.rows.get('generation') as { key: string; value: number } | undefined;
      const next = (row?.value ?? 0) + 1;
      meta.rows.set('generation', { key: 'generation', value: next });
      return next;
    },
    getRawStoreEntries(dbName: string, storeName: string) {
      return databases.get(dbName)?.stores.get(storeName)?.rows;
    },
  };
}
