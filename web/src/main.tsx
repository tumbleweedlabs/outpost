import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './styles.css';
import { installChunkReloadHandler } from './routing/chunk-reload';
import { isSpeculativePreload, queryClient, router } from './routing/router';

installChunkReloadHandler(undefined, { isSpeculative: isSpeculativePreload });

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
