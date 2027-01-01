/** Account state kept in the browser: when it must survive and when it must go. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deleteAccount, getAuthToken, initAuth } from '../src/auth';

const reply = (status: number) => vi.fn(async () => new Response(null, { status }));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('hp:auth', 'token');
});
afterEach(() => vi.unstubAllGlobals());

it('only a 401 signs the player out at boot', async () => {
  for (const status of [429, 500, 503]) {
    vi.stubGlobal('fetch', reply(status));
    await initAuth();
    expect(getAuthToken(), String(status)).toBe('token');
  }
  vi.stubGlobal('fetch', reply(401));
  await initAuth();
  expect(getAuthToken()).toBeNull();
});

it('deleting the account clears names, rooms and matches but keeps settings', async () => {
  for (const k of ['hp:nickname', 'hp:recentRooms', 'hp:history:ABCDE', 'hp:resume', 'hp:players'])
    localStorage.setItem(k, '[]');
  sessionStorage.setItem('hp:session:ABCDE', 't');
  vi.stubGlobal('fetch', reply(204));
  expect(await deleteAccount()).toBe(true);
  expect(Object.keys(localStorage)).toEqual(['hp:players']);
  expect(sessionStorage.length).toBe(0);
});
