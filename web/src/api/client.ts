import { createOutpostClient } from '@outpost/api-client';
import { workspaceSessionHost } from '../session/host';

export const apiClient = createOutpostClient({ cache: 'no-store' });
apiClient.use(workspaceSessionHost.createHttpMiddleware());
