/** The device-wide seat memory must not outlive the player's sign-out. */
import { beforeEach, expect, it } from 'vitest';
import { signOut } from '../src/auth';
import { rememberResume, resumeToken } from '../src/resume';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

it('expires after a day', () => {
  rememberResume('AB2CD', 'token', Date.now() - 25 * 60 * 60 * 1000);
  expect(resumeToken('AB2CD')).toBeNull();
});

it('is cleared on sign-out', () => {
  rememberResume('AB2CD', 'token');
  expect(resumeToken('AB2CD')).toBe('token');
  signOut();
  expect(resumeToken('AB2CD')).toBeNull();
});
