/**
 * Offline road graph builder.
 *
 * OSM (Geofabrik extract) -> osmium clip to the service bbox -> osmium export as
 * GeoJSON sequence -> filter and derive per-edge attributes -> graph.bin.
 *
 * Runs in GitHub Actions (and anywhere with osmium-tool). Heavy parsing never
 * touches the API server.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CLASS_INDEX,
  EDGE_FLAG,
  GRAPH_HEADER_BYTES,
  GRAPH_MAGIC,
  GRAPH_VERSION,
} from '@zephyr/shared';
import { BinWriter, nameTable, sha256, writeHeader } from './lib/bin.js';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { download, extractBbox, readWays, workDir } from './lib/osm.js';
import { Raster } from './lib/grid.js';
import { log } from './lib/log.js';

interface WayRecord {
  coords: Array<[number, number]>;
  tags: Record<string, string>;
}

const WALK_ALWAYS = new Set([
  'footway',
  'path',
  'pedestrian',
  'steps',
  'cycleway',
  'living_street',
  'residential',
  'service',
  'unclassified',
  'tertiary',
  'secondary',
  'primary',
]);

const CAR_CLASSES = new Set([
  'motorway',
  'motorway_link',
  'trunk',
  'trunk_link',
  'primary',
  'primary_link',
  'secondary',
  'secondary_link',
  'tertiary',
  'tertiary_link',
  'unclassified',
  'residential',
  'living_street',
  'service',
]);

const CLASS_MAP: Record<string, string> = {
  motorway: 'motorway',
  motorway_link: 'motorway',
  trunk: 'trunk',
  trunk_link: 'trunk',
  primary: 'primary',
  primary_link: 'primary',
  secondary: 'secondary',
  secondary_link: 'secondary',
  tertiary: 'tertiary',
  tertiary_link: 'tertiary',
  unclassified: 'unclassified',
  residential: 'residential',
  living_street: 'living_street',
  service: 'service',
  pedestrian: 'pedestrian',
  footway: 'footway',
  path: 'path',
  cycleway: 'cycleway',
  steps: 'steps',
  track: 'unclassified',
};

function readModel(): {
  bbox: [number, number, number, number];
  serviceMaxM: number;
  carMinWidthM: number;
} {
  const candidates = [
    resolve(process.cwd(), 'apps/api/src/config/model.config.json'),
    resolve(process.cwd(), 'src/config/model.config.json'),
  ];
  const file = candidates.find((candidate) => {
    try {
      readFileSync(candidate);
      return true;
    } catch {
      return false;
    }
  });
  if (!file) throw new Error('model.config.json not found');
  const model = JSON.parse(readFileSync(file, 'utf8'));
  return {
    bbox: model.service.bbox,
    serviceMaxM: model.routing.serviceMaxM.value,
    carMinWidthM: model.routing.carMinWidthM.value,
  };
}

/** Reads the output of build-pbf-to-geojson.ts (one GeoJSON feature per line). */
async function* readGeoJsonSeq(path: string): AsyncGenerator<{
  id?: string;
  geometry: { type: string; coordinates: unknown };
  properties: Record<string, string | number | null>;
}> {
  const stream = createInterface({ input: createReadStream(path) });
  for await (const line of stream) {
    if (!line.startsWith('{')) continue;
    try {
      yield JSON.parse(line) as {
        id?: string;
        geometry: { type: string; coordinates: unknown };
        properties: Record<string, string | number | null>;
      };
    } catch {
      /* skip malformed lines */
    }
  }
}

function isPolygon(feature: { geometry: { type: string; coordinates: unknown } }): boolean {
  return feature.geometry.type === 'Polygon' || feature.geometry.type === 'MultiPolygon';
}

function polygonRings(feature: { geometry: { type: string; coordinates: unknown } }): number[][][][] {
  const coords = feature.geometry.coordinates as number[][][] | number[][][][];
  if (feature.geometry.type === 'Polygon') return [coords as number[][][]];
  return coords as number[][][][];
}

function parseWidth(tags: Record<string, string>): number | null {
  const raw = tags.width ?? tags.maxwidth;
  if (!raw) return null;
  const metres = Number.parseFloat(raw.replace(',', '.'));
  return Number.isFinite(metres) ? metres : null;
}

function parseSpeed(tags: Record<string, string>): number | null {
  const raw = tags.maxspeed;
  if (!raw) return null;
  const numeric = Number.parseFloat(raw);
  if (!Number.isFinite(numeric)) return null;
  if (/mph/i.test(raw)) return Math.round(numeric * 1.60934);
  return numeric;
}

function walkAccess(tags: Record<string, string>, cls: string): boolean {
  if (tags.access === 'private' || tags.access === 'no') return false;
  if (tags.foot === 'no') return false;
  if (tags.foot === 'yes') return true;
  if (cls === 'motorway' || cls === 'motorway_link') return false;
  if (cls === 'trunk' || cls === 'trunk_link') return Boolean(tags.sidewalk);
  if (WALK_ALWAYS.has(cls)) return true;
  return false;
}

function carAccess(tags: Record<string, string>, cls: string, segmentM: number, minWidthM: number): boolean {
  const restricted = tags.motor_vehicle ?? tags.vehicle ?? tags.access;
  if (restricted === 'no' || restricted === 'private') return false;
  if (tags.motor_vehicle === 'no') return false;
  if (!CAR_CLASSES.has(cls)) return false;
  if (cls === 'service') {
    if (tags.service === 'parking_aisle' || tags.service === 'driveway' || tags.service === 'alley') return false;
    if (segmentM > 150) return false;
  }
  if (cls === 'track' && tags.tracktype !== 'grade1') return false;
  const width = parseWidth(tags);
  if (width !== null && width < minWidthM) return false;
  return true;
}

async function main(): Promise<void> {
  const started = Date.now();
  const { bbox, carMinWidthM } = readModel();
  const work = workDir();
  await mkdir(work, { recursive: true });

  // data-build.yml passes an empty string when the secret is missing, so `||`, not `??`.
  // Geofabrik no longer publishes a karnataka extract; use the southern zone and clip to the bbox.
  const source = process.env.OSM_PBF_URL || 'https://download.geofabrik.de/asia/india/southern-zone-latest.osm.pbf';
  const pbf = resolve(work, 'source.osm.pbf');
  const clipped = resolve(work, 'bengaluru.osm.pbf');

  const localGeojson = process.env.OSM_GEOJSON;
  if (process.env.OSM_SKIP_DOWNLOAD === '1' || localGeojson) {
    log('using a local OSM extract (no osmium download)');
  } else {
    await download(source, pbf);
    await extractBbox(pbf, clipped, bbox);
  }

  const [minLon, minLat, maxLon, maxLat] = bbox;
  const widthDeg = maxLon - minLon;
  const heightDeg = maxLat - minLat;

  const green = new Raster(minLon, minLat, 0.0008, widthDeg, heightDeg);
  const industrial = new Raster(minLon, minLat, 0.001, widthDeg, heightDeg);
  const major = new Raster(minLon, minLat, 0.0005, widthDeg, heightDeg);

  const ways: WayRecord[] = [];
  let polygons = 0;

  const features = localGeojson
    ? readGeoJsonSeq(localGeojson)
    : readWays(clipped, bbox);

  for await (const feature of features) {
    const properties = feature.properties ?? {};
    const tags: Record<string, string> = {};
    for (const [key, value] of Object.entries(properties)) {
      if (value === null || typeof value === 'object') continue;
      tags[key] = String(value);
    }
    if (isPolygon(feature)) {
      polygons += 1;
      const landuse = tags.landuse ?? '';
      const leisure = tags.leisure ?? '';
      const natural = tags.natural ?? '';
      const isGreen =
        ['forest', 'grass', 'meadow', 'park', 'recreation_ground', 'village_green', 'farmland'].includes(landuse) ||
        ['park', 'garden', 'nature_reserve', 'pitch'].includes(leisure) ||
        natural === 'wood' ||
        natural === 'scrub';
      const isIndustrial =
        ['industrial', 'construction', 'quarry', 'landfill', 'railway'].includes(landuse) ||
        tags.man_made === 'works';
      if (!isGreen && !isIndustrial) continue;
      for (const polygon of polygonRings(feature)) {
        const raster = isGreen ? green : industrial;
        raster.fillPolygon(polygon);
      }
      continue;
    }
    if (feature.geometry.type !== 'LineString') continue;
    if (!tags.highway) continue;
    const coords = feature.geometry.coordinates as Array<[number, number]>;
    if (coords.length < 2) continue;
    ways.push({ coords, tags });
  }

  log(`${ways.length} road ways, ${polygons} polygons`);

  // Major-road raster for the near-major distance bucket.
  for (const way of ways) {
    const cls = CLASS_MAP[way.tags.highway ?? ''] ?? 'unclassified';
    if (cls !== 'motorway' && cls !== 'trunk' && cls !== 'primary') continue;
    for (const [lon, lat] of way.coords) major.mark(lon, lat);
  }

  // Node table keyed by microdegrees so ways sharing an OSM node share a graph node.
  const nodeIndex = new Map<string, number>();
  const nodeLon: number[] = [];
  const nodeLat: number[] = [];
  const keyOf = (lon: number, lat: number): string => `${Math.round(lon * 1e6)},${Math.round(lat * 1e6)}`;
  const nodeFor = (lon: number, lat: number): number => {
    const key = keyOf(lon, lat);
    let id = nodeIndex.get(key);
    if (id === undefined) {
      id = nodeLon.length;
      nodeIndex.set(key, id);
      nodeLon.push(Math.round(lon * 1e6));
      nodeLat.push(Math.round(lat * 1e6));
    }
    return id;
  };

  interface EdgeRecord {
    from: number;
    to: number;
    coords: Array<[number, number]>;
    cls: string;
    flags: number;
    speed: number;
    lengthM: number;
    dMajor: number;
    greenPct: number;
    name: string;
  }

  const edges: EdgeRecord[] = [];
  const metresPerDegLat = 110_574;

  const lengthOf = (a: [number, number], b: [number, number]): number => {
    const midLat = ((a[1] + b[1]) / 2) * (Math.PI / 180);
    const dx = (b[0] - a[0]) * metresPerDegLat * Math.cos(midLat);
    const dy = (b[1] - a[1]) * metresPerDegLat;
    return Math.hypot(dx, dy);
  };

  for (const way of ways) {
    const highway = way.tags.highway!;
    const cls = CLASS_MAP[highway] ?? 'unclassified';
    const name = way.tags.name ?? '';
    const onewayTag = (way.tags.oneway ?? '').toLowerCase();
    const roundabout = way.tags.junction === 'roundabout';
    const oneway = onewayTag === 'yes' || onewayTag === 'true' || onewayTag === '1' || roundabout;
    const reverseOneway = onewayTag === '-1';
    const speedTag = parseSpeed(way.tags);
    const width = parseWidth(way.tags);
    const lanes = Number.parseInt(way.tags.lanes ?? '', 10);
    const narrow =
      width === null &&
      (lanes === 1 ||
        (Number.isNaN(lanes) && ['residential', 'living_street', 'service', 'unclassified'].includes(cls)));

    for (let i = 1; i < way.coords.length; i += 1) {
      const a = way.coords[i - 1]!;
      const b = way.coords[i]!;
      const lengthM = lengthOf(a, b);
      if (lengthM < 0.5) continue;
      const from = nodeFor(a[0], a[1]);
      const to = nodeFor(b[0], b[1]);
      if (from === to) continue;

      const canWalk = walkAccess(way.tags, highway);
      const canDrive = carAccess(way.tags, highway, lengthM, carMinWidthM);
      if (!canWalk && !canDrive) continue;

      let flags = 0;
      if (canWalk) flags |= EDGE_FLAG.WALK;
      if (canDrive) flags |= EDGE_FLAG.CAR;
      if (oneway || reverseOneway) flags |= EDGE_FLAG.ONEWAY;
      if (highway === 'steps') flags |= EDGE_FLAG.STEPS;
      if (way.tags.tunnel === 'yes') flags |= EDGE_FLAG.TUNNEL;
      if (way.tags.bridge === 'yes') flags |= EDGE_FLAG.BRIDGE;
      if (narrow && canDrive) flags |= EDGE_FLAG.NARROW;
      if (way.tags.sidewalk === 'yes' || way.tags.sidewalk === 'both' || way.tags.sidewalk === 'left' || way.tags.sidewalk === 'right') {
        flags |= EDGE_FLAG.SIDEWALK;
      }

      const midLon = (a[0] + b[0]) / 2;
      const midLat = (a[1] + b[1]) / 2;
      const dMajor = Math.min(255, major.distanceM(midLon, midLat, 255));
      const greenPct = green.markFractionNearby(midLon, midLat, 0.0003);
      const speed = speedTag ?? 0;

      const add = (fromId: number, toId: number, coords: Array<[number, number]>, dirFlags: number) => {
        edges.push({
          from: fromId,
          to: toId,
          coords,
          cls,
          flags: dirFlags,
          speed,
          lengthM,
          dMajor,
          greenPct,
          name,
        });
      };

      if (oneway) {
        add(from, to, [a, b], flags);
      } else if (reverseOneway) {
        add(to, from, [b, a], flags);
      } else {
        const forwardFlags = flags & ~EDGE_FLAG.ONEWAY;
        add(from, to, [a, b], forwardFlags);
        add(to, from, [b, a], forwardFlags);
      }
    }
  }

  log(`${edges.length} directed edges before connectivity filtering`);

  // Largest connected component per mode, so routing never dead-ends.
  class UnionFind {
    private parent: Int32Array;
    constructor(size: number) {
      this.parent = new Int32Array(size);
      for (let i = 0; i < size; i += 1) this.parent[i] = i;
    }
    find(x: number): number {
      let root = x;
      while (this.parent[root] !== root) root = this.parent[root]!;
      while (this.parent[x] !== root) {
        const next = this.parent[x]!;
        this.parent[x] = root;
        x = next;
      }
      return root;
    }
    union(a: number, b: number): void {
      const ra = this.find(a);
      const rb = this.find(b);
      if (ra !== rb) this.parent[ra] = rb;
    }
  }

  const nodeCount = nodeLon.length;
  const walkUf = new UnionFind(nodeCount);
  const carUf = new UnionFind(nodeCount);
  for (const edge of edges) {
    if (edge.flags & EDGE_FLAG.WALK) walkUf.union(edge.from, edge.to);
    if (edge.flags & EDGE_FLAG.CAR) carUf.union(edge.from, edge.to);
  }

  const largestComponent = (uf: UnionFind): { root: number; size: number } => {
    const counts = new Map<number, number>();
    for (let i = 0; i < nodeCount; i += 1) {
      const root = uf.find(i);
      counts.set(root, (counts.get(root) ?? 0) + 1);
    }
    let best = { root: -1, size: 0 };
    for (const [root, size] of counts) if (size > best.size) best = { root, size };
    return best;
  };

  const walkLcc = largestComponent(walkUf);
  const carLcc = largestComponent(carUf);

  const keptEdges = edges.filter((edge) => {
    const walkOk = (edge.flags & EDGE_FLAG.WALK) !== 0 && walkUf.find(edge.from) === walkLcc.root && walkUf.find(edge.to) === walkLcc.root;
    const carOk = (edge.flags & EDGE_FLAG.CAR) !== 0 && carUf.find(edge.from) === carLcc.root && carUf.find(edge.to) === carLcc.root;
    return walkOk || carOk;
  });

  const keptNodes = new Set<number>();
  for (const edge of keptEdges) {
    keptNodes.add(edge.from);
    keptNodes.add(edge.to);
  }

  // Re-index nodes compactly.
  const newIndex = new Int32Array(nodeCount).fill(-1);
  const finalLon: number[] = [];
  const finalLat: number[] = [];
  for (const oldId of keptNodes) {
    newIndex[oldId] = finalLon.length;
    finalLon.push(nodeLon[oldId]!);
    finalLat.push(nodeLat[oldId]!);
  }

  const dropped = nodeCount - keptNodes.size;
  log(`kept ${keptNodes.size} nodes (${dropped} dropped), ${keptEdges.length} edges`);

  // Names table.
  const names: string[] = [];
  const nameIds = new Map<string, number>();
  const nameFor = (name: string): number => {
    if (!name) return -1;
    let id = nameIds.get(name);
    if (id === undefined) {
      id = names.length;
      names.push(name);
      nameIds.set(name, id);
    }
    return id;
  };

  /**
   * OSM ways sometimes run for over a kilometre between vertices. Splitting those
   * straight runs keeps every route leg vertex gap under the 300 m rule (guide
   * 11.4) without changing the shape of the road.
   */
  const densify = (coords: Array<[number, number]>): Array<[number, number]> => {
    if (coords.length < 2) return coords;
    const out: Array<[number, number]> = [coords[0]!];
    for (let i = 1; i < coords.length; i += 1) {
      const [a, b] = [coords[i - 1]!, coords[i]!];
      const span = Math.hypot(
        (b[0] - a[0]) * 111_320 * Math.cos((((a[1] + b[1]) / 2) * Math.PI) / 180),
        (b[1] - a[1]) * 110_574,
      );
      const steps = Math.ceil(span / 250);
      for (let s = 1; s < steps; s += 1) {
        out.push([a[0] + ((b[0] - a[0]) * s) / steps, a[1] + ((b[1] - a[1]) * s) / steps]);
      }
      out.push(b);
    }
    return out;
  };

  // Build aligned sections.
  const geomPoints: Array<[number, number]> = [];
  const geomOffsets = new Uint32Array(keptEdges.length + 1);
  const edgeName = new Int32Array(keptEdges.length);
  keptEdges.forEach((edge, index) => {
    geomOffsets[index] = geomPoints.length;
    edgeName[index] = nameFor(edge.name);
    for (const coord of densify(edge.coords)) geomPoints.push(coord);
  });
  geomOffsets[keptEdges.length] = geomPoints.length;

  const table = nameTable(names);
  const writer = new BinWriter(GRAPH_HEADER_BYTES);
  writer.align();

  const nodeXY = new Int32Array(keptNodes.size * 2);
  finalLon.forEach((lon, index) => {
    nodeXY[index * 2] = lon;
    nodeXY[index * 2 + 1] = finalLat[index]!;
  });
  writer.i32(nodeXY);

  const edgeFrom = new Uint32Array(keptEdges.length);
  const edgeTo = new Uint32Array(keptEdges.length);
  const edgeLen = new Float32Array(keptEdges.length);
  const edgeClass = new Uint8Array(keptEdges.length);
  const edgeFlags = new Uint8Array(keptEdges.length);
  const edgeSpeed = new Float32Array(keptEdges.length);
  const edgeDmajor = new Uint8Array(keptEdges.length);
  const edgeGreen = new Uint8Array(keptEdges.length);
  keptEdges.forEach((edge, index) => {
    edgeFrom[index] = newIndex[edge.from]!;
    edgeTo[index] = newIndex[edge.to]!;
    edgeLen[index] = edge.lengthM;
    edgeClass[index] = CLASS_INDEX[edge.cls] ?? CLASS_INDEX.unclassified!;
    edgeFlags[index] = edge.flags;
    edgeSpeed[index] = edge.speed;
    edgeDmajor[index] = edge.dMajor;
    edgeGreen[index] = edge.greenPct;
  });

  const sectionOffsets: Record<string, number> = {};
  const writeSection = (name: string, fn: () => void) => {
    writer.align();
    sectionOffsets[name] = writer.offset;
    fn();
  };

  // nodeXY was written immediately after the header, so its offset is fixed.
  sectionOffsets.nodeXY = GRAPH_HEADER_BYTES;
  writeSection('edgeFrom', () => writer.u32(edgeFrom));
  writeSection('edgeTo', () => writer.u32(edgeTo));
  writeSection('edgeLen', () => writer.f32(edgeLen));
  writeSection('edgeClass', () => writer.u8(edgeClass));
  writeSection('edgeFlags', () => writer.u8(edgeFlags));
  writeSection('edgeSpeed', () => writer.f32(edgeSpeed));
  writeSection('edgeDmajor', () => writer.u8(edgeDmajor));
  writeSection('edgeGreen', () => writer.u8(edgeGreen));
  writeSection('edgeName', () => writer.i32(edgeName));
  writeSection('geomOffsets', () => writer.u32(geomOffsets));

  const geomXY = new Int32Array(geomPoints.length * 2);
  {
    // Deltas restart at every edge: edgePolyline() accumulates from zero per edge.
    for (let edge = 0; edge < keptEdges.length; edge += 1) {
      let prevLon = 0;
      let prevLat = 0;
      const start = geomOffsets[edge]!;
      const end = geomOffsets[edge + 1]!;
      for (let index = start; index < end; index += 1) {
        const coord = geomPoints[index]!;
        const lon = Math.round(coord[0] * 1e6);
        const lat = Math.round(coord[1] * 1e6);
        geomXY[index * 2] = lon - prevLon;
        geomXY[index * 2 + 1] = lat - prevLat;
        prevLon = lon;
        prevLat = lat;
      }
    }
  }
  writeSection('geomXY', () => writer.i32(geomXY));
  writeSection('nameOffsets', () => writer.u32(table.offsets));
  writeSection('nameBytes', () => writer.raw(table.bytes));

  const header = writeHeader(GRAPH_HEADER_BYTES, [
    [0, GRAPH_MAGIC],
    [4, GRAPH_VERSION],
    [8, keptNodes.size],
    [12, keptEdges.length],
    [16, geomPoints.length],
    [20, table.bytes.byteLength],
    [24, sectionOffsets.nodeXY ?? 0],
    [28, sectionOffsets.edgeFrom ?? 0],
    [32, sectionOffsets.edgeTo ?? 0],
    [36, sectionOffsets.edgeLen ?? 0],
    [40, sectionOffsets.edgeClass ?? 0],
    [44, sectionOffsets.edgeFlags ?? 0],
    [48, sectionOffsets.edgeSpeed ?? 0],
    [52, sectionOffsets.edgeDmajor ?? 0],
    [56, sectionOffsets.edgeGreen ?? 0],
    [60, sectionOffsets.edgeName ?? 0],
    [64, sectionOffsets.geomOffsets ?? 0],
    [68, sectionOffsets.geomXY ?? 0],
    [72, sectionOffsets.nameOffsets ?? 0],
    [76, sectionOffsets.nameBytes ?? 0],
    [80, Math.floor(Date.now() / 1000)],
    [84, Math.floor(Date.now() / 1000)],
  ]);

  const buffer = writer.finish(header);
  const digest = sha256(buffer);
  digest.copy(buffer, 88);

  const target = resolve(process.cwd(), 'apps/api/data/graph.bin');
  await mkdir(resolve(process.cwd(), 'apps/api/data'), { recursive: true });
  await writeFile(target, buffer);

  const sizeMb = buffer.byteLength / 1_048_576;
  const estimatedMb = (buffer.byteLength * 1.9) / 1_048_576;
  log(
    `graph.bin written: ${keptNodes.size} nodes, ${keptEdges.length} edges, ${geomPoints.length} geometry points, ${sizeMb.toFixed(1)} MB`,
  );
  log(`estimated runtime memory: ${estimatedMb.toFixed(1)} MB (budget 300 MB)`);
  if (estimatedMb > 300) {
    log('WARNING: graph exceeds the runtime memory budget; tighten the bbox or simplify geometry.');
    process.exitCode = 1;
  }
  log(`finished in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

main().catch((error) => {
  log(`build-graph failed: ${error instanceof Error ? error.stack : error}`);
  process.exit(1);
});
