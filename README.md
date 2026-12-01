# Ironfall Arena

A 3D arena fighter for OpenGame. First to 3 rounds wins. Gravity reverses every 10 seconds — and on a full meter — so fighters fall to the ceiling and keep fighting upside down.

- **Engine:** Three.js (vendored locally as `three.module.js`, no CDN, no network at runtime)
- **Modes:** Vs CPU (Easy / Normal / Hard) and local 2-player on one keyboard
- **Combat:** light/heavy attacks, block, dash with i-frames, jump, gravity-flip meter, spike strips on floor and ceiling
- **Rounds:** best of 5, 60-second timer, KO slow-mo, rematch

## Controls

| Action | Player 1 | Player 2 (local) |
|---|---|---|
| Move | WASD | Arrow keys |
| Jump | Space | Enter |
| Light attack | J | , |
| Heavy attack | K | . |
| Dash | L | / |
| Block (hold) | Shift | Right Shift |
| Gravity flip (full meter) | E | 0 |

Esc / P — pause · M — mute · Enter — quick start (Vs CPU Normal)

## Files

- `index.html` — page shell, HUD, menus
- `game.js` — renderer, arena, fighter visuals, input, HUD, audio, camera
- `sim.js` — headless-safe simulation (fighters, physics, combat, AI, rounds)
- `three.module.js` — Three.js r180, vendored
- `style.css` — HUD and menu styling

## Run locally

```bash
python3 -m http.server 8138
# open http://localhost:8138/
```

## OpenGame

```bash
opengame check . --build --json
```

Built fresh for OpenGame by Joshua Owoade (Jozzy001). MIT licence.
