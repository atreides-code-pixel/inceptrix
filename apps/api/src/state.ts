import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from './config/env.js';
import { model } from './config/model.js';
import { RoadGraph, loadGraphBin } from './engine/graph.js';
import { ensureDataFiles } from './data-fetch.js';
import { TransitNetwork, loadTransitBin } from './engine/transit.js';
import { leaveOneOut } from './engine/validation.js';
import { airService } from './services/air.js';
import { logger } from './util/logger.js';
import { SearchQueue } from './util/queue.js';
import { initStore, getStore } from './db/store.js';
import { seedSimulated } from './seed/index.js';

const startedAt = Date.now();

export const runtime = {
  graph: null as RoadGraph | null,
  transit: null as TransitNetwork | null,
  ready: false,
  bootError: null as string | null,
  queue: new SearchQueue(env.MAX_CONCURRENT_SEARCHES),
  latencyMs: [] as number[],
  llmCalls: 0,
  llmDay: new Date().toISOString().slice(0, 10),
  startedAt,
  version: '1.0.0',
};

export function dataDir(): string {
  const candidates = [
    resolve(process.cwd(), 'apps/api/data'),
    resolve(process.cwd(), 'data'),
    resolve(process.cwd(), '../../apps/api/data'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

export function recordLatency(ms: number): void {
  runtime.latencyMs.push(ms);
  if (runtime.latencyMs.length > 500) runtime.latencyMs.shift();
}

export function latencyPercentiles(): { p50: number; p95: number; samples: number } {
  if (runtime.latencyMs.length === 0) return { p50: 0, p95: 0, samples: 0 };
  const sorted = [...runtime.latencyMs].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!;
  return {
    p50: Math.round(at(0.5)),
    p95: Math.round(at(0.95)),
    samples: sorted.length,
  };
}

export function llmBudgetLeft(): number {
  const today = new Date().toISOString().slice(0, 10);
  if (runtime.llmDay !== today) {
    runtime.llmDay = today;
    runtime.llmCalls = 0;
  }
  return Math.max(0, model.insights.dailyLlmBudget.value - runtime.llmCalls);
}

export function countLlmCall(): void {
  const today = new Date().toISOString().slice(0, 10);
  if (runtime.llmDay !== today) {
    runtime.llmDay = today;
    runtime.llmCalls = 0;
  }
  runtime.llmCalls += 1;
}

async function loadData(): Promise<void> {
  const dir = dataDir();
  const graphPath = resolve(dir, 'graph.bin');
  const transitPath = resolve(dir, 'transit.bin');

  if (!existsSync(graphPath)) {
    await ensureDataFiles(dir);
  }

  if (!existsSync(graphPath)) {
    runtime.bootError = `graph.bin not found in ${dir}. Run the data pipeline (npm run data:graph) or npm run fetch:data.`;
    logger.error({ dir }, runtime.bootError);
    return;
  }

  const graph = await loadGraphBin(graphPath);
  runtime.graph = graph;

  if (existsSync(transitPath)) {
    runtime.transit = await loadTransitBin(transitPath, model.routing.transferWalkM.value);
  } else {
    logger.warn({ transitPath }, 'transit.bin not found: bus and metro will be unavailable');
  }

  airService.attachGraph(() => runtime.graph);
  runtime.ready = true;

  const rss = process.memoryUsage().rss / 1_048_576;
  logger.info(
    {
      nodes: graph.nodeCount,
      edges: graph.edgeCount,
      graphMb: Math.round((graph.memoryBytes() / 1_048_576) * 10) / 10,
      stops: runtime.transit?.meta.stopCount ?? 0,
      patterns: runtime.transit?.meta.patternCount ?? 0,
      rssMb: Math.round(rss),
      buildDate: new Date(graph.meta.buildDate * 1000).toISOString(),
    },
    'graph loaded',
  );
}

export async function bootstrap(): Promise<void> {
  const store = await initStore();
  try {
    await loadData();
  } catch (error) {
    runtime.bootError = error instanceof Error ? error.message : String(error);
    logger.error({ error: runtime.bootError }, 'graph load failed');
    return;
  }

  airService.attachGraph(() => runtime.graph);
  await airService.ensureFresh().catch((error) => {
    logger.warn({ error: error instanceof Error ? error.message : error }, 'initial air refresh failed');
  });

  const validation = leaveOneOut(airService.stations);
  if (validation.nStations >= 3) {
    await store
      .addValidation({
        n_stations: validation.nStations,
        mae: validation.mae,
        rmse: validation.rmse,
        bias: validation.bias,
      })
      .catch(() => undefined);
  }

  if (env.SEED_SIMULATED) {
    const hasSeeded = await store.hasSimulated().catch(() => false);
    if (!hasSeeded) {
      logger.info('SEED_SIMULATED is on and no simulated rows exist: seeding now');
      const cap = env.SEED_JOURNEYS ?? model.seed.bootJourneyCap.value;
      await seedSimulated({ journeys: cap, days: 14 }).catch((error) => {
        logger.error({ error: error instanceof Error ? error.message : error }, 'seeding failed');
      });
    }
  }

  logger.info({ store: getStore().kind }, 'bootstrap complete');
}
