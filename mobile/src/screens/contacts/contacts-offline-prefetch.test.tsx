import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth';
import { createTestMobileAppStores } from '@/core/runtime/test-harness';
import { ThemeProvider } from '@/theme';

import { ContactsScreen } from './ContactsScreen';
import type { AddressBook, ContactSummary, GroupSummary } from './contacts-queries';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

describe('ContactsScreen offline & network-fallback wiring onto stores.contacts (#1732)', () => {
  it('opens an unvisited Contacts tab offline from stores.contacts with zero network calls and falls back cleanly on network failure', async () => {
    const book: AddressBook = {
      id: 'ab_personal',
      name: 'Personal',
      slug: 'personal',
      color: '#3b82f6',
      contact_count: 2,
      dav_exposed: true,
      photos_writable: true,
      writable: true,
    };
    const group: GroupSummary = {
      id: 'grp_team',
      address_book_id: 'ab_personal',
      name: 'Core Team',
      member_count: 1,
      etag: '"g1"',
    };
    const ada: ContactSummary = {
      id: 'cnt_ada',
      address_book_id: 'ab_personal',
      display_name: 'Ada Lovelace',
      first_name: 'Ada',
      last_name: 'Lovelace',
      organization: 'Analytical Engine',
      email: 'ada@example.test',
      etag: '"e-ada"',
    };
    const maya: ContactSummary = {
      id: 'cnt_maya',
      address_book_id: 'ab_personal',
      display_name: 'Maya Lin',
      first_name: 'Maya',
      last_name: 'Lin',
      organization: 'Studio',
      email: 'maya@example.test',
      etag: '"e-maya"',
    };

    const networkError = new TypeError('Network request failed');
    const stores = createTestMobileAppStores({
      contacts: {
        readAddressBooks: jest.fn(async () => [book]),
        readGroups: jest.fn(async () => ({ ab_personal: [group] })),
        readGroupsIfPresent: jest.fn(async () => ({ ab_personal: [group] })),
        readIndex: jest.fn(async () => ({
          total_count: 2,
          sections: [
            { letter: 'A', count: 1, offset: 0, start_cursor: 'cur_a' },
            { letter: 'M', count: 1, offset: 1, start_cursor: 'cur_m' },
          ],
        })),
        readPage: jest.fn(async ({ cursor }) => ({
          items: cursor === 'cache:1' || cursor === 'cur_m' ? [maya] : [ada, maya],
          has_more: false,
          next_cursor: null,
        })),
        fetchAddressBooks: jest.fn(async () => {
          throw networkError;
        }),
        fetchGroups: jest.fn(async () => {
          throw networkError;
        }),
        fetchIndex: jest.fn(async () => {
          throw networkError;
        }),
        fetchPage: jest.fn(async () => {
          throw networkError;
        }),
      },
    });

    const offlineApiClient = {
      GET: jest.fn(async (url: string) => {
        throw new Error(`Network must not be called while offline: ${url}`);
      }),
    } as unknown as OutpostApiClient;

    const offlineQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const offlineView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={offlineQueryClient}>
            <ContactsScreen
              apiClient={offlineApiClient}
              contactsStore={stores.contacts}
              capabilities={[MOBILE_CAPABILITIES.UNIFIED_CONTACTS]}
              isOffline
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Ada Lovelace')).toBeTruthy();
        expect(screen.getByText('Maya Lin')).toBeTruthy();
      });

      // Open drawer to verify Address Books and Contact Groups rendered from stores.contacts offline.
      fireEvent.press(screen.getByTestId('contacts-drawer-toggle'));
      await waitFor(() => {
        expect(screen.getByText('Core Team')).toBeTruthy();
        expect(screen.getAllByText('Personal').length).toBeGreaterThanOrEqual(1);
      });

      expect(offlineApiClient.GET).not.toHaveBeenCalled();
    } finally {
      await offlineView.unmount();
      offlineQueryClient.clear();
    }

    // Online network failure falls back cleanly to stores.contacts local reads.
    const fallbackQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const fallbackView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={fallbackQueryClient}>
            <ContactsScreen
              apiClient={offlineApiClient}
              contactsStore={stores.contacts}
              capabilities={[MOBILE_CAPABILITIES.UNIFIED_CONTACTS]}
              isOffline={false}
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Ada Lovelace')).toBeTruthy();
        expect(screen.getByText('Maya Lin')).toBeTruthy();
      });
    } finally {
      await fallbackView.unmount();
      fallbackQueryClient.clear();
    }
  });
});
