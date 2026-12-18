import { readFile } from 'node:fs/promises';
import { TRANSIT_MAGIC, TRANSIT_VERSION, bandIndexForHour } from '@zephyr/shared';
import { planarM } from '../util/geo.js';

export interface TransitStop {
  index: number;
  name: string;
  lat: number;
  lon: number;
  node: number;
  enclosed: boolean;
  metro: boolean;
}

/** Decoded hop straight-line segments: [lon, lat] pairs in degrees. */
export type HopGeometry = Array<[number, number]>;

export interface TransitPattern {
  index: number;
  mode: 'bus' | 'metro';
  routeName: string;
  headsign: string;
  stops: number[];
  hopStart: number;
  hopCount: number;
  headwaySec: Float32Array;
  ac: boolean;
}

export interface TransitMeta {
  stopCount: number;
  patternCount: number;
  hopCount: number;
  bandCount: number;
  buildDate: number;
  gtfsTimestamp: number;
}

export class TransitNetwork {
  readonly stops: TransitStop[];
  readonly patterns: TransitPattern[];
  readonly meta: TransitMeta;
  /** Stops serving each road node, for access/egress lookup. */
  readonly stopsByNode: Map<number, number[]>;
  /** Nearby-stop transfer candidates within the configured walk distance. */
  readonly transfers: Map<number, Array<{ stop: number; distanceM: number }>>;
  /** Patterns departing each stop, used by the RAPTOR scan. */
  readonly patternsByStop: Map<number, number[]>;
  /** Raw hop tables kept as views on transit.bin (no per-hop JS objects). */
  private readonly hopLen: Float32Array;
  private readonly hopAttrs: Uint8Array;
  private readonly hopGeomStart: Uint32Array;
  private readonly geomLonLat: Int32Array;

  constructor(
    stops: TransitStop[],
    patterns: TransitPattern[],
    meta: TransitMeta,
    transferWalkM: number,
    hopLen: Float32Array,
    hopAttrs: Uint8Array,
    hopGeomStart: Uint32Array,
    geomLonLat: Int32Array,
  ) {
    this.stops = stops;
    this.patterns = patterns;
    this.meta = meta;
    this.hopLen = hopLen;
    this.hopAttrs = hopAttrs;
    this.hopGeomStart = hopGeomStart;
    this.geomLonLat = geomLonLat;

    this.stopsByNode = new Map();
    for (const stop of stops) {
      const list = this.stopsByNode.get(stop.node);
      if (list) list.push(stop.index);
      else this.stopsByNode.set(stop.node, [stop.index]);
    }

    this.patternsByStop = new Map();
    for (const pattern of patterns) {
      for (const stop of pattern.stops) {
        const list = this.patternsByStop.get(stop);
        if (list) list.push(pattern.index);
        else this.patternsByStop.set(stop, [pattern.index]);
      }
    }

    this.transfers = new Map();
    for (const a of stops) {
      const near: Array<{ stop: number; distanceM: number }> = [];
      for (const b of stops) {
        if (a.index === b.index) continue;
        const d = planarM(a.lat, a.lon, b.lat, b.lon);
        if (d <= transferWalkM) near.push({ stop: b.index, distanceM: d });
      }
      near.sort((x, y) => x.distanceM - y.distanceM);
      this.transfers.set(a.index, near.slice(0, 8));
    }
  }

  bandFor(hour: number): number {
    return Math.min(bandIndexForHour(hour), this.meta.bandCount - 1);
  }

  hopLengthM(hopIndex: number): number {
    return this.hopLen[hopIndex]!;
  }

  hopClassIndex(hopIndex: number): number {
    return this.hopAttrs[hopIndex * 4 + 3]!;
  }

  hopDmajorM(hopIndex: number): number {
    return this.hopAttrs[hopIndex * 4 + 2]! * 10;
  }

  hopGreenPct(hopIndex: number): number {
    return this.hopAttrs[hopIndex * 4 + 1]!;
  }

  /**
   * Decoded geometry for one hop. Hops are decoded on demand: holding every
   * coordinate pair as a JS array cost ~600 MB for the full Bengaluru bus network.
   */
  hopGeometry(hopIndex: number): HopGeometry {
    const start = this.hopGeomStart[hopIndex]!;
    const end = this.hopGeomStart[hopIndex + 1]!;
    const coords: HopGeometry = new Array(Math.max(0, end - start));
    let lon = 0;
    let lat = 0;
    for (let g = start; g < end; g += 1) {
      lon += this.geomLonLat[g * 2]!;
      lat += this.geomLonLat[g * 2 + 1]!;
      coords[g - start] = [lon / 1e6, lat / 1e6];
    }
    return coords;
  }

  /** Middle point of one hop, used for the exposure sample along the hop. */
  hopMidpoint(hopIndex: number): [number, number] {
    const start = this.hopGeomStart[hopIndex]!;
    const end = this.hopGeomStart[hopIndex + 1]!;
    if (end <= start) return [0, 0];
    const mid = start + Math.floor((end - start) / 2);
    let lon = 0;
    let lat = 0;
    for (let g = start; g <= mid; g += 1) {
      lon += this.geomLonLat[g * 2]!;
      lat += this.geomLonLat[g * 2 + 1]!;
    }
    return [lon / 1e6, lat / 1e6];
  }

  headwaySeconds(pattern: TransitPattern, hour: number): number {
    const band = this.bandFor(hour);
    const value = pattern.headwaySec[band] ?? pattern.headwaySec[0] ?? 900;
    return value > 0 ? value : 900;
  }

  /** Enclosed (metro) or open (street bus stop) waiting environment. */
  waitingInfiltration(stop: TransitStop): 'open' | 'enclosed' {
    return stop.enclosed ? 'enclosed' : 'open';
  }

  metroEnvironment(pattern: TransitPattern): 'underground' | 'elevated' | 'atGrade' {
    // Derived from OSM tunnel/bridge tags on the rail geometry at build time;
    // the pipeline encodes it in the pattern's `ac` slot's sibling flag.
    return (pattern as TransitPattern & { environment?: 'underground' | 'elevated' | 'atGrade' })
      .environment ?? 'atGrade';
  }
}

const SH = {
  magic: 0,
  version: 4,
  stopCount: 8,
  patternCount: 12,
  hopCount: 16,
  bandCount: 20,
  geomCount: 24,
  nameBytesLen: 28,
  offStopLonLat: 32,
  offStopNode: 36,
  offStopFlags: 40,
  offStopName: 44,
  offPatternMode: 48,
  offPatternStopStart: 52,
  offPatternStopIdx: 56,
  offPatternHopStart: 60,
  offPatternHopIdx: 64,
  offPatternHeadway: 68,
  offPatternRouteName: 72,
  offPatternHeadsign: 76,
  offPatternFlags: 80,
  offHopFrom: 84,
  offHopTo: 88,
  offHopLen: 92,
  offHopAttrs: 96,
  offHopGeomStart: 100,
  offGeomLonLat: 104,
  offNameOffsets: 108,
  offNameBytes: 112,
  buildDate: 116,
  gtfsTimestamp: 120,
  sha256: 124,
};

function alignedBuffer(buffer: Buffer): ArrayBuffer {
  const copy = new ArrayBuffer(buffer.byteLength);
  new Uint8Array(copy).set(buffer);
  return copy;
}

export async function loadTransitBin(path: string, transferWalkM: number): Promise<TransitNetwork> {
  const file = await readFile(path);
  const buffer = alignedBuffer(file);
  const view = new DataView(buffer);
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3),
  );
  if (magic !== TRANSIT_MAGIC) throw new Error(`transit.bin has bad magic (${magic})`);
  if (view.getUint32(SH.version, true) !== TRANSIT_VERSION) {
    throw new Error('transit.bin version mismatch');
  }
  const stopCount = view.getUint32(SH.stopCount, true);
  const patternCount = view.getUint32(SH.patternCount, true);
  const hopCount = view.getUint32(SH.hopCount, true);
  const bandCount = view.getUint32(SH.bandCount, true);
  const geomCount = view.getUint32(SH.geomCount, true);
  const nameBytesLen = view.getUint32(SH.nameBytesLen, true);

  const sec = <T>(
    Ctor: new (buffer: ArrayBuffer, byteOffset: number, length: number) => T,
    field: number,
    length: number,
    bytesPer: number,
  ): T => {
    const offset = view.getUint32(field, true);
    if (offset % bytesPer !== 0) throw new Error(`Unaligned transit section at ${offset}`);
    if (offset + length * bytesPer > buffer.byteLength) throw new Error('transit.bin truncated');
    return new Ctor(buffer, offset, length);
  };

  const stopLonLat = sec(Int32Array, SH.offStopLonLat, stopCount * 2, 4);
  const stopNode = sec(Uint32Array, SH.offStopNode, stopCount, 4);
  const stopFlags = sec(Uint8Array, SH.offStopFlags, stopCount, 1);
  const stopName = sec(Int32Array, SH.offStopName, stopCount, 4);
  const patternMode = sec(Uint8Array, SH.offPatternMode, patternCount, 1);
  const patternStopStart = sec(Uint32Array, SH.offPatternStopStart, patternCount + 1, 4);
  const patternHopStart = sec(Uint32Array, SH.offPatternHopStart, patternCount + 1, 4);
  const patternHeadway = sec(Float32Array, SH.offPatternHeadway, patternCount * bandCount, 4);
  const patternRouteName = sec(Int32Array, SH.offPatternRouteName, patternCount, 4);
  const patternHeadsign = sec(Int32Array, SH.offPatternHeadsign, patternCount, 4);
  const patternFlags = sec(Uint8Array, SH.offPatternFlags, patternCount, 1);
  const totalPatternStops = patternStopStart[patternCount] ?? 0;
  const totalPatternHops = patternHopStart[patternCount] ?? 0;
  const patternStopIdx = sec(Uint32Array, SH.offPatternStopIdx, totalPatternStops, 4);
  const patternHopIdx = sec(Uint32Array, SH.offPatternHopIdx, totalPatternHops, 4);
  const hopFrom = sec(Uint32Array, SH.offHopFrom, hopCount, 4);
  const hopTo = sec(Uint32Array, SH.offHopTo, hopCount, 4);
  const hopLen = sec(Float32Array, SH.offHopLen, hopCount, 4);
  const hopAttrs = sec(Uint8Array, SH.offHopAttrs, hopCount * 4, 1);
  const hopGeomStart = sec(Uint32Array, SH.offHopGeomStart, hopCount + 1, 4);
  const geomLonLat = sec(Int32Array, SH.offGeomLonLat, geomCount * 2, 4);
  const nameBytes = sec(Uint8Array, SH.offNameBytes, nameBytesLen, 1);

  const nameOffsetStart = view.getUint32(SH.offNameOffsets, true);
  const nameByteStart = view.getUint32(SH.offNameBytes, true);
  const nameCount = Math.floor((nameByteStart - nameOffsetStart) / 4) - 1;
  const nameOffsets = sec(Uint32Array, SH.offNameOffsets, nameCount + 1, 4);

  const nameAt = (idx: number): string => {
    if (idx < 0) return '';
    const start = nameOffsets[idx]!;
    const end = nameOffsets[idx + 1]!;
    let out = '';
    for (let i = start; i < end; i += 1) out += String.fromCharCode(nameBytes[i]!);
    return out;
  };

  const stops: TransitStop[] = new Array(stopCount);
  for (let i = 0; i < stopCount; i += 1) {
    const flags = stopFlags[i]!;
    stops[i] = {
      index: i,
      name: nameAt(stopName[i]!),
      lat: stopLonLat[i * 2 + 1]! / 1e6,
      lon: stopLonLat[i * 2]! / 1e6,
      node: stopNode[i]!,
      enclosed: (flags & 1) !== 0,
      metro: (flags & 2) !== 0,
    };
  }

  // Hops stay as typed-array views on transit.bin: 158k per-hop objects plus 7.3M
  // decoded coordinate pairs pushed heap use past 500 MB on a 512 MB instance.
  void hopFrom;
  void hopTo;

  const patterns: TransitPattern[] = new Array(patternCount);
  for (let p = 0; p < patternCount; p += 1) {
    const sStart = patternStopStart[p]!;
    const sEnd = patternStopStart[p + 1]!;
    const hStart = patternHopStart[p]!;
    const hEnd = patternHopStart[p + 1]!;
    const seq: number[] = new Array(sEnd - sStart);
    for (let s = sStart; s < sEnd; s += 1) seq[s - sStart] = patternStopIdx[s]!;
    const hopIndices: number[] = new Array(hEnd - hStart);
    for (let h = hStart; h < hEnd; h += 1) hopIndices[h - hStart] = patternHopIdx[h]!;
    const headway = patternHeadway.slice(p * bandCount, p * bandCount + bandCount);
    const flags = patternFlags[p]!;
    // Bits 3-4 hold the environment; bit 1 marks metro, bit 0 air-conditioning.
    const environment = (flags >> 3) & 0b11; // 0 at grade, 1 elevated, 2 underground
    const pattern: TransitPattern = {
      index: p,
      mode: patternMode[p] === 4 || patternMode[p] === 1 ? 'metro' : 'bus',
      routeName: nameAt(patternRouteName[p]!),
      headsign: nameAt(patternHeadsign[p]!),
      stops: seq,
      hopStart: hStart,
      hopCount: hEnd - hStart,
      headwaySec: headway,
      ac: (flags & 1) !== 0,
    };
    if (pattern.mode === 'metro') {
      (pattern as TransitPattern & { environment: string }).environment =
        environment === 2 ? 'underground' : environment === 1 ? 'elevated' : 'atGrade';
    }
    (pattern as TransitPattern & { hopIndices: number[] }).hopIndices = hopIndices;
    patterns[p] = pattern;
  }

  const meta: TransitMeta = {
    stopCount,
    patternCount,
    hopCount,
    bandCount,
    buildDate: view.getUint32(SH.buildDate, true),
    gtfsTimestamp: view.getUint32(SH.gtfsTimestamp, true),
  };

  return new TransitNetwork(stops, patterns, meta, transferWalkM, hopLen, hopAttrs, hopGeomStart, geomLonLat);
}

/** Hop indices for a pattern, cached on the pattern object by the loader. */
export function patternHopIndices(pattern: TransitPattern): number[] {
  return (pattern as TransitPattern & { hopIndices: number[] }).hopIndices ?? [];
}
