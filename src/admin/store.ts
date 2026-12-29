import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { parseRoutingDocument, readBounded, type RoutingDocument } from '../routing.ts';

export class AdminError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const jid = z.string().regex(/^\d+(-\d+)?@g\.us$/);
const key = z.string().trim().min(1).max(4095).regex(/^[^\r\n\0]+$/)
  .refine((value) => Buffer.byteLength(value) <= 4095);
export const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('addUser'), name: z.string().trim().min(1).max(100), apiKey: key }).strict(),
  z.object({ action: z.literal('rotateKey'), id, apiKey: key }).strict(),
  z.object({ action: z.literal('setEnabled'), id, enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('saveRoute'), jid, target: id, album: z.string().max(500).optional(), backfill: z.boolean(), confirmReassign: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('removeRoute'), jid }).strict(),
]);
export type AdminAction = z.infer<typeof actionSchema>;

/** File fsync, atomic publication, then directory fsync. Never truncates live config. */
function atomicWrite(path: string, contents: string): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try { writeFileSync(fd, contents); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
    const parent = openSync(dirname(path), 'r');
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}

export class AdminStore {
  constructor(readonly path: string, private readonly immichUrl: string, private readonly fetchImpl: typeof fetch = fetch) {}

  read(): { document: RoutingDocument; revision: string } {
    try {
      const text = readBounded(this.path, 1_048_576, true);
      return { document: parseRoutingDocument(text), revision: createHash('sha256').update(text).digest('hex') };
    } catch {
      throw new Error('Cannot read private routing settings. Check the JSON schema and private file permissions.');
    }
  }

  /** Bootstrap once; exact-JID legacy routes and original default key survive opt-in. */
  initialize(legacy?: { apiKey: string; groups: string[]; album?: string; backfillGroup?: string }): void {
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (statSync(dir).mode & 0o077) throw new Error('Admin routing directory must be private (mode 0700)');
    if (existsSync(this.path)) { this.read(); return; }
    const doc: RoutingDocument = { version: 1, targets: {}, routes: {} };
    let secret: string | undefined;
    if (legacy) {
      if (legacy.backfillGroup) {
        throw new Error('Prepare an explicit routing file before enabling the admin UI with legacy ZIP imports; confirm its group destination and album');
      }
      if (legacy.groups.some((g) => !jid.safeParse(g).success) || (legacy.backfillGroup && !jid.safeParse(legacy.backfillGroup).success)) {
        throw new Error('Admin setup requires exact group JIDs; replace legacy group names before enabling it');
      }
      secret = this.writeKey(legacy.apiKey);
      doc.targets.default = { name: 'Existing account', apiKeyFile: secret };
      for (const g of legacy.groups) doc.routes[g] = { target: 'default', ...(legacy.album === undefined ? {} : { album: legacy.album }) };
    }
    try { atomicWrite(this.path, JSON.stringify(doc, null, 2) + '\n'); }
    catch (err) {
      // A directory-fsync failure can occur after publication. Keep its key.
      if (secret && !existsSync(this.path)) unlinkSync(resolve(dir, secret));
      throw err;
    }
  }

  publicState() {
    const { document, revision } = this.read();
    return {
      revision,
      users: Object.entries(document.targets).map(([id, t]) => ({ id, name: t.name ?? id, enabled: !t.disabled })),
      routes: Object.entries(document.routes).map(([jid, r]) => ({ jid, ...r })),
    };
  }

  private async owner(apiKey: string): Promise<string> {
    try {
      const response = await this.fetchImpl(`${this.immichUrl.replace(/\/+$/, '')}/api/users/me`, {
        headers: { 'x-api-key': apiKey, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error('rejected'); }
      // Bound successful responses too; remote bodies are never returned to the UI.
      const reader = response.body?.getReader();
      if (!reader) throw new Error('no body');
      const chunks: Uint8Array[] = []; let size = 0;
      try {
        for (;;) {
          const next = await reader.read(); if (next.done) break;
          size += next.value.length;
          if (size > 65_536) throw new Error('large body');
          chunks.push(next.value);
        }
      } finally { await reader.cancel(); }
      const user: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return z.object({ id: z.string().min(1).max(200) }).parse(user).id;
    } catch { throw new AdminError(400, 'Cannot verify the key. Check the server, key and user.read permission. Nothing was changed.'); }
  }

  private writeKey(apiKey: string): string {
    const parsed = key.safeParse(apiKey);
    if (!parsed.success) throw new AdminError(400, 'Use a nonempty single-line Immich API key.');
    const filename = `key-${randomUUID()}`;
    const path = resolve(dirname(this.path), filename);
    const fd = openSync(path, 'wx', 0o600);
    try {
      try { writeFileSync(fd, parsed.data + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
    } catch (err) { unlinkSync(path); throw err; }
    return filename;
  }

  async change(expectedRevision: string, input: unknown): Promise<void> {
    const parsed = actionSchema.safeParse(input);
    if (!parsed.success) throw new AdminError(400, 'Check the form fields, group ID and user.');
    const action = parsed.data;
    const before = this.read();
    if (before.revision !== expectedRevision) throw new AdminError(409, 'Settings changed in another window. Reload before saving.');
    let ownerId: string | undefined;
    const importedOwners = new Map<string, string>();
    if (action.action === 'addUser' || action.action === 'rotateKey') {
      ownerId = await this.owner(action.apiKey);
      if (action.action === 'addUser') {
        for (const [targetId, target] of Object.entries(before.document.targets)) {
          if (target.ownerId) continue;
          try { importedOwners.set(targetId, await this.owner(readBounded(resolve(dirname(this.path), target.apiKeyFile), 4096, true).trim())); }
          catch {
            if (target.disabled) continue; // Its identity/queue stay paused until verified on restore.
            throw new AdminError(400, 'Cannot verify an existing user. Fix their original key/user.read permission, or remove them before adding another user. Nothing was changed.');
          }
        }
      }
      if (action.action === 'rotateKey') {
        const old = Object.hasOwn(before.document.targets, action.id) ? before.document.targets[action.id] : undefined;
        if (!old) throw new AdminError(404, 'User not found.');
        let originalOwner = old.ownerId;
        if (!originalOwner) {
          try { originalOwner = await this.owner(readBounded(resolve(dirname(this.path), old.apiKeyFile), 4096, true).trim()); }
          catch { throw new AdminError(400, 'The original key must be verifiable before its first rotation. Restore that key or add a separate user.'); }
        }
        if (ownerId !== originalOwner) throw new AdminError(400, 'That key belongs to a different Immich owner. Add a separate user instead.');
      }
    }

    if (action.action === 'setEnabled' && action.enabled) {
      const old = Object.hasOwn(before.document.targets, action.id) ? before.document.targets[action.id] : undefined;
      if (old && !old.ownerId) {
        try { importedOwners.set(action.id, await this.owner(readBounded(resolve(dirname(this.path), old.apiKeyFile), 4096, true).trim())); }
        catch { throw new AdminError(400, 'Cannot restore this imported user until its original key and user.read permission can be verified. Other users can continue.'); }
      }
      const restoredOwner = old?.ownerId ?? importedOwners.get(action.id);
      if (restoredOwner && Object.entries(before.document.targets).some(([id, t]) => id !== action.id && !t.disabled && t.ownerId === restoredOwner)) {
        throw new AdminError(400, 'This owner already has an active user. Remove that entry before restoring the original user.');
      }
    }

    // Cross-process lock plus optimistic version check after remote validation.
    let lock: number;
    try { lock = openSync(`${this.path}.lock`, 'wx', 0o600); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new AdminError(409, 'Another settings write is in progress. Retry shortly.');
      throw new AdminError(503, 'Settings storage is not writable. Check the routing directory permissions and read-only mounts, then retry.');
    }
    let createdKey: string | undefined;
    let published = false;
    try {
      const current = this.read();
      if (current.revision !== expectedRevision) throw new AdminError(409, 'Settings changed in another window. Reload before saving.');
      const doc = current.document;
      for (const [targetId, verifiedOwner] of importedOwners) doc.targets[targetId]!.ownerId = verifiedOwner;
      if (action.action === 'addUser') {
        if (Object.values(doc.targets).some((t) => t.ownerId === ownerId)) throw new AdminError(400, 'This Immich owner already has a user. Restore or use the existing entry.');
        const userId = `u-${randomUUID()}`;
        createdKey = this.writeKey(action.apiKey);
        doc.targets[userId] = { name: action.name, apiKeyFile: createdKey, ownerId };
      } else if (action.action === 'rotateKey') {
        createdKey = this.writeKey(action.apiKey);
        Object.assign(doc.targets[action.id]!, { apiKeyFile: createdKey, ownerId });
      } else if (action.action === 'setEnabled') {
        const user = Object.hasOwn(doc.targets, action.id) ? doc.targets[action.id] : undefined;
        if (!user) throw new AdminError(404, 'User not found.');
        user.disabled = !action.enabled;
      } else if (action.action === 'saveRoute') {
        const user = Object.hasOwn(doc.targets, action.target) ? doc.targets[action.target] : undefined;
        if (!user || user.disabled) throw new AdminError(400, 'Choose an active user.');
        const old = doc.routes[action.jid];
        if (old && old.target !== action.target && !action.confirmReassign) throw new AdminError(409, 'Confirm changing this group’s destination. Previously captured media keeps its original owner.');
        doc.routes[action.jid] = { target: action.target, backfill: action.backfill, ...(action.album === undefined ? {} : { album: action.album }) };
      } else { delete doc.routes[action.jid]; }
      const text = JSON.stringify(doc, null, 2) + '\n';
      if (Buffer.byteLength(text) > 1_048_576) throw new AdminError(400, 'Too many users or groups.');
      parseRoutingDocument(text);
      atomicWrite(this.path, text);
      published = true;
    } finally {
      if (createdKey && !published) {
        // Never delete a key if publication happened before a later I/O error.
        try {
          if (!Object.values(this.read().document.targets).some((t) => t.apiKeyFile === createdKey)) {
            unlinkSync(resolve(dirname(this.path), createdKey));
          }
        } catch { /* Retain private recovery material when publication is uncertain. */ }
      }
      closeSync(lock); unlinkSync(`${this.path}.lock`);
    }
  }
}
