import * as THREE from "three";

import { createDart, FLAT, sheetUvs, writePose, type DartPose, type FoldedSheet } from "./fold.ts";

export interface Stock {
  base: string;
  /** dashed fold lines and light prints */
  line: string;
  ink: string;
}

export const STOCK = {
  white: { base: "#fdfcf8", line: "rgba(27,102,219,.42)", ink: "#222222" },
  blue: { base: "#4c8df6", line: "rgba(255,255,255,.62)", ink: "#0d2a5e" },
  yellow: { base: "#f6bf45", line: "rgba(255,255,255,.72)", ink: "#4d3200" },
  green: { base: "#6cc095", line: "rgba(255,255,255,.7)", ink: "#0e3d27" },
  coral: { base: "#f0684a", line: "rgba(255,255,255,.7)", ink: "#ffffff" },
  kraft: { base: "#d8b98d", line: "rgba(255,255,255,.55)", ink: "#4a3418" },
} satisfies Record<string, Stock>;

/** Shared by every sheet: how much light comes through the paper. */
export const PAPER_GLOW = { value: 0.09 };

const PX = 230;
let fibres: HTMLCanvasElement | null = null;

function fibreTile(): HTMLCanvasElement {
  if (fibres) return fibres;
  fibres = document.createElement("canvas");
  fibres.width = fibres.height = 320;
  const ctx = fibres.getContext("2d")!;
  for (let i = 0; i < 900; i++) {
    const x = Math.random() * 320;
    const y = Math.random() * 320;
    const turn = Math.random() * Math.PI * 2;
    const length = 3 + Math.random() * 12;
    ctx.strokeStyle = Math.random() > 0.5 ? "rgba(70,50,20,.045)" : "rgba(255,255,255,.12)";
    ctx.lineWidth = 0.5 + Math.random();
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + Math.cos(turn) * length, y + Math.sin(turn) * length, x + Math.cos(turn + 0.7) * length, y + Math.sin(turn + 0.7) * length);
    ctx.stroke();
  }
  return fibres;
}

export type Draw = (ctx: CanvasRenderingContext2D, width: number, height: number, unit: number) => void;

function finish(canvas: HTMLCanvasElement): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

/** A printed piece of paper, `width` by `height` world units. */
export function printed(width: number, height: number, stock: Stock, draw?: Draw, creases = true): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(8, Math.round(width * PX));
  canvas.height = Math.max(8, Math.round(height * PX));
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = stock.base;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = ctx.createPattern(fibreTile(), "repeat")!;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (creases) {
    // The dashed line of a cut-out sheet, just inside every edge.
    ctx.strokeStyle = stock.line;
    ctx.lineWidth = 2.4;
    ctx.setLineDash([11, 8]);
    ctx.strokeRect(8, 8, canvas.width - 16, canvas.height - 16);
    ctx.setLineDash([]);
  }
  draw?.(ctx, canvas.width, canvas.height, PX);
  return finish(canvas);
}

export function paperMaterial(map: THREE.Texture | null, side: THREE.Side = THREE.DoubleSide, glow = PAPER_GLOW): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({ map, side, roughness: 0.96, metalness: 0 });
  // Thin paper glows a little from the light behind it, which keeps white sheets white.
  material.onBeforeCompile = (shader) => {
    shader.uniforms.paperGlow = glow;
    shader.fragmentShader = shader.fragmentShader
      .replace("void main() {", "uniform float paperGlow;\nvoid main() {")
      .replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\ntotalEmissiveRadiance += diffuseColor.rgb * paperGlow;");
  };
  return material;
}

export const SHEET = { width: 1.75, height: 2.3 };

/** A sheet of paper that can be written on and folds into a dart. */
export class Letter {
  readonly group = new THREE.Group();
  private readonly sheet: FoldedSheet = createDart(SHEET.width, SHEET.height);
  private readonly geometry = new THREE.BufferGeometry();
  private readonly canvas = document.createElement("canvas");
  private readonly texture: THREE.CanvasTexture;

  constructor(stock: Stock = STOCK.white) {
    const size = this.sheet.triangles * 9;
    this.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(size), 3).setUsage(THREE.DynamicDrawUsage));
    this.geometry.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(size), 3).setUsage(THREE.DynamicDrawUsage));
    this.geometry.setAttribute("uv", new THREE.BufferAttribute(sheetUvs(this.sheet), 2));
    this.canvas.width = 980;
    this.canvas.height = Math.round((980 * SHEET.height) / SHEET.width);
    this.texture = finish(this.canvas);
    // Two draw groups per facet: the left half of the net winds the other way round.
    let vertex = 0;
    for (const { flat } of this.sheet.facets) {
      const [a, b, c] = flat;
      const forward = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]) > 0;
      const count = (flat.length - 2) * 3;
      this.geometry.addGroup(vertex, count, forward ? 0 : 1);
      this.geometry.addGroup(vertex, count, forward ? 2 : 3);
      vertex += count;
    }
    const back = printed(SHEET.width, SHEET.height, stock, undefined, false);
    const mesh = new THREE.Mesh(this.geometry, [
      paperMaterial(this.texture, THREE.FrontSide),
      paperMaterial(this.texture, THREE.BackSide),
      paperMaterial(back, THREE.BackSide),
      paperMaterial(back, THREE.FrontSide),
    ]);
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    this.group.add(mesh);
    this.pose(FLAT);
  }

  pose(pose: DartPose): void {
    const position = this.geometry.getAttribute("position") as THREE.BufferAttribute;
    const normal = this.geometry.getAttribute("normal") as THREE.BufferAttribute;
    writePose(this.sheet, pose, position.array as Float32Array, normal.array as Float32Array);
    position.needsUpdate = true;
    normal.needsUpdate = true;
  }

  write(draw: (ctx: CanvasRenderingContext2D, width: number, height: number) => void): void {
    const ctx = this.canvas.getContext("2d")!;
    const { width, height } = this.canvas;
    ctx.fillStyle = STOCK.white.base;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = ctx.createPattern(fibreTile(), "repeat")!;
    ctx.fillRect(0, 0, width, height);
    draw(ctx, width, height);
    this.texture.needsUpdate = true;
  }
}
