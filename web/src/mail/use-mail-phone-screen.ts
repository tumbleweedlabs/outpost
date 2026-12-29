import { useEffect, useLayoutEffect, useRef } from 'react';
import { useShellState } from '../shell/state';
import type { MailPhoneScreen } from './search';

interface UseMailPhoneScreenOptions {
  phone: boolean;
  phoneScreen: MailPhoneScreen | undefined;
  onPhoneScreen: (screen: MailPhoneScreen | undefined, how: 'push' | 'replace' | 'back') => void;
  isReading: boolean;
  onCloseMessage: () => void;
}

export function useMailPhoneScreen({
  phone,
  phoneScreen,
  onPhoneScreen,
  isReading,
  onCloseMessage,
}: UseMailPhoneScreenOptions) {
  // Each phone screen over the list is a history entry, so the header arrow,
  // the browser's Back and the back gesture all return to the list as it was.
  const pushedScreen = useRef<MailPhoneScreen | null>(null);
  const lastPhoneScreen = useRef(phoneScreen);

  useEffect(
    () => () => {
      pushedScreen.current = null;
    },
    [],
  );

  function showPhoneScreen(screen: MailPhoneScreen) {
    pushedScreen.current = screen;
    onPhoneScreen(screen, phoneScreen ? 'replace' : 'push');
  }

  /** Leaves `screen` when it is showing: back, when Mail added it to history. */
  function leavePhoneScreen(screen: MailPhoneScreen) {
    if (phoneScreen !== screen) return;
    if (pushedScreen.current === screen) onPhoneScreen(undefined, 'back');
    else onPhoneScreen(undefined, 'replace');
    pushedScreen.current = null;
  }

  useEffect(() => {
    const last = lastPhoneScreen.current;
    lastPhoneScreen.current = phoneScreen;
    if (!phone) {
      if (phoneScreen) onPhoneScreen(undefined, 'replace');
      pushedScreen.current = null;
      return;
    }
    if (last === 'message' && phoneScreen !== 'message' && isReading) {
      // Back from the message.
      onCloseMessage();
    } else if (phoneScreen === 'message' && !isReading) {
      // The message closed in Mail: Back to list, Archive, Trash.
      leavePhoneScreen('message');
    } else if (isReading && phoneScreen !== 'message' && last !== 'message') {
      showPhoneScreen('message');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, phoneScreen, isReading]);

  const screen = !phone
    ? undefined
    : phoneScreen === 'mailboxes'
      ? 'mailboxes'
      : isReading
        ? 'message'
        : 'list';

  // On a phone the page itself scrolls. The list keeps its place while a
  // message or the mailboxes are on screen, and those open at the top.
  const listScrollY = useRef(0);
  const shownScreen = useRef(screen);

  useEffect(() => {
    if (screen !== 'list') return;
    // Hiding the list scrolls the page to the top; that is not the list's place.
    const remember = () => {
      if (shownScreen.current === 'list') listScrollY.current = window.scrollY;
    };
    window.addEventListener('scroll', remember, { passive: true });
    return () => window.removeEventListener('scroll', remember);
  }, [screen]);

  const shownStep = useRef(phoneScreen);
  useLayoutEffect(() => {
    const was = shownScreen.current;
    const step = shownStep.current;
    shownScreen.current = screen;
    shownStep.current = phoneScreen;
    // The screen changed, or the history step that goes with it landed.
    if (!was || (was === screen && step === phoneScreen)) return;
    const top = screen === 'list' ? listScrollY.current : 0;
    window.scrollTo(0, top);
    // The router puts the page at the top after each history step; put it
    // back once that is done.
    const frame = requestAnimationFrame(() => window.scrollTo(0, top));
    return () => cancelAnimationFrame(frame);
  }, [screen, phoneScreen]);

  // The mailboxes screen is the sidebar, so it shows even when the sidebar
  // was hidden on a wider screen.
  const sidebarOpen = useShellState((s) => s.sidebarOpen);
  const setSidebarOpen = useShellState((s) => s.setSidebarOpen);
  useEffect(() => {
    if (screen === 'mailboxes' && !sidebarOpen) setSidebarOpen(true);
  }, [screen, sidebarOpen, setSidebarOpen]);

  return { screen, showPhoneScreen, leavePhoneScreen };
}
