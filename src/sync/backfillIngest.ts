import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import { mediaDownload, type DownloadDeps, type MediaRequester } from '../wa/downloadMedia.ts';
import type { DedupStore } from './dedupStore.ts';
import type { OutboxStore } from './outboxStore.ts';
import { importFolder } from './importFolder.ts';

type AnyMsg = Record<string, any> | null | undefined;

type IngestLogger = {
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
};

export interface BackfillIngestDeps extends DownloadDeps {
  targetId?: string;
  captures?: Pick<OutboxStore, 'claimCapture' | 'acceptsZip'>;
  enforceZipCutover?: boolean;
  outbox: Pick<OutboxStore, 'has' | 'enqueue'>;
  dedup: Pick<DedupStore, 'has'>;
  outboxDir: string;
  logger: IngestLogger;
  /** Album used when a zip arrives with no caption. */
  defaultAlbum: string;
  /** Resolve the current default after downloading a captionless ZIP. */
  resolveDefaultAlbum?: () => Promise<string>;
  /** Protect shared staged paths without blocking other downloads or album waits. */
  serializeImport?: <T>(work: () => Promise<T>) => Promise<T>;
}

/** Locate a documentMessage through the common WhatsApp wrappers. */
function findDocument(message: AnyMsg): { doc: AnyMsg; caption?: string } | null {
  if (!message) return null;
  const candidates = [
    message.documentMessage,
    message.documentWithCaptionMessage?.message?.documentMessage,
    message.ephemeralMessage?.message?.documentMessage,
    message.ephemeralMessage?.message?.documentWithCaptionMessage?.message?.documentMessage,
    message.viewOnceMessageV2?.message?.documentMessage,
  ];
  for (const doc of candidates) {
    if (doc) return { doc, caption: doc.caption || undefined };
  }
  return null;
}

function isZip(doc: NonNullable<AnyMsg>): boolean {
  const name: string = doc.fileName ?? '';
  const mime: string = doc.mimetype ?? '';
  return name.toLowerCase().endsWith('.zip') || mime.includes('zip');
}

export function isBackfillArchive(m: WAMessage): boolean {
  const found = findDocument(m.message as AnyMsg);
  return !!found?.doc && isZip(found.doc);
}

type DownloadSock = MediaRequester & Pick<WASocket, 'sendMessage'>;

/**
 * Handle a message in the dedicated backfill group. If it carries a `.zip`
 * document (a WhatsApp "Export chat with media" archive), download it, unzip
 * in a temp dir, queue every photo/video via the outbox (uploaded later by
 * drain), and reply with a summary.
 *
 * Returns true if the message was a zip handled here, false otherwise.
 */
export async function handleBackfillMessage(
  sock: DownloadSock,
  m: WAMessage,
  deps: BackfillIngestDeps,
): Promise<boolean> {
  const jid = m.key?.remoteJid ?? '';
  const found = findDocument(m.message as AnyMsg);
  if (!found?.doc || !isZip(found.doc)) return false;

  const caption = found.caption?.trim();
  const fileName: string = found.doc.fileName ?? 'archive.zip';
  deps.logger.info({ fileName }, 'backfill: zip received, downloading');

  const targetId = deps.targetId ?? 'default';
  const messageId = m.key.id ? `${jid}:${m.key.id}` : undefined;
  if (deps.captures && !messageId) {
    deps.logger.warn('backfill: ZIP without a stable message id ignored');
    return true;
  }
  let summary: string;
  try {
    if (deps.enforceZipCutover && messageId && deps.captures && !deps.captures.acceptsZip(messageId, Number(m.messageTimestamp ?? 0))) {
      throw new Error('Unrecognized ZIP predates the upgrade cutover or has no timestamp; send a fresh ZIP message to confirm its destination');
    }
    // Captions and routed defaults are already known. Persist them with the
    // owner before download can fail; only legacy dynamic lookup waits.
    const knownAlbum = caption || (deps.resolveDefaultAlbum ? undefined : deps.defaultAlbum);
    const admitted = messageId ? deps.captures?.claimCapture(messageId, targetId, knownAlbum) : undefined;
    if (admitted && admitted.targetId !== targetId) {
      deps.logger.info('backfill: replay belongs to another destination; ignored');
      return true;
    }
    // Resolve in parallel with download, persisting the first known album even
    // if that download fails. A later replay must not select a newer default.
    const albumReady = (async () => {
      const resolved = admitted?.albumName ?? (caption || (deps.resolveDefaultAlbum ? await deps.resolveDefaultAlbum() : deps.defaultAlbum));
      return (messageId ? deps.captures?.claimCapture(messageId, targetId, resolved).albumName : undefined) ?? resolved;
    })();
    void albumReady.catch(() => {}); // download can fail before album lookup settles
    const normalized = { key: m.key, message: { documentMessage: found.doc } } as WAMessage;
    const buffer = await mediaDownload(sock, normalized, deps)();
    const albumName = await albumReady;
    const importArchive = async () => {
      const tmp = mkdtempSync(join(tmpdir(), 'wa-backfill-'));
      try {
        deps.logger.info({ bytes: buffer.length }, 'backfill: unzipping');
        new AdmZip(buffer).extractAllTo(tmp, /* overwrite */ true);
        return await importFolder(tmp, {
          targetId: deps.targetId,
          outbox: deps.outbox,
          dedup: deps.dedup,
          outboxDir: deps.outboxDir,
          albumName,
          logger: deps.logger,
        });
      } finally {
        try { rmSync(tmp, { recursive: true, force: true }); } catch (err) {
          deps.logger.error({ err: (err as Error).message }, 'backfill: temporary file cleanup failed');
        }
      }
    };
    const stats = await (deps.serializeImport ? deps.serializeImport(importArchive) : importArchive());
    deps.logger.info({ ...stats, album: albumName }, 'backfill: import complete');

    // A queued file is on disk, but has not reached Immich yet.
    summary =
      `Backfill queued -> album "${albumName}"\n` +
      `queued: ${stats.queued}, already in Immich: ${stats.skippedSynced}, ` +
      `already queued: ${stats.skippedQueued}, non-media: ${stats.skippedType}, ` +
      `errors: ${stats.errors}\n` +
      `Uploading to Immich in the background.`;
  } catch (err) {
    deps.logger.error({ err: (err as Error).message }, 'backfill: ingest failed');
    summary = `❌ Backfill failed: ${(err as Error).message}`;
  }
  if (jid) {
    try { await sock.sendMessage(jid, { text: summary }); } catch (err) {
      // Notification failure cannot change an already committed import result.
      deps.logger.warn({ err: (err as Error).message }, 'backfill: could not send import result');
    }
  }
  return true;
}
