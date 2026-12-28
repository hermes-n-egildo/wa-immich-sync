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

  let tmp: string | undefined;
  try {
    const normalized = { key: m.key, message: { documentMessage: found.doc } } as WAMessage;
    const buffer = await mediaDownload(sock, normalized, deps)();
    const albumName = caption || (deps.resolveDefaultAlbum ? await deps.resolveDefaultAlbum() : deps.defaultAlbum);
    const importArchive = async () => {
      tmp = mkdtempSync(join(tmpdir(), 'wa-backfill-'));
      deps.logger.info({ bytes: buffer.length }, 'backfill: unzipping');
      new AdmZip(buffer).extractAllTo(tmp, /* overwrite */ true);
      return importFolder(tmp, {
        outbox: deps.outbox,
        dedup: deps.dedup,
        outboxDir: deps.outboxDir,
        albumName,
        logger: deps.logger,
      });
    };
    const stats = await (deps.serializeImport ? deps.serializeImport(importArchive) : importArchive());
    deps.logger.info({ ...stats, album: albumName }, 'backfill: import complete');

    if (jid) {
      // "already in Immich" and "already queued" are kept separate — the
      // latter is staged but NOT yet uploaded, and folding it into one
      // "already-synced" counter would tell the operator hundreds of photos
      // are safe in Immich when they are only sitting in the outbox waiting
      // on a drain that may be hours behind.
      const summary =
        `Backfill queued -> album "${albumName}"\n` +
        `queued: ${stats.queued}, already in Immich: ${stats.skippedSynced}, ` +
        `already queued: ${stats.skippedQueued}, non-media: ${stats.skippedType}, ` +
        `errors: ${stats.errors}\n` +
        `Uploading to Immich in the background.`;
      await sock.sendMessage(jid, { text: summary });
    }
  } catch (err) {
    deps.logger.error({ err: (err as Error).message }, 'backfill: ingest failed');
    if (jid) await sock.sendMessage(jid, { text: `❌ Backfill failed: ${(err as Error).message}` });
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
  return true;
}
