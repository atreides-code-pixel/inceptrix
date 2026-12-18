import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline as streamPipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { log } from './log.js';

export interface OsmFeature {
  id: string;
  geometry: { type: string; coordinates: unknown };
  properties: Record<string, string | number | null>;
}

export function osmiumAvailable(): boolean {
  const result = spawnSync('osmium', ['--version'], { stdio: 'ignore', shell: false });
  return result.status === 0;
}

export async function download(url: string, target: string): Promise<void> {
  if (existsSync(target)) {
    const info = await stat(target);
    if (info.size > 0) {
      log(`reusing ${target} (${(info.size / 1_048_576).toFixed(1)} MB)`);
      return;
    }
  }
  await mkdir(dirname(target), { recursive: true });
  log(`downloading ${url}`);
  let lastError: unknown;
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(url);
      if (!response.ok || !response.body) {
        const error = new Error(`Download failed: HTTP ${response.status} ${url}`);
        // Do not retry a missing or forbidden resource.
        if (response.status >= 400 && response.status < 500) throw error;
        throw Object.assign(error, { retryable: true });
      }
      await streamPipeline(
        Readable.fromWeb(response.body as unknown as WebReadableStream),
        createWriteStream(target),
      );
      const info = await stat(target);
      if (info.size === 0) throw Object.assign(new Error(`Downloaded empty file from ${url}`), { retryable: true });
      log(`downloaded ${(info.size / 1_048_576).toFixed(1)} MB -> ${target}`);
      return;
    } catch (error) {
      lastError = error;
      await rm(target, { force: true }).catch(() => undefined);
      const retryable = (error as { retryable?: boolean }).retryable ?? true;
      if (!retryable || attempt === maxAttempts) break;
      const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : '';
      log(`download attempt ${attempt} failed (${error instanceof Error ? error.message : String(error)}${cause}); retrying`);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, attempt * 4000));
    }
  }
  throw lastError;
}

/** Clip the extract to the service bbox so the pipeline never parses all of India. */
export async function extractBbox(
  source: string,
  target: string,
  bbox: [number, number, number, number],
): Promise<void> {
  if (!osmiumAvailable()) throw new Error('osmium-tool is required (install osmium-tool in CI).');
  const [minLon, minLat, maxLon, maxLat] = bbox;
  const result = spawnSync(
    'osmium',
    ['extract', '--bbox', `${minLon},${minLat},${maxLon},${maxLat}`, '--overwrite', '-o', target, source],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) throw new Error(`osmium extract failed (exit ${result.status})`);
  if (!existsSync(target) || statSync(target).size === 0) {
    throw new Error(`osmium extract produced no output at ${target}; check that the source overlaps bbox ${bbox.join(',')}`);
  }
  log(`clipped ${(statSync(target).size / 1_048_576).toFixed(1)} MB -> ${target}`);
}

/**
 * Stream ways as GeoJSON features. `osmium export` emits full geometry per way,
 * so the pipeline never needs a node table in memory.
 */
export async function* readWays(
  pbf: string,
  _bbox: [number, number, number, number],
): AsyncGenerator<OsmFeature> {
  if (!osmiumAvailable()) throw new Error('osmium-tool is required (install osmium-tool in CI).');
  // `osmium export` has no bbox option; the input must already be clipped by extractBbox().
  const child = spawn(
    'osmium',
    [
      'export',
      '--overwrite',
      '-f',
      'geojsonseq',
      '-x',
      'print_record_separator=false',
      '--geometry-types=linestring,polygon',
      pbf,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  let exitCode: number | null = null;
  let spawnError: Error | null = null;
  child.on('error', (error) => {
    spawnError = error;
  });
  const closed = new Promise<number | null>((resolvePromise) => {
    child.on('close', (code) => {
      exitCode = code;
      resolvePromise(code);
    });
  });

  const stream = createInterface({ input: child.stdout! });
  for await (const rawLine of stream) {
    // GeoJSON Text Sequence records may start with an RS (0x1e) byte.
    const withoutRs = rawLine.startsWith('\u001e') ? rawLine.slice(1) : rawLine;
    const line = withoutRs.trim();
    if (!line.startsWith('{')) continue;
    let feature: OsmFeature;
    try {
      feature = JSON.parse(line) as OsmFeature;
    } catch {
      throw new Error(`osmium export wrote malformed GeoJSON: ${line.slice(0, 120)}`);
    }
    yield feature;
  }
  const code = await closed;
  if (spawnError) throw spawnError;
  if (code !== 0) {
    throw new Error(`osmium export failed (exit ${exitCode}); check the osmium install and the clipped PBF`);
  }
}

export function defaultBbox(): [number, number, number, number] {
  return [77.4, 12.78, 77.78, 13.16];
}

export function workDir(): string {
  return resolve(process.cwd(), 'data-pipeline/work');
}
