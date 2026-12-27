/** Per-tab (sessionStorage) persistence of a room's session token. */

/** sessionStorage key holding this tab's session token for a room. */
export function sessionKey(roomCode: string): string {
  return `hp:session:${roomCode.toUpperCase()}`;
}

export function loadSessionToken(roomCode: string): string | null {
  try {
    // sessionStorage (not localStorage): the token is per-tab, so two tabs of
    // the same room hold two independent seats instead of colliding on one.
    return sessionStorage.getItem(sessionKey(roomCode));
  } catch {
    return null;
  }
}

export function storeSessionToken(roomCode: string, token: string): void {
  try {
    sessionStorage.setItem(sessionKey(roomCode), token);
  } catch {
    // Private mode etc. — session survives only as long as the socket.
  }
}
