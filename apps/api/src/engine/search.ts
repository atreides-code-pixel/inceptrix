import {
  CLASS_BY_INDEX,
  EDGE_FLAG,
  bandIndexForHour,
  type Confidence,
  type Leg,
  type Route,
  type RouteKind,
} from '@zephyr/shared';
import { model } from '../config/model.js';
import { clamp, planarM } from '../util/geo.js';
import { MinHeap } from '../util/heap.js';
import { aqiBandLabel } from './aqi.js';
import { doseFor, segmentConcentration, type MetContext } from './exposure.js';
import type { RoadGraph } from './graph.js';
import type { AirGrid } from './grid.js';
import { patternHopIndices, type TransitNetwork, type TransitPattern } from './transit.js';

const WALK_SPEED_MS = (model.modes.walk.speedKmh.value * 1000) / 3600;
const MAX_LAMBDA = 1e6;

export interface SearchContext {
  graph: RoadGraph;
  transit: TransitNetwork | null;
  grid: AirGrid;
  met: MetContext;
  /** Local hour used for traffic and transit bands. */
  hour: number;
  departAt: Date;
  modes: { bus: boolean; metro: boolean; car: boolean };
  corridor?: Uint8Array | null;
}

export interface PlannedLeg {
  mode: 'walk' | 'bus' | 'metro' | 'car';
  edges?: number[];
  patternIndex?: number;
  boardStop?: number;
  alightStop?: number;
  transferToStop?: number;
  timeSec: number;
  waitSec: number;
  distanceM: number;
  doseUg: number;
  environment?: string;
  routeName?: string;
  headsign?: string;
  stopCount?: number;
  headwayMinutes?: number;
  /** Distance-weighted mean of the modelled concentration on this leg (µg/m³). */
  concentrationPm25?: number;
  /** Modelled concentration per segment along this leg, for the UI strip. */
  segmentsPm25?: number[];
}

export interface PlannedRoute {
  family: 'walk' | 'transit' | 'car';
  legs: PlannedLeg[];
  timeSec: number;
  doseUg: number;
  distanceM: number;
  signature: string;
  kinds: RouteKind[];
}

interface RoadPath {
  edges: number[];
  timeSec: number;
  doseUg: number;
  distanceM: number;
}

/** Per-request concentration lookups on the live field, memoised per edge and mode. */
class EdgeConcentrations {
  private readonly walk: Float32Array;
  private readonly car: Float32Array;
  private readonly walkDone: Uint8Array;
  private readonly carDone: Uint8Array;

  constructor(
    private readonly graph: RoadGraph,
    private readonly grid: AirGrid,
    private readonly met: MetContext,
    private readonly hour: number,
  ) {
    this.walk = new Float32Array(graph.edgeCount);
    this.car = new Float32Array(graph.edgeCount);
    this.walkDone = new Uint8Array(graph.edgeCount);
    this.carDone = new Uint8Array(graph.edgeCount);
  }

  forEdge(edge: number, mode: 'walk' | 'car'): number {
    const done = mode === 'walk' ? this.walkDone : this.carDone;
    if (done[edge] === 1) return (mode === 'walk' ? this.walk : this.car)[edge]!;
    const from = this.graph.edgeFrom[edge]!;
    const to = this.graph.edgeTo[edge]!;
    const lat = (this.graph.lat[from]! + this.graph.lat[to]!) / 2 / 1e6;
    const lon = (this.graph.lon[from]! + this.graph.lon[to]!) / 2 / 1e6;
    const value = segmentConcentration(
      {
        className: this.graph.classOf(edge),
        dMajorM: this.graph.edgeDmajor[edge]!,
        greenPct: this.graph.edgeGreen[edge]!,
      },
      mode,
      this.grid,
      this.met,
      lat,
      lon,
      this.hour,
    );
    if (mode === 'walk') this.walk[edge] = value;
    else this.car[edge] = value;
    done[edge] = 1;
    return value;
  }
}

/** Stable hash of an edge sequence: two routes merge only when they are the same path. */
function edgeSignature(edges: number[]): string {
  let hash = 2166136261;
  for (const edge of edges) {
    hash ^= edge;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Distance-weighted mean of the modelled concentration on every edge of a road leg.
 * This is the value the dose was integrated from, so it carries the per-segment
 * road-class, near-major-road, green-cover, traffic and weather factors instead of
 * re-averaging the smoothed 250 m background field.
 */
function exposureFor(
  graph: RoadGraph,
  conc: EdgeConcentrations,
  edges: number[],
  mode: 'walk' | 'car',
): { concentrationPm25: number; segmentsPm25: number[] } {
  let sumLen = 0;
  let weighted = 0;
  const values: number[] = [];
  for (const edge of edges) {
    const len = graph.edgeLen[edge]!;
    const value = conc.forEdge(edge, mode);
    weighted += value * len;
    sumLen += len;
    values.push(value);
  }
  const step = Math.max(1, Math.ceil(values.length / 40));
  const segmentsPm25: number[] = [];
  for (let i = 0; i < values.length; i += step) {
    segmentsPm25.push(Math.round(values[i]! * 10) / 10);
  }
  return {
    concentrationPm25: sumLen > 0 ? weighted / sumLen : 0,
    segmentsPm25,
  };
}

interface SearchOptions {
  mode: 'walk' | 'car';
  start: number;
  lambda: number;
  reverse?: boolean;
  maxDistanceM?: number;
  corridor?: Uint8Array | null;
}

/**
 * Dijkstra on the typed-array graph. Scratch arrays are allocated once per
 * search object and reused; the priority is time + lambda x dose.
 */
class RoadSearcher {
  private readonly priority: Float64Array;
  private readonly timeAt: Float64Array;
  private readonly doseAt: Float64Array;
  private readonly distAt: Float64Array;
  private readonly stamp: Uint32Array;
  private readonly prevEdge: Int32Array;
  private readonly prevNode: Int32Array;
  private generation = 0;
  private readonly heap = new MinHeap(1 << 12);

  constructor(
    private readonly graph: RoadGraph,
    private readonly conc: EdgeConcentrations,
    private readonly hour: number,
  ) {
    const n = graph.nodeCount;
    this.priority = new Float64Array(n).fill(Infinity);
    this.timeAt = new Float64Array(n);
    this.doseAt = new Float64Array(n);
    this.distAt = new Float64Array(n);
    this.stamp = new Uint32Array(n);
    this.prevEdge = new Int32Array(n).fill(-1);
    this.prevNode = new Int32Array(n).fill(-1);
  }

  private edgeMetrics(edge: number, mode: 'walk' | 'car'): { timeSec: number; doseUg: number } {
    const lengthM = this.graph.edgeLen[edge]!;
    if (mode === 'walk') {
      let speed = WALK_SPEED_MS;
      if (this.graph.has(edge, EDGE_FLAG.STEPS)) speed *= model.modes.walk.stepsFactor?.value ?? 1;
      let timeSec = lengthM / Math.max(0.4, speed);
      const className = this.graph.classOf(edge);
      const major =
        className === 'primary' ||
        className === 'secondary' ||
        className === 'trunk' ||
        className === 'motorway';
      if (major) timeSec += model.modes.walk.crossingPenaltyS?.value ?? 0;
      const doseUg = doseFor(
        this.conc.forEdge(edge, 'walk'),
        timeSec,
        'walk',
        'open',
      );
      return { timeSec, doseUg };
    }
    const tagged = this.graph.edgeSpeed[edge]!;
    const className = this.graph.classOf(edge);
    const profileKey = className in model.road.trafficProfile ? className : 'others';
    const profile = model.road.trafficProfile[profileKey]?.value ?? [1];
    const congestion = profile[this.hour] ?? 1;
    const speedKmh = (tagged > 3 ? tagged : model.modes.car.speedKmh.value) / Math.max(0.6, congestion);
    const speed = (speedKmh * 1000) / 3600;
    let timeSec = lengthM / Math.max(0.5, speed);
    if (this.graph.has(edge, EDGE_FLAG.NARROW)) timeSec += model.routing.narrowLanePenaltyS.value;
    const doseUg = doseFor(this.conc.forEdge(edge, 'car'), timeSec, 'car', 'ac');
    return { timeSec, doseUg };
  }

  run(options: SearchOptions): void {
    this.generation += 1;
    const gen = this.generation;
    this.heap.clear();
    const queue = this.heap;
    const start = options.start;
    this.stamp[start] = gen;
    this.priority[start] = 0;
    this.timeAt[start] = 0;
    this.doseAt[start] = 0;
    this.distAt[start] = 0;
    this.prevEdge[start] = -1;
    this.prevNode[start] = -1;
    queue.push(0, start);

    const reverse = options.reverse ?? false;
    const flag = options.mode === 'walk' ? EDGE_FLAG.WALK : EDGE_FLAG.CAR;
    const maxDist = options.maxDistanceM ?? Infinity;

    while (queue.size > 0) {
      const item = queue.pop()!;
      const node = item.value;
      if (this.stamp[node] !== gen) continue;
      if (item.key > this.priority[node]! + 1e-9) continue;

      const startIndex = reverse ? this.graph.inStart[node]! : this.graph.outStart[node]!;
      const endIndex = reverse ? this.graph.inStart[node + 1]! : this.graph.outStart[node + 1]!;
      const edgeList = reverse ? this.graph.inEdges : this.graph.outEdges;

      for (let i = startIndex; i < endIndex; i += 1) {
        const edge = edgeList[i]!;
        if (!this.graph.has(edge, flag)) continue;
        if (options.corridor && options.corridor[edge] !== 1) continue;
        const next = reverse ? this.graph.edgeFrom[edge]! : this.graph.edgeTo[edge]!;
        if (next === node) continue;
        const nextDist = this.distAt[node]! + this.graph.edgeLen[edge]!;
        if (nextDist > maxDist) continue;
        const metrics = this.edgeMetrics(edge, options.mode);
        const nextTime = this.timeAt[node]! + metrics.timeSec;
        const nextDose = this.doseAt[node]! + metrics.doseUg;
        const nextPriority = nextTime + options.lambda * nextDose;
        if (this.stamp[next] !== gen) {
          this.stamp[next] = gen;
          this.priority[next] = Infinity;
          this.timeAt[next] = 0;
          this.doseAt[next] = 0;
          this.distAt[next] = 0;
          this.prevEdge[next] = -1;
          this.prevNode[next] = -1;
        }
        if (nextPriority + 1e-9 >= this.priority[next]!) continue;
        this.priority[next] = nextPriority;
        this.timeAt[next] = nextTime;
        this.doseAt[next] = nextDose;
        this.distAt[next] = nextDist;
        this.prevEdge[next] = edge;
        this.prevNode[next] = node;
        queue.push(nextPriority, next);
      }
    }
  }

  reached(node: number): boolean {
    return this.stamp[node] === this.generation;
  }

  timeTo(node: number): number {
    return this.stamp[node] === this.generation ? this.timeAt[node]! : Infinity;
  }

  doseTo(node: number): number {
    return this.stamp[node] === this.generation ? this.doseAt[node]! : 0;
  }

  distanceTo(node: number): number {
    return this.stamp[node] === this.generation ? this.distAt[node]! : Infinity;
  }

  priorityTo(node: number): number {
    return this.stamp[node] === this.generation ? this.priority[node]! : Infinity;
  }

  pathTo(node: number): RoadPath | null {
    if (this.stamp[node] !== this.generation) return null;
    const edges: number[] = [];
    let current = node;
    let guard = 0;
    while (this.prevEdge[current]! >= 0 && guard < 1_000_000) {
      const edge = this.prevEdge[current]!;
      edges.push(edge);
      current = this.prevNode[current]!;
      guard += 1;
    }
    edges.reverse();
    return {
      edges,
      timeSec: this.timeAt[node]!,
      doseUg: this.doseAt[node]!,
      distanceM: this.distAt[node]!,
    };
  }
}

interface AccessLabel {
  stop: number;
  timeSec: number;
  doseUg: number;
}

type LabelPrev =
  | { kind: 'access' }
  | { kind: 'ride'; label: StopLabel; pattern: number; boardIndex: number; alightIndex: number }
  | { kind: 'transfer'; label: StopLabel };

interface StopLabel {
  stop: number;
  timeSec: number;
  doseUg: number;
  prev: LabelPrev | null;
}

interface TransitPlanResult {
  label: StopLabel;
  egressTimeSec: number;
  egressDoseUg: number;
  totalTimeSec: number;
  totalDoseUg: number;
}

/** RAPTOR-style scan over patterns, frequency based: expected wait = headway / 2. */
class TransitPlanner {
  private readonly cumulative = new Map<
    number,
    { time: number[]; dose: number[]; dist: number[]; concLen: number[] }
  >();

  constructor(
    private readonly transit: TransitNetwork,
    private readonly conc: EdgeConcentrations,
    private readonly grid: AirGrid,
    private readonly met: MetContext,
    private readonly hour: number,
    private readonly allowed: { bus: boolean; metro: boolean },
  ) {}

  private hopMetrics(
    pattern: TransitPattern,
    hopIndex: number,
  ): { timeSec: number; doseUg: number; concentration: number } {
    const band = bandIndexForHour(this.hour);
    const bandFactor = model.transit.bandSpeedFactor.value[band] ?? 1;
    const baseKmh = pattern.mode === 'metro' ? model.modes.metro.speedKmh.value : model.modes.bus.speedKmh.value;
    const speed = (baseKmh * bandFactor * 1000) / 3600;
    const timeSec = this.transit.hopLengthM(hopIndex) / Math.max(1, speed);
    const className = CLASS_BY_INDEX[this.transit.hopClassIndex(hopIndex)] ?? 'unclassified';
    const mid = this.transit.hopMidpoint(hopIndex);
    const concentration = segmentConcentration(
      {
        className,
        dMajorM: this.transit.hopDmajorM(hopIndex),
        greenPct: this.transit.hopGreenPct(hopIndex),
      },
      pattern.mode,
      this.grid,
      this.met,
      mid[1]!,
      mid[0]!,
      this.hour,
    );
    const environment =
      pattern.mode === 'metro' ? 'underground' : pattern.ac ? 'ac' : 'nonAc';
    const doseUg = doseFor(concentration, timeSec, pattern.mode, environment);
    return { timeSec, doseUg, concentration };
  }

  private cumulativeFor(
    pattern: TransitPattern,
  ): { time: number[]; dose: number[]; dist: number[]; concLen: number[] } {
    const cached = this.cumulative.get(pattern.index);
    if (cached) return cached;
    const hopIndices = patternHopIndices(pattern);
    const time = new Array<number>(hopIndices.length + 1).fill(0);
    const dose = new Array<number>(hopIndices.length + 1).fill(0);
    const dist = new Array<number>(hopIndices.length + 1).fill(0);
    const concLen = new Array<number>(hopIndices.length + 1).fill(0);
    for (let i = 0; i < hopIndices.length; i += 1) {
      const metrics = this.hopMetrics(pattern, hopIndices[i]!);
      const lengthM = this.transit.hopLengthM(hopIndices[i]!);
      time[i + 1] = time[i]! + metrics.timeSec + model.transit.dwellS.value;
      dose[i + 1] = dose[i]! + metrics.doseUg;
      dist[i + 1] = dist[i]! + lengthM;
      concLen[i + 1] = concLen[i]! + metrics.concentration * lengthM;
    }
    const value = { time, dose, dist, concLen };
    this.cumulative.set(pattern.index, value);
    return value;
  }

  /** Ride metrics between two positions in the pattern's stop sequence. */
  ride(
    pattern: TransitPattern,
    fromIndex: number,
    toIndex: number,
  ): { timeSec: number; doseUg: number; distanceM: number; concentration: number } {
    const cum = this.cumulativeFor(pattern);
    const distanceM = Math.max(0, cum.dist[toIndex]! - cum.dist[fromIndex]!);
    const concLen = Math.max(0, cum.concLen[toIndex]! - cum.concLen[fromIndex]!);
    return {
      timeSec: Math.max(0, cum.time[toIndex]! - cum.time[fromIndex]!),
      doseUg: Math.max(0, cum.dose[toIndex]! - cum.dose[fromIndex]!),
      distanceM,
      concentration: distanceM > 0 ? concLen / distanceM : 0,
    };
  }

  waitingDose(stopIndex: number, waitSec: number): number {
    const stop = this.transit.stops[stopIndex]!;
    const concentration = this.grid.sample(stop.lat, stop.lon).pm25;
    return doseFor(concentration, waitSec, 'waiting', stop.enclosed ? 'enclosed' : 'open');
  }

  plan(
    access: AccessLabel[],
    egress: (stopIndex: number) => { timeSec: number; doseUg: number } | null,
    lambda: number,
  ): { best: TransitPlanResult; labels: StopLabel[] } | null {
    const rounds: Array<Map<number, StopLabel>> = [new Map()];
    for (const item of access) {
      rounds[0]!.set(item.stop, {
        stop: item.stop,
        timeSec: item.timeSec,
        doseUg: item.doseUg,
        prev: { kind: 'access' },
      });
    }

    const maxRounds = model.routing.maxTransfers.value + 1;
    const patterns = this.transit.patterns.filter((p) =>
      p.mode === 'bus' ? this.allowed.bus : this.allowed.metro,
    );

    for (let round = 0; round < maxRounds; round += 1) {
      const current = rounds[round]!;
      if (current.size === 0) break;
      const next = new Map<number, StopLabel>();

      for (const pattern of patterns) {
        const stops = pattern.stops;
        let board: { label: StopLabel; index: number } | null = null;
        for (let i = 0; i < stops.length; i += 1) {
          const stop = stops[i]!;
          const label = current.get(stop);
          if (
            label &&
            (!board || label.timeSec + lambda * label.doseUg < board.label.timeSec + lambda * board.label.doseUg)
          ) {
            board = { label, index: i };
          }
          if (!board || i <= board.index) continue;
          const ride = this.ride(pattern, board.index, i);
          const waitSec = this.transit.headwaySeconds(pattern, this.hour) / 2;
          const waitDose = this.waitingDose(stop, waitSec);
          const timeSec = board.label.timeSec + waitSec + ride.timeSec;
          const doseUg = board.label.doseUg + waitDose + ride.doseUg;
          const existing = next.get(stop);
          if (
            !existing ||
            timeSec + lambda * doseUg < existing.timeSec + lambda * existing.doseUg
          ) {
            next.set(stop, {
              stop,
              timeSec,
              doseUg,
              prev: {
                kind: 'ride',
                label: board.label,
                pattern: pattern.index,
                boardIndex: board.index,
                alightIndex: i,
              },
            });
          }
        }
      }

      // Walking transfers between nearby stops.
      const transferNext = new Map<number, StopLabel>(next);
      for (const label of next.values()) {
        for (const transfer of this.transit.transfers.get(label.stop) ?? []) {
          const stop = this.transit.stops[transfer.stop]!;
          const walkSec =
            (transfer.distanceM * model.routing.transferDetourFactor.value) / WALK_SPEED_MS +
            model.routing.minTransferS.value;
          const walkDose = doseFor(this.grid.sample(stop.lat, stop.lon).pm25, walkSec, 'walk', 'open');
          const timeSec = label.timeSec + walkSec;
          const doseUg = label.doseUg + walkDose;
          const existing = transferNext.get(stop.index);
          if (
            !existing ||
            timeSec + lambda * doseUg < existing.timeSec + lambda * existing.doseUg
          ) {
            transferNext.set(stop.index, {
              stop: stop.index,
              timeSec,
              doseUg,
              prev: { kind: 'transfer', label },
            });
          }
        }
      }
      rounds.push(transferNext);
    }

    let best: TransitPlanResult | null = null;
    const allLabels: StopLabel[] = [];
    for (const round of rounds) {
      for (const label of round.values()) {
        allLabels.push(label);
        const eg = egress(label.stop);
        if (!eg) continue;
        const totalTimeSec = label.timeSec + eg.timeSec;
        const totalDoseUg = label.doseUg + eg.doseUg;
        if (!best || totalTimeSec + lambda * totalDoseUg < best.totalTimeSec + lambda * best.totalDoseUg) {
          best = {
            label,
            egressTimeSec: eg.timeSec,
            egressDoseUg: eg.doseUg,
            totalTimeSec,
            totalDoseUg,
          };
        }
      }
    }
    if (!best) return null;
    return { best, labels: allLabels };
  }
}

export interface PlanningResult {
  routes: Route[];
  confidence: Confidence;
  fastestMinutes: number;
}

function concatCoords(parts: Array<Array<[number, number]>>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const part of parts) {
    for (const coord of part) {
      const last = out[out.length - 1];
      if (last && Math.abs(last[0] - coord[0]) < 1e-9 && Math.abs(last[1] - coord[1]) < 1e-9) continue;
      out.push(coord);
    }
  }
  return out;
}

function roadGeometry(graph: RoadGraph, edges: number[]): Array<[number, number]> {
  return concatCoords(edges.map((edge) => graph.edgePolyline(edge)));
}

function averagePm25(grid: AirGrid, coords: Array<[number, number]>): number {
  if (coords.length === 0) return 0;
  const step = Math.max(1, Math.floor(coords.length / 40));
  let sum = 0;
  let count = 0;
  for (let i = 0; i < coords.length; i += step) {
    const [lon, lat] = coords[i]!;
    sum += grid.sample(lat, lon).pm25;
    count += 1;
  }
  return count > 0 ? sum / count : 0;
}

function segmentSamples(grid: AirGrid, coords: Array<[number, number]>): number[] {
  const step = Math.max(1, Math.floor(coords.length / 60));
  const out: number[] = [];
  for (let i = 0; i < coords.length; i += step) {
    const [lon, lat] = coords[i]!;
    out.push(Math.round(grid.sample(lat, lon).pm25 * 10) / 10);
  }
  return out;
}

export function planRoutes(
  context: SearchContext,
  origin: { node: number; lat: number; lon: number; label?: string },
  destination: { node: number; lat: number; lon: number; label?: string },
  options: { originNodeCar?: number; destinationNodeCar?: number } = {},
): PlanningResult {
  const { graph, transit, grid } = context;
  const conc = new EdgeConcentrations(graph, grid, context.met, context.hour);
  const searcher = new RoadSearcher(graph, conc, context.hour);
  const accessDistanceM = model.routing.maxAccessM.value * model.routing.accessDetourFactor.value;
  const walkOnlyCap = context.modes.car || !transit
    ? accessDistanceM
    : Math.max(accessDistanceM, model.routing.walkOnlyMaxKm.value * 1000 * model.routing.accessDetourFactor.value);

  const corridor = context.corridor ?? null;
  const transitPlanner = transit
    ? new TransitPlanner(transit, conc, grid, context.met, context.hour, {
        bus: context.modes.bus,
        metro: context.modes.metro,
      })
    : null;

  interface ObjectiveResult {
    plan: PlannedRoute;
  }

  /** Access stops reachable on foot, using the walk cost blend for this lambda. */
  const accessFor = (lambda: number): { labels: AccessLabel[]; search: RoadSearcher } => {
    searcher.run({ mode: 'walk', start: origin.node, lambda, maxDistanceM: accessDistanceM, corridor });
    const labels: AccessLabel[] = [];
    if (transit) {
      for (const stop of transit.stops) {
        if (!searcher.reached(stop.node)) continue;
        if (searcher.distanceTo(stop.node) > accessDistanceM) continue;
        labels.push({ stop: stop.index, timeSec: searcher.timeTo(stop.node), doseUg: searcher.doseTo(stop.node) });
      }
    }
    return { labels, search: searcher };
  };

  const egressFor = (): RoadSearcher => {
    searcher.run({ mode: 'walk', start: destination.node, lambda: 0, reverse: true, maxDistanceM: accessDistanceM });
    return searcher;
  };

  const bestFor = (lambda: number): ObjectiveResult | null => {
    const candidates: PlannedRoute[] = [];

    // Walk-only.
    if (!context.modes.car) {
      searcher.run({ mode: 'walk', start: origin.node, lambda, maxDistanceM: walkOnlyCap });
      const walk = searcher.pathTo(destination.node);
      if (walk && walk.distanceM <= model.routing.walkOnlyMaxKm.value * 1000) {
        candidates.push({
          family: 'walk',
          legs: [
            {
              mode: 'walk',
              edges: walk.edges,
              timeSec: walk.timeSec,
              waitSec: 0,
              distanceM: walk.distanceM,
              doseUg: walk.doseUg,
              ...exposureFor(graph, conc, walk.edges, 'walk'),
            },
          ],
          timeSec: walk.timeSec,
          doseUg: walk.doseUg,
          distanceM: walk.distanceM,
          signature: `walk:${edgeSignature(walk.edges)}`,
          kinds: [],
        });
      }
    }

    // Car.
    if (context.modes.car && options.originNodeCar !== undefined && options.destinationNodeCar !== undefined) {
      searcher.run({
        mode: 'car',
        start: options.originNodeCar,
        lambda,
        corridor,
      });
      const car = searcher.pathTo(options.destinationNodeCar);
      if (car) {
        const connectorIn = planarM(origin.lat, origin.lon, graph.lat[options.originNodeCar]! / 1e6, graph.lon[options.originNodeCar]! / 1e6);
        const connectorOut = planarM(
          destination.lat,
          destination.lon,
          graph.lat[options.destinationNodeCar]! / 1e6,
          graph.lon[options.destinationNodeCar]! / 1e6,
        );
        const connectorSec = (connectorIn + connectorOut) / WALK_SPEED_MS;
        candidates.push({
          family: 'car',
          legs: [
            {
              mode: 'car',
              edges: car.edges,
              timeSec: car.timeSec + connectorSec,
              waitSec: 0,
              distanceM: car.distanceM + connectorIn + connectorOut,
              doseUg: car.doseUg,
              ...exposureFor(graph, conc, car.edges, 'car'),
            },
          ],
          timeSec: car.timeSec + connectorSec,
          doseUg: car.doseUg,
          distanceM: car.distanceM + connectorIn + connectorOut,
          signature: `car:${edgeSignature(car.edges)}`,
          kinds: [],
        });
      }
    }

    // Transit.
    if (transit && transitPlanner && (context.modes.bus || context.modes.metro)) {
      const { labels } = accessFor(lambda);
      if (labels.length > 0) {
        const egressSearch = egressFor();
        const result = transitPlanner.plan(
          labels,
          (stopIndex) => {
            const stop = transit.stops[stopIndex]!;
            if (!egressSearch.reached(stop.node)) return null;
            return { timeSec: egressSearch.timeTo(stop.node), doseUg: egressSearch.doseTo(stop.node) };
          },
          lambda,
        );
        if (result) {
          const legs = reconstructTransitLegs(
            context,
            transitPlanner,
            result.best,
            origin.node,
            destination.node,
            conc,
          );
          const timeSec = legs.reduce((sum, leg) => sum + leg.timeSec + leg.waitSec, 0);
          const doseUg = legs.reduce((sum, leg) => sum + leg.doseUg, 0);
          const distanceM = legs.reduce((sum, leg) => sum + leg.distanceM, 0);
          candidates.push({
            family: 'transit',
            legs,
            timeSec,
            doseUg,
            distanceM,
            signature: legs
              .map(
                (leg) =>
                  `${leg.mode}:${leg.patternIndex ?? ''}:${leg.boardStop ?? ''}-${leg.alightStop ?? ''}:${edgeSignature(leg.edges ?? [])}`,
              )
              .join('|'),
            kinds: [],
          });
        }
      }
    }

    if (candidates.length === 0) return null;
    let best = candidates[0]!;
    let bestScore = best.timeSec + lambda * best.doseUg;
    for (const candidate of candidates.slice(1)) {
      const score = candidate.timeSec + lambda * candidate.doseUg;
      if (score < bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    return { plan: best };
  };

  const fastest = bestFor(0);
  if (!fastest) return { routes: [], confidence: emptyConfidence(grid), fastestMinutes: 0 };

  const timeGuardSec =
    fastest.plan.timeSec * (1 + model.routing.detourCap.value) +
    model.routing.extraMinutes.value * 60;

  const cleanestPure = bestFor(MAX_LAMBDA);
  let cleanest = cleanestPure;
  if (cleanestPure && cleanestPure.plan.timeSec > timeGuardSec) {
    let lo = 0;
    let hi = MAX_LAMBDA;
    for (let i = 0; i < 6; i += 1) {
      const mid = Math.sqrt(Math.max(1, lo) * hi);
      const attempt = bestFor(mid);
      if (attempt && attempt.plan.timeSec <= timeGuardSec) lo = mid;
      else hi = mid;
    }
    const guarded = bestFor(lo);
    cleanest = guarded ?? cleanestPure;
  }
  if (!cleanest) cleanest = fastest;

  const doseFloor = cleanest.plan.doseUg;
  const doseCeil = fastest.plan.doseUg;
  const timeFloor = fastest.plan.timeSec;
  const timeCeil = cleanest.plan.timeSec;

  const normalise = (plan: PlannedRoute): number => {
    const doseSpan = Math.max(1e-6, doseCeil - doseFloor);
    const timeSpan = Math.max(1e-6, timeCeil - timeFloor);
    const d = (plan.doseUg - doseFloor) / doseSpan;
    const t = (plan.timeSec - timeFloor) / timeSpan;
    return clamp(d + t, -1, 3);
  };

  let balanced: PlannedRoute | null = null;
  let balancedScore = Infinity;
  for (const weight of model.routing.balancedWeights.value) {
    const candidate = bestFor(weight);
    if (!candidate) continue;
    const score = normalise(candidate.plan);
    if (score < balancedScore) {
      balancedScore = score;
      balanced = candidate.plan;
    }
  }

  const chosen: PlannedRoute[] = [];
  const add = (plan: PlannedRoute, kind: RouteKind) => {
    const existing = chosen.find((route) => route.signature === plan.signature);
    if (existing) {
      if (!existing.kinds.includes(kind)) existing.kinds.push(kind);
      return;
    }
    const copy: PlannedRoute = { ...plan, kinds: [kind] };
    chosen.push(copy);
  };
  // Ordered by objective, so the UI reads Fastest, Balanced, Cleanest. Only a
  // literally identical path is merged; equal scores alone never merge.
  add(fastest.plan, 'fastest');
  if (balanced) add(balanced, 'balanced');
  add(cleanest.plan, 'cleanest');

  const fastestPlan = fastest.plan;
  const routes = chosen.map((plan, index) =>
    assembleRoute(context, plan, index, fastestPlan, {
      originNode: origin.node,
      destinationNode: destination.node,
      origin,
      destination,
    }),
  );

  const confidence = confidenceFor(grid, origin, destination);
  return { routes, confidence, fastestMinutes: fastestPlan.timeSec / 60 };
}

function emptyConfidence(_grid: AirGrid): Confidence {
  return { stationCoverage: 0, level: 'low', notes: ['No air data available.'] };
}

function confidenceFor(
  grid: AirGrid,
  origin: { lat: number; lon: number },
  destination: { lat: number; lon: number },
): Confidence {
  const a = grid.sample(origin.lat, origin.lon).conf;
  const b = grid.sample(destination.lat, destination.lon).conf;
  const coverage = (a + b) / 2;
  const notes: string[] = [];
  let level: Confidence['level'] = 'low';
  if (coverage >= model.field.confidenceHigh.value) level = 'high';
  else if (coverage >= model.field.confidenceMedium.value) level = 'medium';
  if (grid.sourceMode === 'regional') {
    notes.push('Using regional model data: no live station readings inside the covered area.');
    level = 'low';
  } else if (coverage < model.field.confidenceMedium.value) {
    notes.push('Few monitoring stations near this journey; estimates carry more uncertainty.');
  }
  if (grid.sourceMode === 'mixed') notes.push('Blended from monitoring stations and the regional model.');
  return { stationCoverage: Math.round(coverage * 100) / 100, level, notes };
}

function reconstructTransitLegs(
  context: SearchContext,
  planner: TransitPlanner,
  result: TransitPlanResult,
  originNode: number,
  destinationNode: number,
  conc: EdgeConcentrations,
): PlannedLeg[] {
  const { transit, graph } = context;
  if (!transit) return [];
  interface Step {
    kind: 'ride' | 'transfer';
    label: StopLabel;
  }
  const steps: Step[] = [];
  let label: StopLabel | null = result.label;
  let guard = 0;
  while (label && label.prev && guard < 64) {
    if (label.prev.kind === 'ride') {
      steps.push({ kind: 'ride', label });
      label = label.prev.label;
    } else if (label.prev.kind === 'transfer') {
      steps.push({ kind: 'transfer', label });
      label = label.prev.label;
    } else {
      break;
    }
    guard += 1;
  }
  steps.reverse();

  const legs: PlannedLeg[] = [];
  const searcher = new RoadSearcher(graph, conc, context.hour);
  let currentNode = originNode;

  const accessStop = (() => {
    const first = steps[0];
    if (!first) return null;
    const prev = first.label.prev;
    if (!prev) return null;
    if (prev.kind === 'ride') return transit.stops[prev.label.stop]!;
    if (prev.kind === 'transfer') return transit.stops[first.label.stop]!;
    return null;
  })();

  if (accessStop) {
    searcher.run({ mode: 'walk', start: currentNode, lambda: 0, maxDistanceM: model.routing.maxAccessM.value * 2 });
    const path = searcher.pathTo(accessStop.node);
    if (path) {
      legs.push({
        mode: 'walk',
        edges: path.edges,
        timeSec: path.timeSec,
        waitSec: 0,
        distanceM: path.distanceM,
        doseUg: path.doseUg,
        ...exposureFor(graph, conc, path.edges, 'walk'),
      });
      currentNode = accessStop.node;
    }
  }

  for (const step of steps) {
    if (step.kind === 'transfer') {
      const stop = transit.stops[step.label.stop]!;
      searcher.run({ mode: 'walk', start: currentNode, lambda: 0, maxDistanceM: model.routing.maxAccessM.value * 2 });
      const path = searcher.pathTo(stop.node);
      legs.push({
        mode: 'walk',
        edges: path?.edges ?? [],
        timeSec: path?.timeSec ?? 0,
        waitSec: 0,
        distanceM: path?.distanceM ?? 0,
        doseUg: path?.doseUg ?? 0,
        ...exposureFor(graph, conc, path?.edges ?? [], 'walk'),
      });
      currentNode = stop.node;
      continue;
    }
    const prev = step.label.prev;
    if (!prev || prev.kind !== 'ride') continue;
    const pattern = transit.patterns[prev.pattern]!;
    const ride = planner.ride(pattern, prev.boardIndex, prev.alightIndex);
    const waitSec = transit.headwaySeconds(pattern, context.hour) / 2;
    const waitDose = planner.waitingDose(prev.label.stop, waitSec);
    const environment =
      pattern.mode === 'metro'
        ? transit.metroEnvironment(pattern)
        : pattern.ac
          ? 'ac'
          : 'nonAc';
    legs.push({
      mode: pattern.mode,
      patternIndex: pattern.index,
      boardStop: prev.label.stop,
      alightStop: prev.alightIndex >= 0 ? pattern.stops[prev.alightIndex]! : prev.label.stop,
      timeSec: ride.timeSec,
      waitSec,
      distanceM: ride.distanceM,
      doseUg: ride.doseUg + waitDose,
      concentrationPm25: ride.concentration,
      environment,
      routeName: pattern.routeName,
      headsign: pattern.headsign,
      stopCount: Math.max(0, prev.alightIndex - prev.boardIndex),
      headwayMinutes: Math.round((transit.headwaySeconds(pattern, context.hour) / 60) * 10) / 10,
    });
    currentNode = transit.stops[pattern.stops[prev.alightIndex]!]!.node;
  }

  // Egress walk.
  searcher.run({ mode: 'walk', start: currentNode, lambda: 0, maxDistanceM: model.routing.maxAccessM.value * 2 });
  const egress = searcher.pathTo(destinationNode);
  if (egress && egress.distanceM > 0) {
    legs.push({
      mode: 'walk',
      edges: egress.edges,
      timeSec: egress.timeSec,
      waitSec: 0,
      distanceM: egress.distanceM,
      doseUg: egress.doseUg,
      ...exposureFor(graph, conc, egress.edges, 'walk'),
    });
  }
  return legs.filter((leg) => leg.distanceM > 0 || leg.mode === 'bus' || leg.mode === 'metro');
}

function assembleRoute(
  context: SearchContext,
  plan: PlannedRoute,
  index: number,
  fastest: PlannedRoute,
  names: {
    originNode: number;
    destinationNode: number;
    origin: { lat: number; lon: number; label?: string };
    destination: { lat: number; lon: number; label?: string };
  },
): Route {
  const { graph, transit, grid } = context;
  const start = context.departAt.getTime();
  let cursor = start;
  const legs: Leg[] = [];

  for (const [legIdx, planned] of plan.legs.entries()) {
    let coords: Array<[number, number]> = [];
    let from = 'Walk';
    let to = 'Stop';

    if (planned.edges && planned.edges.length > 0) {
      coords = roadGeometry(graph, planned.edges);
      const next = plan.legs[legIdx + 1];
      const prevLeg = legs[legs.length - 1];
      if (planned.mode === 'car') {
        from = names.origin.label ?? 'Start';
        to = names.destination.label ?? 'Destination';
      } else {
        from = legIdx === 0 ? (names.origin.label ?? 'Start') : (prevLeg?.to ?? 'Walk');
        to =
          next && (next.mode === 'bus' || next.mode === 'metro')
            ? (transit?.stops[next.boardStop ?? -1]?.name ?? 'Stop')
            : (names.destination.label ?? 'Destination');
      }
    }

    if (planned.patternIndex !== undefined && transit) {
      const pattern = transit.patterns[planned.patternIndex]!;
      const boardIndexInSeq = pattern.stops.indexOf(planned.boardStop!);
      const alightIndexInSeq = pattern.stops.indexOf(planned.alightStop!);
      const hopIndices = patternHopIndices(pattern);
      if (boardIndexInSeq >= 0 && alightIndexInSeq > boardIndexInSeq) {
        const slices = hopIndices.slice(boardIndexInSeq, alightIndexInSeq);
        coords = concatCoords(slices.map((hopIndex) => transit.hopGeometry(hopIndex)));
      }
      if (coords.length === 0) {
        const board = transit.stops[planned.boardStop!];
        const alight = transit.stops[planned.alightStop!];
        if (board && alight) coords = [[board.lon, board.lat], [alight.lon, alight.lat]];
      }
      from = pattern.stops.length > 0 ? transit.stops[planned.boardStop!]?.name ?? 'Stop' : 'Stop';
      to = transit.stops[planned.alightStop!]?.name ?? 'Stop';
      if (planned.mode === 'bus') to = `${to}`;
    }

    if (coords.length === 0) {
      const [lat, lon] = graph.nodeLatLon(names.originNode);
      coords = [[lon, lat], [graph.lon[names.destinationNode]! / 1e6, graph.lat[names.destinationNode]! / 1e6]];
    }

    const minutes = (planned.timeSec + planned.waitSec) / 60;
    const startAt = new Date(cursor).toISOString();
    cursor += (planned.timeSec + planned.waitSec) * 1000;
    const endAt = new Date(cursor).toISOString();
    // Report the concentration the dose was integrated from. That value carries the
    // per-segment road-class, traffic, green-cover and near-road factors; re-averaging
    // the smoothed background field would present a coarse regional blend as local.
    const avgPm25 = planned.concentrationPm25 ?? averagePm25(grid, coords);
    const leg: Leg = {
      mode: planned.mode,
      from,
      to,
      startAt,
      endAt,
      minutes: Math.round(minutes * 10) / 10,
      distanceM: Math.round(planned.distanceM),
      avgPm25: Math.round(avgPm25 * 10) / 10,
      doseUg: Math.round(planned.doseUg * 10) / 10,
      geometry: { type: 'LineString', coordinates: coords },
      segmentPm25: planned.segmentsPm25 ?? segmentSamples(grid, coords),
    };
    if (planned.waitSec > 0) leg.waitMinutes = Math.round((planned.waitSec / 60) * 10) / 10;
    if (planned.routeName) leg.routeName = planned.routeName;
    if (planned.headsign) leg.headsign = planned.headsign;
    if (planned.stopCount !== undefined) leg.stops = planned.stopCount;
    if (planned.headwayMinutes !== undefined) leg.headwayMinutes = planned.headwayMinutes;
    if (planned.environment) leg.environment = planned.environment;
    legs.push(leg);
  }

  const totalTimeSec = plan.legs.reduce((sum, leg) => sum + leg.timeSec + leg.waitSec, 0);
  const totalDoseUg = plan.legs.reduce((sum, leg) => sum + leg.doseUg, 0);
  const totalDistanceM = plan.legs.reduce((sum, leg) => sum + leg.distanceM, 0);
  const weightedPm = legs.reduce((sum, leg) => sum + leg.avgPm25 * Math.max(1, leg.distanceM), 0);
  const weight = legs.reduce((sum, leg) => sum + Math.max(1, leg.distanceM), 0);
  const avgPm25 = weight > 0 ? weightedPm / weight : 0;

  const order: RouteKind[] = ['cleanest', 'fastest', 'balanced'];
  const kinds = [...plan.kinds].sort((a, b) => order.indexOf(a) - order.indexOf(b));

  const why = buildWhy(plan, fastest, graph, plan.legs, names);

  return {
    id: `route-${index + 1}`,
    kinds,
    family: plan.family,
    totalMinutes: Math.round((totalTimeSec / 60) * 10) / 10,
    distanceM: Math.round(totalDistanceM),
    totalDoseUg: Math.round(totalDoseUg * 10) / 10,
    avgPm25: Math.round(avgPm25 * 10) / 10,
    aqiBand: aqiBandLabel(avgPm25),
    comparison: {
      exposureChangePctVsFastest:
        fastest.doseUg > 0
          ? Math.round(((totalDoseUg - fastest.doseUg) / fastest.doseUg) * 1000) / 10
          : 0,
      extraMinutesVsFastest: Math.round((totalTimeSec - fastest.timeSec) / 6) / 10,
    },
    legs,
    why,
    routeNames: [
      ...new Set(
        plan.legs
          .map((leg) => leg.routeName)
          .filter((name): name is string => typeof name === 'string' && name.length > 0),
      ),
    ],
  };
}

function buildWhy(
  plan: PlannedRoute,
  fastest: PlannedRoute,
  graph: RoadGraph,
  legs: PlannedLeg[],
  names: {
    origin: { label?: string };
    destination: { label?: string };
  },
): string[] {
  const why: string[] = [];
  const doseDiff = plan.doseUg - fastest.doseUg;
  const timeDiffSec = plan.timeSec - fastest.timeSec;

  if (plan.family === 'walk') {
    why.push(
      `Short trip: walking is ${Math.abs(Math.round(timeDiffSec / 60))} min ${
        timeDiffSec > 0 ? 'slower' : 'faster'
      } than the fastest option and needs no vehicle.`,
    );
  }

  if (fastest.family !== plan.family && doseDiff < -1) {
    const avoided = avoidableStretches(plan, fastest, graph);
    if (avoided.length > 0) {
      why.push(`Avoids the most exposed stretches of the fastest route (${avoided.join(', ')}).`);
    } else {
      why.push('Takes a lower-exposure path than the fastest option.');
    }
  }

  if (Math.abs(doseDiff) < 1) {
    why.push('Same exposure as the fastest route; there is no cleaner alternative on these modes.');
  } else if (doseDiff > 1) {
    why.push(
      `Costs about ${Math.round(doseDiff)} µg more inhaled PM2.5 than the fastest route${
        timeDiffSec < 0 ? ' for a shorter trip time' : ''
      }.`,
    );
  } else {
    why.push(
      `About ${Math.round(Math.abs(doseDiff))} µg less inhaled PM2.5${
        timeDiffSec > 0 ? ` for ${Math.round(timeDiffSec / 60)} extra minutes` : ''
      }.`,
    );
  }

  const transitLegs = legs.filter((leg) => leg.mode === 'bus' || leg.mode === 'metro');
  if (transitLegs.length > 0) {
    const routeNames = transitLegs
      .map((leg) => leg.routeName)
      .filter((value): value is string => Boolean(value));
    why.push(
      `Uses ${[...new Set(routeNames)].join(' and ') || 'transit'} with a ${
        transitLegs.length === 1 ? 'single ride' : `${transitLegs.length} rides`
      }; waits use published headways.`,
    );
  }

  if (names.origin.label && names.destination.label) {
    const walkMetres = legs.filter((leg) => leg.mode === 'walk').reduce((sum, leg) => sum + leg.distanceM, 0);
    if (walkMetres > 0) why.push(`Includes ${Math.round(walkMetres)} m of walking.`);
  }

  return why.slice(0, 3);
}

/** Road names where the fastest route collects the most dose and this one does not go. */
function avoidableStretches(
  plan: PlannedRoute,
  fastest: PlannedRoute,
  graph: RoadGraph,
): string[] {
  const used = new Set<number>();
  for (const leg of plan.legs) for (const edge of leg.edges ?? []) used.add(edge);
  const scored = new Map<string, number>();
  for (const leg of fastest.legs) {
    for (const edge of leg.edges ?? []) {
      if (used.has(edge)) continue;
      const name = graph.edgeNameOf(edge);
      if (!name) continue;
      scored.set(name, (scored.get(name) ?? 0) + graph.edgeLen[edge]!);
    }
  }
  return [...scored.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([name]) => name);
}
