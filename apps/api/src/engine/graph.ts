import { readFile } from 'node:fs/promises';
import { CLASS_BY_INDEX, EDGE_FLAG, GRAPH_MAGIC, GRAPH_VERSION } from '@zephyr/shared';
import { planarM } from '../util/geo.js';

export interface GraphMeta {
  version: number;
  nodeCount: number;
  edgeCount: number;
  geomCount: number;
  buildDate: number;
  osmTimestamp: number;
  sha256: string;
}

export interface EdgeAttrs {
  classIndex: number;
  className: string;
  flags: number;
  lengthM: number;
  speedKmh: number;
  dMajorM: number;
  greenPct: number;
  name: string;
}

const CELL_DEG = 0.0025; // ~275 m, matches the 250 m field grid

/** Typed-array road graph: one instance, no per-node objects. */
export class RoadGraph {
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly lon: Int32Array;
  readonly lat: Int32Array;
  readonly edgeFrom: Uint32Array;
  readonly edgeTo: Uint32Array;
  readonly edgeLen: Float32Array;
  readonly edgeClass: Uint8Array;
  readonly edgeFlags: Uint8Array;
  readonly edgeSpeed: Float32Array;
  readonly edgeDmajor: Uint8Array;
  readonly edgeGreen: Uint8Array;
  readonly edgeName: Int32Array;
  readonly geomOffsets: Uint32Array;
  /** Interleaved edge geometry deltas (lon, lat) as a view on graph.bin. */
  readonly geomXY: Int32Array;
  readonly nameOffsets: Uint32Array;
  readonly nameBytes: Uint8Array;
  readonly meta: GraphMeta;

  /** CSR adjacency: outgoing edge ids per node. */
  readonly outStart: Uint32Array;
  readonly outEdges: Uint32Array;
  /** Reverse CSR, used for the egress walk search from the destination. */
  readonly inStart: Uint32Array;
  readonly inEdges: Uint32Array;

  private readonly cellStart: Uint32Array;
  private readonly cellNodes: Uint32Array;
  private readonly cellCols: number;
  private readonly cellRows: number;
  private readonly cellLon0: number;
  private readonly cellLat0: number;

  constructor(sections: {
    meta: GraphMeta;
    lat: Int32Array;
    lon: Int32Array;
    edgeFrom: Uint32Array;
    edgeTo: Uint32Array;
    edgeLen: Float32Array;
    edgeClass: Uint8Array;
    edgeFlags: Uint8Array;
    edgeSpeed: Float32Array;
    edgeDmajor: Uint8Array;
    edgeGreen: Uint8Array;
    edgeName: Int32Array;
    geomOffsets: Uint32Array;
    geomXY: Int32Array;
    nameOffsets: Uint32Array;
    nameBytes: Uint8Array;
  }) {
    this.meta = sections.meta;
    this.nodeCount = sections.meta.nodeCount;
    this.edgeCount = sections.meta.edgeCount;
    this.lat = sections.lat;
    this.lon = sections.lon;
    this.edgeFrom = sections.edgeFrom;
    this.edgeTo = sections.edgeTo;
    this.edgeLen = sections.edgeLen;
    this.edgeClass = sections.edgeClass;
    this.edgeFlags = sections.edgeFlags;
    this.edgeSpeed = sections.edgeSpeed;
    this.edgeDmajor = sections.edgeDmajor;
    this.edgeGreen = sections.edgeGreen;
    this.edgeName = sections.edgeName;
    this.geomOffsets = sections.geomOffsets;
    this.geomXY = sections.geomXY;
    this.nameOffsets = sections.nameOffsets;
    this.nameBytes = sections.nameBytes;

    // CSR build (counting sort) - done once at boot.
    const outStart = new Uint32Array(this.nodeCount + 1);
    for (let e = 0; e < this.edgeCount; e += 1) outStart[this.edgeFrom[e]! + 1]! += 1;
    for (let n = 0; n < this.nodeCount; n += 1) outStart[n + 1]! += outStart[n]!;
    const cursor = outStart.slice(0, this.nodeCount);
    const outEdges = new Uint32Array(this.edgeCount);
    for (let e = 0; e < this.edgeCount; e += 1) {
      const from = this.edgeFrom[e]!;
      outEdges[cursor[from]!] = e;
      cursor[from]! += 1;
    }
    this.outStart = outStart;
    this.outEdges = outEdges;

    const inStart = new Uint32Array(this.nodeCount + 1);
    for (let e = 0; e < this.edgeCount; e += 1) inStart[this.edgeTo[e]! + 1]! += 1;
    for (let n = 0; n < this.nodeCount; n += 1) inStart[n + 1]! += inStart[n]!;
    const inCursor = inStart.slice(0, this.nodeCount);
    const inEdges = new Uint32Array(this.edgeCount);
    for (let e = 0; e < this.edgeCount; e += 1) {
      const to = this.edgeTo[e]!;
      inEdges[inCursor[to]!] = e;
      inCursor[to]! += 1;
    }
    this.inStart = inStart;
    this.inEdges = inEdges;

    // Uniform grid over nodes for snapping.
    let minLon = Infinity;
    let minLat = Infinity;
    let maxLon = -Infinity;
    let maxLat = -Infinity;
    for (let n = 0; n < this.nodeCount; n += 1) {
      const lonD = this.lon[n]! / 1e6;
      const latD = this.lat[n]! / 1e6;
      if (lonD < minLon) minLon = lonD;
      if (latD < minLat) minLat = latD;
      if (lonD > maxLon) maxLon = lonD;
      if (latD > maxLat) maxLat = latD;
    }
    this.cellLon0 = minLon;
    this.cellLat0 = minLat;
    const cols = Math.max(1, Math.ceil((maxLon - minLon) / CELL_DEG) + 1);
    const rows = Math.max(1, Math.ceil((maxLat - minLat) / CELL_DEG) + 1);
    this.cellCols = cols;
    this.cellRows = rows;

    const counts = new Uint32Array(cols * rows + 1);
    const cellOf = new Uint32Array(this.nodeCount);
    for (let n = 0; n < this.nodeCount; n += 1) {
      const cx = Math.min(cols - 1, Math.max(0, Math.floor((this.lon[n]! / 1e6 - minLon) / CELL_DEG)));
      const cy = Math.min(rows - 1, Math.max(0, Math.floor((this.lat[n]! / 1e6 - minLat) / CELL_DEG)));
      const key = cy * cols + cx;
      cellOf[n] = key;
      counts[key + 1]! += 1;
    }
    for (let i = 0; i < cols * rows; i += 1) counts[i + 1]! += counts[i]!;
    const cursorNodes = counts.slice(0, cols * rows);
    const cellNodes = new Uint32Array(this.nodeCount);
    for (let n = 0; n < this.nodeCount; n += 1) {
      const key = cellOf[n]!;
      cellNodes[cursorNodes[key]!] = n;
      cursorNodes[key]! += 1;
    }
    this.cellStart = counts;
    this.cellNodes = cellNodes;
  }

  classOf(edge: number): string {
    return CLASS_BY_INDEX[this.edgeClass[edge]!] ?? 'unclassified';
  }

  edgeNameOf(edge: number): string {
    const idx = this.edgeName[edge]!;
    if (idx < 0) return '';
    const start = this.nameOffsets[idx]!;
    const end = this.nameOffsets[idx + 1]!;
    let out = '';
    for (let i = start; i < end; i += 1) out += String.fromCharCode(this.nameBytes[i]!);
    return out;
  }

  nameAt(idx: number): string {
    if (idx < 0) return '';
    const start = this.nameOffsets[idx]!;
    const end = this.nameOffsets[idx + 1]!;
    let out = '';
    for (let i = start; i < end; i += 1) out += String.fromCharCode(this.nameBytes[i]!);
    return out;
  }

  has(edge: number, flag: number): boolean {
    return (this.edgeFlags[edge]! & flag) !== 0;
  }

  edgePolyline(edge: number): Array<[number, number]> {
    const start = this.geomOffsets[edge]!;
    const end = this.geomOffsets[edge + 1]!;
    const count = end - start;
    const coords: Array<[number, number]> = new Array(count);
    let lon = 0;
    let lat = 0;
    for (let i = 0; i < count; i += 1) {
      const p = (start + i) * 2;
      lon += this.geomXY[p]!;
      lat += this.geomXY[p + 1]!;
      coords[i] = [lon / 1e6, lat / 1e6];
    }
    return coords;
  }

  edgeAttrs(edge: number): EdgeAttrs {
    return {
      classIndex: this.edgeClass[edge]!,
      className: this.classOf(edge),
      flags: this.edgeFlags[edge]!,
      lengthM: this.edgeLen[edge]!,
      speedKmh: this.edgeSpeed[edge]!,
      dMajorM: this.edgeDmajor[edge]!,
      greenPct: this.edgeGreen[edge]!,
      name: this.edgeNameOf(edge),
    };
  }

  /** Nearest node with the requested access flag. Used for pin snapping. */
  nearestNode(
    lat: number,
    lon: number,
    radiusM: number,
    requiredFlag: number = EDGE_FLAG.WALK,
  ): { node: number; distanceM: number } | null {
    const cx = Math.floor((lon - this.cellLon0) / CELL_DEG);
    const cy = Math.floor((lat - this.cellLat0) / CELL_DEG);
    const ring = Math.max(1, Math.ceil(radiusM / (CELL_DEG * 110_000)));
    let best = -1;
    let bestDist = Infinity;
    for (let dy = -ring; dy <= ring; dy += 1) {
      const y = cy + dy;
      if (y < 0 || y >= this.cellRows) continue;
      for (let dx = -ring; dx <= ring; dx += 1) {
        const x = cx + dx;
        if (x < 0 || x >= this.cellCols) continue;
        const key = y * this.cellCols + x;
        const start = this.cellStart[key]!;
        const end = this.cellStart[key + 1]!;
        for (let i = start; i < end; i += 1) {
          const node = this.cellNodes[i]!;
          const d = planarM(lat, lon, this.lat[node]! / 1e6, this.lon[node]! / 1e6);
          if (d > radiusM) continue;
          if (d >= bestDist) continue;
          if (!this.nodeHasAccess(node, requiredFlag)) continue;
          best = node;
          bestDist = d;
        }
      }
    }
    if (best < 0) return null;
    return { node: best, distanceM: bestDist };
  }

  nodeHasAccess(node: number, flag: number): boolean {
    const start = this.outStart[node]!;
    const end = this.outStart[node + 1]!;
    for (let i = start; i < end; i += 1) {
      if (this.has(this.outEdges[i]!, flag)) return true;
    }
    return false;
  }

  nodeLatLon(node: number): [number, number] {
    return [this.lat[node]! / 1e6, this.lon[node]! / 1e6];
  }

  /** Rough memory footprint in bytes, logged at boot against the budget. */
  memoryBytes(): number {
    return (
      this.lon.byteLength +
      this.lat.byteLength +
      this.edgeFrom.byteLength +
      this.edgeTo.byteLength +
      this.edgeLen.byteLength +
      this.edgeClass.byteLength +
      this.edgeFlags.byteLength +
      this.edgeSpeed.byteLength +
      this.edgeDmajor.byteLength +
      this.edgeGreen.byteLength +
      this.edgeName.byteLength +
      this.geomOffsets.byteLength +
      this.geomXY.byteLength +
      this.nameOffsets.byteLength +
      this.nameBytes.byteLength +
      this.outStart.byteLength +
      this.outEdges.byteLength +
      this.inStart.byteLength +
      this.inEdges.byteLength +
      this.cellStart.byteLength +
      this.cellNodes.byteLength
    );
  }
}

function alignedBuffer(buffer: Buffer): ArrayBuffer {
  // One copy guarantees 4/8-byte alignment for every typed-array view we create.
  const copy = new ArrayBuffer(buffer.byteLength);
  new Uint8Array(copy).set(buffer);
  return copy;
}

const SH = {
  magic: 0,
  version: 4,
  nodeCount: 8,
  edgeCount: 12,
  geomCount: 16,
  nameBytesLen: 20,
  offNodeXY: 24,
  offEdgeFrom: 28,
  offEdgeTo: 32,
  offEdgeLen: 36,
  offEdgeClass: 40,
  offEdgeFlags: 44,
  offEdgeSpeed: 48,
  offEdgeDmajor: 52,
  offEdgeGreen: 56,
  offEdgeName: 60,
  offGeomOffsets: 64,
  offGeomXY: 68,
  offNameOffsets: 72,
  offNameBytes: 76,
  buildDate: 80,
  osmTimestamp: 84,
  sha256: 88,
};

export async function loadGraphBin(path: string): Promise<RoadGraph> {
  const file = await readFile(path);
  const buffer = alignedBuffer(file);
  const view = new DataView(buffer);
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3),
  );
  if (magic !== GRAPH_MAGIC) throw new Error(`graph.bin has bad magic (${magic})`);
  const version = view.getUint32(SH.version, true);
  if (version !== GRAPH_VERSION) {
    throw new Error(`graph.bin version ${version} is not supported (expected ${GRAPH_VERSION})`);
  }
  const nodeCount = view.getUint32(SH.nodeCount, true);
  const edgeCount = view.getUint32(SH.edgeCount, true);
  const geomCount = view.getUint32(SH.geomCount, true);
  const nameBytesLen = view.getUint32(SH.nameBytesLen, true);

  const section = <T>(
    Ctor: new (buffer: ArrayBuffer, byteOffset: number, length: number) => T,
    offsetField: number,
    length: number,
    bytesPer: number,
  ): T => {
    const offset = view.getUint32(offsetField, true);
    if (offset % bytesPer !== 0) throw new Error(`Misaligned section at ${offset}`);
    const end = offset + length * bytesPer;
    if (end > buffer.byteLength) throw new Error('graph.bin is truncated');
    return new Ctor(buffer, offset, length);
  };

  const nodeXY = section(Int32Array, SH.offNodeXY, nodeCount * 2, 4);
  const geomXY = section(Int32Array, SH.offGeomXY, geomCount * 2, 4);
  const geomOffsets = section(Uint32Array, SH.offGeomOffsets, edgeCount + 1, 4);
  // The name table length is derived from the gap between its two sections.
  const nameOffsetStart = view.getUint32(SH.offNameOffsets, true);
  const nameByteStart = view.getUint32(SH.offNameBytes, true);
  const nameCount = Math.floor((nameByteStart - nameOffsetStart) / 4) - 1;

  const meta: GraphMeta = {
    version,
    nodeCount,
    edgeCount,
    geomCount,
    buildDate: view.getUint32(SH.buildDate, true),
    osmTimestamp: view.getUint32(SH.osmTimestamp, true),
    sha256: Array.from(new Uint8Array(buffer, SH.sha256, 32))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(''),
  };

  const lon = new Int32Array(nodeCount);
  const lat = new Int32Array(nodeCount);
  for (let n = 0; n < nodeCount; n += 1) {
    lon[n] = nodeXY[n * 2]!;
    lat[n] = nodeXY[n * 2 + 1]!;
  }

  return new RoadGraph({
    meta,
    lat,
    lon,
    edgeFrom: section(Uint32Array, SH.offEdgeFrom, edgeCount, 4),
    edgeTo: section(Uint32Array, SH.offEdgeTo, edgeCount, 4),
    edgeLen: section(Float32Array, SH.offEdgeLen, edgeCount, 4),
    edgeClass: section(Uint8Array, SH.offEdgeClass, edgeCount, 1),
    edgeFlags: section(Uint8Array, SH.offEdgeFlags, edgeCount, 1),
    edgeSpeed: section(Float32Array, SH.offEdgeSpeed, edgeCount, 4),
    edgeDmajor: section(Uint8Array, SH.offEdgeDmajor, edgeCount, 1),
    edgeGreen: section(Uint8Array, SH.offEdgeGreen, edgeCount, 1),
    edgeName: section(Int32Array, SH.offEdgeName, edgeCount, 4),
    geomOffsets,
    geomXY,
    nameOffsets: section(Uint32Array, SH.offNameOffsets, nameCount + 1, 4),
    nameBytes: section(Uint8Array, SH.offNameBytes, nameBytesLen, 1),
  });
}
