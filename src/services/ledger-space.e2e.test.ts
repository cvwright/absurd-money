/**
 * Against a real reeeductio server: `npm run test:e2e`, with the local server on
 * localhost:8000 or at `E2E_SERVER_URL`. Each test makes a fresh space.
 */

import { describe, expect, it } from 'vitest';
import { generateCredentials, unlockWithPassword } from './credentials.js';
import { LedgerSpace } from './ledger-space.js';

const SERVER: string = import.meta.env.E2E_SERVER_URL ?? 'http://localhost:8000';
const PASSWORD = 'correct horse battery';
const NEW_PASSWORD = 'staple tray onion fern';

// The services bind fetch to `window`.
(globalThis as { window?: unknown }).window ??= globalThis;

describe('the owner password', () => {
  it('is seen by hasPassword, from a new session with the same keys too', async () => {
    const creds = await generateCredentials(SERVER);
    const ledger = new LedgerSpace(creds);
    expect(await ledger.hasPassword()).toBe(false);

    // No retry: the SDK no longer finds the State head by the client's clock (0052).
    await ledger.setPassword(PASSWORD);
    expect(await ledger.hasPassword()).toBe(true);
    // As after connecting with the recovery key.
    expect(await new LedgerSpace(creds).hasPassword()).toBe(true);

    const unlocked = await unlockWithPassword(creds.spaceId, SERVER, PASSWORD);
    expect(unlocked.symmetricRoot).toEqual(creds.symmetricRoot);
  });

  it('can be replaced, after which only the new one unlocks, on any device (0051)', async () => {
    const creds = await generateCredentials(SERVER);
    await new LedgerSpace(creds).setPassword(PASSWORD);
    // From another session, as on a device that connected with the recovery key.
    await new LedgerSpace(creds).setPassword(NEW_PASSWORD);

    expect(await new LedgerSpace(creds).hasPassword()).toBe(true);
    const unlocked = await unlockWithPassword(creds.spaceId, SERVER, NEW_PASSWORD);
    expect(unlocked.symmetricRoot).toEqual(creds.symmetricRoot);
    expect(unlocked.keyPair.privateKey).toEqual(creds.keyPair.privateKey);
    await expect(unlockWithPassword(creds.spaceId, SERVER, PASSWORD)).rejects.toThrow();
  });
});
