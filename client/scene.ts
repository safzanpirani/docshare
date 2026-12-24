// The desk of the upload page: a paper hand holds out a sheet. A file folds it into a dart as far as it has been sent,
// then the hand throws it and takes the next sheet.
import * as THREE from "three";
import { FLAT, foldingPose } from "./paper/fold.ts";
import { Hand } from "./paper/hand.ts";
import { Letter, PAPER_GLOW, STOCK } from "./paper/paper.ts";

const FONT = "Bricolage, system-ui, sans-serif";
const ASK = "hand me\na file";
const { clamp, damp, lerp, smoothstep } = THREE.MathUtils;
/** Where the hand creases the sheet, one after the other. */
const CREASES = [[-0.42, 0.62], [0.42, 0.62], [-0.3, 0.05], [0.3, 0.05], [0, -0.4]] as const;

/** `sky` is the layer the scene is drawn on, as large as the window; `place` is where the sheet belongs. */
export function desk(sky: HTMLElement, place: HTMLElement) {
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setClearAlpha(0);
  renderer.setPixelRatio(Math.min(2, devicePixelRatio));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.VSMShadowMap;
  sky.append(renderer.domElement);
  PAPER_GLOW.value = 0.12;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(22, 1, 0.1, 60);
  const key = new THREE.DirectionalLight("#fff4e4", 2.1);
  key.position.set(-3, 5.2, 6);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.radius = 4;
  key.shadow.blurSamples = 10;
  key.shadow.bias = -0.0006;
  key.shadow.normalBias = 0.02;
  Object.assign(key.shadow.camera, { left: -4, right: 4, top: 4, bottom: -4, near: 1, far: 16 });
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(30, 30), new THREE.ShadowMaterial({ color: "#0b1a38", opacity: 0.26 }));
  wall.receiveShadow = true;
  wall.position.z = -0.42;
  scene.add(key, new THREE.HemisphereLight("#ffffff", "#dfe8f8", 1.8), wall);

  const letter = new Letter();
  const hand = new Hand(STOCK.coral);
  hand.follow = 1;
  hand.inward.set(0, 1);
  const root = new THREE.Group();
  scene.add(root);
  root.add(letter.group);
  hand.addTo(root);
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const clouds = [cloud(1.5, 7), cloud(1.05, 3), cloud(0.8, 12)];
  const tint = () => { for (const [i, c] of clouds.entries()) (c.material as THREE.MeshStandardMaterial).color.set(dark.matches ? ["#2b4371", "#243a63", "#2b4371"][i]! : ["#ffffff", "#e9f3fd", "#ffffff"][i]!); wake(); };
  scene.add(...clouds);

  let [w, h, unit] = [1, 1, 100];
  /** the middle of the sky in its own units, from the middle of the sheet */
  const half = new THREE.Vector2();
  const fit = () => {
    [w, h] = [sky.clientWidth || 1, sky.clientHeight || 1];
    const box = place.getBoundingClientRect();
    const top = box.top + scrollY;
    unit = Math.min(box.height / 2.75, box.width / (w < 560 ? 2.2 : 2.55));
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.position.z = h / unit / 2 / Math.tan((camera.fov * Math.PI) / 360);
    camera.updateProjectionMatrix();
    half.set(w / unit / 2, h / unit / 2);
    root.position.set((box.left + box.width / 2 - w / 2) / unit, (h / 2 - top - box.height / 2) / unit, 0);
    Object.assign(key.shadow.camera, { left: -half.x - 1, right: half.x + 1, top: half.y + 1.5, bottom: -half.y - 1.5 });
    key.shadow.camera.updateProjectionMatrix();
    wake();
  };

  let text = ASK;
  const paint = () => letter.write((ctx, width, height) => {
    ctx.fillStyle = "#1b2233";
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    const lines = text.split("\n");
    let size = 250;
    ctx.font = `800 ${size}px ${FONT}`;
    const wide = Math.max(...lines.map((l) => ctx.measureText(l).width));
    size *= Math.min(1, (width - 150) / wide);
    ctx.font = `800 ${size}px ${FONT}`;
    ctx.letterSpacing = `${-size * 0.035}px`;
    lines.forEach((l, i) => ctx.fillText(l, 72, 92 + size * (0.74 + i * 0.94)));
    ctx.letterSpacing = "0px";
    if (text === ASK) flight(ctx, width, height);
  });
  paint();
  void document.fonts.load("800 100px Bricolage", "hand me").then(() => { paint(); wake(); });

  let phase: "hold" | "fold" | "fly" | "back" = "hold";
  let since = 0;
  let share = 0;
  let fold = 0;
  let near = 0;
  let nearer = 0;
  let spin = 0;
  let landed: (() => void) | undefined;
  let throwing = false;
  const at = new THREE.Vector2();
  const corner = new THREE.Vector3();
  const g = letter.group;
  const go = (next: typeof phase) => { phase = next; since = clockNow; wake(); };

  let clockNow = 0;
  let raf = 0;
  let last = 0;
  let seen = true;
  function wake() { if (!raf && seen && !document.hidden) { last = performance.now(); raf = requestAnimationFrame(frame); } }

  function frame(now: number) {
    raf = 0;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    clockNow += dt;
    const t = clockNow;
    const age = t - since;
    const still = calm.matches ? 0 : 1;
    near = damp(near, nearer, 9, dt);
    const before = fold;
    fold = phase === "fold" ? damp(fold, share, 4.6, dt) : phase === "hold" ? damp(fold, 0, 9, dt) : fold;
    if (Math.abs(fold - before) > 1e-5 || before === 0) letter.pose(fold < 0.002 ? FLAT : foldingPose(fold));

    if (phase === "fold" && throwing && fold > 0.965) { throwing = false; go("fly"); }

    const sway = still * Math.sin(t * 0.9) * 0.018;
    const rest = half.x < 1.6 ? -0.2 : -0.06;
    let [x, y, z, turn, lean] = [rest, 0.2 + still * Math.sin(t * 1.15) * 0.018 + near * 0.12, 0, 0.085 + sway - near * 0.05, 0];
    if (phase === "fold") { turn = lerp(turn, 0.02, fold); y = lerp(y, 0.32, fold); }
    let hold = 1 - smoothstep(fold, 0.02, 0.16);
    if (phase === "fly") {
      const back = smoothstep(age, 0, 0.24);
      const off = clamp((age - 0.24) / 0.95, 0, 1);
      const out = off ** 1.7;
      turn = lerp(0.02, -0.55, back) - out * 0.35;
      x = rest - back * 0.22 * (1 - off) + out * (half.x + 2.6);
      y = 0.32 - back * 0.4 * (1 - off) + Math.sin(off * Math.PI * 0.6) * 1.3 + out * (half.y + 0.6);
      z = out * 1.4;
      lean = -back * 0.55 - out * 0.35;
      hold = back * (1 - smoothstep(off, 0.05, 0.16));
      if (age > 0.9 && landed) { landed(); landed = undefined; }
      if (age > 1.35) { fold = 0; share = 0; letter.pose(FLAT); text = ASK; paint(); go("back"); }
    }
    if (phase === "back") {
      const up = 1 - (1 - clamp(age / 0.62, 0, 1)) ** 3;
      y = lerp(-3.6, y, up);
      turn = lerp(0.5, turn, up);
      hold = 1;
      if (age > 0.7) phase = "hold";
    }
    spin = turn;
    g.position.set(x, y, z);
    g.rotation.set(lean, 0, spin);
    g.scale.setScalar(1 + near * 0.05);

    // The corner it holds; once folded the paper is narrower there.
    corner.set(lerp(0.56, 0.06, fold), lerp(-0.9, -0.7, fold), 0).applyEuler(g.rotation).add(g.position);
    const beat = t * 2.6;
    const crease = CREASES[Math.floor(beat) % CREASES.length];
    const press = Math.sin((beat % 1) * Math.PI);
    const tx = lerp(crease[0] * (1 - fold * 0.7) + g.position.x, corner.x, hold);
    const ty = lerp(crease[1] - 0.25 + g.position.y, corner.y, hold);
    const thrown = phase === "fly" && age > 0.34;
    const [hx, hy] = thrown ? [0.5, -0.35 + Math.sin(age * 9) * 0.03] : [tx, ty];
    at.set(damp(at.x, hx, hold > 0.5 && phase !== "fly" ? 26 : 13, dt), damp(at.y, hy, hold > 0.5 && phase !== "fly" ? 26 : 13, dt));
    hand.tip.set(at.x, at.y, thrown ? 0.3 : lerp(0.34 - press * 0.2 + fold * 0.42, 0.13 + fold * 0.3, hold));
    hand.pose = thrown ? "point" : hold > 0.5 ? "pinch" : press > 0.55 ? "press" : "point";
    hand.curl = damp(hand.curl, thrown ? 0 : hold > 0.5 ? 0.55 : 0.9, 12, dt);
    hand.fan = thrown ? 0.16 : 0;
    hand.roll = damp(hand.roll, thrown ? 0.12 + Math.sin(age * 11) * 0.1 : 0.32, 10, dt);
    hand.tilt = 0.24;
    hand.anchor.set(half.x - root.position.x + 1.1, Math.max(-half.y - root.position.y - 1.6, -3.1), 0.5);
    hand.flop.set(still * Math.sin(t * 0.8) * 0.12, 0);
    hand.update(dt, t);
    for (const [i, c] of clouds.entries()) {
      const span = half.x * 2 + 3.4;
      const drift = still * t * (0.02 + i * 0.008);
      c.position.set(((([0.2, 0.7, 0.93][i]! * span + drift) % span) + span) % span - span / 2, half.y * [0.62, 0.2, -0.36][i]!, -0.34 + i * 0.03);
    }
    renderer.render(scene, camera);
    if (seen && !document.hidden && !(calm.matches && phase === "hold" && fold < 0.002 && Math.abs(near - nearer) < 0.01 && t > 1)) raf = requestAnimationFrame(frame);
  }

  new ResizeObserver(fit).observe(sky);
  new ResizeObserver(fit).observe(place);
  new IntersectionObserver(([e]) => { seen = e!.isIntersecting; wake(); }).observe(sky);
  dark.addEventListener("change", tint);
  document.addEventListener("visibilitychange", wake);
  fit();
  tint();

  return {
    /** a file is over the page */
    near(on: boolean) { nearer = on ? 1 : 0; wake(); },
    /** 0 to 1; the sheet folds that far */
    progress(to: number, name?: string) {
      if (phase === "fly") return;
      if (phase !== "fold") { if (name) { text = short(name); paint(); } go("fold"); }
      share = clamp(to, 0, 1) * 0.985;
      wake();
    },
    /** resolves when the dart has left */
    fly(): Promise<void> { share = 1; throwing = true; if (phase !== "fold") go("fold"); return new Promise((done) => { landed = done; }); },
    /** it did not work: the sheet opens again */
    open() { share = 0; throwing = false; text = ASK; paint(); go("hold"); },
  };
}

/** What happens to a file, drawn on the empty half of the sheet: a dashed way and the dart at its end. */
function flight(ctx: CanvasRenderingContext2D, width: number, height: number) {
  ctx.save();
  ctx.lineCap = "round";
  ctx.strokeStyle = "#4c8df6";
  ctx.lineWidth = 9;
  ctx.setLineDash([4, 26]);
  ctx.beginPath();
  ctx.moveTo(90, height - 150);
  ctx.bezierCurveTo(330, height - 40, 560, height - 170, 470, height - 330);
  ctx.bezierCurveTo(400, height - 450, 290, height - 330, 400, height - 260);
  ctx.bezierCurveTo(530, height - 180, 640, height - 330, 700, height - 420);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.translate(752, height - 498);
  ctx.rotate(0.72);
  ctx.fillStyle = "#f0684a";
  ctx.beginPath(); ctx.moveTo(0, -92); ctx.lineTo(66, 74); ctx.lineTo(0, 34); ctx.closePath(); ctx.fill();
  ctx.fillStyle = "#d14a2e";
  ctx.beginPath(); ctx.moveTo(0, -92); ctx.lineTo(-66, 74); ctx.lineTo(0, 34); ctx.closePath(); ctx.fill();
  ctx.restore();
}

/** A cloud cut from card: a flat foot and round tops. */
function cloud(size: number, seed: number): THREE.Mesh {
  const shape = new THREE.Shape();
  const tops = [[-0.62, 0.2], [-0.2, 0.34], [0.26, 0.28], [0.62, 0.17]].map(([x, r], i) => [x!, r! * (0.9 + 0.2 * Math.abs(Math.sin(seed + i * 2.3)))] as const);
  shape.moveTo(-0.84, 0);
  for (let i = 0; i <= 60; i++) {
    const x = -0.84 + (1.66 * i) / 60;
    const y = Math.max(0, ...tops.map(([cx, r]) => (Math.abs(x - cx) < r * 1.08 ? 0.06 + Math.sqrt(Math.max(0, (r * 1.08) ** 2 - (x - cx) ** 2)) : 0)));
    shape.lineTo(x, y);
  }
  shape.lineTo(0.82, 0);
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: 0.03, bevelEnabled: false, curveSegments: 4 });
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ roughness: 0.96 }));
  mesh.scale.set(size, size, 1);
  mesh.castShadow = mesh.receiveShadow = true;
  return mesh;
}

/** A name in at most three lines, broken between its words, its ending always there. */
export function short(name: string, width = 12): string {
  const [, stem = name, end = ""] = /^(.*?)(\.[a-z0-9]{1,5})?$/i.exec(name) ?? [];
  const rows: string[] = [""];
  for (const word of stem.split(/(?<=[-_ .])/)) {
    for (let left = word; left; ) {
      const row = rows.at(-1)!;
      if (row.length + left.trimEnd().length <= width) { rows[rows.length - 1] = row + left; left = ""; }
      else if (row) rows.push("");
      else { rows[rows.length - 1] = left.slice(0, width); left = left.slice(width); }
    }
  }
  if (end) { if (rows.at(-1)!.trimEnd().length + end.length <= width) rows[rows.length - 1] = rows.at(-1)!.trimEnd() + end; else rows.push(end); }
  const lines = rows.map((r) => r.trim()).filter(Boolean);
  return (lines.length > 3 ? [lines[0]!, `${lines[1]!.slice(0, width - 1)}…`, lines.at(-1)!] : lines).join("\n");
}
