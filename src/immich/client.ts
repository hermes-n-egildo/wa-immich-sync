import type { UploadResult } from '../types.ts';

/** Status is safe to report without storing an upstream response body. */
export class ImmichHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface ImmichClientOptions {
  baseUrl: string;
  apiKey: string;
  deviceId?: string;
  /** Routed accounts only file into albums owned by the API-key user. Requires user.read. */
  ownedAlbumsOnly?: boolean;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
}

interface AlbumSummary {
  id: string;
  albumName: string;
  ownerId?: string;
  albumUsers?: { role: string; user: { id: string } }[];
}

/** Everything Immich needs about an asset besides its bytes. */
export interface UploadMeta {
  /** Becomes deviceAssetId — the stable per-message key. */
  messageId: string;
  fileName: string;
  mimeType: string;
  timestamp: Date;
}

/** Thin REST client for an Immich server (API-key auth via `x-api-key`). */
export class ImmichClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly deviceId: string;
  private readonly fetch: typeof fetch;
  private readonly ownedAlbumsOnly: boolean;
  private ownerId?: string;
  private readonly albumCache = new Map<string, string>(); // name -> id

  constructor(opts: ImmichClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.deviceId = opts.deviceId ?? 'wa-immich-sync';
    this.fetch = opts.fetchImpl ?? fetch;
    this.ownedAlbumsOnly = opts.ownedAlbumsOnly ?? false;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { 'x-api-key': this.apiKey, accept: 'application/json', ...extra };
  }

  /**
   * Liveness probe. Throws while Immich is unreachable or still booting.
   *
   * Nothing in the daemon's startup path blocks on this any more — ingest
   * stages media to disk regardless of whether Immich is reachable, and
   * `drain` retries uploads with backoff until it answers, so there is no
   * gate left for this to hold open. Kept as a small, direct yes/no
   * readiness check for callers outside that flow — CLI tooling, a
   * monitoring probe, a manual sanity check against IMMICH_URL — rather than
   * as a precondition anything here waits on.
   */
  async ping(): Promise<void> {
    const res = await this.fetch(`${this.baseUrl}/api/server/ping`, { headers: this.headers() });
    if (!res.ok) {
      throw new ImmichHttpError(res.status, `Immich ping failed (${res.status}): ${await safeText(res)}`);
    }
  }

  /**
   * Upload from a Blob. Drain passes a file-backed Blob (`fs.openAsBlob`) so a
   * large video streams instead of being read entirely into memory.
   */
  async uploadBlob(blob: Blob, meta: UploadMeta): Promise<UploadResult> {
    // fs.openAsBlob() does not infer a type from the extension, so a file-backed
    // blob arrives untyped and would be sent as application/octet-stream. Re-type
    // it here rather than trusting every caller to remember; slice() keeps the
    // blob file-backed, so this does not read the media into memory.
    const body = blob.type === meta.mimeType ? blob : blob.slice(0, blob.size, meta.mimeType);

    const form = new FormData();
    form.append('assetData', body, meta.fileName);
    form.append('deviceAssetId', meta.messageId);
    form.append('deviceId', this.deviceId);
    form.append('fileCreatedAt', meta.timestamp.toISOString());
    form.append('fileModifiedAt', meta.timestamp.toISOString());
    form.append('filename', meta.fileName);

    const res = await this.fetch(`${this.baseUrl}/api/assets`, {
      method: 'POST',
      headers: this.headers(),
      body: form,
    });
    if (!res.ok) {
      throw new ImmichHttpError(res.status, `Immich upload failed (${res.status}): ${await safeText(res)}`);
    }
    const data = (await res.json()) as { id?: string; status?: string };
    // Validate before the caller acts on it. Drain deletes the staged file once
    // this resolves, so an id-less 200 would lose the media irrecoverably.
    if (typeof data?.id !== 'string' || data.id === '') {
      throw new Error(`Immich upload returned no asset id: ${JSON.stringify(data).slice(0, 200)}`);
    }
    return { assetId: data.id, status: (data.status as UploadResult['status']) ?? 'created' };
  }

  /** Return the id of the album named `name`, creating it if needed. Cached. */
  async ensureAlbum(name: string): Promise<string> {
    const cached = this.albumCache.get(name);
    if (cached) return cached;

    // Checking the response owner works across Immich versions whose album
    // filters differ. Do not trust a visible shared album's name as ownership.
    if (this.ownedAlbumsOnly && !this.ownerId) {
      const res = await this.fetch(`${this.baseUrl}/api/users/me`, { headers: this.headers() });
      if (!res.ok) throw new ImmichHttpError(res.status, 'Immich album ownership check failed; user.read permission is required');
      const user = await res.json() as { id?: string };
      if (typeof user?.id !== 'string' || !user.id) throw new Error('Immich returned no account id');
      this.ownerId = user.id;
    }
    const listRes = await this.fetch(`${this.baseUrl}/api/albums`, { headers: this.headers() });
    if (!listRes.ok && this.ownedAlbumsOnly) throw new ImmichHttpError(listRes.status, 'Immich owned-album lookup failed');
    if (listRes.ok) {
      const albums = (await listRes.json()) as AlbumSummary[];
      const found = albums.find((a) => a.albumName === name && (!this.ownedAlbumsOnly || (
        // Immich v2 supplies ownerId; v4 supplies albumUsers with an owner role.
        typeof a.ownerId === 'string' ? a.ownerId === this.ownerId
          : a.albumUsers?.some((entry) => entry.role === 'owner' && entry.user?.id === this.ownerId)
      )));
      if (found) {
        this.albumCache.set(name, found.id);
        return found.id;
      }
    }

    const createRes = await this.fetch(`${this.baseUrl}/api/albums`, {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ albumName: name }),
    });
    if (!createRes.ok) {
      throw new ImmichHttpError(createRes.status, `Immich create-album failed (${createRes.status}): ${await safeText(createRes)}`);
    }
    const album = (await createRes.json()) as { id: string };
    if (typeof album?.id !== 'string' || !album.id) throw new Error('Immich create-album returned no album id');
    this.albumCache.set(name, album.id);
    return album.id;
  }

  /** Add an asset to an album. Succeeds if it is already there. */
  async addToAlbum(albumId: string, assetId: string): Promise<void> {
    const res = await this.fetch(`${this.baseUrl}/api/albums/${albumId}/assets`, {
      method: 'PUT',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ ids: [assetId] }),
    });
    if (!res.ok) {
      this.forgetAlbum(albumId);
      throw new ImmichHttpError(res.status, `Immich add-to-album failed (${res.status}): ${await safeText(res)}`);
    }
    // Immich also answers 200 when it refuses the asset; the reason is per asset.
    const results = (await res.json()) as { id?: string; success?: boolean; error?: string }[];
    const result = Array.isArray(results) ? results.find((r) => r.id === assetId) : undefined;
    if (!result?.success && result?.error !== 'duplicate') {
      this.forgetAlbum(albumId);
      throw new Error(`Immich did not add the asset to the album: ${result?.error ?? 'no result for it'}`);
    }
  }

  private forgetAlbum(albumId: string): void {
    // Missing albums return different statuses across Immich versions (v2:
    // 400). Re-resolve the recorded name/ownership after any filing refusal.
    for (const [name, cachedId] of this.albumCache) if (cachedId === albumId) this.albumCache.delete(name);
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}
