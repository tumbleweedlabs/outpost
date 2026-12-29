import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react-native';
import { Text } from 'react-native';

import { useOptionalQueryClient } from './use-optional-query-client';

function Probe({ onClient }: { readonly onClient: (client: QueryClient | null) => void }) {
  const client = useOptionalQueryClient();
  onClient(client);
  return <Text testID="query-client-status">{client ? 'present' : 'absent'}</Text>;
}

describe('useOptionalQueryClient', () => {
  it('returns null without throwing when rendered outside a QueryClientProvider', async () => {
    let observed: QueryClient | null | undefined;
    await render(
      <Probe
        onClient={(client) => {
          observed = client;
        }}
      />,
    );

    expect(screen.getByTestId('query-client-status')).toHaveTextContent('absent');
    expect(observed).toBeNull();
  });

  it('returns the nearest QueryClient and supports cache updates/invalidation inside QueryClientProvider', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    queryClient.setQueryData(['preferences'], { theme: 'graphite' });
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    let observed: QueryClient | null = null;
    await render(
      <QueryClientProvider client={queryClient}>
        <Probe
          onClient={(client) => {
            observed = client;
          }}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('query-client-status')).toHaveTextContent('present');
    expect(observed).toBe(queryClient);

    await observed!.invalidateQueries({ queryKey: ['preferences'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['preferences'] });
    queryClient.clear();
  });
});
