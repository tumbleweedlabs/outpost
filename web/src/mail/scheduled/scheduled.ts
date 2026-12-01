// Placeholder Scheduled Send store for the screen-first pass.
// Replaced by the real /api/v1/mail/scheduled API once the backend is built.
import { create } from 'zustand';

export interface ScheduledItem {
  id: string;
  account_id: string;
  subject: string;
  recipients: string[];
  snippet?: string;
  deliver_at: string;
}

interface PlaceholderScheduledState {
  items: ScheduledItem[];
  add: (item: ScheduledItem) => void;
  reschedule: (id: string, deliverAt: Date) => void;
  remove: (id: string) => void;
}

const initialItems: ScheduledItem[] = [
  {
    id: 'obx_placeholder_1',
    account_id: '',
    subject: 'Weekly project update',
    recipients: ['team@example.com'],
    snippet: 'Sharing the notes from today and what is queued up for next week.',
    deliver_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  },
];

export const usePlaceholderScheduled = create<PlaceholderScheduledState>((set) => ({
  items: initialItems,
  add: (item) =>
    set((state) => ({
      items: [...state.items, item].sort((a, b) => a.deliver_at.localeCompare(b.deliver_at)),
    })),
  reschedule: (id, deliverAt) =>
    set((state) => ({
      items: state.items
        .map((item) => (item.id === id ? { ...item, deliver_at: deliverAt.toISOString() } : item))
        .sort((a, b) => a.deliver_at.localeCompare(b.deliver_at)),
    })),
  remove: (id) =>
    set((state) => ({
      items: state.items.filter((item) => item.id !== id),
    })),
}));
