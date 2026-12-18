/**
 * Test fixture: a four-node street network with a residential shortcut for cars
 * and a longer footway that avoids the polluted arterial.
 *
 * Test fixtures live ONLY under /tests and are never imported by app code.
 */
import { CLASS_INDEX, EDGE_FLAG } from '@zephyr/shared';
import { RoadGraph } from '../../apps/api/dist/engine/graph.js';
import type { StationReading } from '../../apps/api/dist/engine/grid.js';

const NODES: Array<[number, number]> = [
  [12.97, 77.59],
  [12.9709, 77.59],
  [12.9718, 77.59],
  [12.9709, 77.592],
];

interface EdgeSpec {
  from: number;
  to: number;
  cls: string;
  flags: number;
  lengthM: number;
  speedKmh?: number;
  name?: string;
  dMajor?: number;
  green?: number;
}

const EDGES: EdgeSpec[] = [
  { from: 0, to: 1, cls: 'residential', flags: EDGE_FLAG.WALK | EDGE_FLAG.CAR, lengthM: 100, speedKmh: 20, name: 'Residential Lane', dMajor: 120, green: 40 },
  { from: 1, to: 0, cls: 'residential', flags: EDGE_FLAG.WALK | EDGE_FLAG.CAR, lengthM: 100, speedKmh: 20, name: 'Residential Lane', dMajor: 120, green: 40 },
  { from: 1, to: 2, cls: 'primary', flags: EDGE_FLAG.WALK | EDGE_FLAG.CAR, lengthM: 100, speedKmh: 40, name: 'Busy Arterial Road', dMajor: 2, green: 0 },
  { from: 2, to: 1, cls: 'primary', flags: EDGE_FLAG.WALK | EDGE_FLAG.CAR, lengthM: 100, speedKmh: 40, name: 'Busy Arterial Road', dMajor: 2, green: 0 },
  { from: 0, to: 3, cls: 'footway', flags: EDGE_FLAG.WALK, lengthM: 180, name: 'Park Path', dMajor: 220, green: 90 },
  { from: 3, to: 0, cls: 'footway', flags: EDGE_FLAG.WALK, lengthM: 180, name: 'Park Path', dMajor: 220, green: 90 },
  { from: 3, to: 2, cls: 'footway', flags: EDGE_FLAG.WALK, lengthM: 120, name: 'Park Path', dMajor: 220, green: 90 },
  { from: 2, to: 3, cls: 'footway', flags: EDGE_FLAG.WALK, lengthM: 120, name: 'Park Path', dMajor: 220, green: 90 },
];

export function makeTinyGraph(): RoadGraph {
  const names = ['Residential Lane', 'Busy Arterial Road', 'Park Path'];
  const nameBytes = Buffer.concat(names.map((name) => Buffer.from(name, 'utf8')));
  const nameOffsets = new Uint32Array(names.length + 1);
  let cursor = 0;
  names.forEach((name, index) => {
    nameOffsets[index] = cursor;
    cursor += Buffer.byteLength(name, 'utf8');
  });
  nameOffsets[names.length] = cursor;

  const geomLon: number[] = [];
  const geomLat: number[] = [];
  const geomOffsets = new Uint32Array(EDGES.length + 1);
  EDGES.forEach((edge, index) => {
    geomOffsets[index] = geomLon.length;
    const [aLat, aLon] = NODES[edge.from]!;
    const [bLat, bLon] = NODES[edge.to]!;
    const points: Array<[number, number]> = [
      [aLon, aLat],
      [bLon, bLat],
    ];
    let prevLon = 0;
    let prevLat = 0;
    for (const [lon, lat] of points) {
      const lonE6 = Math.round(lon * 1e6);
      const latE6 = Math.round(lat * 1e6);
      geomLon.push(lonE6 - prevLon);
      geomLat.push(latE6 - prevLat);
      prevLon = lonE6;
      prevLat = latE6;
    }
  });
  geomOffsets[EDGES.length] = geomLon.length;

  const edgeName = new Int32Array(EDGES.length);
  const edgeFrom = new Uint32Array(EDGES.length);
  const edgeTo = new Uint32Array(EDGES.length);
  const edgeLen = new Float32Array(EDGES.length);
  const edgeClass = new Uint8Array(EDGES.length);
  const edgeFlags = new Uint8Array(EDGES.length);
  const edgeSpeed = new Float32Array(EDGES.length);
  const edgeDmajor = new Uint8Array(EDGES.length);
  const edgeGreen = new Uint8Array(EDGES.length);

  EDGES.forEach((edge, index) => {
    edgeFrom[index] = edge.from;
    edgeTo[index] = edge.to;
    edgeLen[index] = edge.lengthM;
    edgeClass[index] = CLASS_INDEX[edge.cls]!;
    edgeFlags[index] = edge.flags;
    edgeSpeed[index] = edge.speedKmh ?? 0;
    edgeDmajor[index] = edge.dMajor ?? 200;
    edgeGreen[index] = edge.green ?? 0;
    edgeName[index] = names.indexOf(edge.name ?? '');
  });

  return new RoadGraph({
    meta: {
      version: 1,
      nodeCount: NODES.length,
      edgeCount: EDGES.length,
      geomCount: geomLon.length,
      buildDate: Math.floor(Date.now() / 1000),
      osmTimestamp: Math.floor(Date.now() / 1000),
      sha256: 'fixture',
    },
    lat: Int32Array.from(NODES.map(([lat]) => Math.round(lat * 1e6))),
    lon: Int32Array.from(NODES.map(([, lon]) => Math.round(lon * 1e6))),
    edgeFrom,
    edgeTo,
    edgeLen,
    edgeClass,
    edgeFlags,
    edgeSpeed,
    edgeDmajor,
    edgeGreen,
    edgeName,
    geomOffsets,
    geomXY: Int32Array.from(
      geomLon.flatMap((lon, index) => [lon, geomLat[index]!]),
    ),
    nameOffsets,
    nameBytes: Uint8Array.from(nameBytes),
  });
}

export function makeStations(): StationReading[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'fixture:west',
      name: 'West station',
      source: 'openaq',
      lat: NODES[0]![0],
      lon: NODES[0]![1],
      pm25: 35,
      observedAt: now,
      fetchedAt: Date.now(),
    },
    {
      id: 'fixture:east',
      name: 'East station',
      source: 'cpcb',
      lat: NODES[2]![0],
      lon: NODES[2]![1],
      pm25: 120,
      observedAt: now,
      fetchedAt: Date.now(),
    },
  ];
}

export const NODE_INDEX = { start: 0, middle: 1, end: 2, park: 3 };
