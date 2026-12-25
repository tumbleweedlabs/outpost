import { createOutpostClient } from '@outpost/api-client';
import { getActiveUserCacheStore } from '../cache/active-store';
import { createConditionalETagMiddleware } from '../cache/etag-middleware';

export const apiClient = createOutpostClient({ cache: 'no-store' });
apiClient.use(createConditionalETagMiddleware({ getStore: getActiveUserCacheStore }));
