import * as THREE from "three";

import { paperMaterial, printed, STOCK, type Stock } from "./paper.ts";

const { damp, lerp } = THREE.MathUtils;

export type Pose = "point" | "press" | "pinch" | "rest" | "fist" | "thumb" | "peace" | "ok" | "call";

/** Joint angles: knuckle, middle and tip of the index finger, then thumb root and thumb tip. */
const POSES: Record<Pose, [number, number, number, number, number]> = {
  point: [0.2, -0.12, -0.1, 0.62, -0.4],
  press: [-0.06, -0.1, -0.06, 0.66, -0.4],
  pinch: [-0.12, -0.5, -0.45, 0.02, -0.12],
  rest: [-0.1, -0.5, -0.4, 0.5, -0.5],
  fist: [-0.5, -1.95, -1.05, 0.12, -0.75],
  thumb: [-0.5, -1.95, -1.05, 1.3, 0.12],
  peace: [0.14, -0.06, -0.05, 0.02, -0.85],
  ok: [-0.04, -0.04, -0.04, 0.94, 0.06],
  call: [-0.5, -1.95, -1.05, 1.25, 0.1],
};

/** Wrist, seen from the fingertip, before scaling. */
const WRIST = new THREE.Vector2(1.95, 0.27);
const SCALE = 0.86;
const SLEEVE_WIDTH = 0.62;

/** One paper bone along -x from its joint, `from` wide at the joint and `to` wide at the end. */
function bone(length: number, from: number, to: number, thick: number, map: THREE.Texture): THREE.Mesh {
  const geometry = new THREE.BoxGeometry(length, 1, thick);
  const position = geometry.getAttribute("position");
  for (let i = 0; i < position.count; i++) {
    const end = position.getX(i) < 0;
    position.setX(i, position.getX(i) - length / 2);
    position.setY(i, position.getY(i) * (end ? to : from));
    if (end) position.setZ(i, position.getZ(i) * 0.86);
  }
  geometry.computeVertexNormals();
  const mesh = new THREE.Mesh(geometry, paperMaterial(map));
  mesh.castShadow = mesh.receiveShadow = true;
  return mesh;
}

function joint(parent: THREE.Object3D, x: number, y: number, z = 0): THREE.Group {
  const group = new THREE.Group();
  group.position.set(x, y, z);
  parent.add(group);
  return group;
}

/** A hand folded from boxes on a concertina sleeve. Its origin is the tip of the index finger. */
export class Hand {
  readonly group = new THREE.Group();
  readonly tip = new THREE.Vector3();
  /** where the sleeve comes from, in the same space as `tip` */
  readonly anchor = new THREE.Vector3();
  pose: Pose = "rest";
  /** 0 keeps the hand level, 1 turns it along the arm */
  follow = 0.55;
  /** how far the wrist stands off the glass, in radians */
  tilt = 0;
  /** turns the hand on the glass, on top of where the arm points */
  roll = 0;
  /** rolls the hand about the pointing finger */
  twist = 0;
  /** the other three fingers: 1 in the fist, 0 stretched out */
  curl = 1;
  /** taps of single fingers, from the one next to the index */
  readonly taps = [0, 0, 0];
  /** each of the three on its own, instead of `curl` */
  curls: readonly [number, number, number] | null = null;
  /** spreads the fingers sideways, in radians */
  fan = 0;
  private readonly spread = [1, 1, 1];
  private fanned = 0;
  /** bends the index towards the thumb, 1 closes the ring */
  ring = 0;
  private ringed = 0;
  /** the way the arm leaves its edge of the screen, a unit vector into it */
  readonly inward = new THREE.Vector2(0, 1);
  /** pushes the middle of the arm aside; it is floppy paper */
  readonly flop = new THREE.Vector2();
  private readonly bent: THREE.Group[] = [];
  private readonly body = new THREE.Group();
  private readonly joints: THREE.Group[];
  private readonly angles: number[];
  private readonly curled: THREE.Group[] = [];
  private readonly sleeve: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;

  constructor(stock: Stock) {
    const skin = printed(0.5, 0.34, stock);
    const { body } = this;
    body.scale.setScalar(SCALE);
    this.group.rotation.order = "ZYX";
    this.group.add(body);

    const knuckle = joint(body, 0.92, 0);
    knuckle.add(bone(0.36, 0.22, 0.2, 0.2, skin));
    const middle = joint(knuckle, -0.35, 0);
    middle.add(bone(0.31, 0.2, 0.18, 0.18, skin));
    const end = joint(middle, -0.3, 0);
    end.add(bone(0.27, 0.18, 0.13, 0.15, skin));

    const palm = bone(0.8, 0.72, 0.84, 0.24, printed(0.8, 0.8, stock));
    palm.position.set(1.68, 0.29, 0);
    body.add(palm);
    [0.21, 0.42, 0.61].forEach((y, i) => {
      const root = joint(body, [0.93, 0.95, 1.0][i], y);
      root.rotation.y = -0.35 - i * 0.05;
      root.add(bone([0.34, 0.33, 0.27][i], 0.2, 0.19, 0.2, skin));
      const bent = joint(root, [-0.32, -0.31, -0.25][i], 0);
      bent.rotation.y = -2.1;
      bent.add(bone(0.28, 0.19, 0.16, 0.17, skin));
      this.curled.push(root);
      this.bent.push(bent);
    });

    const thumb = joint(body, 1.52, 0.02, -0.02);
    thumb.add(bone(0.42, 0.24, 0.21, 0.2, skin));
    const thumbEnd = joint(thumb, -0.4, 0);
    thumbEnd.add(bone(0.34, 0.21, 0.15, 0.17, skin));
    this.joints = [knuckle, middle, end, thumb, thumbEnd];
    this.angles = [...POSES.rest];

    const cuff = bone(0.36, 0.96, 0.9, 0.4, printed(0.36, 0.9, STOCK.white));
    cuff.position.set(1.99, 0.27, 0);
    body.add(cuff);

    const material = paperMaterial(null);
    material.color.set(stock.base);
    material.flatShading = true;
    this.sleeve = new THREE.Mesh(new THREE.BufferGeometry(), material);
    this.sleeve.castShadow = this.sleeve.receiveShadow = true;
    this.sleeve.frustumCulled = false;
  }

  addTo(parent: THREE.Object3D): void {
    parent.add(this.group, this.sleeve);
  }

  setVisible(visible: boolean): void {
    this.group.visible = this.sleeve.visible = visible;
  }

  get shown(): boolean {
    return this.group.visible;
  }

  /** The wrist in the hand's parent space. */
  wrist(): THREE.Vector3 {
    const turn = this.group.rotation.z;
    const x = WRIST.x * SCALE;
    const y = WRIST.y * SCALE;
    return new THREE.Vector3(this.tip.x + x * Math.cos(turn) - y * Math.sin(turn), this.tip.y + x * Math.sin(turn) + y * Math.cos(turn), this.tip.z + x * Math.sin(this.tilt));
  }

  update(dt: number, time: number): void {
    const { group, tip, anchor } = this;
    group.position.copy(tip);
    const along = Math.atan2(anchor.y - tip.y, anchor.x - tip.x);
    const level = Math.abs(along) > Math.PI / 4 ? Math.PI / 2 : 0;
    group.rotation.z = lerp(level, along, this.follow) + this.roll;
    group.rotation.y = -this.tilt;
    group.rotation.x = this.twist;
    const want = POSES[this.pose];
    this.joints.forEach((part, i) => {
      this.angles[i] = damp(this.angles[i], want[i], 16, dt);
      if (i < 3) part.rotation.y = this.angles[i];
      else part.rotation.z = this.angles[i];
    });
    this.fanned = damp(this.fanned, this.fan, 14, dt);
    this.ringed = damp(this.ringed, this.ring, 14, dt);
    this.joints[0].rotation.z = this.fanned * 0.55 * (1 - this.ringed) + this.ringed * 0.8;
    this.joints[1].rotation.z = this.ringed * 1.1;
    this.joints[2].rotation.z = this.ringed * 0.98;
    // For the ring the thumb grows a little, or it would not reach.
    this.joints[3].scale.x = 1 + this.ringed * 0.2;
    // Waiting fingers drum on the table, one after the other.
    this.curled.forEach((finger, i) => {
      const drum = this.pose === "rest" ? Math.max(0, Math.sin(time * 5 - i * 0.9)) ** 6 * 0.3 : 0;
      const curl = (this.spread[i] = this.curls ? damp(this.spread[i], this.curls[i], 14, dt) : this.curl);
      finger.rotation.y = lerp(0.1 - i * 0.03, -0.35 - i * 0.05, curl) + drum - this.taps[i] * 0.45;
      this.bent[i].rotation.y = lerp(-0.35 - i * 0.08, -2.1, curl);
      // Stretched out, these three are as long as the index, the middle one a little longer.
      finger.scale.x = lerp([1.5, 1.38, 1.24][i], 1, curl);
      finger.rotation.z = -this.fanned * (i + 0.5) * (1 - curl * 0.8);
    });
    this.drawSleeve();
  }

  /** The arm is one long concertina along a bow: out of the wrist the way the hand points, into the edge straight. */
  private drawSleeve(): void {
    const from = this.wrist();
    const to = this.anchor;
    const span = Math.hypot(to.x - from.x, to.y - from.y);
    const turn = this.group.rotation.z;
    const ax = from.x + Math.cos(turn) * span * 0.36;
    const ay = from.y + Math.sin(turn) * span * 0.36;
    const bx = to.x + this.inward.x * span * 0.4 + this.flop.x;
    const by = to.y + this.inward.y * span * 0.4 + this.flop.y;
    const folds = 52;
    const deep = Math.max(0.03, Math.sqrt(Math.max(0, 0.15 ** 2 - (span / folds / 2) ** 2)));
    const rail: number[] = [];
    for (let i = 0; i <= folds; i++) {
      const t = i / folds;
      const u = 1 - t;
      const x = u ** 3 * from.x + 3 * u * u * t * ax + 3 * u * t * t * bx + t ** 3 * to.x;
      const y = u ** 3 * from.y + 3 * u * u * t * ay + 3 * u * t * t * by + t ** 3 * to.y;
      const dx = 3 * u * u * (ax - from.x) + 6 * u * t * (bx - ax) + 3 * t * t * (to.x - bx);
      const dy = 3 * u * u * (ay - from.y) + 6 * u * t * (by - ay) + 3 * t * t * (to.y - by);
      const long = Math.hypot(dx, dy) || 1;
      const wide = (SLEEVE_WIDTH + (i % 2) * 0.05) / 2;
      rail.push(x, y, (-dy / long) * wide, (dx / long) * wide, lerp(from.z, to.z, t) + (i % 2 ? deep : -deep) * 0.7);
    }
    const positions = new Float32Array(folds * 18);
    let v = 0;
    const corner = (i: number, side: number) => {
      const [x, y, wx, wy, z] = rail.slice(i * 5, i * 5 + 5);
      positions[v++] = x + wx * side;
      positions[v++] = y + wy * side;
      positions[v++] = z;
    };
    for (let i = 0; i < folds; i++) {
      for (const [step, side] of [[0, -1], [1, -1], [1, 1], [0, -1], [1, 1], [0, 1]]) corner(i + step, side);
    }
    const { geometry } = this.sleeve;
    const attribute = geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (attribute) {
      (attribute.array as Float32Array).set(positions);
      attribute.needsUpdate = true;
    } else geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.computeVertexNormals();
  }
}

/** The visitor's pointer, cut from card. Its origin is the tip. */
export function paperArrow(): THREE.Group {
  const outline: [number, number][] = [[0, 0], [0, -0.52], [0.125, -0.41], [0.205, -0.6], [0.295, -0.56], [0.215, -0.375], [0.375, -0.365]];
  const cut = (grow: number, depth: number, colour: string, z: number) => {
    const middle: [number, number] = [0.13, -0.32];
    const shape = new THREE.Shape(outline.map(([x, y]) => new THREE.Vector2(x + (x - middle[0]) * grow, y + (y - middle[1]) * grow)));
    const material = paperMaterial(null);
    material.color.set(colour);
    const mesh = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false }), material);
    mesh.position.z = z;
    mesh.castShadow = true;
    return mesh;
  };
  const group = new THREE.Group();
  group.add(cut(0.2, 0.03, STOCK.white.ink, 0), cut(0, 0.03, STOCK.white.base, 0.02));
  group.rotation.z = 0.08;
  group.scale.setScalar(0.82);
  return group;
}
