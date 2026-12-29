import { createOutpostClient } from '@outpost/api-client';
import { getActiveUserCacheStore } from '../cache/active-store';
import { createConditionalETagMiddleware } from '../cache/etag-middleware';
import {
  createUnauthorizedMiddleware,
  registerUnauthorizedHandler,
} from './unauthorized-middleware';

export { registerUnauthorizedHandler };

export const apiClient = createOutpostClient({ cache: 'no-store' });
apiClient.use(createUnauthorizedMiddleware());
apiClient.use(createConditionalETagMiddleware({ getStore: getActiveUserCacheStore }));
