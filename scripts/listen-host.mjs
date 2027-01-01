import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'dotenv';

/**
 * Reads a variable the way Next.js will: the process environment, then its .env files in priority order.
 * @param {string} name
 * @param {'dev' | 'start'} mode
 * @param {string} root
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | undefined}
 */
export function nextEnvValue(name, mode, root, env = process.env) {
  if (env[name] !== undefined) return env[name];
  const stage = mode === 'dev' ? 'development' : 'production';
  for (const file of [`.env.${stage}.local`, '.env.local', `.env.${stage}`, '.env']) {
    let source;
    try {
      source = readFileSync(join(root, file), 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    const value = parse(source)[name];
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * With TRUST_PROXY the app believes X-Forwarded-For, so it must be reachable
 * only through the proxy: listen on loopback unless a host is given.
 * @param {string | undefined} explicitHost
 * @param {string | undefined} trustProxyValue
 * @returns {string}
 */
export function listenHost(explicitHost, trustProxyValue) {
  if (explicitHost) return explicitHost;
  const trustProxy = ['1', 'true', 'yes'].includes(trustProxyValue?.trim().toLowerCase() ?? '');
  return trustProxy ? '127.0.0.1' : '0.0.0.0';
}
