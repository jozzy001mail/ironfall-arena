// game.js — Ironfall Arena visuals, input, HUD, audio, menus.
// Binds to the headless-safe simulation in sim.js.
// Three.js is vendored locally (three.module.js) — no CDN, no network.
import * as THREE from './three.module.js';
import { Match, Fighter, ARENA, aiInput, computeCameraFrame } from './sim.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
// Render-cost caps. The cloud browser is software-rendered, so fragment
// cost dominates: a 1.5x pixel ratio is 2.25x the pixels of 1080p, MSAA
// multiplies fragment work again, and PCFSoft shadows are the most
// expensive filter. 1.0x / no AA / 512 PCF keeps the same look on a
// low-poly scene at a fraction of the cost.
// JS is NOT the bottleneck (measured: sim + camera glue ~0.012 ms per
// 100 ms frame at 10 FPS), so the fix for a slow renderer is to cut
// render work, not sim work. QUALITY_STEPS is an adaptive ladder the
// game walks down when FPS stays low (see the FPS block in loop()):
// full quality on a real GPU, down to half resolution and no shadows
// on a software rasteriser. It steps back up only after sustained
// good FPS, so it never flickers.
const PIXEL_RATIO_CAP = 1.0;
const SHADOW_MAP_SIZE = 512;
const QUALITY_STEPS = [
  { pr: 1.0, shadows: true },   // full quality (real GPU)
  { pr: 0.75, shadows: true },  // -44% fragments
  { pr: 0.5, shadows: true },   // -75% fragments
  { pr: 0.5, shadows: false },  // -75% fragments, no shadow pass
];
const ARENA_HALF = ARENA.half;
const CEIL_Y = ARENA.ceilY;

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function lerp(a, b, t) { return a + (b - a) * t; }

// ---------------------------------------------------------------------------
// Audio — synthesized Web Audio effects, no files
// ---------------------------------------------------------------------------
const AudioSys = {
  ctx: null, master: null, muted: false,
  ensure() {
    if (this.ctx) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.5;
      this.master.connect(this.ctx.destination);
    } catch (e) { /* audio unavailable */ }
  },
  resume() { if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume(); },
  tone(freq, dur, type, vol, slideTo) {
    if (!this.ctx || this.muted) return;
    const t0 = this.ctx.currentTime;
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.type = type || 'sine';
    o.frequency.setValueAtTime(freq, t0);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
    g.gain.setValueAtTime(vol || 0.3, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    o.connect(g); g.connect(this.master);
    o.start(t0); o.stop(t0 + dur + 0.02);
  },
  noise(dur, vol, filterFreq, slideTo) {
    if (!this.ctx || this.muted) return;
    const t0 = this.ctx.currentTime;
    const len = Math.max(1, Math.floor(this.ctx.sampleRate * dur));
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const f = this.ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.setValueAtTime(filterFreq || 1200, t0);
    if (slideTo) f.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(vol || 0.3, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    src.connect(f); f.connect(g); g.connect(this.master);
    src.start(t0); src.stop(t0 + dur + 0.02);
  },
  punch() { this.noise(0.09, 0.5, 900, 300); this.tone(110, 0.12, 'sine', 0.5, 55); },
  heavy() { this.noise(0.14, 0.6, 500, 150); this.tone(80, 0.2, 'sine', 0.6, 40); },
  block() { this.tone(1400, 0.06, 'square', 0.15); this.noise(0.05, 0.2, 3200); },
  flip() { this.noise(0.5, 0.35, 300, 2400); this.tone(220, 0.45, 'sawtooth', 0.12, 660); },
  ko() { this.tone(60, 0.5, 'sine', 0.7, 30); this.noise(0.35, 0.5, 250, 80); },
  bell() { this.tone(880, 0.5, 'sine', 0.25); this.tone(1318, 0.4, 'sine', 0.12); },
  jump() { this.noise(0.12, 0.12, 600, 1400); },
  dash() { this.noise(0.12, 0.25, 1800, 500); },
  toggleMute() { this.muted = !this.muted; return this.muted; },
};

// ---------------------------------------------------------------------------
// Fighter visuals — low-poly humanoid built from Three.js geometry only
// ---------------------------------------------------------------------------
function buildFighterVisual(colorHex) {
  const color = new THREE.Color(colorHex);
  const dark = new THREE.Color(colorHex).multiplyScalar(0.55);
  const accent = new THREE.Color(colorHex).multiplyScalar(1.4);
  const matBody = new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.25 });
  const matDark = new THREE.MeshStandardMaterial({ color: dark, roughness: 0.7, metalness: 0.3 });
  const matAccent = new THREE.MeshStandardMaterial({ color: accent, roughness: 0.4, metalness: 0.4, emissive: color, emissiveIntensity: 0.35 });
  const matSkin = new THREE.MeshStandardMaterial({ color: 0xd8b48f, roughness: 0.8, metalness: 0 });

  const group = new THREE.Group();       // positioned at feet, yaw on Y
  const flip = new THREE.Group();        // inner group, rotation.x animates 0..PI on flip
  group.add(flip);

  const add = (mesh, x, y, z, parent) => { mesh.position.set(x, y, z); (parent || flip).add(mesh); return mesh; };

  // torso (chest plate)
  const torso = add(new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.85, 0.5), matBody), 0, 1.35, 0);
  // head + visor
  const head = add(new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.45, 0.45), matDark), 0, 2.05, 0);
  add(new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.12, 0.1), matAccent), 0, 2.08, 0.22);
  // shoulder pads
  add(new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.25, 0.42), matAccent), -0.55, 1.72, 0);
  add(new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.25, 0.42), matAccent), 0.55, 1.72, 0);
  // arms: shoulder pivots so punches can swing
  const armL = new THREE.Group(); armL.position.set(-0.55, 1.65, 0); flip.add(armL);
  const armR = new THREE.Group(); armR.position.set(0.55, 1.65, 0); flip.add(armR);
  const armGeo = new THREE.BoxGeometry(0.26, 0.8, 0.26);
  const armLMesh = new THREE.Mesh(armGeo, matBody); armLMesh.position.set(0, -0.4, 0); armL.add(armLMesh);
  const armRMesh = new THREE.Mesh(armGeo, matBody); armRMesh.position.set(0, -0.4, 0); armR.add(armRMesh);
  const gloveGeo = new THREE.BoxGeometry(0.34, 0.34, 0.34);
  const gloveL = new THREE.Mesh(gloveGeo, matAccent); gloveL.position.set(0, -0.85, 0); armL.add(gloveL);
  const gloveR = new THREE.Mesh(gloveGeo, matAccent); gloveR.position.set(0, -0.85, 0); armR.add(gloveR);
  // legs: hip pivots for kicks / walk
  const legL = new THREE.Group(); legL.position.set(-0.22, 0.95, 0); flip.add(legL);
  const legR = new THREE.Group(); legR.position.set(0.22, 0.95, 0); flip.add(legR);
  const legGeo = new THREE.BoxGeometry(0.3, 0.9, 0.3);
  const legLMesh = new THREE.Mesh(legGeo, matDark); legLMesh.position.set(0, -0.45, 0); legL.add(legLMesh);
  const legRMesh = new THREE.Mesh(legGeo, matDark); legRMesh.position.set(0, -0.45, 0); legR.add(legRMesh);
  // boots
  const bootGeo = new THREE.BoxGeometry(0.32, 0.18, 0.5);
  const bootL = new THREE.Mesh(bootGeo, matBody); bootL.position.set(0, -0.92, 0.08); legL.add(bootL);
  const bootR = new THREE.Mesh(bootGeo, matBody); bootR.position.set(0, -0.92, 0.08); legR.add(bootR);
  // chest light
  add(new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.06), matAccent), 0, 1.45, 0.27);

  group.traverse((o) => { if (o.isMesh) { o.castShadow = true; } });
  return {
    group, flip, torso, head, armL, armR, legL, legR, gloveL, gloveR,
    flashMats: [matBody, matAccent],
    baseEmissive: 0.35,
  };
}

// ---------------------------------------------------------------------------
// Arena visuals — merged where cheap, one material per family, fixed lights
// ---------------------------------------------------------------------------
function buildArena(scene) {
  const g = new THREE.Group();
  scene.add(g);

  const matFloor = new THREE.MeshStandardMaterial({ color: 0x232833, roughness: 0.85, metalness: 0.4 });
  const matWall = new THREE.MeshStandardMaterial({ color: 0x2e3442, roughness: 0.8, metalness: 0.35 });
  const matPillar = new THREE.MeshStandardMaterial({ color: 0x3a4152, roughness: 0.7, metalness: 0.45 });
  const matStrip = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.5, metalness: 0.6, emissive: 0x00e5ff, emissiveIntensity: 0.9 });
  const matSpike = new THREE.MeshStandardMaterial({ color: 0x8a1f1f, roughness: 0.45, metalness: 0.7, emissive: 0xff2222, emissiveIntensity: 0.55 });
  const matCeil = new THREE.MeshStandardMaterial({ color: 0x1a1e28, roughness: 0.9, metalness: 0.3, side: THREE.DoubleSide });

  // floor + ceiling
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(ARENA_HALF * 2, ARENA_HALF * 2), matFloor);
  floor.rotation.x = -Math.PI / 2; floor.position.y = 0; floor.receiveShadow = true; g.add(floor);
  const ceil = new THREE.Mesh(new THREE.PlaneGeometry(ARENA_HALF * 2, ARENA_HALF * 2), matCeil);
  ceil.rotation.x = Math.PI / 2; ceil.position.y = CEIL_Y; g.add(ceil);
  // grid lines on floor and ceiling (one draw each)
  const gridF = new THREE.GridHelper(ARENA_HALF * 2, 17, 0x00e5ff, 0x2a3040);
  gridF.position.y = 0.02; gridF.material.transparent = true; gridF.material.opacity = 0.35; g.add(gridF);
  const gridC = new THREE.GridHelper(ARENA_HALF * 2, 17, 0xff5a1f, 0x2a3040);
  gridC.rotation.x = Math.PI; gridC.position.y = CEIL_Y - 0.02;
  gridC.material.transparent = true; gridC.material.opacity = 0.25; g.add(gridC);

  // low walls on all four edges
  const wallGeo = new THREE.BoxGeometry(ARENA_HALF * 2 + 1, 1.4, 0.8);
  const wallPos = [
    [0, 0.7, -ARENA_HALF - 0.4, 0], [0, 0.7, ARENA_HALF + 0.4, 0],
    [-ARENA_HALF - 0.4, 0.7, 0, Math.PI / 2], [ARENA_HALF + 0.4, 0.7, 0, Math.PI / 2],
  ];
  for (const [x, y, z, ry] of wallPos) {
    const w = new THREE.Mesh(wallGeo, matWall);
    w.position.set(x, y, z); w.rotation.y = ry; w.receiveShadow = true; g.add(w);
  }
  // glowing edge strips along the floor rim
  const stripGeo = new THREE.BoxGeometry(ARENA_HALF * 2, 0.12, 0.3);
  for (const [x, z, ry] of [[0, -ARENA_HALF + 0.15, 0], [0, ARENA_HALF - 0.15, 0], [-ARENA_HALF + 0.15, 0, Math.PI / 2], [ARENA_HALF - 0.15, 0, Math.PI / 2]]) {
    const s = new THREE.Mesh(stripGeo, matStrip);
    s.position.set(x, 0.06, z); s.rotation.y = ry; g.add(s);
  }

  // corner pillars
  const pillarGeo = new THREE.BoxGeometry(1.6, CEIL_Y, 1.6);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const p = new THREE.Mesh(pillarGeo, matPillar);
    p.position.set(sx * (ARENA_HALF - 1.2), CEIL_Y / 2, sz * (ARENA_HALF - 1.2));
    p.castShadow = true; p.receiveShadow = true; g.add(p);
    const cap = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.25, 1.9), matStrip);
    cap.position.set(sx * (ARENA_HALF - 1.2), CEIL_Y - 0.4, sz * (ARENA_HALF - 1.2)); g.add(cap);
  }

  // spike strips: instanced cones along all four edges, floor and ceiling
  const spikeGeo = new THREE.ConeGeometry(0.35, 1.0, 4);
  const spikesPerEdge = 22;
  const spikeCount = spikesPerEdge * 4 * 2;
  const spikes = new THREE.InstancedMesh(spikeGeo, matSpike, spikeCount);
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const e = new THREE.Euler();
  const s1 = new THREE.Vector3(1, 1, 1);
  const pos = new THREE.Vector3();
  let idx = 0;
  const edge = ARENA_HALF - 0.8;
  for (const surf of [0, 1]) { // 0 = floor (cones point up), 1 = ceiling (cones point down)
    for (let side = 0; side < 4; side++) {
      for (let i = 0; i < spikesPerEdge; i++) {
        const t = -ARENA_HALF + 1.4 + (i / (spikesPerEdge - 1)) * (ARENA_HALF * 2 - 2.8);
        if (side === 0) pos.set(t, surf === 0 ? 0.5 : CEIL_Y - 0.5, -edge);
        else if (side === 1) pos.set(t, surf === 0 ? 0.5 : CEIL_Y - 0.5, edge);
        else if (side === 2) pos.set(-edge, surf === 0 ? 0.5 : CEIL_Y - 0.5, t);
        else pos.set(edge, surf === 0 ? 0.5 : CEIL_Y - 0.5, t);
        e.set(surf === 0 ? 0 : Math.PI, (side % 2 === 0 ? 0 : Math.PI / 2) + (surf === 0 ? 0 : 0), 0);
        // rotate cones so their square base sits flat: cone points +Y by default
        q.setFromEuler(e);
        m4.compose(pos, q, s1);
        spikes.setMatrixAt(idx++, m4);
      }
    }
  }
  spikes.count = idx;
  spikes.instanceMatrix.needsUpdate = true;
  g.add(spikes);

  // centre emblem ring on the floor
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(2.2, 2.6, 48),
    new THREE.MeshBasicMaterial({ color: 0x00e5ff, transparent: true, opacity: 0.5, side: THREE.DoubleSide })
  );
  ring.rotation.x = -Math.PI / 2; ring.position.y = 0.03; g.add(ring);

  return g;
}

// ---------------------------------------------------------------------------
// Particles — fixed pools, no per-frame allocation
// ---------------------------------------------------------------------------
class ParticlePool {
  constructor(scene, count, color) {
    this.count = count;
    this.pos = new Float32Array(count * 3);
    this.vel = new Float32Array(count * 3);
    this.life = new Float32Array(count);
    this.maxLife = new Float32Array(count);
    this.head = 0;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    this.mat = new THREE.PointsMaterial({ color, size: 0.28, transparent: true, opacity: 0.95, depthWrite: false });
    this.points = new THREE.Points(geo, this.mat);
    this.points.frustumCulled = false;
    // park all particles far below the arena
    for (let i = 0; i < count; i++) this.pos[i * 3 + 1] = -999;
    scene.add(this.points);
  }
  burst(x, y, z, n, speed, up) {
    for (let k = 0; k < n; k++) {
      const i = this.head;
      this.head = (this.head + 1) % this.count;
      this.pos[i * 3] = x; this.pos[i * 3 + 1] = y; this.pos[i * 3 + 2] = z;
      const a = Math.random() * Math.PI * 2;
      const r = (0.3 + Math.random() * 0.7) * speed;
      this.vel[i * 3] = Math.cos(a) * r;
      this.vel[i * 3 + 1] = (Math.random() * 0.7 + 0.3) * (up || speed * 0.6);
      this.vel[i * 3 + 2] = Math.sin(a) * r;
      this.life[i] = this.maxLife[i] = 0.35 + Math.random() * 0.35;
    }
  }
  update(dt) {
    for (let i = 0; i < this.count; i++) {
      if (this.life[i] <= 0) continue;
      this.life[i] -= dt;
      if (this.life[i] <= 0) { this.pos[i * 3 + 1] = -999; continue; }
      this.pos[i * 3] += this.vel[i * 3] * dt;
      this.pos[i * 3 + 1] += this.vel[i * 3 + 1] * dt;
      this.pos[i * 3 + 2] += this.vel[i * 3 + 2] * dt;
      this.vel[i * 3 + 1] -= 12 * dt;
    }
    this.points.geometry.attributes.position.needsUpdate = true;
  }
}

// Press queue — keydown events are queued so a quick tap that starts and
// ends between two rendered frames is not lost. At 7-13 FPS a frame is
// 75-140 ms, longer than a tap, so the old level-edge check ate most
// attack/jump/dash presses. Edge actions consume one queued press.
export class PressQueue {
  constructor() { this.counts = {}; }
  press(code) { this.counts[code] = Math.min(3, (this.counts[code] || 0) + 1); }
  consume(code) {
    if ((this.counts[code] || 0) > 0) { this.counts[code]--; return true; }
    return false;
  }
  clear() { this.counts = {}; }
}

const ZERO_INPUT = Object.freeze({ mx: 0, mz: 0, jump: false, light: false, heavy: false, block: false, dash: false, flip: false });

// ---------------------------------------------------------------------------
// Game
// ---------------------------------------------------------------------------
class Game {
  constructor() {
    this.canvas = document.getElementById('game');
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, PIXEL_RATIO_CAP));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0b0e16);
    this.scene.fog = new THREE.Fog(0x0b0e16, 30, 70);

    this.camera = new THREE.PerspectiveCamera(58, 1, 0.1, 200);
    this.camera.position.set(0, 9, 16);

    // fixed light set, created once at boot, never changed in play
    const hemi = new THREE.HemisphereLight(0x8fb8ff, 0x1a1410, 0.85);
    this.scene.add(hemi);
    const dir = new THREE.DirectionalLight(0xfff2dd, 2.0);
    dir.position.set(10, 22, 8);
    dir.castShadow = true;
    dir.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
    dir.shadow.camera.left = -22; dir.shadow.camera.right = 22;
    dir.shadow.camera.top = 22; dir.shadow.camera.bottom = -22;
    dir.shadow.camera.far = 60;
    dir.shadow.bias = -0.0005;
    this.scene.add(dir);
    const rim = new THREE.DirectionalLight(0x00e5ff, 0.5);
    rim.position.set(-8, 12, -10);
    this.scene.add(rim);

    buildArena(this.scene);
    this.hitParticles = new ParticlePool(this.scene, 240, 0xffd166);
    this.flipParticles = new ParticlePool(this.scene, 240, 0x00e5ff);

    // flip shockwave ring (reused, never re-created)
    this.shock = new THREE.Mesh(
      new THREE.RingGeometry(0.9, 1.0, 48),
      new THREE.MeshBasicMaterial({ color: 0x00e5ff, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false })
    );
    this.shock.rotation.x = -Math.PI / 2;
    this.shock.position.y = 0.05;
    this.scene.add(this.shock);
    this.shockT = 0;

    this.visuals = [
      buildFighterVisual(0xff7a1a),
      buildFighterVisual(0x19c37d),
    ];
    for (const v of this.visuals) this.scene.add(v.group);

    this.match = null;
    this.mode = 'cpu';
    this.difficulty = 'normal';
    this.state = 'menu';           // menu | playing | paused | over
    this.camState = { roll: 0 };   // smoothed camera roll (see computeCameraFrame)
    this.pressQueue = new PressQueue();
    this.fovKick = 0;
    this.keys = {};
    this.prevKeys = {};
    this.fpsFrames = 0;
    this.fpsTime = 0;
    this.fpsValue = 60;
    this.qualityStep = 0;    // index into QUALITY_STEPS
    this.qualityLowT = 0;    // seconds FPS has stayed < 30
    this.qualityHighT = 0;   // seconds FPS has stayed > 50
    this.shadowsOn = true;
    this.lastHud = {};
    this.slowmoRestore = 0;

    this.bindInput();
    this.bindUI();
    this.onResize();
    window.addEventListener('resize', () => this.onResize());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.state === 'playing') this.pauseGame();
    });

    // warm up: compile every shader before the first shown frame
    this.renderer.compile(this.scene, this.camera);
    this.renderer.render(this.scene, this.camera);
    this.programsAtBoot = this.renderer.info.programs.length;
    console.log('[ironfall] programs at boot:', this.programsAtBoot,
      '| draw calls:', this.renderer.info.render.calls,
      '| triangles:', this.renderer.info.render.triangles);

    this.clock = { last: performance.now() };
    this.acc = 0;
    this.loop = this.loop.bind(this);
    requestAnimationFrame(this.loop);
  }

  onResize() {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // apply the current adaptive-quality step: pixel ratio via the
  // renderer (it re-sizes the drawing buffer itself) and shadows via
  // shadowMap.enabled, which needs a material recompile to take effect
  applyQuality() {
    const q = QUALITY_STEPS[this.qualityStep];
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, q.pr));
    if (q.shadows !== this.shadowsOn) {
      this.shadowsOn = q.shadows;
      this.renderer.shadowMap.enabled = q.shadows;
      this.scene.traverse((o) => {
        if (!o.material) return;
        const ms = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of ms) m.needsUpdate = true;
      });
    }
  }

  // -------------------------------------------------------------------------
  // Input
  // -------------------------------------------------------------------------
  bindInput() {
    const track = (e) => {
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) e.preventDefault();
      if (e.type === 'keydown') {
        if (!e.repeat) {
          if (e.code === 'Escape' || e.code === 'KeyP') {
            if (this.state === 'playing') this.pauseGame();
            else if (this.state === 'paused') this.resumeGame();
          }
          if (e.code === 'KeyM') {
            const m = AudioSys.toggleMute();
            this.showToast(m ? 'Sound muted' : 'Sound on');
          }
          if (e.code === 'Enter' && this.state === 'menu') this.startMatch('cpu', this.difficulty);
          this.pressQueue.press(e.code);
        }
        this.keys[e.code] = true;
      } else {
        this.keys[e.code] = false;
      }
    };
    window.addEventListener('keydown', track);
    window.addEventListener('keyup', track);
    window.addEventListener('blur', () => { this.keys = {}; this.pressQueue.clear(); });
  }

  // camera-relative move vector from a key set
  moveVec(up, down, left, right) {
    // camera forward projected on XZ
    _v1.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    _v1.y = 0;
    if (_v1.lengthSq() < 0.001) _v1.set(0, 0, -1);
    _v1.normalize();
    _v2.set(1, 0, 0).applyQuaternion(this.camera.quaternion);
    _v2.y = 0;
    if (_v2.lengthSq() < 0.001) _v2.set(1, 0, 0);
    _v2.normalize();
    const f = (this.keys[up] ? 1 : 0) - (this.keys[down] ? 1 : 0);
    const r = (this.keys[right] ? 1 : 0) - (this.keys[left] ? 1 : 0);
    _v3.copy(_v1).multiplyScalar(f).addScaledVector(_v2, r);
    if (_v3.lengthSq() > 1) _v3.normalize();
    return { mx: _v3.x, mz: _v3.z };
  }

  edge(code) {
    // a queued press first (survives a tap that fell between frames),
    // then the classic level edge for a key held across frames
    if (this.pressQueue.consume(code)) return true;
    return !!this.keys[code] && !this.prevKeys[code];
  }

  readInputs() {
    const p1move = this.moveVec('KeyW', 'KeyS', 'KeyA', 'KeyD');
    const input0 = {
      mx: p1move.mx, mz: p1move.mz,
      jump: this.edge('Space'),
      light: this.edge('KeyJ'),
      heavy: this.edge('KeyK'),
      block: !!this.keys['ShiftLeft'],
      dash: this.edge('KeyL'),
      flip: this.edge('KeyE'),
    };
    const p2move = this.moveVec('ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight');
    const input1 = {
      mx: p2move.mx, mz: p2move.mz,
      jump: this.edge('Enter'),
      light: this.edge('Comma'),
      heavy: this.edge('Period'),
      block: !!this.keys['ShiftRight'],
      dash: this.edge('Slash'),
      flip: this.edge('Digit0'),
    };
    return [input0, input1];
  }

  // -------------------------------------------------------------------------
  // UI / menus / HUD
  // -------------------------------------------------------------------------
  $(id) { return document.getElementById(id); }

  bindUI() {
    const start = (mode, diff) => { AudioSys.ensure(); AudioSys.resume(); this.startMatch(mode, diff); };
    this.$('btn-easy').addEventListener('click', () => start('cpu', 'easy'));
    this.$('btn-normal').addEventListener('click', () => start('cpu', 'normal'));
    this.$('btn-hard').addEventListener('click', () => start('cpu', 'hard'));
    this.$('btn-2p').addEventListener('click', () => start('2p', 'normal'));
    this.$('btn-howto').addEventListener('click', () => { AudioSys.ensure(); this.$('howto').classList.remove('hidden'); });
    this.$('btn-howto-close').addEventListener('click', () => this.$('howto').classList.add('hidden'));
    this.$('btn-resume').addEventListener('click', () => this.resumeGame());
    this.$('btn-restart').addEventListener('click', () => this.startMatch(this.mode, this.difficulty));
    this.$('btn-quit').addEventListener('click', () => this.toMenu());
    this.$('btn-rematch').addEventListener('click', () => this.startMatch(this.mode, this.difficulty));
    this.$('btn-menu2').addEventListener('click', () => this.toMenu());
    this.$('btn-mute').addEventListener('click', () => {
      AudioSys.ensure();
      const m = AudioSys.toggleMute();
      this.$('btn-mute').textContent = m ? 'Sound: off' : 'Sound: on';
    });
    // click the canvas to grab focus for keyboard play
    this.canvas.addEventListener('click', () => { this.canvas.focus(); AudioSys.ensure(); AudioSys.resume(); });
    this.canvas.tabIndex = 0;
  }

  showScreen(id) {
    for (const s of ['menu', 'howto', 'pause', 'matchend']) this.$(s).classList.add('hidden');
    if (id) this.$(id).classList.remove('hidden');
    // HUD visible during play, pause and match end; hidden on menu / how-to
    const hudVisible = (id === null || id === 'pause' || id === 'matchend');
    this.$('hud').classList.toggle('hidden', !hudVisible);
  }

  startMatch(mode, difficulty) {
    this.mode = mode;
    this.difficulty = difficulty;
    this.match = new Match({ mode, difficulty });
    this.match.startRound();
    this.state = 'playing';
    this.camState = { roll: 0 };
    this.pressQueue.clear();
    this.showScreen(null);
    this.setNames();
    // the roundStart event banners ROUND 1 and rings the bell
  }

  setNames() {
    const f = this.match.fighters;
    this.setText('name0', f[0].name);
    this.setText('name1', f[1].name);
    this.setText('diff-label', this.mode === 'cpu' ? 'VS CPU · ' + this.difficulty.toUpperCase() : '2 PLAYERS · LOCAL');
  }

  pauseGame() {
    if (this.state !== 'playing') return;
    this.state = 'paused';
    this.pressQueue.clear();
    this.showScreen('pause');
  }

  resumeGame() {
    if (this.state !== 'paused') return;
    this.state = 'playing';
    this.showScreen(null);
    this.pressQueue.clear();
    this.prevKeys = { ...this.keys };
  }

  toMenu() {
    this.state = 'menu';
    this.match = null;
    this.pressQueue.clear();
    this.showScreen('menu');
  }

  setText(id, value) {
    if (this.lastHud[id] === value) return;
    this.lastHud[id] = value;
    const el = this.$(id);
    if (el) el.textContent = value;
  }

  setBar(id, pct) {
    const key = id + pct.toFixed(0);
    if (this.lastHud[key]) return;
    this.lastHud[key] = true;
    // clear sibling keys for this bar
    for (const k of Object.keys(this.lastHud)) if (k.startsWith(id) && k !== key) delete this.lastHud[k];
    const el = this.$(id);
    if (el) el.style.width = pct.toFixed(1) + '%';
  }

  banner(text, ms) {
    const el = this.$('banner');
    el.textContent = text;
    el.classList.remove('hidden');
    el.classList.remove('pop');
    void el.offsetWidth; // restart animation
    el.classList.add('pop');
    clearTimeout(this._bannerT);
    this._bannerT = setTimeout(() => el.classList.add('hidden'), ms || 1200);
  }

  showToast(text) {
    const el = this.$('toast');
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(this._toastT);
    this._toastT = setTimeout(() => el.classList.add('hidden'), 1400);
  }

  updateHUD() {
    if (!this.match) return;
    const m = this.match;
    const f0 = m.fighters[0], f1 = m.fighters[1];
    this.setBar('hp0', Math.max(0, f0.hp));
    this.setBar('hp1', Math.max(0, f1.hp));
    this.setBar('meter0', f0.meter);
    this.setBar('meter1', f1.meter);
    this.setText('timer', String(Math.ceil(Math.max(0, m.timer))));
    this.setText('round-label', 'ROUND ' + m.round);
    this.setBar('flipbar', Math.max(0, (1 - m.flipTimer / ARENA.flipInterval) * 100));
    this.setText('pips0', '●'.repeat(m.wins[0]) + '○'.repeat(Math.max(0, ARENA.roundsToWin - m.wins[0])));
    this.setText('pips1', '●'.repeat(m.wins[1]) + '○'.repeat(Math.max(0, ARENA.roundsToWin - m.wins[1])));
    const flipReady = f0.meter >= 100;
    this.$('meter0').classList.toggle('ready', flipReady);
    this.$('flip-hint').textContent = flipReady ? 'FLIP READY — press E' : 'Meter full to flip gravity';
  }

  // -------------------------------------------------------------------------
  // Events from the sim (sounds, banners, particles)
  // -------------------------------------------------------------------------
  drainEvents() {
    if (!this.match) return;
    const evs = this.match.events;
    while (evs.length) {
      const ev = evs.shift();
      if (ev.type === 'roundStart') {
        this.banner('ROUND ' + ev.round, 900);
        AudioSys.bell();
      } else if (ev.type === 'fight') {
        this.banner('FIGHT!', 700);
        AudioSys.bell();
      } else if (ev.type === 'flip') {
        this.banner('GRAVITY FLIPPED', 900);
        AudioSys.flip();
        this.shockT = 0.7;
        this.shock.position.y = this.match.gravityDir > 0 ? 0.05 : CEIL_Y - 0.05;
        this.flipParticles.burst(0, CEIL_Y / 2, 0, 60, 9, 4);
      } else if (ev.type === 'ko') {
        this.banner('K.O.!', 1200);
        AudioSys.ko();
      } else if (ev.type === 'roundEnd') {
        const w = this.match.fighters[ev.winner];
        this.banner(w.name + ' TAKES THE ROUND', 1400);
      } else if (ev.type === 'matchEnd') {
        const w = this.match.fighters[ev.winner];
        this.state = 'over';
        this.setText('winner-text', w.name + ' WINS THE MATCH');
        this.setText('score-text', this.match.wins[0] + ' — ' + this.match.wins[1]);
        this.showScreen('matchend');
        AudioSys.bell();
      } else if (ev.type === 'draw') {
        this.banner('DRAW — ROUND REPLAYED', 1200);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Per-frame visual sync
  // -------------------------------------------------------------------------
  syncFighter(i, dt) {
    const sim = this.match.fighters[i];
    const vis = this.visuals[i];
    const g = vis.group;
    g.position.copy(sim.pos);
    // face: sim yaw, plus PI when upside down (flip reverses visual facing)
    const flipped = this.match.gravityDir < 0;
    const targetYaw = sim.yaw + (flipped ? Math.PI : 0);
    let d = targetYaw - g.rotation.y;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    g.rotation.y += d * Math.min(1, dt * 18);
    // flip roll on the inner group
    const targetRoll = flipped ? Math.PI : 0;
    const cur = vis.flip.rotation.x;
    let rd = targetRoll - cur;
    vis.flip.rotation.x = cur + rd * Math.min(1, dt * 5);

    // walk / idle bob
    const bob = sim.moving && sim.onGround ? Math.sin(sim.walkPhase) * 0.06 : Math.sin(performance.now() * 0.002 + i * 2) * 0.02;
    vis.flip.position.y = bob;
    const swing = sim.moving && sim.onGround ? Math.sin(sim.walkPhase) * 0.5 : 0;
    vis.legL.rotation.x = swing;
    vis.legR.rotation.x = -swing;
    vis.armL.rotation.x = -swing * 0.7;
    vis.armR.rotation.x = swing * 0.7;

    // attack poses
    if (sim.attack) {
      const a = sim.attack;
      const ext = Math.sin(Math.min(1, a.t / a.dur) * Math.PI);
      if (a.kind === 'light') vis.armR.rotation.x = -1.5 * ext;
      else { vis.armR.rotation.x = -1.5 * ext; vis.legR.rotation.x = -1.2 * ext; }
    } else if (sim.blocking) {
      vis.armL.rotation.x = -1.1;
      vis.armR.rotation.x = -1.1;
    }
    // dash lean
    if (sim.dashT > 0) {
      vis.torso.rotation.x = 0.35;
    } else {
      vis.torso.rotation.x = 0;
    }
    // hit flash
    if (sim.wasHit) {
      for (const m of vis.flashMats) { m.emissiveIntensity = 1.6; }
      this.hitParticles.burst(sim.pos.x, sim.pos.y + (flipped ? -1 : 1) * 1.4, sim.pos.z, 14, 6, 3);
      if (sim.hp > 0) AudioSys.punch();
      setTimeout(() => { for (const m of vis.flashMats) m.emissiveIntensity = vis.baseEmissive; }, 90);
    }
    // KO fall
    if (!sim.alive) {
      vis.flip.rotation.z = lerp(vis.flip.rotation.z, 1.45, Math.min(1, dt * 6));
    } else {
      vis.flip.rotation.z = 0;
    }
  }

  updateCamera(dt) {
    if (!this.match) {
      // menu idle orbit
      const t = performance.now() * 0.0001;
      const r = 20;
      this.camera.position.set(Math.sin(t) * r, 10, Math.cos(t) * r);
      this.camera.lookAt(0, 4, 0);
      return;
    }
    const f0 = this.match.fighters[0];
    const f1 = this.match.fighters[1];
    // camera frame tracks the fighters' actual midpoint through a flip
    // (the old code snapped the look target to a surface while the
    // fighters were still falling, showing empty ceiling/arena)
    const cf = computeCameraFrame(f0.pos, f1.pos, this.match.gravityDir, this.camState, dt);
    // the frame position is already smoothed inside computeCameraFrame
    // (azimuth ease) — set it directly. A position lerp would cut the
    // chord across the arena when the fighters cross, swinging the lens
    // through them.
    this.camera.position.set(cf.pos.x, cf.pos.y, cf.pos.z);
    _v4.set(cf.look.x, cf.look.y, cf.look.z);
    this.camera.lookAt(_v4);
    this.camera.rotateZ(cf.roll);
    // fov kick on dash
    const wantKick = (f0.dashT > 0 || f1.dashT > 0) ? 5 : 0;
    this.fovKick += (wantKick - this.fovKick) * Math.min(1, dt * 8);
    if (Math.abs(this.fovKick) > 0.05) {
      this.camera.fov = 58 + this.fovKick;
      this.camera.updateProjectionMatrix();
    }
  }

  // -------------------------------------------------------------------------
  // Main loop — fixed timestep, capped pixel ratio, FPS counter
  // -------------------------------------------------------------------------
  loop() {
    requestAnimationFrame(this.loop);
    const now = performance.now();
    let frameDt = (now - this.clock.last) / 1000;
    this.clock.last = now;
    if (frameDt > 0.25) frameDt = 0.25;

    // fps counter (rolling)
    this.fpsFrames++;
    this.fpsTime += frameDt;
    if (this.fpsTime >= 0.5) {
      this.fpsValue = this.fpsFrames / this.fpsTime;
      this.fpsFrames = 0; this.fpsTime = 0;
      const el = this.$('fps');
      el.textContent = Math.round(this.fpsValue) + ' FPS';
      el.style.color = this.fpsValue >= 45 ? '#7dffa8' : '#ffd166';
      // adaptive quality: step down after 1 s below 30 FPS, step back up
      // only after 2 s above 50 FPS, so it never flickers between steps
      if (this.fpsValue < 30) {
        this.qualityLowT += 0.5; this.qualityHighT = 0;
        if (this.qualityLowT >= 1.0 && this.qualityStep < QUALITY_STEPS.length - 1) {
          this.qualityStep += 1;
          this.qualityLowT = 0;
          this.applyQuality();
        }
      } else if (this.fpsValue > 50) {
        this.qualityHighT += 0.5; this.qualityLowT = 0;
        if (this.qualityHighT >= 2.0 && this.qualityStep > 0) {
          this.qualityStep -= 1;
          this.qualityHighT = 0;
          this.applyQuality();
        }
      } else {
        this.qualityLowT = 0; this.qualityHighT = 0;
      }
    }

    if (this.state === 'playing' && this.match) {
      // inputs are only read while actually fighting: a press queued
      // during the intro / round-end banner is kept for the next round
      // instead of being consumed and lost
      const fighting = this.match.phase === 'fight';
      const [in0, in1] = fighting ? this.readInputs() : [ZERO_INPUT, ZERO_INPUT];
      this.acc += frameDt;
      const step = 1 / 60;
      let n = 0;
      while (this.acc >= step && n < 5) {
        this.match.update(step, in0, in1);
        this.acc -= step;
        n++;
      }
      if (n === 5) this.acc = 0;
      this.prevKeys = { ...this.keys };
      this.drainEvents();
      this.syncFighter(0, frameDt);
      this.syncFighter(1, frameDt);
      this.updateHUD();
    } else if (this.state === 'menu') {
      // idle fighters standing in the arena behind the menu
      const t = now * 0.001;
      for (let i = 0; i < 2; i++) {
        const v = this.visuals[i];
        v.group.position.set(i === 0 ? -6 : 6, 0, 0);
        v.group.rotation.y = i === 0 ? Math.PI / 2 : -Math.PI / 2;
        v.flip.rotation.x = 0;
        v.flip.position.y = Math.sin(t * 2 + i * 2) * 0.02;
      }
      this.prevKeys = { ...this.keys };
    }

    // shockwave ring
    if (this.shockT > 0) {
      this.shockT -= frameDt;
      const p = 1 - Math.max(0, this.shockT) / 0.7;
      const s = 1 + p * 16;
      this.shock.scale.set(s, s, 1);
      this.shock.material.opacity = Math.max(0, 0.8 * (1 - p));
    } else {
      this.shock.material.opacity = 0;
    }
    this.hitParticles.update(frameDt);
    this.flipParticles.update(frameDt);
    this.updateCamera(frameDt);
    this.renderer.render(this.scene, this.camera);
  }
}

// boot: draw the first frame immediately, no network, no login.
// Guarded so the module can be imported headlessly (tests import
// PressQueue without a DOM).
if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  try {
    const game = new Game();
    window.__ironfall = game;
  } catch (err) {
    try {
      document.getElementById('load-error').classList.remove('hidden');
      document.getElementById('load-error').textContent = 'Could not start the game: ' + err.message;
    } catch (_) { /* no DOM to report to */ }
    console.error(err);
  }
}
