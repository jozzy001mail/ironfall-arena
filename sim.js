// sim.js — headless-safe simulation for Ironfall Arena.
// Uses three.js math classes only (no DOM, no renderer, no audio).
// game.js binds visuals/input/HUD to this simulation.
import * as THREE from './three.module.js';

export const ARENA = {
  half: 17,          // floor is 34 x 34, centred on origin
  floorY: 0,
  ceilY: 14,         // ceiling plane height
  spikeWidth: 1.6,   // spike strips run along each edge, floor and ceiling
  roundTime: 60,
  roundsToWin: 3,
  flipInterval: 10,  // gravity auto-flips every 10 s
};

export const GRAV = 34;          // gravity acceleration (units / s^2)
export const WALK_SPEED = 8.5;
export const JUMP_SPEED = 12.5;
export const DASH_SPEED = 26;
export const DASH_TIME = 0.16;
export const DASH_COOLDOWN = 0.9;
export const DASH_IFRAMES = 0.25;
export const LIGHT_DMG = 6;
export const HEAVY_DMG = 12;
export const BLOCK_DMG = 1;
export const ATTACK_RANGE = 2.6;
export const ATTACK_ARC = 1.1;   // radians either side of facing
export const SPIKE_DMG = 8;
export const SPIKE_COOLDOWN = 1.0;
export const METER_PER_HIT_DEALT = 14;
export const METER_PER_HIT_TAKEN = 7;
export const FLIP_COOLDOWN = 1.5;

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

export class Fighter {
  constructor(opts) {
    this.id = opts.id;                 // 0 or 1
    this.name = opts.name;
    this.color = opts.color;
    this.pos = new THREE.Vector3(opts.x, ARENA.floorY, opts.z);
    this.vel = new THREE.Vector3();
    this.yaw = opts.yaw;               // facing, radians around Y
    this.hp = 100;
    this.meter = 0;
    this.onGround = true;
    this.groundY = ARENA.floorY;       // surface the fighter stands on
    this.blocking = false;
    this.attack = null;                // { kind, t, dur, didHit }
    this.hitstun = 0;
    this.dashT = 0;                    // remaining dash time
    this.dashCd = 0;
    this.iframes = 0;
    this.spikeCd = 0;
    this.flipCd = 0;
    this.alive = true;
    this.walkPhase = 0;
    this.moving = false;
    this.wasHit = false;               // set true the frame a hit lands (visuals)
    this.justFlipped = false;          // set true on a gravity flip (visuals)
  }

  reset(x, z, yaw) {
    this.pos.set(x, ARENA.floorY, z);
    this.vel.set(0, 0, 0);
    this.yaw = yaw;
    this.hp = 100;
    this.meter = 0;
    this.onGround = true;
    this.groundY = ARENA.floorY;
    this.blocking = false;
    this.attack = null;
    this.hitstun = 0;
    this.dashT = 0;
    this.dashCd = 0;
    this.iframes = 0;
    this.spikeCd = 0;
    this.flipCd = 0;
    this.alive = true;
    this.walkPhase = 0;
    this.moving = false;
  }

  // input: { mx, mz (camera-relative move, -1..1), jump, light, heavy, block, dash, flip }
  // gravityDir: +1 means gravity pulls toward the floor (normal), -1 toward the ceiling.
  update(dt, input, gravityDir, foe) {
    if (!this.alive) return;
    this.wasHit = false;
    this.justFlipped = false;
    if (this.hitstun > 0) this.hitstun -= dt;
    if (this.dashCd > 0) this.dashCd -= dt;
    if (this.iframes > 0) this.iframes -= dt;
    if (this.spikeCd > 0) this.spikeCd -= dt;
    if (this.flipCd > 0) this.flipCd -= dt;

    const stunned = this.hitstun > 0;
    const attacking = this.attack !== null;

    // --- attack timer ---
    if (this.attack) {
      this.attack.t += dt;
      if (this.attack.t >= this.attack.dur) this.attack = null;
    }
    // track the foe during the attack windup: a fighter cannot turn
    // without moving, so without this a point-blank swing whiffs purely
    // because the foe strafed (the AI already faceFoes every frame)
    if (this.attack && !this.attack.didHit && foe) this.faceFoe(foe);

    // --- block (only while grounded, not attacking, not stunned) ---
    this.blocking = !!input.block && this.onGround && !attacking && !stunned;

    // --- dash ---
    if (input.dash && this.dashCd <= 0 && this.dashT <= 0 && !stunned && !attacking) {
      this.dashT = DASH_TIME;
      this.dashCd = DASH_COOLDOWN;
      this.iframes = Math.max(this.iframes, DASH_IFRAMES);
      const dir = _v1.set(Math.sin(this.yaw), 0, Math.cos(this.yaw));
      this.vel.x = dir.x * DASH_SPEED;
      this.vel.z = dir.z * DASH_SPEED;
    }

    // --- movement (camera-relative, projected on XZ) ---
    this.moving = false;
    if (!stunned && this.dashT <= 0) {
      const mx = input.mx || 0;
      const mz = input.mz || 0;
      const len = Math.hypot(mx, mz);
      if (len > 0.01) {
        this.moving = true;
        const sp = this.blocking ? WALK_SPEED * 0.45 : WALK_SPEED;
        const nx = mx / Math.max(1, len);
        const nz = mz / Math.max(1, len);
        // steer velocity toward desired horizontal velocity
        this.vel.x += (nx * sp - this.vel.x) * Math.min(1, dt * 14);
        this.vel.z += (nz * sp - this.vel.z) * Math.min(1, dt * 14);
        // face movement direction when not attacking
        if (!attacking) {
          const targetYaw = Math.atan2(nx, nz);
          let d = targetYaw - this.yaw;
          while (d > Math.PI) d -= Math.PI * 2;
          while (d < -Math.PI) d += Math.PI * 2;
          this.yaw += d * Math.min(1, dt * 12);
        }
      } else {
        // friction
        const f = Math.max(0, 1 - dt * 10);
        this.vel.x *= f;
        this.vel.z *= f;
      }
      if (this.moving) this.walkPhase += dt * 11;
    }

    if (this.dashT > 0) this.dashT -= dt;

    // --- jump (away from the surface the fighter stands on) ---
    if (input.jump && this.onGround && !stunned && !attacking) {
      this.vel.y = gravityDir * JUMP_SPEED;
      this.onGround = false;
    }

    // --- gravity ---
    this.vel.y -= gravityDir * GRAV * dt;

    // --- integrate ---
    this.pos.addScaledVector(this.vel, dt);

    // --- surfaces: floor (y=0) and ceiling (y=14), fighter stands on one ---
    const half = ARENA.half;
    if (gravityDir > 0) {
      // pulled toward floor
      if (this.pos.y <= ARENA.floorY) {
        this.pos.y = ARENA.floorY;
        this.vel.y = 0;
        this.onGround = true;
        this.groundY = ARENA.floorY;
      } else if (this.pos.y >= ARENA.ceilY) {
        this.pos.y = ARENA.ceilY;
        this.vel.y = Math.min(0, this.vel.y);
        this.onGround = false;
      }
    } else {
      // pulled toward ceiling
      if (this.pos.y >= ARENA.ceilY) {
        this.pos.y = ARENA.ceilY;
        this.vel.y = 0;
        this.onGround = true;
        this.groundY = ARENA.ceilY;
      } else if (this.pos.y <= ARENA.floorY) {
        this.pos.y = ARENA.floorY;
        this.vel.y = Math.max(0, this.vel.y);
        this.onGround = false;
      }
    }

    // --- arena bounds (walls) ---
    this.pos.x = clamp(this.pos.x, -half + 0.9, half - 0.9);
    this.pos.z = clamp(this.pos.z, -half + 0.9, half - 0.9);

    // --- spike strips along edges, on whichever surface the fighter stands on ---
    if (this.onGround && this.spikeCd <= 0) {
      const ax = Math.abs(this.pos.x);
      const az = Math.abs(this.pos.z);
      if (ax > half - ARENA.spikeWidth || az > half - ARENA.spikeWidth) {
        this.takeHit(SPIKE_DMG, null, { spike: true });
        this.spikeCd = SPIKE_COOLDOWN;
      }
    }

    // --- attacks ---
    if (!stunned && !attacking) {
      // face the foe as the swing starts: a fighter cannot turn without
      // moving, so an attack must aim itself (as the AI's faceFoe does)
      if (input.light) { if (foe) this.faceFoe(foe); this.startAttack('light'); }
      else if (input.heavy) { if (foe) this.faceFoe(foe); this.startAttack('heavy'); }
    }
    if (this.attack && !this.attack.didHit && this.attack.t >= this.attack.hitAt) {
      this.attack.didHit = true;
      this.tryHit(foe);
    }
  }

  startAttack(kind) {
    const dur = kind === 'light' ? 0.28 : 0.45;
    const hitAt = kind === 'light' ? 0.10 : 0.18;
    this.attack = { kind, t: 0, dur, hitAt, didHit: false };
    // face the foe at attack start
    // (yaw is set by the caller via faceFoe before update when attacking)
  }

  faceFoe(foe) {
    const dx = foe.pos.x - this.pos.x;
    const dz = foe.pos.z - this.pos.z;
    if (Math.hypot(dx, dz) > 0.01) this.yaw = Math.atan2(dx, dz);
  }

  tryHit(foe) {
    if (!foe || !foe.alive) return;
    _v2.copy(foe.pos).sub(this.pos);
    const dist = Math.hypot(_v2.x, _v2.z);
    if (dist > ATTACK_RANGE) return;
    // at point-blank overlap the direction to the foe is meaningless
    // (a hair's move flips it 180 deg), so a swing there cannot miss
    if (dist >= 0.6) {
      // must be roughly facing the foe
      const ang = Math.atan2(_v2.x, _v2.z);
      let d = ang - this.yaw;
      while (d > Math.PI) d -= Math.PI * 2;
      while (d < -Math.PI) d += Math.PI * 2;
      if (Math.abs(d) > ATTACK_ARC) return;
    }
    const kind = this.attack.kind;
    const dmg = (kind === 'light' ? LIGHT_DMG : HEAVY_DMG) * (this._dmgMul || 1);
    foe.takeHit(dmg, this, { kind });
    this.meter = clamp(this.meter + METER_PER_HIT_DEALT, 0, 100);
  }

  takeHit(dmg, from, opts) {
    opts = opts || {};
    if (!this.alive) return;
    if (this.iframes > 0 && !opts.spike) return;
    let real = dmg;
    if (this.blocking && !opts.spike) real = BLOCK_DMG;
    this.hp -= real;
    this.wasHit = true;
    if (!opts.spike) {
      this.meter = clamp(this.meter + METER_PER_HIT_TAKEN, 0, 100);
      this.hitstun = opts.kind === 'heavy' ? 0.38 : 0.22;
      this.attack = null;
      // knockback away from the attacker
      if (from) {
        _v1.copy(this.pos).sub(from.pos);
        _v1.y = 0;
        const l = _v1.length() || 1;
        const kb = opts.kind === 'heavy' ? 13 : 7;
        this.vel.x += (_v1.x / l) * kb;
        this.vel.z += (_v1.z / l) * kb;
      }
    }
    if (this.hp <= 0) {
      this.hp = 0;
      this.alive = false;
    }
  }
}

// --- AI controller: produces the same input shape as a human ---
export function aiInput(me, foe, dt, difficulty, state) {
  // state: persistent per-fighter AI memory { thinkT, mode, modeT, strafeDir }
  const input = { mx: 0, mz: 0, jump: false, light: false, heavy: false, block: false, dash: false, flip: false };
  if (!me.alive || !foe.alive) return input;
  const cfg = {
    easy:   { react: 0.55, aggro: 0.35, blockP: 0.12, dmgMul: 0.7,  dashP: 0.05 },
    normal: { react: 0.30, aggro: 0.60, blockP: 0.28, dmgMul: 1.0,  dashP: 0.15 },
    hard:   { react: 0.15, aggro: 0.85, blockP: 0.45, dmgMul: 1.25, dashP: 0.30 },
  }[difficulty] || { react: 0.30, aggro: 0.60, blockP: 0.28, dmgMul: 1.0, dashP: 0.15 };
  state.thinkT -= dt;
  const dx = foe.pos.x - me.pos.x;
  const dz = foe.pos.z - me.pos.z;
  const dist = Math.hypot(dx, dz);
  const nx = dist > 0.01 ? dx / dist : 0;
  const nz = dist > 0.01 ? dz / dist : 0;

  if (state.thinkT <= 0) {
    state.thinkT = cfg.react;
    const roll = Math.random();
    if (dist > ATTACK_RANGE + 0.4) {
      // approach, sometimes dash in or strafe
      if (roll < cfg.dashP && me.dashCd <= 0 && dist < 9) state.mode = 'dash';
      else state.mode = 'approach';
      state.modeT = 0.4 + Math.random() * 0.5;
    } else {
      // in range: attack, block, or back off
      if (foe.attack && roll < cfg.blockP) { state.mode = 'block'; state.modeT = 0.35; }
      else if (roll < cfg.aggro) { state.mode = Math.random() < 0.65 ? 'light' : 'heavy'; state.modeT = 0.2; }
      else if (me.hp < 30 && roll < 0.5) { state.mode = 'retreat'; state.modeT = 0.6; }
      else { state.mode = 'strafe'; state.modeT = 0.5; state.strafeDir = Math.random() < 0.5 ? -1 : 1; }
    }
    // use a full meter flip when the foe is near an edge
    if (me.meter >= 100 && me.flipCd <= 0 && dist < 6) state.wantFlip = true;
  }
  if (state.modeT > 0) state.modeT -= dt;

  switch (state.mode) {
    case 'approach':
      input.mx = nx; input.mz = nz;
      me.faceFoe(foe);
      break;
    case 'dash':
      input.mx = nx; input.mz = nz;
      input.dash = true;
      me.faceFoe(foe);
      state.mode = 'approach';
      break;
    case 'light':
      input.light = true;
      me.faceFoe(foe);
      break;
    case 'heavy':
      input.heavy = true;
      me.faceFoe(foe);
      break;
    case 'block':
      input.block = true;
      me.faceFoe(foe);
      break;
    case 'retreat':
      input.mx = -nx; input.mz = -nz;
      me.faceFoe(foe);
      break;
    case 'strafe': {
      // circle the foe
      input.mx = -nz * state.strafeDir;
      input.mz = nx * state.strafeDir;
      me.faceFoe(foe);
      break;
    }
    default:
      input.mx = nx; input.mz = nz;
      me.faceFoe(foe);
  }
  if (state.wantFlip) { input.flip = true; state.wantFlip = false; }
  // store the damage multiplier on the fighter for the match to apply
  me._dmgMul = cfg.dmgMul;
  return input;
}

export class Match {
  constructor(opts) {
    this.mode = opts.mode;             // 'cpu' or '2p'
    this.difficulty = opts.difficulty || 'normal';
    this.fighters = [
      new Fighter({ id: 0, name: 'FERRO', color: 0xff7a1a, x: -6, z: 0, yaw: Math.PI / 2 }),
      new Fighter({ id: 1, name: opts.mode === '2p' ? 'COBALT' : 'SLAG', color: 0x19c37d, x: 6, z: 0, yaw: -Math.PI / 2 }),
    ];
    if (opts.mode === 'cpu') this.fighters[1].color = 0x3a86ff;
    this.wins = [0, 0];
    this.round = 1;
    this.timer = ARENA.roundTime;
    this.phase = 'intro';              // intro | fight | roundEnd | matchEnd
    this.phaseT = 0;
    this.gravityDir = 1;
    this.flipTimer = ARENA.flipInterval;
    this.winner = -1;                  // round winner index
    this.matchWinner = -1;
    this.timeScale = 1;
    this.slowT = 0;                    // KO slow-mo timer (real seconds)
    this.aiState = { thinkT: 0, mode: 'approach', modeT: 0, strafeDir: 1, wantFlip: false };
    this.events = [];                  // { type, ... } consumed by the visuals layer
  }

  startRound() {
    this.fighters[0].reset(-6, 0, Math.PI / 2);
    this.fighters[1].reset(6, 0, -Math.PI / 2);
    this.timer = ARENA.roundTime;
    this.phase = 'intro';
    this.phaseT = 1.2;
    this.gravityDir = 1;
    this.flipTimer = ARENA.flipInterval;
    this.winner = -1;
    this.timeScale = 1;
    this.slowT = 0;
    this.events.push({ type: 'roundStart', round: this.round });
  }

  flipGravity(manual) {
    this.gravityDir *= -1;
    this.flipTimer = ARENA.flipInterval;
    for (const f of this.fighters) {
      f.justFlipped = true;
      f.flipCd = FLIP_COOLDOWN;
      f.onGround = false;
    }
    this.events.push({ type: 'flip', manual: !!manual });
  }

  update(dt, input0, input1) {
    // KO slow-mo lasts one real second, then normal speed resumes
    if (this.slowT > 0) { this.slowT -= dt; if (this.slowT <= 0) this.timeScale = 1; }
    dt *= this.timeScale;
    if (this.phase === 'intro') {
      this.phaseT -= dt;
      if (this.phaseT <= 0) { this.phase = 'fight'; this.events.push({ type: 'fight' }); }
      return;
    }
    if (this.phase === 'roundEnd' || this.phase === 'matchEnd') {
      this.phaseT -= dt;
      if (this.phaseT <= 0) {
        if (this.phase === 'matchEnd') return;
        this.round += 1;
        this.startRound();
      }
      return;
    }
    // phase === 'fight'
    this.timer -= dt;
    this.flipTimer -= dt;
    if (this.flipTimer <= 0) this.flipGravity(false);

    const f0 = this.fighters[0];
    const f1 = this.fighters[1];

    // manual flip on a full meter
    if (input0.flip && f0.meter >= 100 && f0.flipCd <= 0) { this.flipGravity(true); f0.meter = 0; }
    if (input1.flip && f1.meter >= 100 && f1.flipCd <= 0) { this.flipGravity(true); f1.meter = 0; }

    // CPU input for fighter 1 in cpu mode
    let in1 = input1;
    if (this.mode === 'cpu') in1 = aiInput(f1, f0, dt, this.difficulty, this.aiState);

    f0.update(dt, input0, this.gravityDir, f1);
    f1.update(dt, in1, this.gravityDir, f0);

    // KO / timeout
    if (!f0.alive || !f1.alive) {
      this.endRound(!f0.alive ? 1 : 0);
    } else if (this.timer <= 0) {
      this.timer = 0;
      if (f0.hp === f1.hp) {
        // draw: replay the round
        this.events.push({ type: 'draw' });
        this.startRound();
      } else {
        this.endRound(f0.hp > f1.hp ? 0 : 1);
      }
    }
  }

  endRound(winnerIdx) {
    this.winner = winnerIdx;
    this.wins[winnerIdx] += 1;
    this.timeScale = 0.35; // KO slow-mo
    this.slowT = 1.0;
    this.events.push({ type: 'ko', winner: winnerIdx });
    if (this.wins[winnerIdx] >= ARENA.roundsToWin) {
      this.matchWinner = winnerIdx;
      this.phase = 'matchEnd';
      this.phaseT = 2.2;
      this.events.push({ type: 'matchEnd', winner: winnerIdx });
    } else {
      this.phase = 'roundEnd';
      this.phaseT = 2.0;
      this.events.push({ type: 'roundEnd', winner: winnerIdx });
    }
  }
}

// --- Adaptive render-quality ladder (pure, headless-testable) ----------------
// q: { step, lowT, highT } — mutated in place. Returns true when the step
// changed (caller applies it via applyQuality).
// Step down after ~1 s below 45 FPS (the jam's 45 FPS bar and the HUD's
// own good/bad line); step back up only after ~3 s above 55 FPS, so it
// never flickers. The 45-55 band only DECAYS the low timer instead of
// resetting it: the old rule stepped down only below 30 FPS and reset the
// low timer on any window at 30+ FPS, so a marginal 32-55 FPS run on a
// software rasteriser never stepped down at all.
export function updateQuality(fps, q, maxStep) {
  if (fps < 45) {
    q.lowT += 0.5; q.highT = 0;
    if (q.lowT >= 1.0 && q.step < maxStep) {
      q.step += 1; q.lowT = 0; return true;
    }
  } else if (fps > 55) {
    q.highT += 0.5;
    q.lowT = Math.max(0, q.lowT - 0.25);
    if (q.highT >= 3.0 && q.step > 0) {
      q.step -= 1; q.highT = 0; return true;
    }
  } else {
    q.lowT = Math.max(0, q.lowT - 0.25);
    q.highT = 0;
  }
  return false;
}

// --- Camera frame (pure, headless-testable) ---------------------------------
// Where the camera should be and look, given the fighters' positions and the
// gravity direction. The camera stays on the sky side of the fighters and
// looks at their body centre, so it tracks them through a gravity flip
// instead of snapping to a surface while they are still falling.
// state: { az, upSmooth } — mutated (eased azimuth, eased up factor).
// Returns { pos: {x,y,z}, look: {x,y,z}, roll }.
export function computeCameraFrame(p0, p1, gravityDir, state, dt) {
  const midX = (p0.x + p1.x) / 2;
  const midY = (p0.y + p1.y) / 2;
  const midZ = (p0.z + p1.z) / 2;
  const upTarget = gravityDir > 0 ? 1 : -1;
  // THE CAMERA NEVER ROLLS. Its up-vector stays world-up (level) through
  // the whole flip: the old build rolled the camera 180 deg on a flip
  // (roll target PI) and the transition swept through diagonal angles —
  // the re-test's ~20-30 deg tilt. What flips is the world (fighters
  // stand on the ceiling, upside down in frame); the camera stays level
  // and glides to the other side. Ease the up factor so the camera
  // height sweeps across the flip (~1 s, in step with the fighters'
  // fall) instead of teleporting 6 units the frame gravity reverses.
  if (state.upSmooth === undefined) state.upSmooth = upTarget;
  state.upSmooth += (upTarget - state.upSmooth) * Math.min(1, dt * 3);
  const up = state.upSmooth;
  // separation axis (fighter 0 -> fighter 1) on XZ
  const sepX = p1.x - p0.x, sepZ = p1.z - p0.z;
  const sep = Math.hypot(sepX, sepZ);
  const sx = sep > 0.01 ? sepX / sep : 0;
  const sz = sep > 0.01 ? sepZ / sep : 1;
  // SIDE-ON BLEND. Behind fighter 0 (camera looking along the separation
  // axis) the near fighter is (dist - sep/2) from the lens — at a wide
  // split the arena wall caps the distance and the near fighter ends up
  // a unit from the lens, out of frame (round-3 probe: worst NDC 5.45 at
  // sep 28). So as the split widens the camera swings side-on, where the
  // separation maps to horizontal screen space (the wide axis) and both
  // fighters fit: 0 = behind fighter 0, 1 = fully side-on.
  const sideW = clamp((sep - 10) / 12, 0, 1);
  // pull back as the fighters separate. Behind, the lens needs clearance
  // (dist - sep/2) from the near fighter; side-on it needs only the
  // horizontal span, so the clearance blends down with the angle.
  const clearance = 6 * (1 - sideW) + 2 * sideW;
  const wantDist = Math.max(9 + Math.min(12, Math.max(0, sep - 4) * 0.9), sep / 2 + clearance);
  // room in a direction from the midpoint before hitting the camera
  // square (+/-15 in x/z)
  const room = (nx, nz) => {
    let m = Infinity;
    if (Math.abs(nx) > 1e-6) m = Math.min(m, nx > 0 ? (ARENA.half - 2 - midX) / nx : (-ARENA.half + 2 - midX) / nx);
    if (Math.abs(nz) > 1e-6) m = Math.min(m, nz > 0 ? (ARENA.half - 2 - midZ) / nz : (-ARENA.half + 2 - midZ) / nz);
    return m;
  };
  // --- desired offset direction ---
  let dx, dz;
  if (sep >= 2) {
    // side direction: perpendicular to the separation axis. Pick the side
    // with more room (re-picked freely while side-on weight is ~0, latched
    // with hysteresis once it matters, so it never flickers).
    const nPos = [-sz, sx], nNeg = [sz, -sx];
    const roomPos = room(nPos[0], nPos[1]);
    const roomNeg = room(nNeg[0], nNeg[1]);
    if (state.side === undefined || sideW < 0.05) {
      state.side = roomPos >= roomNeg ? 1 : -1;
    } else if (sideW > 0.3) {
      const cur = state.side > 0 ? roomPos : roomNeg;
      const other = state.side > 0 ? roomNeg : roomPos;
      if (other > cur + 4) state.side = -state.side;
    }
    const n = state.side > 0 ? nPos : nNeg;
    // blended camera offset direction: behind (-s) at small splits,
    // side-on (n) at wide splits. Renormalised; the azimuth ease below
    // swings the camera smoothly between them.
    dx = -sx * (1 - sideW) + n[0] * sideW;
    dz = -sz * (1 - sideW) + n[1] * sideW;
  } else {
    // fighters on top of each other: the separation axis is noise, so
    // freeze the last good direction instead of spinning the camera
    // (the old code chased a jumping target and wound the azimuth round
    // four full turns — probe: az -24.06, camera inside a fighter).
    const la = state.lastAz !== undefined ? state.lastAz : Math.atan2(-sx, -sz);
    dx = Math.sin(la); dz = Math.cos(la);
  }
  // CENTRE BLEND. If the desired direction has no room (fighters at a
  // wall, camera wedged a unit from the lens — probe worst frames: NDC
  // 3.6-10.3, camera 1-2 units from the fighters), swing toward the
  // arena centre, where the room is. Weight grows as the room runs out.
  const dl0 = Math.hypot(dx, dz) || 1;
  dx /= dl0; dz /= dl0;
  let desiredAz = Math.atan2(dx, dz);
  const cx = -midX, cz = -midZ;
  const cl = Math.hypot(cx, cz);
  if (cl > 0.01) {
    const roomHere = room(dx, dz);
    const centerW = clamp(1 - roomHere / wantDist, 0, 1);
    if (centerW > 0) {
      // blend ANGLES (shortest arc), not vectors: when the behind/side
      // direction and the centre direction nearly oppose, a vector blend
      // cancels to a garbage direction (probe: camera wedged at a wall
      // with the fighters 2.5 units from the lens); an angle blend
      // rotates cleanly toward the roomy side
      const centerAz = Math.atan2(cx / cl, cz / cl);
      let da = centerAz - desiredAz;
      while (da > Math.PI) da -= Math.PI * 2;
      while (da < -Math.PI) da += Math.PI * 2;
      desiredAz += da * centerW;
    }
  }
  state.lastAz = desiredAz;
  // ease the azimuth along the circle (shortest arc) instead of cutting
  // straight across: the old position lerp swung the camera THROUGH the
  // fighters when they crossed, and at the fighters' own height a fighter
  // could pass within a unit of the lens (NDC off the chart). The azimuth
  // ease is the smoothing — the returned position is final, do NOT lerp it.
  // Ease FASTER when the camera is currently wedged (no room in the eased
  // direction) so it swings to the roomy side in ~0.15 s instead of
  // lingering a unit from the fighters.
  if (state.az === undefined) state.az = desiredAz;
  const easedRoom = room(Math.sin(state.az), Math.cos(state.az));
  const rate = easedRoom < wantDist ? 20 : 5;
  let d = desiredAz - state.az;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  state.az += d * Math.min(1, dt * rate);
  // keep the angle bounded (it legitimately accumulates when the fighters
  // circle, but sin/cos are periodic — normalise for sanity)
  if (state.az > Math.PI) state.az -= Math.PI * 2;
  else if (state.az < -Math.PI) state.az += Math.PI * 2;
  // ray-clamp: the camera must stay inside the arena square, but clamp
  // ALONG the azimuth ray, not per axis — the old per-axis clamp could
  // collapse the camera onto (or past) the near fighter when the midpoint
  // sat near a wall, putting a fighter behind the lens and out of frame.
  const ox = Math.sin(state.az), oz = Math.cos(state.az);
  // room() can go negative when the midpoint is already outside the
  // camera square in the ray direction (fighters can stand at +/-16.1
  // while the camera square is +/-15) — floor it so the camera still
  // sits on the correct side of the midpoint, looking back at the fight.
  const maxDist = Math.max(2, room(ox, oz));
  const dist = Math.min(wantDist, maxDist);
  // near-level view: the camera sits ~3 units toward the sky from the
  // fighters' body centre. (An earlier round raised the camera when the
  // arena could not give the wanted distance, but the probe showed that
  // backfires when the camera is close to a compact group — it steepens
  // the view and pushes the near fighter's feet out of frame. The
  // side-on blend, centre blend and wide FOV now handle the close cases.)
  const height = 3.0;
  const pos = {
    x: midX + ox * dist,
    // near the fighters' body-centre height, NOT 5 units toward the sky:
    // a steep look up/down after a flip maps the fighters' depth
    // separation onto vertical screen space and pushes the near fighter
    // out of the frame. A near-level view keeps both fighters framed at
    // any separation (except the forced-close case above, where the
    // height compensation above takes over).
    y: clamp(midY + up * height, 2.0, ARENA.ceilY - 2.0),
    z: midZ + oz * dist,
  };
  // look at the fighters' body centre, where they actually are right now
  const look = { x: midX, y: midY + up * 1.15, z: midZ };
  // WIDE FOV at wide splits: the horizontal span (sep, side-on) needs a
  // wider lens than 58 deg or the far fighter's corner clips (round-3
  // probe: NDC 1.03 at sep 28). Sized from the span/distance ratio with
  // a 15% margin, at the 16:9 design aspect; 58 deg otherwise.
  // Also widen a touch mid-flip, when the bodies are tumbling toward /
  // away from the lens — gives the sweep room instead of clipping a limb.
  const spanNeed = ((sep / 2 + 1) / Math.max(1, dist)) * 1.15;
  const wideFov = 2 * Math.atan(spanNeed / (16 / 9)) * 180 / Math.PI;
  const tumbleFov = 58 + 10 * (1 - Math.abs(up));
  const fov = Math.max(58, wideFov, tumbleFov);
  return { pos, look, roll: 0, fov };
}
