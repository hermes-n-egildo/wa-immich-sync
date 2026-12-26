import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { addTransactionCapability, DEFAULT_CONNECTION_CONFIG, useMultiFileAuthState } from '@whiskeysockets/baileys';
import pino from 'pino';
import { copyLegacySenderKeys } from '../src/wa/legacySenderKeys.ts';
import fixture from './fixtures/baileys6-lid-sender-key.json' with { type: 'json' };

const COPY = fixture.fileName.replace(/--(\d+)--/, '--$1_1--');

function authDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'sender-keys-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

/** Real Baileys 7 decryption of a message queued before the upgrade. */
async function decryptQueued(dir: string): Promise<string> {
  const { state } = await useMultiFileAuthState(dir);
  const logger = pino({ level: 'silent' });
  const keys = addTransactionCapability(state.keys, logger, DEFAULT_CONNECTION_CONFIG.transactionOpts);
  const repo = DEFAULT_CONNECTION_CONFIG.makeSignalRepository({ creds: state.creds, keys }, logger);
  const plain = await repo.decryptGroupMessage({
    group: '120363000000000000@g.us',
    authorJid: '900000000002:3@lid',
    msg: Buffer.from(fixture.queuedCiphertext, 'base64'),
  });
  return Buffer.from(plain).toString();
}

describe('copyLegacySenderKeys', () => {
  it('lets Baileys 7 decrypt a LID group message with a key saved by 6.7.23', async () => {
    const dir = authDir({ [fixture.fileName]: fixture.content });
    await expect(decryptQueued(dir)).rejects.toMatchObject({ code: 'NO_SESSION' });
    expect(await copyLegacySenderKeys(dir)).toBe(1);
    expect(await decryptQueued(dir)).toBe('queued photo');
  });

  it('never overwrites a key 7.x already has, and copies nothing the second time', async () => {
    const dir = authDir({ [fixture.fileName]: 'old', [COPY]: 'new' });
    expect(await copyLegacySenderKeys(dir)).toBe(0);
    expect(readFileSync(join(dir, COPY), 'utf8')).toBe('new');
  });

  it('ignores other files and a missing directory', async () => {
    const dir = authDir({ 'creds.json': '{}', 'sender-key-memory-1@g.us.json': '{}', 'session-1.0.json': '{}' });
    expect(await copyLegacySenderKeys(dir)).toBe(0);
    expect(await copyLegacySenderKeys(join(dir, 'missing'))).toBe(0);
  });
});
