import pino, { type DestinationStream } from 'pino';

// Load .env (if present) before reading LOG_LEVEL. Node >= 20.6 built-in.
try {
  process.loadEnvFile();
} catch {
  // no .env file — fall back to the real environment
}

export const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });

/** Baileys/libsignal can include a phone-number address when repairing a session. */
export const createWaLogger = (destination?: DestinationStream) =>
  pino({ level: 'warn', redact: { paths: ['address'], remove: true } }, destination);

export type Logger = typeof logger;
