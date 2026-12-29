import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Minimal persistent useState runner so CalendarColorChoice can be re-rendered
// with updated props and exercised through its real input onChange handlers in
// the Node Vitest environment.
type HookMount = { slots: unknown[]; cursor: number };

const hookRuntime = vi.hoisted(() => ({ current: null as HookMount | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initialState: T | (() => T)) {
      const mount = hookRuntime.current;
      if (!mount) return actual.useState(initialState);
      const index = mount.cursor++;
      if (!(index in mount.slots)) {
        mount.slots[index] =
          typeof initialState === 'function' ? (initialState as () => T)() : initialState;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        mount.slots[index] =
          typeof next === 'function' ? (next as (prev: T) => T)(mount.slots[index] as T) : next;
      };
      return [mount.slots[index] as T, setState] as const;
    },
  };
});

import { CalendarColorChoice } from './color-choice';

type ElementProps = Record<string, unknown> & { children?: ReactNode };

function collectElements(
  node: ReactNode,
  out: ReactElement<ElementProps>[] = [],
): ReactElement<ElementProps>[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
  } else if (isValidElement<ElementProps>(node)) {
    out.push(node);
    collectElements(node.props.children, out);
  }
  return out;
}

function mountColorChoice(initialProps: {
  initial: string;
  suggested?: boolean;
  frozen?: boolean;
}) {
  const mount: HookMount = { slots: [], cursor: 0 };
  let props = initialProps;
  let elements: ReactElement<ElementProps>[] = [];

  function render(nextProps = props) {
    props = nextProps;
    mount.cursor = 0;
    hookRuntime.current = mount;
    try {
      elements = collectElements(CalendarColorChoice(props));
    } finally {
      hookRuntime.current = null;
    }
  }

  render(initialProps);

  return {
    rerender: (nextProps: { initial: string; suggested?: boolean; frozen?: boolean }) =>
      render(nextProps),
    radios: () => elements.filter((el) => el.type === 'input' && el.props.type === 'radio'),
    checkedRadio: () =>
      elements.find(
        (el) => el.type === 'input' && el.props.type === 'radio' && el.props.checked === true,
      ),
    hiddenColor: () =>
      elements.find(
        (el) => el.type === 'input' && el.props.type === 'hidden' && el.props.name === 'color',
      ),
    customInput: () => elements.find((el) => el.type === 'input' && el.props.type === 'color')!,
    customLabel: () =>
      elements.find((el) => el.type === 'label' && el.props.className === 'calendar-color-custom')!,
    clickRadio: (label: string) => {
      const radio = elements.find(
        (el) =>
          el.type === 'input' && el.props.type === 'radio' && el.props['aria-label'] === label,
      );
      if (!radio) throw new Error(`Radio swatch ${label} not found`);
      (radio.props.onClick as () => void)();
      render();
    },
    pickRadio: (label: string) => {
      const radio = elements.find(
        (el) =>
          el.type === 'input' && el.props.type === 'radio' && el.props['aria-label'] === label,
      );
      if (!radio) throw new Error(`Radio swatch ${label} not found`);
      (radio.props.onChange as () => void)();
      render();
    },
    pickCustom: (hex: string) => {
      const custom = elements.find((el) => el.type === 'input' && el.props.type === 'color');
      if (!custom) throw new Error('Custom color input not found');
      (custom.props.onChange as (event: { currentTarget: { value: string } }) => void)({
        currentTarget: { value: hex },
      });
      render();
    },
  };
}

afterEach(() => {
  hookRuntime.current = null;
});

describe('CalendarColorChoice', () => {
  it('updates the selected swatch live when a late-arriving initial prop changes before the user picks', () => {
    const view = mountColorChoice({ initial: '#3b82f6', suggested: true });
    expect(view.checkedRadio()?.props['aria-label']).toBe('Blue');
    expect(view.customInput().props.value).toBe('#3b82f6');
    expect(view.hiddenColor()).toBeUndefined();

    // /api/v1/calendars resolves after the popover opened: suggestion moves to Green.
    view.rerender({ initial: '#16A34A', suggested: true });
    expect(view.checkedRadio()?.props['aria-label']).toBe('Green');
    expect(view.radios().filter((r) => r.props.checked === true)).toHaveLength(1);
    expect(view.customInput().props.value).toBe('#16a34a');
    expect(view.hiddenColor()).toBeUndefined();
  });

  it('preserves a manually picked swatch across subsequent initial prop updates and submits name="color"', () => {
    const view = mountColorChoice({ initial: '#3b82f6', suggested: true });
    expect(view.checkedRadio()?.props['aria-label']).toBe('Blue');
    expect(view.hiddenColor()).toBeUndefined();

    view.pickRadio('Amber');
    expect(view.checkedRadio()?.props['aria-label']).toBe('Amber');
    expect(view.hiddenColor()?.props.value).toBe('#ca8a04');

    // Late-arriving suggestion must not clobber the user's explicit selection.
    view.rerender({ initial: '#16a34a', suggested: true });
    expect(view.checkedRadio()?.props['aria-label']).toBe('Amber');
    expect(view.customInput().props.value).toBe('#ca8a04');
    expect(view.hiddenColor()?.props.value).toBe('#ca8a04');
  });

  it('preserves a manually picked custom color across initial prop updates and submits lowercase hex', () => {
    const view = mountColorChoice({ initial: '#3b82f6', suggested: true });

    view.pickCustom('#A21CAF');
    expect(view.checkedRadio()).toBeUndefined();
    expect(view.customInput().props.value).toBe('#a21caf');
    expect(view.customLabel().props['data-checked']).toBe(true);
    expect(view.hiddenColor()?.props.value).toBe('#a21caf');

    view.rerender({ initial: '#ea580c', suggested: true });
    expect(view.checkedRadio()).toBeUndefined();
    expect(view.customInput().props.value).toBe('#a21caf');
    expect(view.customLabel().props['data-checked']).toBe(true);
    expect(view.hiddenColor()?.props.value).toBe('#a21caf');
  });

  it('submits the current color immediately in edit mode (suggested=false) while still tracking prop updates until picked', () => {
    const view = mountColorChoice({ initial: '#3B82F6', suggested: false });
    expect(view.checkedRadio()?.props['aria-label']).toBe('Blue');
    expect(view.hiddenColor()?.props.value).toBe('#3b82f6');

    view.rerender({ initial: '#16A34A', suggested: false });
    expect(view.checkedRadio()?.props['aria-label']).toBe('Green');
    expect(view.hiddenColor()?.props.value).toBe('#16a34a');

    view.pickRadio('Orange');
    view.rerender({ initial: '#db2777', suggested: false });
    expect(view.checkedRadio()?.props['aria-label']).toBe('Orange');
    expect(view.hiddenColor()?.props.value).toBe('#ea580c');
  });

  it('locks the currently suggested swatch on click even when already checked and freezes while saving', () => {
    const view = mountColorChoice({ initial: '#16a34a', suggested: true, frozen: false });
    expect(view.checkedRadio()?.props['aria-label']).toBe('Green');
    expect(view.hiddenColor()).toBeUndefined();

    // Freezing during save holds the highlighted swatch even if the calendar list advances.
    view.rerender({ initial: '#ea580c', suggested: true, frozen: true });
    expect(view.checkedRadio()?.props['aria-label']).toBe('Green');
    expect(view.hiddenColor()).toBeUndefined();

    // Unfreezing resumes live suggestion tracking until explicitly clicked.
    view.rerender({ initial: '#ea580c', suggested: true, frozen: false });
    expect(view.checkedRadio()?.props['aria-label']).toBe('Orange');

    // Clicking the already-checked Orange swatch locks it and emits hidden name="color".
    view.clickRadio('Orange');
    expect(view.hiddenColor()?.props.value).toBe('#ea580c');

    view.rerender({ initial: '#db2777', suggested: true, frozen: false });
    expect(view.checkedRadio()?.props['aria-label']).toBe('Orange');
    expect(view.hiddenColor()?.props.value).toBe('#ea580c');
  });
});
