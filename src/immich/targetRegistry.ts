import { getImmichUploadTimeoutMs } from '../config.ts';
import { ImmichClient } from './client.ts';
import type { RoutingConfig } from '../routing.ts';

/** One shared server, separate clients/headers/album caches for every owner. */
export class TargetRegistry {
  private readonly uploadTimeoutMs = getImmichUploadTimeoutMs();
  private readonly clients = new Map<string, ImmichClient>();
  constructor(private readonly url: string, private readonly routing: RoutingConfig) {}

  get(targetId: string): ImmichClient {
    const key = this.routing.targets.get(targetId);
    if (!key) throw new Error('Queued target is not configured; upload retained');
    let client = this.clients.get(targetId);
    if (!client) {
      client = new ImmichClient({ baseUrl: this.url, apiKey: key, ownedAlbumsOnly: true,
        fetchImpl: (input, init) => fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(
          init?.method === 'POST' && init.body instanceof FormData ? this.uploadTimeoutMs : 30_000,
        ) }),
      });
      this.clients.set(targetId, client);
    }
    return client;
  }
}
