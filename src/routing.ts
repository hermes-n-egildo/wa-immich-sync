import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { ensureDotenv } from './config.ts';

const targetId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
export const routingSchema = z.object({
  version: z.literal(1),
  targets: z.record(targetId, z.object({
    apiKeyFile: z.string().min(1),
    name: z.string().min(1).max(100).optional(),
    disabled: z.boolean().optional(),
    ownerId: z.string().min(1).max(200).optional(),
  }).strict()),
  routes: z.record(z.string().regex(/^\d+(-\d+)?@g\.us$/), z.object({
    target: targetId,
    /** Omitted: current group name; empty: no album. */
    album: z.string().optional(),
    /** Explicitly allow ZIP imports in this exact group. */
    backfill: z.boolean().optional(),
  }).strict()),
}).strict();
export type RoutingDocument = z.infer<typeof routingSchema>;

export function parseRoutingDocument(text: string): RoutingDocument {
  const raw = routingSchema.parse(uniqueJson(text));
  if (Object.values(raw.routes).some((route) => !Object.hasOwn(raw.targets, route.target))) {
    throw new Error('Unknown routing target');
  }
  return raw;
}

export interface AccountRoute { target: string; album?: string; backfill?: boolean }
export interface RoutingConfig {
  targets: ReadonlyMap<string, string | undefined>;
  unavailableTargets?: ReadonlyMap<string, string>;
  disabledTargets?: ReadonlySet<string>;
  files: string[];
  routes: ReadonlyMap<string, AccountRoute>;
}

/** Bound reads on the opened descriptor, including files replaced during startup. */
export function readBounded(path: string, maximum: number, secret = false): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maximum || (secret && (info.mode & 0o077))) throw new Error('invalid file');
    const bytes = Buffer.alloc(maximum + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (!count) break;
      length += count;
    }
    if (length > maximum) throw new Error('file too large');
    return bytes.subarray(0, length).toString('utf8');
  } finally { closeSync(fd); }
}

/** JSON.parse accepts duplicate keys, which could silently authorize another owner. */
function uniqueJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  const stack: { object: boolean; key: boolean; keys: Set<string> }[] = [];
  for (const token of text.match(/"(?:\\.|[^"\\])*"|[{}\[\]:,]|[^\s{}\[\]:,]+/g) ?? []) {
    const top = stack[stack.length - 1];
    if (token === '{' || token === '[') stack.push({ object: token === '{', key: true, keys: new Set() });
    else if (token === '}' || token === ']') stack.pop();
    else if (token === ',' && top?.object) top.key = true;
    else if (token.startsWith('"') && top?.object && top.key) {
      const key = JSON.parse(token) as string;
      if (top.keys.has(key)) throw new Error('duplicate JSON key');
      top.keys.add(key);
      top.key = false;
    }
  }
  return parsed;
}

/** Config and secret failures never echo file contents, API keys or parser input. */
export function loadRoutingConfig(): RoutingConfig | undefined {
  ensureDotenv();
  const path = process.env.IMMICH_ROUTING_FILE?.trim();
  if (!path) return undefined;
  try {
    const raw = parseRoutingDocument(readBounded(path, 1_048_576));
    const targets = Object.entries(raw.targets);
    const routes = Object.entries(raw.routes).filter(([, route]) => !raw.targets[route.target]!.disabled);
    // Validate structure and every reference before reading any credential.
    const unavailableTargets = new Map<string, string>();
    const credentials = new Map(targets.map(([id, t]) => {
      if (t.disabled) return [id, undefined] as const;
      try {
        const key = readBounded(resolve(dirname(path), t.apiKeyFile), 4096, true).trim();
        if (!key || /[\r\n\0]/.test(key)) throw new Error('invalid key');
        return [id, key] as const;
      } catch {
        unavailableTargets.set(id, 'Private key file unavailable or invalid');
        return [id, undefined] as const;
      }
    }));
    return { targets: credentials, unavailableTargets, disabledTargets: new Set(targets.filter(([, t]) => t.disabled).map(([id]) => id)), routes: new Map(routes), files: [resolve(path), ...targets.map(([, t]) => resolve(dirname(path), t.apiKeyFile))] };
  } catch {
    throw new Error('Invalid IMMICH_ROUTING_FILE or account key file; check schema, exact group JIDs, references and private readable key files');
  }
}
