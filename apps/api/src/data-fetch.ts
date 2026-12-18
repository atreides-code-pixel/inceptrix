/**
 * Runtime fallback: if the build step did not download the data release, fetch
 * graph.bin and transit.bin from GitHub before loading the graph. Streams to
 * disk so memory stays low.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { createGunzip } from 'node:zlib';
import { env } from './config/env.js';
import { logger } from './util/logger.js';

const DEFAULT_REPO = 'atreides-code-pixel/inceptrix';

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

async function download(url: string, target: string, token?: string): Promise<void> {
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, { headers });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} for ${url}`);
      await pipeline(
        Readable.fromWeb(response.body as unknown as WebReadableStream),
        createWriteStream(target),
      );
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function ensureDataFiles(dir: string): Promise<void> {
  const graphPath = resolve(dir, 'graph.bin');
  if (existsSync(graphPath) && statSync(graphPath).size > 0) return;

  const repo = env.GITHUB_REPO ?? DEFAULT_REPO;
  const tag = env.DATA_RELEASE_TAG;
  const token = process.env.GITHUB_TOKEN;
  const base = `https://github.com/${repo}/releases/download/${tag}`;
  await mkdir(dir, { recursive: true });
  logger.info({ repo, tag, dir }, 'graph.bin missing: downloading data release');

  const manifestPath = resolve(dir, 'manifest.json');
  try {
    await download(`${base}/manifest.json`, manifestPath, token);
  } catch (error) {
    logger.warn({ error: error instanceof Error ? error.message : error }, 'release manifest unavailable');
  }

  let manifest: Record<string, string> = {};
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, string>;
  } catch {
    manifest = {};
  }

  for (const name of ['graph', 'transit']) {
    const gz = resolve(dir, `${name}.bin.gz`);
    const bin = resolve(dir, `${name}.bin`);
    const tmp = resolve(dir, `${name}.bin.tmp`);
    try {
      await download(`${base}/${name}.bin.gz`, gz, token);
    } catch (error) {
      if (name === 'transit') {
        logger.warn(
          { error: error instanceof Error ? error.message : error },
          'transit.bin.gz unavailable: bus and metro will be disabled',
        );
        continue;
      }
      throw error;
    }
    await pipeline(createReadStream(gz), createGunzip(), createWriteStream(tmp));
    const digest = await sha256(tmp);
    const expected = manifest[`${name}.bin`];
    if (expected && expected !== digest) {
      await rm(tmp, { force: true });
      throw new Error(`${name}.bin sha256 mismatch: expected ${expected}, got ${digest}`);
    }
    await rename(tmp, bin);
    await rm(gz, { force: true });
    await writeFile(resolve(dir, `${name}.sha256`), `${digest}  ${name}.bin\n`);
    logger.info({ name, digest: digest.slice(0, 12) }, 'data file ready');
  }

  if (!existsSync(graphPath) || statSync(graphPath).size === 0) {
    throw new Error(`graph.bin was not fetched into ${dir} from ${base}`);
  }
}
