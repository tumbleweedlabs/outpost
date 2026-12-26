import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CalendarTitleLocationResponse } from './location-api';
import {
  createTitleLocationController,
  TitleLocationChipView,
} from './title-location-chip';

afterEach(() => {
  vi.useRealTimers();
});

describe('TitleLocationController', () => {
  it('debounces /locations/from-title only while location is empty and never overwrites non-empty location', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const controller = createTitleLocationController({
      debounceMs: 200,
      extract: async ({ title }) => {
        calls.push(title);
        if (title.includes('Tamarind Tree')) {
          return { matched: true, location: 'Tamarind Tree' };
        }
        return { matched: false };
      },
    });

    // Rapid typing debounces to a single request.
    controller.sync({ title: 'Lunch at Tam', location: '' });
    vi.advanceTimersByTime(100);
    controller.sync({ title: 'Lunch at Tamarind Tree', location: '' });
    expect(calls).toEqual([]);

    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toEqual(['Lunch at Tamarind Tree']);
    expect(controller.getState().suggestion).toBe('Tamarind Tree');

    // Filling location immediately hides the chip and prevents further fetches.
    controller.sync({ title: 'Dinner at Canlis', location: '123 Main St' });
    expect(controller.getState().suggestion).toBeNull();
    await vi.advanceTimersByTimeAsync(300);
    expect(calls).toEqual(['Lunch at Tamarind Tree']);

    controller.dispose();
  });

  it('never re-shows a dismissed suggestion for the same title, while allowing a new place on a changed title', async () => {
    vi.useFakeTimers();
    const controller = createTitleLocationController({
      debounceMs: 150,
      extract: async ({ title }) => {
        if (title.includes('Tamarind Tree')) return { matched: true, location: 'Tamarind Tree' };
        if (title.includes('Victrola')) return { matched: true, location: 'Victrola' };
        return { matched: false };
      },
    });

    controller.sync({ title: 'Lunch at Tamarind Tree', location: '' });
    await vi.advanceTimersByTimeAsync(150);
    expect(controller.getState().suggestion).toBe('Tamarind Tree');

    controller.dismiss();
    expect(controller.getState().suggestion).toBeNull();

    // Re-syncing the same title stays dismissed.
    controller.sync({ title: 'Lunch at Tamarind Tree', location: '' });
    await vi.advanceTimersByTimeAsync(200);
    expect(controller.getState().suggestion).toBeNull();

    // Changing to a different title/place shows the new suggestion.
    controller.sync({ title: 'Coffee @ Victrola', location: '' });
    await vi.advanceTimersByTimeAsync(150);
    expect(controller.getState().suggestion).toBe('Victrola');

    // Switching back to the previously dismissed title keeps it dismissed.
    controller.sync({ title: 'Lunch at Tamarind Tree', location: '' });
    await vi.advanceTimersByTimeAsync(150);
    expect(controller.getState().suggestion).toBeNull();

    controller.dispose();
  });

  it('ignores stale out-of-order responses from earlier titles', async () => {
    vi.useFakeTimers();
    const pending = new Map<string, (value: CalendarTitleLocationResponse) => void>();
    const controller = createTitleLocationController({
      debounceMs: 100,
      extract: ({ title }) =>
        new Promise<CalendarTitleLocationResponse>((resolve) => {
          pending.set(title, resolve);
        }),
    });

    controller.sync({ title: 'Lunch at Old Place', location: '' });
    await vi.advanceTimersByTimeAsync(100);
    expect(pending.has('Lunch at Old Place')).toBe(true);

    controller.sync({ title: 'Coffee @ New Place', location: '' });
    await vi.advanceTimersByTimeAsync(100);
    expect(pending.has('Coffee @ New Place')).toBe(true);

    // Newer response resolves first.
    pending.get('Coffee @ New Place')!({ matched: true, location: 'New Place' });
    await Promise.resolve();
    expect(controller.getState().suggestion).toBe('New Place');

    // Older response resolves late and must be ignored.
    pending.get('Lunch at Old Place')!({ matched: true, location: 'Old Place' });
    await Promise.resolve();
    expect(controller.getState().suggestion).toBe('New Place');

    controller.dispose();
  });

  it('shows Mail seeded subject suggestion immediately without an extra fetch and respects dismissal', async () => {
    vi.useFakeTimers();
    const extract = vi.fn(async () => ({ matched: true, location: 'Fetched Place' }));
    const controller = createTitleLocationController({
      debounceMs: 100,
      extract,
    });

    controller.sync({
      title: 'Coffee @ Victrola',
      location: '',
      seededTitle: 'Coffee @ Victrola',
      seededSuggestion: 'Victrola',
    });

    expect(controller.getState().suggestion).toBe('Victrola');
    await vi.advanceTimersByTimeAsync(200);
    expect(extract).not.toHaveBeenCalled();

    // Accepting returns the place and clears the chip.
    expect(controller.accept()).toBe('Victrola');
    expect(controller.getState().suggestion).toBeNull();

    controller.dispose();
  });

  it('clears stale chip immediately when title changes during debounce and respects externally persisted dismissed keys', async () => {
    vi.useFakeTimers();
    const controller = createTitleLocationController({
      debounceMs: 150,
      extract: async ({ title }) => {
        if (title.includes('Tamarind Tree')) return { matched: true, location: 'Tamarind Tree' };
        if (title.includes('Victrola')) return { matched: true, location: 'Victrola' };
        return { matched: false };
      },
    });

    controller.sync({ title: 'Lunch at Tamarind Tree', location: '' });
    await vi.advanceTimersByTimeAsync(150);
    expect(controller.getState().suggestion).toBe('Tamarind Tree');

    // Editing title immediately clears the previous chip so accept/dismiss cannot act on the stale title.
    controller.sync({ title: 'Team sync', location: '' });
    expect(controller.getState().suggestion).toBeNull();
    expect(controller.accept()).toBeNull();
    expect(controller.dismiss()).toBeNull();

    // Dismissing returns a portable key that stays suppressed in a brand-new controller (e.g. Quick-create -> More options).
    controller.sync({ title: 'Coffee @ Victrola', location: '' });
    await vi.advanceTimersByTimeAsync(150);
    const dismissedKey = controller.dismiss();
    expect(dismissedKey).toBeTruthy();

    const expandedController = createTitleLocationController({
      debounceMs: 100,
      extract: async () => ({ matched: true, location: 'Victrola' }),
    });
    expandedController.sync({
      title: 'Coffee @ Victrola',
      location: '',
      dismissedKeys: [dismissedKey!],
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(expandedController.getState().suggestion).toBeNull();

    controller.dispose();
    expandedController.dispose();
  });
});

describe('TitleLocationChipView markup', () => {
  it('renders accessible accept and dismiss buttons with exact copy', () => {
    const html = renderToStaticMarkup(
      <TitleLocationChipView
        place="Tamarind Tree"
        onAccept={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(html).toContain('Use &quot;Tamarind Tree&quot; as location?');
    expect(html).toContain('data-testid="calendar-title-location-chip"');
    expect(html).toContain('data-testid="calendar-title-location-accept"');
    expect(html).toContain('data-testid="calendar-title-location-dismiss"');
  });
});
