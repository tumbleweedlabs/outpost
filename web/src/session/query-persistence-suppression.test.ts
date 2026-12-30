import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import {
  isQueryPersistenceSuppressed,
  withoutQueryPersistence,
} from './query-persistence-suppression';

describe('query-persistence-suppression', () => {
  it('defaults to unsuppressed and restores after the callback returns', () => {
    const client = new QueryClient();
    expect(isQueryPersistenceSuppressed(client)).toBe(false);

    let duringCallback = false;
    const result = withoutQueryPersistence(client, () => {
      duringCallback = isQueryPersistenceSuppressed(client);
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(duringCallback).toBe(true);
    expect(isQueryPersistenceSuppressed(client)).toBe(false);
  });

  it('isolates suppression state across distinct QueryClient instances', () => {
    const clientA = new QueryClient();
    const clientB = new QueryClient();

    withoutQueryPersistence(clientA, () => {
      expect(isQueryPersistenceSuppressed(clientA)).toBe(true);
      expect(isQueryPersistenceSuppressed(clientB)).toBe(false);

      withoutQueryPersistence(clientB, () => {
        expect(isQueryPersistenceSuppressed(clientA)).toBe(true);
        expect(isQueryPersistenceSuppressed(clientB)).toBe(true);
      });

      expect(isQueryPersistenceSuppressed(clientA)).toBe(true);
      expect(isQueryPersistenceSuppressed(clientB)).toBe(false);
    });

    expect(isQueryPersistenceSuppressed(clientA)).toBe(false);
    expect(isQueryPersistenceSuppressed(clientB)).toBe(false);
  });

  it('tracks re-entrant nested calls without clearing early', () => {
    const client = new QueryClient();
    const states: boolean[] = [];

    withoutQueryPersistence(client, () => {
      states.push(isQueryPersistenceSuppressed(client));
      withoutQueryPersistence(client, () => {
        states.push(isQueryPersistenceSuppressed(client));
        withoutQueryPersistence(client, () => {
          states.push(isQueryPersistenceSuppressed(client));
        });
        states.push(isQueryPersistenceSuppressed(client));
      });
      states.push(isQueryPersistenceSuppressed(client));
    });
    states.push(isQueryPersistenceSuppressed(client));

    expect(states).toEqual([true, true, true, true, true, false]);
  });

  it('unwinds suppression depth cleanly when callbacks throw', () => {
    const client = new QueryClient();

    expect(() =>
      withoutQueryPersistence(client, () => {
        expect(isQueryPersistenceSuppressed(client)).toBe(true);
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(isQueryPersistenceSuppressed(client)).toBe(false);

    // Inner throw caught inside outer call keeps outer suppression active until outer returns.
    withoutQueryPersistence(client, () => {
      expect(() =>
        withoutQueryPersistence(client, () => {
          expect(isQueryPersistenceSuppressed(client)).toBe(true);
          throw new Error('inner');
        }),
      ).toThrow('inner');
      expect(isQueryPersistenceSuppressed(client)).toBe(true);
    });
    expect(isQueryPersistenceSuppressed(client)).toBe(false);
  });
});
