// Folds a flat sheet into a paper dart and back. The sheet is cut along every crease up front, so
// each facet stays rigid and a pose is only a product of hinge rotations.

export type Point = readonly [number, number];
type Vec3 = [number, number, number];

interface Crease {
  /** a point on the crease and the unit normal towards the side that moves */
  at: Point;
  normal: Point;
}

export interface Facet {
  /** corners on the flat sheet: x across, y towards the nose */
  flat: Point[];
  /** indexes into DartPose, in the order the creases apply */
  creases: number[];
}

export interface FoldedSheet {
  width: number;
  height: number;
  facets: Facet[];
  creases: Crease[];
  triangles: number;
}

/** Hinge angles in radians: corners in, edges in, wings down, halves together. */
export interface DartPose {
  corners: number;
  edges: number;
  wings: number;
  halves: number;
}

export const FLAT: DartPose = { corners: 0, edges: 0, wings: 0, halves: 0 };
/** Just short of flat, so stacked layers never share a plane. */
const SHUT = Math.PI - 0.022;
export const DART: DartPose = { corners: SHUT, edges: SHUT, wings: 1.36, halves: 1.4 };

const EPS = 1e-6;

const side = (p: Point, crease: Crease) =>
  (p[0] - crease.at[0]) * crease.normal[0] + (p[1] - crease.at[1]) * crease.normal[1];

const mix = (a: Point, b: Point, t: number): Point => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

function creaseThrough(a: Point, b: Point, towards: Point): Crease {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const length = Math.hypot(dx, dy);
  let normal: Point = [-dy / length, dx / length];
  if ((towards[0] - a[0]) * normal[0] + (towards[1] - a[1]) * normal[1] < 0) normal = [-normal[0], -normal[1]];
  return { at: a, normal };
}

interface Working extends Facet {
  /** where the facet lies once the earlier full folds are shut */
  now: Point[];
}

function applyCrease(facets: Working[], crease: Crease, index: number, half: 1 | -1, reflects: boolean): Working[] {
  const out: Working[] = [];
  for (const facet of facets) {
    const middle = facet.flat.reduce((sum, p) => sum + p[0], 0);
    if (Math.sign(middle) !== half) {
      out.push(facet);
      continue;
    }
    const near: { flat: Point[]; now: Point[] } = { flat: [], now: [] };
    const far: { flat: Point[]; now: Point[] } = { flat: [], now: [] };
    const count = facet.now.length;
    for (let i = 0; i < count; i++) {
      const j = (i + 1) % count;
      const a = side(facet.now[i], crease);
      const b = side(facet.now[j], crease);
      if (a <= EPS) {
        near.flat.push(facet.flat[i]);
        near.now.push(facet.now[i]);
      }
      if (a >= -EPS) {
        far.flat.push(facet.flat[i]);
        far.now.push(facet.now[i]);
      }
      if ((a > EPS && b < -EPS) || (a < -EPS && b > EPS)) {
        const t = a / (a - b);
        const flat = mix(facet.flat[i], facet.flat[j], t);
        const now = mix(facet.now[i], facet.now[j], t);
        near.flat.push(flat);
        near.now.push(now);
        far.flat.push(flat);
        far.now.push(now);
      }
    }
    if (area(near.now) > EPS) out.push({ ...near, creases: facet.creases });
    if (area(far.now) > EPS) {
      const now = reflects
        ? far.now.map((p): Point => {
            const d = 2 * side(p, crease);
            return [p[0] - d * crease.normal[0], p[1] - d * crease.normal[1]];
          })
        : far.now;
      out.push({ flat: far.flat, now, creases: [...facet.creases, index] });
    }
  }
  return out;
}

function area(points: Point[]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const [ax, ay] = points[i];
    const [bx, by] = points[(i + 1) % points.length];
    sum += ax * by - bx * ay;
  }
  return Math.abs(sum) / 2;
}

/** Crease order: corners, edges, wings, halves; the right half first in each pair. */
export function createDart(width: number, height: number): FoldedSheet {
  const w = width / 2;
  const top = height / 2;
  const nose: Point = [0, top];
  const slope = Math.tan(Math.PI / 8);
  const creases: Crease[] = [];
  let facets: Working[] = ([1, -1] as const).map((half) => {
    const flat: Point[] = [[0, -top], [half * w, -top], [half * w, top], [0, top]];
    return { flat, now: flat, creases: [] };
  });

  const steps: { reflects: boolean; crease: (half: 1 | -1) => Crease }[] = [
    { reflects: true, crease: (half) => creaseThrough(nose, [half * w, top - w], [half * w, top]) },
    { reflects: true, crease: (half) => creaseThrough(nose, [half * slope, top - 1], [half * w, top - w]) },
    { reflects: false, crease: (half) => creaseThrough([half * width * 0.035, top], [half * width * 0.15, -top], [half * w, -top]) },
    { reflects: false, crease: (half) => ({ at: [0, 0], normal: [half, 0] }) },
  ];
  for (const step of steps) {
    for (const half of [1, -1] as const) {
      creases.push(step.crease(half));
      facets = applyCrease(facets, creases[creases.length - 1], creases.length - 1, half, step.reflects);
    }
  }
  return {
    width,
    height,
    creases,
    facets: facets.map(({ flat, creases: used }) => ({ flat, creases: used })),
    triangles: facets.reduce((sum, facet) => sum + facet.flat.length - 2, 0),
  };
}

/** The signed hinge angle of each crease; wings turn away from the reader, the rest towards. */
function angles(pose: DartPose): number[] {
  return [pose.corners, pose.corners, pose.edges, pose.edges, -pose.wings, -pose.wings, pose.halves, pose.halves];
}

function hinge(p: Vec3, crease: Crease, angle: number): Vec3 {
  const [nx, ny] = crease.normal;
  const dx = p[0] - crease.at[0];
  const dy = p[1] - crease.at[1];
  const out = dx * nx + dy * ny;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const turned = out * cos - p[2] * sin;
  return [p[0] + (turned - out) * nx, p[1] + (turned - out) * ny, out * sin + p[2] * cos];
}

/** Writes three corners per triangle, unindexed, so every facet shades flat. */
export function writePose(sheet: FoldedSheet, pose: DartPose, positions: Float32Array, normals: Float32Array): void {
  const turn = angles(pose);
  let v = 0;
  for (const facet of sheet.facets) {
    const corners = facet.flat.map((p) => {
      let q: Vec3 = [p[0], p[1], 0];
      for (const index of facet.creases) q = hinge(q, sheet.creases[index], turn[index]);
      return q;
    });
    const [a, b, c] = corners;
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz) || 1;
    nx /= length;
    ny /= length;
    nz /= length;
    for (let i = 1; i < corners.length - 1; i++) {
      for (const q of [corners[0], corners[i], corners[i + 1]]) {
        positions[v] = q[0];
        positions[v + 1] = q[1];
        positions[v + 2] = q[2];
        normals[v] = nx;
        normals[v + 1] = ny;
        normals[v + 2] = nz;
        v += 3;
      }
    }
  }
}

export function sheetUvs(sheet: FoldedSheet): Float32Array {
  const uvs = new Float32Array(sheet.triangles * 6);
  let i = 0;
  for (const { flat } of sheet.facets) {
    for (let t = 1; t < flat.length - 1; t++) {
      for (const p of [flat[0], flat[t], flat[t + 1]]) {
        uvs[i++] = p[0] / sheet.width + 0.5;
        uvs[i++] = p[1] / sheet.height + 0.5;
      }
    }
  }
  return uvs;
}

const clamp01 = (t: number) => Math.min(1, Math.max(0, t));
const ease = (t: number) => {
  const x = clamp01(t);
  return x * x * (3 - 2 * x);
};

/** The pose at `t` in 0..1 of the folding: corners, edges, halves shut, then the wings open. */
export function foldingPose(t: number): DartPose {
  const shut = ease((t - 0.56) / 0.2);
  const open = ease((t - 0.76) / 0.24);
  return {
    corners: SHUT * ease(t / 0.28),
    edges: SHUT * ease((t - 0.27) / 0.3),
    halves: 1.55 * shut + (DART.halves - 1.55) * open,
    wings: DART.wings * open,
  };
}
