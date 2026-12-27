/** Table-lifetime browser niceties: keep the screen on, flag a waiting turn. */
import { useEffect } from 'react';

/** Without a touch or a move for this long, let the phone sleep normally. */
export const WAKE_IDLE_MS = 5 * 60_000;

/**
 * Keeps the screen on while `active` and something has happened recently — a tap
 * or a new `activity` value (the table's latest move). The browser drops the
 * lock whenever the page is hidden, so it is requested again on return.
 * Unsupported or refused (e.g. battery saver) = the phone's normal behaviour.
 */
export function useKeepAwake(active: boolean, activity: unknown): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new `activity` restarts the idle clock.
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let requesting = false;
    let awake = true;
    let timer: ReturnType<typeof setTimeout>;

    const acquire = async (): Promise<void> => {
      if (!awake || requesting || document.hidden || (lock !== null && !lock.released)) return;
      requesting = true;
      try {
        lock = await navigator.wakeLock.request('screen');
        if (!awake) void lock.release();
      } catch {
        // Refused — nothing to do.
      } finally {
        requesting = false;
      }
    };
    const sleep = (): void => {
      awake = false;
      void lock?.release();
    };
    const touch = (): void => {
      clearTimeout(timer);
      timer = setTimeout(sleep, WAKE_IDLE_MS);
      awake = true;
      void acquire();
    };
    const onVisible = (): void => {
      if (!document.hidden) touch();
    };

    touch();
    window.addEventListener('pointerdown', touch);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', touch);
      document.removeEventListener('visibilitychange', onVisible);
      sleep();
    };
  }, [active, activity]);
}

/** Shows `title` as the tab's title while `waiting` in a hidden tab. */
export function useTurnTitle(waiting: boolean, title: string): void {
  useEffect(() => {
    if (!waiting) return;
    const original = document.title;
    const sync = (): void => {
      document.title = document.hidden ? title : original;
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      document.title = original;
    };
  }, [waiting, title]);
}
