/**
 * Device-wide memory of the seats this device holds, so an unfinished game can
 * be resumed after the browser tab is gone. The live token stays per-tab in
 * sessionStorage (socket.ts) — two tabs must never fight over one seat — so this
 * localStorage copy is only ever used when the player explicitly asks to
 * continue (`adoptResume`), never by merely opening a room link.
 */
import { loadSessionToken, storeSessionToken } from './sessionToken';

const RESUME_KEY = 'hp:resume';
const RESUME_LIMIT = 8;
/** Matches how long the server keeps a paused solo match. */
const RESUME_TTL_MS = 24 * 60 * 60 * 1000;

interface ResumeEntry {
  code: string;
  token: string;
  /** Epoch ms of the latest welcome for this seat. */
  at: number;
}

function load(now: number): ResumeEntry[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(RESUME_KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (e): e is ResumeEntry =>
        typeof e === 'object' &&
        e !== null &&
        typeof (e as ResumeEntry).code === 'string' &&
        typeof (e as ResumeEntry).token === 'string' &&
        typeof (e as ResumeEntry).at === 'number' &&
        now - (e as ResumeEntry).at < RESUME_TTL_MS,
    );
  } catch {
    return [];
  }
}

function save(entries: ResumeEntry[]): void {
  try {
    if (entries.length === 0) localStorage.removeItem(RESUME_KEY);
    else localStorage.setItem(RESUME_KEY, JSON.stringify(entries));
  } catch {
    // Private mode / quota — resuming then only works within this tab.
  }
}

/** Remember the seat held in `code`, newest first. */
export function rememberResume(code: string, token: string, now = Date.now()): void {
  const rest = load(now).filter((e) => e.code !== code);
  save([{ code, token, at: now }, ...rest].slice(0, RESUME_LIMIT));
}

/** Drop a room that can no longer be continued (stopped by this player). */
export function forgetResume(code: string): void {
  save(load(Date.now()).filter((e) => e.code !== code));
}

/** Signing out ends this device's claim to every remembered seat. */
export function clearResume(): void {
  save([]);
}

/** This device's token for a room: the tab's own, else the remembered one. */
export function resumeToken(code: string): string | null {
  return loadSessionToken(code) ?? load(Date.now()).find((e) => e.code === code)?.token ?? null;
}

/** The player chose to continue `code` here: make its seat this tab's own. */
export function adoptResume(code: string): void {
  const token = resumeToken(code);
  if (token !== null) storeSessionToken(code, token);
}
