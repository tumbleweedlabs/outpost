import { PREFERENCES_QUERY_KEY } from '../calendar-primitives/calendars';
import {
  DRIVE_PREFERENCES_QUERY_KEY as SCREEN_DRIVE_PREFERENCES_QUERY_KEY,
  DriveRequestError as ScreenDriveRequestError,
  driveQueryKeys as screenDriveQueryKeys,
  driveSearchSortFor as screenDriveSearchSortFor,
} from '../screens/drive/drive-queries';

import {
  DRIVE_PREFERENCES_QUERY_KEY,
  DriveRequestError,
  driveQueryKeys,
  driveSearchSortFor,
} from './index';

describe('neutral mobile/src/drive screen re-exports (#1736)', () => {
  it('keeps DRIVE_PREFERENCES_QUERY_KEY in sync with PREFERENCES_QUERY_KEY and preserves drive-queries re-exports', () => {
    expect(DRIVE_PREFERENCES_QUERY_KEY).toEqual(PREFERENCES_QUERY_KEY);
    expect(SCREEN_DRIVE_PREFERENCES_QUERY_KEY).toBe(DRIVE_PREFERENCES_QUERY_KEY);
    expect(screenDriveQueryKeys).toBe(driveQueryKeys);
    expect(ScreenDriveRequestError).toBe(DriveRequestError);
    expect(screenDriveSearchSortFor).toBe(driveSearchSortFor);
  });
});
