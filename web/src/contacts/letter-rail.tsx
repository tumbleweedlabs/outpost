import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';

export const ALPHABET = [
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
  'H',
  'I',
  'J',
  'K',
  'L',
  'M',
  'N',
  'O',
  'P',
  'Q',
  'R',
  'S',
  'T',
  'U',
  'V',
  'W',
  'X',
  'Y',
  'Z',
  '#',
] as const;

export interface RailSection {
  letter: string;
  top: number;
  sectionOffset: number;
  startCursor?: string;
}

export const COMPACT_RAIL_HEIGHT_PX = 378; // 27 slots * 14px

export function shouldCompactLabels(railHeight: number): boolean {
  return railHeight > 0 && railHeight < COMPACT_RAIL_HEIGHT_PX;
}

export function isCompactedSlot(index: number, compact: boolean): boolean {
  return compact && index > 0 && index < ALPHABET.length - 1 && index % 2 === 1;
}

export function resolveSlotIndex(clientY: number, rectTop: number, rectHeight: number): number {
  if (rectHeight <= 0) return 0;
  const ratio = (clientY - rectTop) / rectHeight;
  const index = Math.floor(ratio * ALPHABET.length);
  return Math.max(0, Math.min(ALPHABET.length - 1, index));
}

export function resolveNearestPopulated(
  slotIndex: number,
  populated: ReadonlyMap<string, RailSection>,
): RailSection | undefined {
  const clamped = Math.max(0, Math.min(ALPHABET.length - 1, slotIndex));
  const exact = populated.get(ALPHABET[clamped]!);
  if (exact) return exact;
  for (let delta = 1; delta < ALPHABET.length; delta++) {
    const down = clamped + delta;
    if (down < ALPHABET.length) {
      const hit = populated.get(ALPHABET[down]!);
      if (hit) return hit;
    }
    const up = clamped - delta;
    if (up >= 0) {
      const hit = populated.get(ALPHABET[up]!);
      if (hit) return hit;
    }
  }
  return undefined;
}

export function nextPopulatedSlot(
  currentIndex: number,
  direction: 1 | -1 | 'start' | 'end',
  populated: ReadonlyMap<string, RailSection>,
): number {
  if (direction === 'start') {
    for (let i = 0; i < ALPHABET.length; i++) {
      if (populated.has(ALPHABET[i]!)) return i;
    }
    return -1;
  }
  if (direction === 'end') {
    for (let i = ALPHABET.length - 1; i >= 0; i--) {
      if (populated.has(ALPHABET[i]!)) return i;
    }
    return -1;
  }
  for (let i = currentIndex + direction; i >= 0 && i < ALPHABET.length; i += direction) {
    if (populated.has(ALPHABET[i]!)) return i;
  }
  return currentIndex;
}

export function LetterRail({
  sections,
  activeLetter,
  style,
  onSelect,
  onScrubChange,
}: {
  sections: readonly RailSection[];
  activeLetter?: string;
  style?: CSSProperties;
  onSelect: (section: RailSection, options?: { focusRow?: boolean }) => void;
  onScrubChange?: (scrubbing: boolean) => void;
}) {
  const navRef = useRef<HTMLElement>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [railHeight, setRailHeight] = useState(0);
  const [scrubState, setScrubState] = useState<{ letter: string; top: number } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const lastAnnouncementRef = useRef('');

  // Keep only the first section run per letter (accented runs after Z map to the first run).
  const populated = useMemo(() => {
    const map = new Map<string, RailSection>();
    for (const sec of sections) {
      if (!map.has(sec.letter)) map.set(sec.letter, sec);
    }
    return map;
  }, [sections]);

  const firstPopulatedIndex = useMemo(() => nextPopulatedSlot(-1, 'start', populated), [populated]);
  const [rovingIndex, setRovingIndex] = useState(-1);
  const effectiveRovingIndex = useMemo(() => {
    if (rovingIndex >= 0 && populated.has(ALPHABET[rovingIndex]!)) return rovingIndex;
    if (activeLetter && populated.has(activeLetter)) {
      const idx = ALPHABET.indexOf(activeLetter as (typeof ALPHABET)[number]);
      if (idx >= 0) return idx;
    }
    return firstPopulatedIndex;
  }, [rovingIndex, populated, activeLetter, firstPopulatedIndex]);

  const pointerStateRef = useRef<{
    pointerId: number | null;
    startSlot: number;
    moved: boolean;
    lastLetter: string;
    handledViaPointer: boolean;
    trackMetrics: {
      navTop: number;
      navHeight: number;
      trackTop: number;
      trackHeight: number;
    } | null;
  }>({
    pointerId: null,
    startSlot: -1,
    moved: false,
    lastLetter: '',
    handledViaPointer: false,
    trackMetrics: null,
  });
  const clearHandledTimerRef = useRef<number | null>(null);

  const hasRail = populated.size > 0;
  useEffect(() => {
    if (!hasRail) return;
    const node = navRef.current;
    if (!node) return;
    const measure = () => {
      if (pointerStateRef.current.pointerId !== null) return;
      setRailHeight(node.getBoundingClientRect().height);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasRail]);

  useEffect(
    () => () => {
      if (clearHandledTimerRef.current !== null) {
        window.clearTimeout(clearHandledTimerRef.current);
        clearHandledTimerRef.current = null;
      }
    },
    [],
  );

  const compact = shouldCompactLabels(railHeight);

  function announce(letter: string) {
    let message = `Jumped to ${letter === '#' ? 'symbols and numbers' : letter}`;
    if (message === lastAnnouncementRef.current) message += '\u00A0';
    lastAnnouncementRef.current = message;
    setAnnouncement(message);
  }

  function measureTrack() {
    const node = navRef.current;
    if (!node) return null;
    const navRect = node.getBoundingClientRect();
    const first = buttonRefs.current[0]?.getBoundingClientRect();
    const last = buttonRefs.current[ALPHABET.length - 1]?.getBoundingClientRect();
    if (first && last && last.bottom > first.top) {
      return {
        navTop: navRect.top,
        navHeight: navRect.height,
        trackTop: first.top,
        trackHeight: last.bottom - first.top,
      };
    }
    return {
      navTop: navRect.top,
      navHeight: navRect.height,
      trackTop: navRect.top,
      trackHeight: navRect.height,
    };
  }

  function calloutTopForSlot(
    slotIndex: number,
    metrics: NonNullable<ReturnType<typeof measureTrack>>,
  ): number {
    if (metrics.navHeight <= 0) return 0;
    const slotCenterInNav =
      metrics.trackTop -
      metrics.navTop +
      ((slotIndex + 0.5) / ALPHABET.length) * metrics.trackHeight;
    return Math.max(18, Math.min(metrics.navHeight - 18, slotCenterInNav));
  }

  function scrubAtClientY(clientY: number, allowSnap: boolean, focusRow: boolean) {
    const metrics = pointerStateRef.current.trackMetrics ?? measureTrack();
    if (!metrics) return;
    const slotIndex = resolveSlotIndex(clientY, metrics.trackTop, metrics.trackHeight);
    const exact = populated.get(ALPHABET[slotIndex]!);
    const target = exact ?? (allowSnap ? resolveNearestPopulated(slotIndex, populated) : undefined);
    if (!target) return;
    const targetIndex = ALPHABET.indexOf(target.letter as (typeof ALPHABET)[number]);
    setScrubState({
      letter: target.letter,
      top: calloutTopForSlot(targetIndex >= 0 ? targetIndex : slotIndex, metrics),
    });
    if (target.letter !== pointerStateRef.current.lastLetter || focusRow) {
      pointerStateRef.current.lastLetter = target.letter;
      if (targetIndex >= 0) setRovingIndex(targetIndex);
      onSelect(target, { focusRow });
      announce(target.letter);
    }
  }

  function handlePointerDown(event: PointerEvent<HTMLElement>) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (clearHandledTimerRef.current !== null) {
      window.clearTimeout(clearHandledTimerRef.current);
      clearHandledTimerRef.current = null;
    }
    const node = navRef.current;
    const metrics = measureTrack();
    if (!node || !metrics) return;
    const slotIndex = resolveSlotIndex(event.clientY, metrics.trackTop, metrics.trackHeight);
    pointerStateRef.current = {
      pointerId: event.pointerId,
      startSlot: slotIndex,
      moved: false,
      lastLetter: '',
      handledViaPointer: false,
      trackMetrics: metrics,
    };
    try {
      node.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic events without an active pointer can ignore capture.
    }
    onScrubChange?.(true);
    const exact = populated.get(ALPHABET[slotIndex]!);
    if (exact) {
      scrubAtClientY(event.clientY, false, false);
    }
  }

  function handlePointerMove(event: PointerEvent<HTMLElement>) {
    const state = pointerStateRef.current;
    if (state.pointerId !== event.pointerId) return;
    const metrics = state.trackMetrics ?? measureTrack();
    if (!metrics) return;
    const slotIndex = resolveSlotIndex(event.clientY, metrics.trackTop, metrics.trackHeight);
    if (slotIndex !== state.startSlot) state.moved = true;
    scrubAtClientY(event.clientY, true, false);
  }

  function finishPointer(event: PointerEvent<HTMLElement>, cancelled: boolean) {
    const state = pointerStateRef.current;
    if (state.pointerId !== event.pointerId) return;
    const wasTap = !state.moved && !cancelled;
    const lastLetter = state.lastLetter;
    const handledViaPointer = !cancelled && Boolean(lastLetter);
    pointerStateRef.current = {
      pointerId: null,
      startSlot: -1,
      moved: false,
      lastLetter: '',
      handledViaPointer,
      trackMetrics: null,
    };
    if (clearHandledTimerRef.current !== null) {
      window.clearTimeout(clearHandledTimerRef.current);
      clearHandledTimerRef.current = null;
    }
    if (handledViaPointer) {
      clearHandledTimerRef.current = window.setTimeout(() => {
        pointerStateRef.current.handledViaPointer = false;
        clearHandledTimerRef.current = null;
      }, 0);
    }
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore release errors on synthetic events.
    }
    setScrubState(null);
    onScrubChange?.(false);
    if (navRef.current) {
      setRailHeight(navRef.current.getBoundingClientRect().height);
    }
    if (wasTap && lastLetter) {
      const target = populated.get(lastLetter);
      if (target) onSelect(target, { focusRow: true });
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    pointerStateRef.current.handledViaPointer = false;
    let nextIndex = -1;
    if (event.key === 'ArrowDown') nextIndex = nextPopulatedSlot(index, 1, populated);
    else if (event.key === 'ArrowUp') nextIndex = nextPopulatedSlot(index, -1, populated);
    else if (event.key === 'Home') nextIndex = nextPopulatedSlot(index, 'start', populated);
    else if (event.key === 'End') nextIndex = nextPopulatedSlot(index, 'end', populated);
    else return;

    event.preventDefault();
    if (nextIndex < 0) return;
    const letter = ALPHABET[nextIndex]!;
    const target = populated.get(letter);
    setRovingIndex(nextIndex);
    buttonRefs.current[nextIndex]?.focus();
    if (target) {
      onSelect(target, { focusRow: false });
      announce(letter);
    }
  }

  if (populated.size === 0) return null;

  const currentHighlight = scrubState?.letter ?? activeLetter;

  return (
    <nav
      ref={navRef}
      className="contacts-letter-index"
      aria-label="Jump to letter"
      data-scrubbing={scrubState ? 'true' : undefined}
      data-compact={compact ? 'true' : undefined}
      style={style}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => finishPointer(event, false)}
      onPointerCancel={(event) => finishPointer(event, true)}
    >
      {scrubState && (
        <div
          className="contacts-letter-callout"
          data-testid="contacts-letter-callout"
          aria-hidden="true"
          style={{ top: scrubState.top }}
        >
          {scrubState.letter}
        </div>
      )}
      {ALPHABET.map((letter, index) => {
        const target = populated.get(letter);
        const disabled = !target;
        const compacted = isCompactedSlot(index, compact);
        const isRoving = !disabled && index === effectiveRovingIndex;
        const isActive = !disabled && currentHighlight === letter;
        return (
          <button
            key={letter}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            className="contacts-letter-slot"
            data-letter={letter}
            data-active={isActive ? 'true' : undefined}
            aria-label={letter}
            aria-disabled={disabled ? 'true' : undefined}
            tabIndex={isRoving ? 0 : -1}
            onKeyDown={(event) => handleKeyDown(event, index)}
            onClick={() => {
              if (pointerStateRef.current.handledViaPointer) {
                pointerStateRef.current.handledViaPointer = false;
                return;
              }
              if (!target) return;
              setRovingIndex(index);
              onSelect(target, { focusRow: true });
              announce(letter);
            }}
          >
            <span aria-hidden="true">{compacted ? '•' : letter}</span>
          </button>
        );
      })}
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
    </nav>
  );
}
