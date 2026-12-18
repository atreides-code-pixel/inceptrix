/**
 * Render build step: download graph.bin.gz and transit.bin.gz from the data
 * release named by DATA_RELEASE_TAG, verify sha256, gunzip into apps/api/data.
 * Streams to disk: never loads a whole file into memory.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

const tag = process.env.DATA_RELEASE_TAG ?? 'data-latest';
const repo = process.env.GITHUB_REPO ?? 'atreides-code-pixel/inceptrix';
const token = process.env.GITHUB_TOKEN;

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

async function download(url: string, target: string): Promise<void> {
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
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

async function main(): Promise<void> {
  const dir = resolve(process.cwd(), 'apps/api/data');
  await mkdir(dir, { recursive: true });

  const base = `https://github.com/${repo}/releases/download/${tag}`;
  const manifestPath = resolve(dir, 'manifest.json');
  try {
    await download(`${base}/manifest.json`, manifestPath);
  } catch (error) {
    console.warn(`No release manifest at ${base}/manifest.json (${(error as Error).message})`);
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
      await download(`${base}/${name}.bin.gz`, gz);
    } catch (error) {
      if (name === 'transit') {
        console.warn(`transit.bin.gz unavailable (${(error as Error).message}); bus and metro will be disabled.`);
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
    await writeFile(
      resolve(dir, `${name}.sha256`),
      `${digest}  ${name}.bin\n`,
    );
    console.log(`${name}.bin ready (${digest.slice(0, 12)}…, sha256 ${expected ? 'verified' : 'recorded'})`);
  }

  const graphPath = resolve(dir, 'graph.bin');
  if (!existsSync(graphPath) || statSync(graphPath).size === 0) {
    throw new Error(`graph.bin was not fetched into ${dir} from ${base}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
