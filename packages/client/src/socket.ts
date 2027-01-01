/**
 * Typed WebSocket client for the frozen @hp/protocol wire contract.
 *
 *  - Single connection singleton; `connect()` is idempotent per room.
 *  - Auto-reconnect with exponential backoff (250 ms → 5 s cap).
 *  - Session tokens persisted in sessionStorage per room code, i.e. PER TAB: a
 *    reload or wake reconnects to the same seat, while a second tab of the same
 *    room in the same browser gets its OWN session — so two seats can be played
 *    side by side (e.g. host + a local second player). A device-wide copy
 *    (resume.ts) lets the player explicitly continue after closing the tab.
 *  - iOS suspend rule (docs/plan.md §3): on visibilitychange→visible and on
 *    pageshow we UNCONDITIONALLY refresh — resync over the live socket plus a
 *    watchdog that force-reconnects if the socket is a zombie (iOS kills
 *    sockets silently; readyState may lie).
 *  - App-level ping every 20 s (in addition to server-side ws pings).
 *
 * This module is the ONLY writer of the store's `server` slice (via
 * `serverApply`). Server→client messages are trusted per the protocol header:
 * typed cast, no runtime validation.
 */
import type { PlayerAction } from '@hp/engine';
import {
  type ClientMsg,
  type ConfigPatch,
  type Emote,
  type LobbyCmd,
  PROTOCOL_VERSION,
  type ServerMsg,
} from '@hp/protocol';
import { getAuthToken } from './auth';
import { recordRoomHistory } from './history';
import { isLearnActive, stopLearn, submitLearnAction } from './localMatch';
import { rememberResume } from './resume';
import { loadSessionToken, storeSessionToken } from './sessionToken';
import { serverApply, useStore } from './store';

export { loadSessionToken, sessionKey } from './sessionToken';

// ── Tunables (exported for tests) ────────────────────────────────────────────

export const BACKOFF_BASE_MS = 250;
export const BACKOFF_CAP_MS = 5_000;
export const PING_INTERVAL_MS = 20_000;
export const WAKE_WATCHDOG_MS = 3_000;

/** Reconnect delay for the nth consecutive attempt (1-based): 250, 500, … 5000. */
export function backoffDelay(attempt: number): number {
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

/**
 * Server close codes that must NOT be retried: reconnecting would just earn the
 * same close forever (two tabs stealing each other's session, a gone/full room,
 * a version mismatch). Each maps to the i18n key surfaced as a dead-end. Every
 * other close (network blips, 1006, server restart) still auto-reconnects.
 */
export const TERMINAL_CLOSE: Readonly<Record<number, string>> = {
  4000: 'error.roomClosed', // room idle-closed / abandoned
  4001: 'error.sessionReplaced', // superseded by another connection (other tab)
  4002: 'error.protocolVersion', // client too old
  4004: 'error.roomNotFound', // room does not exist
  4006: 'error.roomFull', // room at its session cap
};

/**
 * The same dead-end reasons as codes, for when the server delivers one as an
 * `error` *message* rather than (only) a WS close code. This is the backstop
 * for proxies that rewrite the application close code (4000/4004…) to a bare
 * 1006: the JSON error frame still arrives, so we can stop retrying on it
 * instead of reconnecting into the same gone room forever.
 */
export const TERMINAL_ERROR_CODES: ReadonlySet<string> = new Set([
  ...Object.values(TERMINAL_CLOSE),
  // A room-session capability is permanently bound to its original account
  // while seated. Retrying with the current (different) login cannot succeed.
  'error.accountLocked',
  'error.rankedDuplicateAccount',
  'error.rankedNeedsLogin',
]);

// ── Connection singleton ─────────────────────────────────────────────────────

interface Desired {
  roomCode: string | undefined;
  sessionToken: string | undefined;
  nickname: string | undefined;
  /** Initial room config for creation; ignored by the server on join/rejoin. */
  config: ConfigPatch | undefined;
  /** Display name of the initial config (null = "Oletus"); creation only. */
  configName: string | null | undefined;
  /**
   * Matchmaking intent. Used until the found match starts: a waiting player's
   * seat is freed the moment they drop, so a reconnect has to queue again.
   */
  matchmaking: { players: 2 | 3 | 4; ranked: boolean } | undefined;
}

let desired: Desired | null = null;
let ws: WebSocket | null = null;
/** Bumped on every new socket; stale socket callbacks are ignored. */
let generation = 0;
let attempts = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let wakeWatchdog: ReturnType<typeof setTimeout> | null = null;
let intentionalClose = false;

function wsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/ws`;
}

function clearTimers(): void {
  if (reconnectTimer !== null) clearTimeout(reconnectTimer);
  if (pingTimer !== null) clearInterval(pingTimer);
  if (wakeWatchdog !== null) clearTimeout(wakeWatchdog);
  reconnectTimer = null;
  pingTimer = null;
  wakeWatchdog = null;
}

function send(msg: ClientMsg): boolean {
  if (ws === null || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

/** Still looking for a match: nothing found yet, or waiting for the table to fill. */
function isQueueing(d: Desired): boolean {
  if (d.matchmaking === undefined) return false;
  return d.roomCode === undefined || useStore.getState().server.room?.status === 'lobby';
}

function openSocket(): void {
  if (desired === null) return;
  const gen = ++generation;
  if (wakeWatchdog !== null) {
    clearTimeout(wakeWatchdog);
    wakeWatchdog = null;
  }

  const socket = new WebSocket(wsUrl());
  ws = socket;

  socket.onopen = () => {
    if (gen !== generation || desired === null) return;
    const hello: Extract<ClientMsg, { t: 'hello' }> = { t: 'hello', v: PROTOCOL_VERSION };
    const queueing = isQueueing(desired);
    if (desired.roomCode !== undefined && !queueing) hello.roomCode = desired.roomCode;
    if (desired.sessionToken !== undefined) hello.sessionToken = desired.sessionToken;
    if (desired.nickname !== undefined) hello.nickname = desired.nickname;
    // The signed-in account token (if any) binds this connection to the user;
    // read fresh so a sign-in/out between connects is always reflected.
    const authToken = getAuthToken();
    if (authToken !== null) hello.auth = authToken;
    // Matchmaking: the server picks/opens the room. On a reconnect the session
    // token goes along, so a seat the server still holds is resumed instead.
    if (queueing && desired.matchmaking !== undefined) {
      hello.matchmaking = desired.matchmaking;
    }
    // Only meaningful when creating a room (no roomCode / no matchmaking yet).
    else if (desired.roomCode === undefined && desired.config !== undefined) {
      hello.config = desired.config;
      if (desired.configName !== undefined) hello.configName = desired.configName;
    }
    socket.send(JSON.stringify(hello));
    if (pingTimer !== null) clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ t: 'ping' }), PING_INTERVAL_MS);
  };

  socket.onmessage = (raw: MessageEvent) => {
    if (gen !== generation) return;
    if (wakeWatchdog !== null) {
      // Any traffic proves the socket is alive; call off the zombie hunt.
      clearTimeout(wakeWatchdog);
      wakeWatchdog = null;
    }
    let msg: ServerMsg;
    try {
      msg = JSON.parse(String(raw.data)) as ServerMsg;
    } catch {
      return; // garbage frame; ignore
    }
    handleMessage(msg);
  };

  socket.onclose = (ev: CloseEvent) => {
    if (gen !== generation) return;
    ws = null;
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    serverApply.setConnected(false);
    const terminal = TERMINAL_CLOSE[ev.code];
    if (terminal !== undefined) {
      // The server told us this connection is a dead end — stop the reconnect
      // loop entirely (otherwise two tabs / a gone room flap forever) and hand
      // the reason to the UI.
      desired = null;
      clearTimers();
      serverApply.setFatal(terminal);
      return;
    }
    if (!intentionalClose) scheduleReconnect();
  };

  socket.onerror = () => {
    // onclose always follows; reconnect logic lives there.
  };
}

function scheduleReconnect(): void {
  if (desired === null || reconnectTimer !== null) return;
  attempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    // Re-read the persisted token: a parallel tab may have refreshed it.
    if (desired !== null && desired.roomCode !== undefined) {
      desired.sessionToken = loadSessionToken(desired.roomCode) ?? desired.sessionToken;
    }
    openSocket();
  }, backoffDelay(attempts));
}

function handleMessage(msg: ServerMsg): void {
  switch (msg.t) {
    case 'welcome':
      attempts = 0;
      if (desired !== null) {
        // Room creation / matchmaking: we learn the code from the welcome.
        // Persist it so reconnects rejoin by code (and Home can navigate to
        // /r/CODE).
        desired.roomCode = msg.room.code;
        desired.sessionToken = msg.sessionToken;
      }
      // A spectator's session is gone once they leave; storing it would hide a
      // seat this device holds in the same room (see resumeToken).
      if (msg.seat !== null) {
        storeSessionToken(msg.room.code, msg.sessionToken);
        rememberResume(msg.room.code, msg.sessionToken);
      }
      serverApply.welcome(msg);
      break;
    case 'room':
      serverApply.room(msg);
      break;
    case 'update':
      serverApply.update(msg);
      break;
    case 'emote':
      serverApply.emote(msg);
      break;
    case 'error':
      if (TERMINAL_ERROR_CODES.has(msg.code)) {
        // Dead-end reason as a message: stop the reconnect loop (as onclose
        // does for the matching close code) and surface it to the UI. Clearing
        // `desired` also neutralizes the socket close that follows — a 1006
        // from a code-rewriting proxy would otherwise reschedule a reconnect.
        desired = null;
        clearTimers();
        serverApply.setFatal(msg.code);
        break;
      }
      serverApply.error(msg);
      break;
    case 'history': {
      // Room-scoped match summaries; persisted locally for the History screen.
      const code = useStore.getState().server.room?.code ?? desired?.roomCode;
      if (code !== undefined) recordRoomHistory(code, msg.matches);
      useStore.getState().setHistory(msg.matches);
      break;
    }
    case 'pong':
      break; // pong only feeds the watchdog above
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Connect (or reconnect) to a room. Omit `roomCode` to create a new room;
 * `config` is the initial room config for creation (preset + overrides) and
 * is ignored by the server when joining an existing room. Idempotent: calling
 * again for the room we are already connected to just triggers a resync.
 */
export function connect(
  roomCode?: string,
  sessionToken?: string,
  nickname?: string,
  config?: ConfigPatch,
  configName?: string | null,
): void {
  const code = roomCode?.toUpperCase();
  installWakeHandlers();

  if (
    desired !== null &&
    code !== undefined &&
    desired.roomCode === code &&
    ws !== null &&
    ws.readyState === WebSocket.OPEN
  ) {
    send({ t: 'resync' });
    return;
  }

  const switchingRoom = desired !== null && desired.roomCode !== code;
  intentionalClose = true; // silence the auto-reconnect of the old socket
  ws?.close();
  clearTimers();
  if (switchingRoom) serverApply.reset();
  // A fresh attempt clears any prior dead-end so screens leave the error state.
  serverApply.setFatal(null);

  desired = {
    roomCode: code,
    sessionToken:
      sessionToken ?? (code !== undefined ? (loadSessionToken(code) ?? undefined) : undefined),
    nickname,
    config,
    configName,
    // Same room, dropped socket: still the match this player queued for.
    matchmaking: code !== undefined && desired?.roomCode === code ? desired.matchmaking : undefined,
  };
  attempts = 0;
  intentionalClose = false;
  openSocket();
}

/**
 * Enter matchmaking: the server finds/opens a matchmade room for the bucket,
 * auto-seats us, and auto-starts when it fills. The room code arrives in the
 * welcome (like room creation) — Home navigates to /r/CODE off `server.room`.
 */
export function findMatch(players: 2 | 3 | 4, ranked: boolean, nickname?: string): void {
  installWakeHandlers();
  intentionalClose = true; // silence the auto-reconnect of any old socket
  ws?.close();
  clearTimers();
  serverApply.reset();
  serverApply.setFatal(null);
  desired = {
    roomCode: undefined,
    sessionToken: undefined,
    nickname,
    config: undefined,
    configName: undefined,
    matchmaking: { players, ranked },
  };
  attempts = 0;
  intentionalClose = false;
  openSocket();
}

/** Tear the connection down on purpose (leaving the room). */
export function disconnect(): void {
  // Also stop any offline learn driver so its timers don't fire post-exit.
  stopLearn();
  intentionalClose = true;
  clearTimers();
  // Invalidate this socket's callbacks before closing it. Browsers may still
  // deliver a frame already queued on the networking task source after close;
  // without the generation bump that stale update could repopulate the room
  // slice immediately after reset and leave Home showing the departed table.
  generation += 1;
  ws?.close();
  ws = null;
  desired = null;
  // Wipe the room slice, not just the flags: a navigate-to-Home right after
  // this must not leave a stale `room` behind, or the ConnectionBanner would
  // render "reconnecting…" on the home screen (connected=false, room≠null).
  serverApply.reset();
}

/**
 * Submit a game action. Returns the generated actionId (also stored as
 * ui.pendingActionId), or null if the socket is down.
 */
export function sendAction(action: PlayerAction): string | null {
  const actionId = crypto.randomUUID();
  // Learning modes run the engine locally — route the move to the offline
  // driver instead of the socket. It applies + re-snapshots the store itself.
  if (isLearnActive()) {
    useStore.getState().setPendingAction(actionId);
    submitLearnAction(action);
    return actionId;
  }
  const knownSeq = useStore.getState().server.seq;
  if (!send({ t: 'action', actionId, knownSeq, action })) {
    useStore.getState().pushToast({ kind: 'error', code: 'error.notConnected' });
    return null;
  }
  useStore.getState().setPendingAction(actionId);
  return actionId;
}

/** Submit a lobby command. Returns the generated actionId, or null if offline. */
export function sendLobby(cmd: LobbyCmd): string | null {
  const actionId = crypto.randomUUID();
  // Learn mode has no lobby (single scripted deal); such commands are no-ops.
  if (isLearnActive()) return actionId;
  if (!send({ t: 'lobby', actionId, cmd })) {
    useStore.getState().pushToast({ kind: 'error', code: 'error.notConnected' });
    return null;
  }
  return actionId;
}

/** Ask the server for a fresh full snapshot. */
export function resync(): void {
  send({ t: 'resync' });
}

/**
 * Fire a preset table reaction. Best-effort: returns false if the socket is
 * down (no toast — a dropped emote is silent). The server echoes it back to
 * everyone including us, so the bubble appears via the normal `emote` message.
 */
export function sendEmote(emote: Emote): boolean {
  return send({ t: 'emote', emote });
}

// ── Wake-from-suspend handling (iOS rule — unconditional) ───────────────────

/**
 * Runs on every visibilitychange→visible and pageshow, unconditionally:
 * if the socket claims to be OPEN, resync AND arm a watchdog — no server
 * traffic within WAKE_WATCHDOG_MS means the socket is a zombie and gets
 * force-closed (auto-reconnect takes over). A dead socket reconnects now.
 */
function onWake(): void {
  if (desired === null) return;
  if (ws !== null && ws.readyState === WebSocket.OPEN) {
    send({ t: 'resync' });
    if (wakeWatchdog !== null) clearTimeout(wakeWatchdog);
    wakeWatchdog = setTimeout(() => {
      wakeWatchdog = null;
      ws?.close(); // triggers onclose → scheduleReconnect
    }, WAKE_WATCHDOG_MS);
  } else if (reconnectTimer !== null || ws === null) {
    // Skip the remaining backoff: the user is looking at the screen NOW.
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    openSocket();
  }
}

let wakeHandlersInstalled = false;

function installWakeHandlers(): void {
  if (wakeHandlersInstalled || typeof document === 'undefined') return;
  wakeHandlersInstalled = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') onWake();
  });
  window.addEventListener('pageshow', () => onWake());
}
