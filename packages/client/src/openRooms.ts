/** Which of the rooms this device remembers are still live on the server. */
import { fetchOpenRooms, type OpenRoom } from './api';
import { loadRecentRooms } from './history';
import { resumeToken } from './resume';

/** Newest first; rooms this device holds no token for are never probed. */
export async function probeOpenRooms(): Promise<OpenRoom[]> {
  const rooms = loadRecentRooms().flatMap((r) => {
    const sessionToken = resumeToken(r.code);
    return sessionToken === null ? [] : [{ code: r.code, sessionToken }];
  });
  return fetchOpenRooms(rooms);
}
