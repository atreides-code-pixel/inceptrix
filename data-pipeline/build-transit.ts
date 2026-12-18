/**
 * GTFS -> transit.bin.
 *
 * Frequency-based: for each pattern (unique stop sequence per route and direction)
 * and each time band we store the median headway, so expected wait = headway / 2.
 * Hops carry length, road-class mix, near-major flag and green share.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { unzipSync } from 'fflate';
import { TRANSIT_BANDS, TRANSIT_HEADER_BYTES, TRANSIT_MAGIC, TRANSIT_VERSION, CLASS_INDEX } from '@zephyr/shared';
import { BinWriter, nameTable, sha256, writeHeader } from './lib/bin.js';
import { parseCsv, median } from './lib/csv.js';
import { download, workDir } from './lib/osm.js';
import { log } from './lib/log.js';
import { loadGraphBin, type RoadGraph } from '../apps/api/src/engine/graph.js';
import { RoadRouter } from './lib/roads.js';

interface Stop {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

interface Pattern {
  mode: 'bus' | 'metro';
  routeName: string;
  headsign: string;
  shapeId: string;
  shape?: Array<[number, number]>;
  stops: string[];
  departures: number[];
  distances: number[];
  environment?: 'underground' | 'elevated' | 'atGrade';
}

function bandOf(seconds: number): number {
  const hour = Math.floor(seconds / 3600) % 24;
  if (hour >= 5 && hour < 8) return 0;
  if (hour >= 8 && hour < 11) return 1;
  if (hour >= 11 && hour < 16) return 2;
  if (hour >= 16 && hour < 20) return 3;
  if (hour >= 20 && hour < 23) return 4;
  return 5;
}

function timeToSeconds(value: string): number {
  const parts = value.split(':').map(Number);
  const [h = 0, m = 0, s = 0] = parts;
  return h * 3600 + m * 60 + s;
}

/** Files the builder actually reads; skipping fare/translation tables keeps memory sane. */
const FEED_FILES = new Set([
  'stops.txt',
  'routes.txt',
  'trips.txt',
  'stop_times.txt',
  'shapes.txt',
  'calendar.txt',
  'calendar_dates.txt',
]);

async function readFeed(url: string, cacheName: string): Promise<Map<string, string>> {
  const dir = workDir();
  await mkdir(dir, { recursive: true });
  const zipPath = resolve(dir, cacheName);
  // A pre-downloaded feed wins, so builds work offline and without re-fetching 136 MB.
  const local = process.env.GTFS_LOCAL_DIR ? resolve(process.env.GTFS_LOCAL_DIR, cacheName) : null;
  const zipFile = local && existsSync(local) ? local : zipPath;
  if (!existsSync(zipFile)) await download(url, zipPath);
  if (local && zipFile === local) log(`using local feed ${local}`);
  let archive = unzipSync(new Uint8Array(await readFile(zipFile)));

  // The GitHub repo archives wrap the real GTFS feed in a nested zip; unwrap it.
  const nested = Object.entries(archive)
    .filter(([name]) => name.toLowerCase().endsWith('.zip'))
    .sort((a, b) => b[1].length - a[1].length)[0];
  if (nested) {
    log(`unwrapping nested feed ${nested[0]}`);
    archive = unzipSync(nested[1]);
  }

  const files = new Map<string, string>();
  const decoder = new TextDecoder();
  for (const [name, data] of Object.entries(archive)) {
    const base = name.split('/').pop()!;
    if (!FEED_FILES.has(base)) continue;
    files.set(base, decoder.decode(data));
  }
  if (!files.has('trips.txt')) throw new Error(`no trips.txt inside ${cacheName}`);
  return files;
}

/**
 * Weekday service ids, resolved through calendar + calendar_dates. Falls back to
 * every service id when the feed has no calendar.
 */
function chooseServiceIds(files: Map<string, string>, today: Date): Set<string> {
  const ids = new Set<string>();
  const calendar = files.get('calendar.txt');
  if (calendar) {
    const rows = parseCsv(calendar);
    for (const row of rows) {
      const start = row.start_date;
      const end = row.end_date;
      const stamp = today.toISOString().slice(0, 10).replace(/-/g, '');
      if (start && end && (stamp < start || stamp > end)) continue;
      const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
      if (row[days[today.getDay()]!] === '1') ids.add(row.service_id!);
    }
  }
  const dates = files.get('calendar_dates.txt');
  if (dates) {
    const stamp = today.toISOString().slice(0, 10).replace(/-/g, '');
    for (const row of parseCsv(dates)) {
      if (row.date !== stamp) continue;
      if (row.exception_type === '1') ids.add(row.service_id!);
      if (row.exception_type === '2') ids.delete(row.service_id!);
    }
  }
  if (ids.size === 0) {
    for (const row of parseCsv(files.get('trips.txt') ?? '')) ids.add(row.service_id!);
  }
  return ids;
}

interface RailPoint {
  lat: number;
  lon: number;
  tunnel: boolean;
  bridge: boolean;
}

/** Rail vertices with tunnel/bridge tags, from the same clipped extract as the graph. */
async function readRailSegments(): Promise<RailPoint[]> {
  const path = process.env.RAIL_GEOJSON ?? resolve(workDir(), 'bengaluru.geojsonseq');
  if (!existsSync(path)) return [];
  const points: RailPoint[] = [];
  const lines = createInterface({ input: createReadStream(path) });
  for await (const line of lines) {
    if (!line.includes('"railway"')) continue;
    try {
      const feature = JSON.parse(line) as {
        geometry?: { type: string; coordinates: unknown };
        properties?: Record<string, string>;
      };
      const properties = feature.properties ?? {};
      if (!properties.railway) continue;
      const coordinates = feature.geometry?.coordinates as Array<[number, number]> | undefined;
      if (!Array.isArray(coordinates)) continue;
      const tunnel = properties.tunnel === 'yes';
      const bridge = properties.bridge === 'yes';
      for (const [lon, lat] of coordinates) points.push({ lat, lon, tunnel, bridge });
    } catch {
      /* skip malformed lines */
    }
  }
  log(`${points.length} rail vertices for metro depth`);
  return points;
}

async function main(): Promise<void> {
  // data-build.yml passes an empty string when a secret is missing, so `||`, not `??`.
  const busUrl = process.env.GTFS_BMTC_URL || 'https://raw.githubusercontent.com/Vonter/bmtc-gtfs/main/gtfs/bmtc.zip';
  const metroUrl = process.env.GTFS_BMRCL_URL || 'https://raw.githubusercontent.com/Vonter/bmrcl-gtfs/main/gtfs/bmrcl.zip';
  const graphPath = resolve(process.cwd(), 'apps/api/data/graph.bin');
  const graph: RoadGraph = await loadGraphBin(graphPath);

  const stops = new Map<string, Stop>();
  const patterns: Pattern[] = [];
  const stopCodesByIndex: string[] = [];

  const today = new Date();

  for (const [mode, url, cacheName] of [
    ['bus', busUrl, 'bmtc.zip'],
    ['metro', metroUrl, 'bmrcl.zip'],
  ] as const) {
    let files: Map<string, string>;
    try {
      files = await readFeed(url, cacheName);
    } catch (error) {
      log(`${mode} feed unavailable (${error instanceof Error ? error.message : error}); skipping`);
      continue;
    }
    const services = chooseServiceIds(files, today);
    const routes = new Map(parseCsv(files.get('routes.txt') ?? '').map((row) => [row.route_id!, row]));
    const shapes = new Map<string, Array<[number, number]>>();
    for (const row of parseCsv(files.get('shapes.txt') ?? '')) {
      const id = row.shape_id!;
      const list = shapes.get(id) ?? [];
      list.push([Number(row.shape_pt_lon), Number(row.shape_pt_lat)]);
      shapes.set(id, list);
    }

    for (const row of parseCsv(files.get('stops.txt') ?? '')) {
      const lat = Number(row.stop_lat);
      const lon = Number(row.stop_lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (!stops.has(row.stop_id!)) {
        stops.set(row.stop_id!, { id: row.stop_id!, name: row.stop_name ?? row.stop_id!, lat, lon });
      }
    }

    const trips = parseCsv(files.get('trips.txt') ?? '').filter((row) => services.has(row.service_id!));
    const tripMeta = new Map(trips.map((row) => [row.trip_id!, row]));
    const stopTimesByTrip = new Map<string, Array<{ stop: string; arrival: number; sequence: number }>>();
    for (const row of parseCsv(files.get('stop_times.txt') ?? '')) {
      if (!tripMeta.has(row.trip_id!)) continue;
      const list = stopTimesByTrip.get(row.trip_id!) ?? [];
      list.push({ stop: row.stop_id!, arrival: timeToSeconds(row.arrival_time ?? row.departure_time ?? '0:0:0'), sequence: Number(row.stop_sequence ?? list.length) });
      stopTimesByTrip.set(row.trip_id!, list);
    }

    const byPattern = new Map<string, Pattern>();
    for (const trip of trips) {
      const times = stopTimesByTrip.get(trip.trip_id!);
      if (!times || times.length < 2) continue;
      times.sort((a, b) => a.sequence - b.sequence);
      const sequence = times.map((entry) => entry.stop);
      const key = `${trip.route_id}|${trip.direction_id ?? '0'}|${sequence.join('>')}`;
      let pattern = byPattern.get(key);
      if (!pattern) {
        const route = routes.get(trip.route_id!);
        const isAc = /a\.?c\.?|vajra|electric/i.test(`${route?.route_short_name ?? ''} ${route?.route_long_name ?? ''}`);
        pattern = {
          mode,
          routeName: route?.route_short_name || route?.route_long_name || trip.route_id!,
          headsign: trip.trip_headsign ?? '',
          shapeId: trip.shape_id ?? '',
          shape: shapes.get(trip.shape_id ?? ''),
          stops: sequence,
          departures: [],
          distances: [],
        };
        if (isAc) (pattern as Pattern & { ac?: boolean }).ac = true;
        byPattern.set(key, pattern);
      }
      pattern.departures.push(times[0]!.arrival);
    }

    patterns.push(...byPattern.values());
    log(`${mode}: ${byPattern.size} patterns from ${trips.length} trips`);
  }

  // Snap stops to walkable graph nodes and index them.
  const stopList = [...stops.values()];
  const stopIndex = new Map<string, number>();
  const snapped: Array<{ node: number; enclosed: boolean; metro: boolean }> = [];
  const kept: Stop[] = [];

  for (const stop of stopList) {
    const snap = graph.nearestNode(stop.lat, stop.lon, 400, 1);
    if (!snap) continue;
    stopIndex.set(stop.id, kept.length);
    kept.push(stop);
    const metro = [...patterns].some((pattern) => pattern.mode === 'metro' && pattern.stops.includes(stop.id));
    snapped.push({ node: snap.node, enclosed: metro, metro });
    stopCodesByIndex.push(stop.id);
  }
  log(`${kept.length} stops snapped to the graph (${stopList.length - kept.length} dropped)`);

  const keptPatterns = patterns.filter((pattern) => pattern.stops.every((id) => stopIndex.has(id)));
  log(`${keptPatterns.length} patterns usable after snapping`);

  // Hop geometry from GTFS shapes, snapped to nearest stop positions.
  const bandCount = TRANSIT_BANDS.length;
  const patternStopStart = new Uint32Array(keptPatterns.length + 1);
  const patternHopStart = new Uint32Array(keptPatterns.length + 1);
  const patternStops: number[] = [];
  const patternHops: number[] = [];
  const headways = new Float32Array(keptPatterns.length * bandCount);
  const patternMode = new Uint8Array(keptPatterns.length);
  const patternFlags = new Uint8Array(keptPatterns.length);
  const routeNames: string[] = [];
  const headsigns: string[] = [];

  interface HopRecord {
    from: number;
    to: number;
    lengthM: number;
    attrs: [number, number, number, number];
    geometry: Array<[number, number]>;
  }
  const hops: HopRecord[] = [];
  const router = new RoadRouter(graph);
  const rail = await readRailSegments();

  /** Majority tunnel/bridge tag among the rail segments nearest each metro hop. */
  const railEnvironment = (startHop: number, endHop: number): number => {
    if (rail.length === 0) return 0;
    let underground = 0;
    let elevated = 0;
    for (let offset = startHop; offset < endHop; offset += 1) {
      const hop = hops[patternHops[offset]!] as HopRecord | undefined;
      const middle = hop?.geometry[Math.floor(hop.geometry.length / 2)];
      if (!middle) continue;
      let best = Infinity;
      let tag: 'underground' | 'elevated' | 'atGrade' = 'atGrade';
      for (const segment of rail) {
        const d = (segment.lon - middle[0]) ** 2 + (segment.lat - middle[1]) ** 2;
        if (d < best) {
          best = d;
          tag = segment.tunnel ? 'underground' : segment.bridge ? 'elevated' : 'atGrade';
        }
      }
      // ~130 m at this latitude.
      if (best > 1.2e-6) continue;
      if (tag === 'underground') underground += 1;
      else if (tag === 'elevated') elevated += 1;
    }
    if (underground > elevated) return 2;
    if (elevated > underground) return 1;
    return 0;
  };

  /** Nearest GTFS shape vertices around a stop pair, in travel order. */
  function shapeSlice(shape: Array<[number, number]>, a: Stop, b: Stop): Array<[number, number]> | null {
    if (shape.length < 2) return null;
    let aIndex = -1;
    let aBest = Infinity;
    let bIndex = -1;
    let bBest = Infinity;
    shape.forEach(([lon, lat], index) => {
      const da = (lon - a.lon) ** 2 + (lat - a.lat) ** 2;
      const db = (lon - b.lon) ** 2 + (lat - b.lat) ** 2;
      if (da < aBest) {
        aBest = da;
        aIndex = index;
      }
      if (db < bBest) {
        bBest = db;
        bIndex = index;
      }
    });
    if (aIndex < 0 || bIndex < 0 || aIndex === bIndex) return null;
    const slice = shape.slice(Math.min(aIndex, bIndex), Math.max(aIndex, bIndex) + 1);
    return aIndex <= bIndex ? slice : slice.reverse();
  }

  function lengthOfCoords(coords: Array<[number, number]>): number {
    let total = 0;
    for (let i = 1; i < coords.length; i += 1) {
      const [lonA, latA] = coords[i - 1]!;
      const [lonB, latB] = coords[i]!;
      const midLat = ((latA + latB) / 2) * (Math.PI / 180);
      total += Math.hypot((lonB - lonA) * 110_574 * Math.cos(midLat), (latB - latA) * 110_574);
    }
    return total;
  }

  keptPatterns.forEach((pattern, patternIndex) => {
    patternStopStart[patternIndex] = patternStops.length;
    for (const stopId of pattern.stops) patternStops.push(stopIndex.get(stopId)!);
    patternHopStart[patternIndex] = patternHops.length;

    for (let i = 1; i < pattern.stops.length; i += 1) {
      const a = stops.get(pattern.stops[i - 1]!)!;
      const b = stops.get(pattern.stops[i]!)!;

      // Bus hops follow the drivable network (guide 11.4); metro uses its GTFS shape.
      let geometry: Array<[number, number]> | null = null;
      if (pattern.mode === 'bus') {
        geometry = router.path(a.lat, a.lon, b.lat, b.lon);
      } else if (pattern.shape) {
        geometry = shapeSlice(pattern.shape, a, b);
      }
      if (!geometry || geometry.length < 2) {
        geometry = [
          [a.lon, a.lat],
          [b.lon, b.lat],
        ];
      }
      const lengthM = Math.max(1, lengthOfCoords(geometry));

      // Find the nearest graph edge to the hop midpoint for class/attributes.
      let className = 'unclassified';
      let green = 0;
      let dMajor = 0;
      let best = Infinity;
      const stride = Math.max(1, Math.floor(graph.edgeCount / 20000));
      for (let edge = 0; edge < graph.edgeCount; edge += stride) {
        const fromNode = graph.edgeFrom[edge]!;
        const toNode = graph.edgeTo[edge]!;
        const lat = (graph.lat[fromNode]! + graph.lat[toNode]!) / 2 / 1e6;
        const lon = (graph.lon[fromNode]! + graph.lon[toNode]!) / 2 / 1e6;
        if (Math.abs(lat - a.lat) > 0.01 || Math.abs(lon - a.lon) > 0.01) continue;
        const d = Math.hypot((lon - a.lon) * 111_000, (lat - a.lat) * 111_000);
        if (d < best) {
          best = d;
          className = graph.classOf(edge);
          green = graph.edgeGreen[edge]!;
          dMajor = graph.edgeDmajor[edge]!;
        }
      }

      hops.push({
        from: stopIndex.get(pattern.stops[i - 1]!)!,
        to: stopIndex.get(pattern.stops[i]!)!,
        lengthM,
        attrs: [
          dMajor < 120 ? 1 : 0,
          green,
          Math.min(25, Math.round(dMajor / 10)),
          CLASS_INDEX[className] ?? CLASS_INDEX.unclassified!,
        ],
        geometry,
      });
      patternHops.push(hops.length - 1);
    }

    // Median headway per band from the pattern's departure times.
    for (let band = 0; band < bandCount; band += 1) {
      const times = pattern.departures.filter((time) => bandOf(time) === band).sort((x, y) => x - y);
      const gaps: number[] = [];
      for (let i = 1; i < times.length; i += 1) {
        const gap = times[i]! - times[i - 1]!;
        if (gap > 60 && gap < 7200) gaps.push(gap);
      }
      const value = gaps.length > 0 ? median(gaps) : 900;
      headways[patternIndex * bandCount + band] = value;
    }

    patternMode[patternIndex] = pattern.mode === 'metro' ? 4 : 3;
    const ac = (pattern as Pattern & { ac?: boolean }).ac === true;
    const environmentCode = pattern.mode === 'metro' ? railEnvironment(patternHopStart[patternIndex]!, patternHops.length) : 0;
    pattern.environment = environmentCode === 2 ? 'underground' : environmentCode === 1 ? 'elevated' : 'atGrade';
    patternFlags[patternIndex] =
      (ac ? 1 : 0) | (pattern.mode === 'metro' ? 2 : 0) | ((environmentCode & 0b11) << 3);
    routeNames.push(pattern.routeName);
    headsigns.push(pattern.headsign);
  });
  patternStopStart[keptPatterns.length] = patternStops.length;
  patternHopStart[keptPatterns.length] = patternHops.length;

  // Write transit.bin.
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
  const stopNameIds = kept.map((stop) => nameFor(stop.name));
  const routeNameIds = routeNames.map((name) => nameFor(name));
  const headsignIds = headsigns.map((name) => nameFor(name));
  const table = nameTable(names);

  const geomOffsets = new Uint32Array(hops.length + 1);
  const geomPoints: Array<[number, number]> = [];
  hops.forEach((hop, index) => {
    geomOffsets[index] = geomPoints.length;
    for (const coord of hop.geometry) geomPoints.push(coord);
  });
  geomOffsets[hops.length] = geomPoints.length;

  const writer = new BinWriter(TRANSIT_HEADER_BYTES);
  const sections: Record<string, number> = {};
  const write = (name: string, fn: () => void) => {
    writer.align();
    sections[name] = writer.offset;
    fn();
  };

  const stopLonLat = new Int32Array(kept.length * 2);
  kept.forEach((stop, index) => {
    stopLonLat[index * 2] = Math.round(stop.lon * 1e6);
    stopLonLat[index * 2 + 1] = Math.round(stop.lat * 1e6);
  });
  const stopNodes = new Uint32Array(snapped.map((entry) => entry.node));
  const stopFlags = new Uint8Array(snapped.map((entry) => (entry.enclosed ? 1 : 0) | (entry.metro ? 2 : 0)));

  write('stopLonLat', () => writer.i32(stopLonLat));
  write('stopNode', () => writer.u32(stopNodes));
  write('stopFlags', () => writer.u8(stopFlags));
  write('stopName', () => writer.i32(Int32Array.from(stopNameIds)));
  write('patternMode', () => writer.u8(patternMode));
  write('patternStopStart', () => writer.u32(patternStopStart));
  write('patternStopIdx', () => writer.u32(Uint32Array.from(patternStops)));
  write('patternHopStart', () => writer.u32(patternHopStart));
  write('patternHopIdx', () => writer.u32(Uint32Array.from(patternHops)));
  write('patternHeadway', () => writer.f32(headways));
  write('patternRouteName', () => writer.i32(Int32Array.from(routeNameIds)));
  write('patternHeadsign', () => writer.i32(Int32Array.from(headsignIds)));
  write('patternFlags', () => writer.u8(patternFlags));
  write('hopFrom', () => writer.u32(Uint32Array.from(hops.map((hop) => hop.from))));
  write('hopTo', () => writer.u32(Uint32Array.from(hops.map((hop) => hop.to))));
  write('hopLen', () => writer.f32(Float32Array.from(hops.map((hop) => hop.lengthM))));

  const hopAttrs = new Uint8Array(hops.length * 4);
  hops.forEach((hop, index) => {
    hopAttrs[index * 4] = hop.attrs[0];
    hopAttrs[index * 4 + 1] = hop.attrs[1];
    hopAttrs[index * 4 + 2] = hop.attrs[2];
    hopAttrs[index * 4 + 3] = hop.attrs[3];
  });
  write('hopAttrs', () => writer.u8(hopAttrs));
  write('hopGeomStart', () => writer.u32(geomOffsets));

  const geomXY = new Int32Array(geomPoints.length * 2);
  // Deltas restart at every hop: the loader accumulates from zero per hop.
  for (let hop = 0; hop < hops.length; hop += 1) {
    let prevLon = 0;
    let prevLat = 0;
    const start = geomOffsets[hop]!;
    const end = geomOffsets[hop + 1]!;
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
  write('geomLonLat', () => writer.i32(geomXY));
  write('nameOffsets', () => writer.u32(table.offsets));
  write('nameBytes', () => writer.raw(table.bytes));

  const header = writeHeader(TRANSIT_HEADER_BYTES, [
    [0, TRANSIT_MAGIC],
    [4, TRANSIT_VERSION],
    [8, kept.length],
    [12, keptPatterns.length],
    [16, hops.length],
    [20, bandCount],
    [24, geomPoints.length],
    [28, table.bytes.byteLength],
    [32, sections.stopLonLat ?? 0],
    [36, sections.stopNode ?? 0],
    [40, sections.stopFlags ?? 0],
    [44, sections.stopName ?? 0],
    [48, sections.patternMode ?? 0],
    [52, sections.patternStopStart ?? 0],
    [56, sections.patternStopIdx ?? 0],
    [60, sections.patternHopStart ?? 0],
    [64, sections.patternHopIdx ?? 0],
    [68, sections.patternHeadway ?? 0],
    [72, sections.patternRouteName ?? 0],
    [76, sections.patternHeadsign ?? 0],
    [80, sections.patternFlags ?? 0],
    [84, sections.hopFrom ?? 0],
    [88, sections.hopTo ?? 0],
    [92, sections.hopLen ?? 0],
    [96, sections.hopAttrs ?? 0],
    [100, sections.hopGeomStart ?? 0],
    [104, sections.geomLonLat ?? 0],
    [108, sections.nameOffsets ?? 0],
    [112, sections.nameBytes ?? 0],
    [116, Math.floor(Date.now() / 1000)],
    [120, Math.floor(Date.now() / 1000)],
  ]);

  const buffer = writer.finish(header);
  sha256(buffer).copy(buffer, 124);

  const target = resolve(process.cwd(), 'apps/api/data/transit.bin');
  await mkdir(resolve(process.cwd(), 'apps/api/data'), { recursive: true });
  await writeFile(target, buffer);
  log(
    `transit.bin written: ${kept.length} stops, ${keptPatterns.length} patterns, ${hops.length} hops, ${(buffer.byteLength / 1_048_576).toFixed(2)} MB`,
  );
}

main().catch((error) => {
  log(`build-transit failed: ${error instanceof Error ? error.stack : error}`);
  process.exit(1);
});
