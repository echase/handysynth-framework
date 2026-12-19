// handysynth-foundation/lumini.js
/**
 * Lumini v0.5.0 — bare-bones WebGL fluid feedback layer for HandySynth.
 *
 * Input-agnostic: any driver (MediaPipe hand/head, mouse, program code) calls
 *   lum.splat(x, y, dx, dy, color, radius)   // screen-space, top-left, y DOWN
 *       radius optional per-splat override (v0.3.0), preset SPLAT_RADIUS units
 *   lum.setContainment({x, y, r, feather?})  // circular vessel; null disables (v0.4.0)
 * Recipes (R1 wake trails, R2 pluck bursts, R3 sustain bleed, R5 loudness
 * turbulence, R16 idle breathing) are host-side choreography documented in the
 * Lumini Recipe Book; R16 is internal. See spec 2026-07-07.
 *
 * Mount opts (v0.5.0), all optional and defaulting to v0.4.1-identical
 * behavior — upstreamed from the pulling-cliff v0.12b field fork:
 *   opts.opacity       canvas CSS opacity, 0..1. Default 1.
 *   opts.heatRampCap   caps heatColor()'s top end so it never reaches white.
 *                      Default 1 (uncapped); mellow preset uses 0.55.
 *   opts.idleEmitters  count of R16 idle-breathing emitters. Default 3;
 *                      mellow preset uses 1 (softer seed + gain, see PRESETS).
 *   opts.hubScale      multiplier on hubConfig()'s energy/grit scaling.
 *                      Default 1; mellow preset uses 0.5.
 *   preset: 'mellow'   bundles all of the above plus a softened classic GL
 *                      config (SPLAT_FORCE 4500, BLOOM_THRESHOLD 0.7). Any
 *                      opt above still overrides the preset's value.
 *
 * v0.6.0 low-res readback (additive; nothing is allocated until first use):
 *   opts.sampleGrid    cells per side of the readback grid. Default 32.
 *   opts.sampleEvery   refresh the grid every N frames. Default 8 (P1 measurement: ~1.9 ms per sample in Chrome M1).
 *   opts.sampleMode    'auto' (async PBO+fence on WebGL2) | 'sync'. Default 'auto'.
 *   lum.sampleVelocity()        -> { w, h, vx, vy, age }  (Float32Array grids,
 *                                  row-major, row 0 = TOP; px/s, y down; age =
 *                                  frames since capture, Infinity before first)
 *   lum.sampleDye(x, y)         -> 0..1, bilinear
 *   lum.sampleVelocityAt(x, y)  -> { vx, vy } px/s, bilinear
 *   Coordinates x, y are CSS px relative to the canvas top-left (y down).
 *
 * Single-file variants inline a pinned copy (ADR 009): record the pin in the
 * variant changelog heading, e.g. `(lumini v0.2.0)`.
 *
 * Fluid core: Pavel Dobryakov's WebGL-Fluid-Simulation (MIT), lifted from
 * Lumora v0.35b. MacCormack advection dropped in v1.
 */

export const LUMINI_VERSION = '0.6.0';

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// ---------------------------------------------------------------------------
// v0.6.0 low-res readback — pure helpers (no GL; unit-tested in node)
// ---------------------------------------------------------------------------

/** Velocity clamp of the readback codec, in sim units (velocity-texture texels/s). */
export const SAMPLE_VEL_LIMIT = 1024;

const _q12 = (v, limit) =>
  Math.floor(2048 + Math.max(-1, Math.min(1, v / limit)) * 2047 + 0.5);

/**
 * 12+12+8 pack of one cell into 4 bytes [R,G,B,A]:
 * R = vx hi8, G = vy hi8, B = (vx lo4)<<4 | (vy lo4), A = dye*255.
 * q = 2048 + round(clamp(v/limit,-1,1)*2047) (so 0 packs exactly to 2048).
 * Mirrors the GLSL in the sample pack pass.
 */
export function packVel(vx, vy, dye = 0, limit = SAMPLE_VEL_LIMIT) {
  const qx = _q12(vx, limit), qy = _q12(vy, limit);
  return [qx >> 4, qy >> 4, ((qx & 15) << 4) | (qy & 15),
    Math.round(clamp01(dye) * 255)];
}

/** Inverse of packVel → { vx, vy, dye } (sim units; dye 0..1). */
export function unpackVel(r, g, b, a, limit = SAMPLE_VEL_LIMIT) {
  const qx = (r << 4) | (b >> 4), qy = (g << 4) | (b & 15);
  return {
    vx: (qx - 2048) / 2047 * limit,
    vy: (qy - 2048) / 2047 * limit,
    dye: a / 255,
  };
}

/**
 * Decode a row-major RGBA8 readback (GL row 0 = bottom) into top-first
 * Float32Array grids. Rows are flipped once and the y axis negated once.
 * `sx`/`sy` scale sim units to screen px/s (css px per velocity texel).
 */
export function decodeGrid(bytes, n, sx, sy, outVx, outVy, outDye, limit = SAMPLE_VEL_LIMIT) {
  for (let jGL = 0; jGL < n; jGL++) {
    const row = (n - 1 - jGL) * n;
    for (let i = 0; i < n; i++) {
      const k = (jGL * n + i) * 4;
      const qx = (bytes[k] << 4) | (bytes[k + 2] >> 4);
      const qy = (bytes[k + 1] << 4) | (bytes[k + 2] & 15);
      outVx[row + i] = (qx - 2048) / 2047 * limit * sx;
      outVy[row + i] = -((qy - 2048) / 2047 * limit) * sy;
      outDye[row + i] = bytes[k + 3] / 255;
    }
  }
}

/**
 * Bilinear lookup in a w×h row-major grid. (u, v) are normalized 0..1 over the
 * full extent (u left→right, v top→bottom); cell centres sit at (i+0.5)/w.
 * Out-of-range coordinates clamp to the edge cell.
 */
export function bilinear(arr, w, h, u, v) {
  const fx = Math.max(0, Math.min(w - 1, u * w - 0.5));
  const fy = Math.max(0, Math.min(h - 1, v * h - 0.5));
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
  const tx = fx - x0, ty = fy - y0;
  const top = arr[y0 * w + x0] * (1 - tx) + arr[y0 * w + x1] * tx;
  const bot = arr[y1 * w + x0] * (1 - tx) + arr[y1 * w + x1] * tx;
  return top * (1 - ty) + bot * ty;
}

/** True on frames where the readback pass should run (every `every` frames, incl. frame 0). */
export function shouldRefresh(frame, every) {
  return every <= 1 || frame % every === 0;
}

/** Resolve the sample* mount opts (defaults: grid 32, every 4, mode 'auto'). */
export function resolveSampleOpts(opts = {}) {
  const grid = Math.max(4, Math.min(128, Math.floor(opts.sampleGrid ?? 32)));
  const every = Math.max(1, Math.floor(opts.sampleEvery ?? 8));
  return { grid, every, mode: opts.sampleMode === 'sync' ? 'sync' : 'auto' };
}

/**
 * Pure mount config resolver (extracted from mount() unchanged in v0.6.0).
 * Never reads sample* opts — sampling can't alter the GL config.
 */
export function resolveMountConfig(opts = {}) {
  const preset = PRESETS[opts.preset] || PRESETS.classic;
  return { ...preset, PAUSED: false };
}

export class OneEuro {
  constructor(mincutoff = 1.0, beta = 0.007, dcutoff = 1.0) {
    this.mincutoff = mincutoff; this.beta = beta; this.dcutoff = dcutoff;
    this.xPrev = null; this.dxPrev = 0; this.started = false;
  }
  _alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }
  filter(x, dt) {
    if (!this.started) { this.started = true; this.xPrev = x; this.dxPrev = 0; return x; }
    const dx = (x - this.xPrev) / dt;
    const aD = this._alpha(this.dcutoff, dt);
    const dxHat = aD * dx + (1 - aD) * this.dxPrev;
    const cutoff = this.mincutoff + this.beta * Math.abs(dxHat);
    const a = this._alpha(cutoff, dt);
    const xHat = a * x + (1 - a) * this.xPrev;
    this.xPrev = xHat; this.dxPrev = dxHat;
    return xHat;
  }
  reset() { this.started = false; }
}

// Ember base hue (indigo-violet) ramping to hot near-white. heatRampCap
// (v0.5.0) scales the ramp's top end down from white toward a deep violet —
// the pulling-cliff v0.12b field fork used 0.55 so the medium never flashes
// hot. Default 1 (uncapped) reproduces v0.4.1 exactly.
export function heatColor(t, heatRampCap = 1) {
  const u = clamp01(t) * clamp01(heatRampCap);
  return {
    r: 0.10 + 0.85 * u,
    g: 0.04 + 0.70 * u * u,
    b: 0.22 + 0.65 * u,
  };
}

// Asymmetric one-pole: fast attack (~30 ms at 0.5/frame), slower release
// (~250 ms at 0.06/frame). Envelopes are smoothed; events (R2) never are.
export function smoothEnergy(prev, target, attack, release) {
  const t = clamp01(target);
  const coef = t > prev ? attack : (release ?? attack);
  return clamp01(prev + (t - prev) * coef);
}

// Sound-gated hub (R5): energy = transient loudness, grit = sustained drive
// baseline. Dissipation is deliberately absent — audio injects energy, the
// fluid owns its decay; constant dissipation reads as breathing. hubScale
// (v0.5.0) scales the energy/grit contribution only (baseCurl/baseBloom pass
// through untouched) — the pulling-cliff v0.12b field fork ran this roughly
// halved (0.5) for a mellower response. Default 1 reproduces v0.4.1 exactly.
export function hubConfig(energy, grit, baseCurl, baseBloom, hubScale = 1) {
  return {
    CURL: baseCurl + clamp01(grit) * 8 * hubScale + clamp01(energy) * 30 * hubScale,
    BLOOM_INTENSITY: baseBloom + clamp01(energy) * 0.65 * hubScale,
  };
}

export function screenToGL(x, y, dx, dy) {
  return { x, y: 1 - y, dx, dy: -dy };
}

// Callers pass velocity in units/sec; the Dobryakov core was tuned for
// per-frame deltas (Lumora: tip.x - prev.x, no /dt). VEL_TO_DELTA converts
// at a 60 fps reference so SPLAT_FORCE keeps its Lumora-calibrated meaning.
export const VEL_TO_DELTA = 1 / 60;

export function splatMomentum(v, force) {
  return v * force * VEL_TO_DELTA;
}

// Per-splat radius override (v0.3.0): explicit positive radius wins,
// anything falsy/non-positive falls back to the preset SPLAT_RADIUS.
export function resolveSplatRadius(radius, fallback) {
  return radius > 0 ? radius : fallback;
}

// ── R16 idle breathing (v0.5.0 idleEmitters opt) ─────────────────────────
// Stock seed pool: 3 independent Lissajous emitters. opts.idleEmitters lets
// a host run fewer (the pulling-cliff v0.12b fork ran a single, differently
// seeded emitter via the mellow preset's own idleEmitterSeeds — see PRESETS).
export const STOCK_IDLE_EMITTERS = Object.freeze([
  { fx: 0.7, fy: 1.1, phase: 0.0, rate: 0.08, t: 0.0 },
  { fx: 1.3, fy: 0.6, phase: 2.1, rate: 0.06, t: 10.0 },
  { fx: 0.5, fy: 0.9, phase: 4.2, rate: 0.10, t: 20.0 },
]);

// Slice (never pad) a seed pool down to `count` active emitters. Omitted/
// out-of-range count falls back to the whole pool (v0.4.1-identical: 3).
export function resolveIdleEmitters(count, pool = STOCK_IDLE_EMITTERS) {
  const n = Number.isInteger(count) && count >= 0 ? count : pool.length;
  return pool.slice(0, n);
}

// One emitter's Lissajous position + damped velocity for this tick's `t`.
// gain scales velocity amplitude, heatMax caps the ember-tint input fed to
// heatColor() — both softened by the mellow preset. Pure: no Math.random,
// no clock reads; `e.t` is advanced by the caller before this runs.
export function idleEmitterTick(e, idleFade, gain = { vx: 0.18, vy: 0.15 }, heatMax = 0.15) {
  return {
    x: 0.5 + 0.35 * Math.sin(e.t * e.fx),
    y: 0.5 + 0.30 * Math.sin(e.t * e.fy + e.phase),
    dx: gain.vx * e.fx * Math.cos(e.t * e.fx) * idleFade,
    dy: gain.vy * e.fy * Math.cos(e.t * e.fy + e.phase) * idleFade,
    heat: heatMax * idleFade,
  };
}

// ── Circular containment (v0.4.0) ────────────────────────────────────────
// Analytic circle wall: velocity loses its outward-normal component in a
// feather band inside the rim (slip wall) and is hard-damped outside; the
// display pass masks dye at the same rim. Pure math here is mirrored 1:1
// by containShader — change both together or not at all.

// Signed distance (negative inside) + outward unit normal, in
// aspect-corrected UV space (x pre-scaled by aspect so circles stay round).
export function circleSDF(px, py, cx, cy, r, aspect) {
  const dx = (px - cx) * aspect;
  const dy = py - cy;
  const len = Math.hypot(dx, dy);
  return {
    d: len - r,
    nx: len > 1e-5 ? dx / len : 0,
    ny: len > 1e-5 ? dy / len : 0,
  };
}

// Slip-wall correction on aspect-corrected velocity. Inward flow is never
// blocked; tangential flow survives the wall (fluid slides along the rim).
export function containVelocity(vx, vy, d, nx, ny, feather) {
  if (d > 0) return { vx: vx * 0.05, vy: vy * 0.05 };        // strictly outside: kill
                                                             // (d===0 is the rim → slip-wall below)
  const wall = Math.min(1, Math.max(0, 1 + d / feather));     // 0 deep → 1 at rim
  if (wall === 0) return { vx, vy };
  const outward = vx * nx + vy * ny;
  if (outward <= 0) return { vx, vy };
  return { vx: vx - nx * outward * wall, vy: vy - ny * outward * wall };
}

export const PRESETS = {
  classic: Object.freeze({
    SIM_RESOLUTION: 128, DYE_RESOLUTION: 1024,
    DENSITY_DISSIPATION: 1.0, VELOCITY_DISSIPATION: 0.28,
    PRESSURE: 0.8, PRESSURE_ITERATIONS: 20, CURL: 8,
    SPLAT_RADIUS: 0.20, SPLAT_FORCE: 6000,
    BLOOM: true, BLOOM_ITERATIONS: 8, BLOOM_INTENSITY: 0.35, BLOOM_THRESHOLD: 0.6,
    SUNRAYS: false,
  }),
  ember: Object.freeze({
    SIM_RESOLUTION: 64, DYE_RESOLUTION: 512,
    DENSITY_DISSIPATION: 1.4, VELOCITY_DISSIPATION: 0.4,
    PRESSURE: 0.8, PRESSURE_ITERATIONS: 12, CURL: 6,
    SPLAT_RADIUS: 0.25, SPLAT_FORCE: 6000,
    BLOOM: false, BLOOM_ITERATIONS: 8, BLOOM_INTENSITY: 0.35, BLOOM_THRESHOLD: 0.6,
    SUNRAYS: false,
  }),
  // v0.5.0: upstreams the pulling-cliff v0.12b field fork. GL fields are
  // classic with SPLAT_FORCE/BLOOM_THRESHOLD softened; the non-GL fields
  // below (Lumini.mount() reads these, the fluid core never does) carry the
  // rest of the fork's tuning so `preset: 'mellow'` reproduces the whole
  // look in one opt. Any matching top-level mount opt still overrides these.
  mellow: Object.freeze({
    SIM_RESOLUTION: 128, DYE_RESOLUTION: 1024,
    DENSITY_DISSIPATION: 1.0, VELOCITY_DISSIPATION: 0.28,
    PRESSURE: 0.8, PRESSURE_ITERATIONS: 20, CURL: 8,
    SPLAT_RADIUS: 0.20, SPLAT_FORCE: 4500,
    BLOOM: true, BLOOM_ITERATIONS: 8, BLOOM_INTENSITY: 0.35, BLOOM_THRESHOLD: 0.7,
    SUNRAYS: false,
    heatRampCap: 0.55,
    hubScale: 0.5,
    idleEmitters: 1,
    idleEmitterSeeds: [{ fx: 0.42, fy: 0.31, phase: 1.3, rate: 0.05, t: 0.0 }],
    idleEmitterGain: { vx: 0.07, vy: 0.06 },
    idleEmitterHeat: 0.10,
  }),
};

// ─────────────────────────────────────────────────────────────────────────
// GL fluid core (Task 2) — lifted from Lumora v0.35b, MacCormack + TRANSPARENT
// dropped. See PR/commit for the copy manifest (v0.35b line ranges).
// ─────────────────────────────────────────────────────────────────────────
// Fluid core: Pavel Dobryakov's WebGL-Fluid-Simulation (MIT), lifted verbatim
// (with MacCormack advection and TRANSPARENT dropped) from Lumora v0.35b's
// inlined copy. Original header (Lumora v0.35b lines 707-711):
//   WebGL fluid simulation by Pavel Dobryakov (MIT)
//   Adapted for Lumora (HandySynth variant):
//     - GUI/dat.gui, promo popup, Google Analytics, mouse/touch/keyboard input removed
//     - API exposed via window.FLUID
// Lumini further drops: MacCormack advection, TRANSPARENT/checkerboard path,
// pointer/mouse-input structs (pointers[]/splatStack/splatPointer/multipleSplats),
// and window.FLUID (replaced by createFluid()/Lumini.mount() below).
//
// Fills config keys the fluid core needs but PRESETS (Task 1) intentionally
// omits (they aren't part of the tunable per-preset surface). Values are
// Lumora's original defaults (v0.35b lines 746-775).
const DEFAULT_ENGINE_CONFIG = Object.freeze({
  SHADING: true,
  COLORFUL: false,
  COLOR_UPDATE_SPEED: 10,
  BACK_COLOR: { r: 0, g: 0, b: 4 },
  BLOOM_RESOLUTION: 256,
  BLOOM_SOFT_KNEE: 0.7,
  SUNRAYS_RESOLUTION: 196,
  SUNRAYS_WEIGHT: 1.0,
  VISCOSITY: 0,
  VISCOSITY_ITERATIONS: 20,
});

function createFluid(canvas, config) {
  config = { ...DEFAULT_ENGINE_CONFIG, ...config };
  let sampler = null; // v0.6.0 lazy readback; stays null unless sample* is called

  // clientWidth/Height are synchronous layout reads; polling them every frame
  // forces layout whenever anything dirtied styles. ResizeObserver updates the
  // cache asynchronously instead. (dPR still applied live in scaleByPixelRatio.)
  const _canvasSize = { w: canvas.clientWidth, h: canvas.clientHeight };
  new ResizeObserver(entries => {
      const r = entries[entries.length - 1].contentRect;
      _canvasSize.w = r.width;
      _canvasSize.h = r.height;
  }).observe(canvas);
  resizeCanvas();

  // Circular containment (v0.4.0): screen-space {x, y, r, feather} or null.
  // Stored in screen units; converted to GL UV at upload time so resize is free.
  let containment = null;
  function setContainment(c) {
      containment = c ? { feather: 0.02, ...c } : null;
      renderDirty = true;
  }

  const { gl, ext } = getWebGLContext(canvas);

  if (isMobile()) {
      config.DYE_RESOLUTION = 512;
      config.BLOOM_THRESHOLD = 0.8; // mobile: raise threshold so the prefilter touches fewer dim pixels
  }

function getWebGLContext (canvas) {
    const params = { alpha: true, depth: false, stencil: false, antialias: false, preserveDrawingBuffer: false };

    let gl = canvas.getContext('webgl2', params);
    const isWebGL2 = !!gl;
    if (!isWebGL2)
        gl = canvas.getContext('webgl', params) || canvas.getContext('experimental-webgl', params);

    let halfFloat;
    let supportLinearFiltering;
    if (isWebGL2) {
        gl.getExtension('EXT_color_buffer_float');
        supportLinearFiltering = gl.getExtension('OES_texture_float_linear');
    } else {
        halfFloat = gl.getExtension('OES_texture_half_float');
        supportLinearFiltering = gl.getExtension('OES_texture_half_float_linear');
    }

    gl.clearColor(0.0, 0.0, 0.0, 1.0);

    const halfFloatTexType = isWebGL2 ? gl.HALF_FLOAT : halfFloat.HALF_FLOAT_OES;
    let formatRGBA;
    let formatRG;
    let formatR;

    if (isWebGL2)
    {
        formatRGBA = getSupportedFormat(gl, gl.RGBA16F, gl.RGBA, halfFloatTexType);
        formatRG = getSupportedFormat(gl, gl.RG16F, gl.RG, halfFloatTexType);
        formatR = getSupportedFormat(gl, gl.R16F, gl.RED, halfFloatTexType);
    }
    else
    {
        formatRGBA = getSupportedFormat(gl, gl.RGBA, gl.RGBA, halfFloatTexType);
        formatRG = getSupportedFormat(gl, gl.RGBA, gl.RGBA, halfFloatTexType);
        formatR = getSupportedFormat(gl, gl.RGBA, gl.RGBA, halfFloatTexType);
    }

    return {
        gl,
        ext: {
            formatRGBA,
            formatRG,
            formatR,
            halfFloatTexType,
            supportLinearFiltering
        }
    };
}

function getSupportedFormat (gl, internalFormat, format, type)
{
    if (!supportRenderTextureFormat(gl, internalFormat, format, type))
    {
        switch (internalFormat)
        {
            case gl.R16F:
                return getSupportedFormat(gl, gl.RG16F, gl.RG, type);
            case gl.RG16F:
                return getSupportedFormat(gl, gl.RGBA16F, gl.RGBA, type);
            default:
                return null;
        }
    }

    return {
        internalFormat,
        format
    }
}

function supportRenderTextureFormat (gl, internalFormat, format, type) {
    let texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, 4, 4, 0, format, type, null);

    let fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);

    let status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    return status == gl.FRAMEBUFFER_COMPLETE;
}

function isMobile () {
    return /Mobi|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 0 && /Mac/.test(navigator.userAgent));
}

class Material {
    constructor (vertexShader, fragmentShaderSource) {
        this.vertexShader = vertexShader;
        this.fragmentShaderSource = fragmentShaderSource;
        this.programs = [];
        this.activeProgram = null;
        this.uniforms = [];
    }

    setKeywords (keywords) {
        let hash = 0;
        for (let i = 0; i < keywords.length; i++)
            hash += hashCode(keywords[i]);

        let program = this.programs[hash];
        if (program == null)
        {
            let fragmentShader = compileShader(gl.FRAGMENT_SHADER, this.fragmentShaderSource, keywords);
            program = createProgram(this.vertexShader, fragmentShader);
            this.programs[hash] = program;
        }

        if (program == this.activeProgram) return;

        this.uniforms = getUniforms(program);
        this.activeProgram = program;
    }

    bind () {
        gl.useProgram(this.activeProgram);
    }
}

class Program {
    constructor (vertexShader, fragmentShader) {
        this.uniforms = {};
        this.program = createProgram(vertexShader, fragmentShader);
        this.uniforms = getUniforms(this.program);
    }

    bind () {
        gl.useProgram(this.program);
    }
}

function createProgram (vertexShader, fragmentShader) {
    let program = gl.createProgram();
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
        console.trace(gl.getProgramInfoLog(program));

    return program;
}

function getUniforms (program) {
    let uniforms = [];
    let uniformCount = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < uniformCount; i++) {
        let uniformName = gl.getActiveUniform(program, i).name;
        uniforms[uniformName] = gl.getUniformLocation(program, uniformName);
    }
    return uniforms;
}

function compileShader (type, source, keywords) {
    source = addKeywords(source, keywords);

    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);

    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
        console.trace(gl.getShaderInfoLog(shader));

    return shader;
};

function addKeywords (source, keywords) {
    if (keywords == null) return source;
    let keywordsString = '';
    keywords.forEach(keyword => {
        keywordsString += '#define ' + keyword + '\n';
    });
    return keywordsString + source;
}


const baseVertexShader = compileShader(gl.VERTEX_SHADER, `
    precision highp float;

    attribute vec2 aPosition;
    varying vec2 vUv;
    varying vec2 vL;
    varying vec2 vR;
    varying vec2 vT;
    varying vec2 vB;
    uniform vec2 texelSize;

    void main () {
        vUv = aPosition * 0.5 + 0.5;
        vL = vUv - vec2(texelSize.x, 0.0);
        vR = vUv + vec2(texelSize.x, 0.0);
        vT = vUv + vec2(0.0, texelSize.y);
        vB = vUv - vec2(0.0, texelSize.y);
        gl_Position = vec4(aPosition, 0.0, 1.0);
    }
`);

const blurVertexShader = compileShader(gl.VERTEX_SHADER, `
    precision highp float;

    attribute vec2 aPosition;
    varying vec2 vUv;
    varying vec2 vL;
    varying vec2 vR;
    uniform vec2 texelSize;

    void main () {
        vUv = aPosition * 0.5 + 0.5;
        float offset = 1.33333333;
        vL = vUv - texelSize * offset;
        vR = vUv + texelSize * offset;
        gl_Position = vec4(aPosition, 0.0, 1.0);
    }
`);

const blurShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying vec2 vUv;
    varying vec2 vL;
    varying vec2 vR;
    uniform sampler2D uTexture;

    void main () {
        vec4 sum = texture2D(uTexture, vUv) * 0.29411764;
        sum += texture2D(uTexture, vL) * 0.35294117;
        sum += texture2D(uTexture, vR) * 0.35294117;
        gl_FragColor = sum;
    }
`);

const copyShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying highp vec2 vUv;
    uniform sampler2D uTexture;

    void main () {
        gl_FragColor = texture2D(uTexture, vUv);
    }
`);

const clearShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying highp vec2 vUv;
    uniform sampler2D uTexture;
    uniform float value;

    void main () {
        gl_FragColor = value * texture2D(uTexture, vUv);
    }
`);

const colorShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;

    uniform vec4 color;

    void main () {
        gl_FragColor = color;
    }
`);

const checkerboardShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    uniform sampler2D uTexture;
    uniform float aspectRatio;

    #define SCALE 25.0

    void main () {
        vec2 uv = floor(vUv * SCALE * vec2(aspectRatio, 1.0));
        float v = mod(uv.x + uv.y, 2.0);
        v = v * 0.1 + 0.8;
        gl_FragColor = vec4(vec3(v), 1.0);
    }
`);

const displayShaderSource = `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    varying vec2 vL;
    varying vec2 vR;
    varying vec2 vT;
    varying vec2 vB;
    uniform sampler2D uTexture;
    uniform sampler2D uBloom;
    uniform sampler2D uSunrays;
    uniform sampler2D uDithering;
    uniform vec2 ditherScale;
    uniform vec2 texelSize;
    uniform float uContain;      // 0 off / 1 on
    uniform vec4 uContainC;      // center.xy (GL UV), radius, feather
    uniform float uContainAspect;

    vec3 linearToGamma (vec3 color) {
        color = max(color, vec3(0));
        return max(1.055 * pow(color, vec3(0.416666667)) - 0.055, vec3(0));
    }

    void main () {
        vec3 c = texture2D(uTexture, vUv).rgb;

    #ifdef SHADING
        vec3 lc = texture2D(uTexture, vL).rgb;
        vec3 rc = texture2D(uTexture, vR).rgb;
        vec3 tc = texture2D(uTexture, vT).rgb;
        vec3 bc = texture2D(uTexture, vB).rgb;

        float dx = length(rc) - length(lc);
        float dy = length(tc) - length(bc);

        vec3 n = normalize(vec3(dx, dy, length(texelSize)));
        vec3 l = vec3(0.0, 0.0, 1.0);

        float diffuse = clamp(dot(n, l) + 0.7, 0.7, 1.0);
        c *= diffuse;
    #endif

    #ifdef BLOOM
        vec3 bloom = texture2D(uBloom, vUv).rgb;
    #endif

    #ifdef SUNRAYS
        float sunrays = texture2D(uSunrays, vUv).r;
        c *= sunrays;
    #ifdef BLOOM
        bloom *= sunrays;
    #endif
    #endif

    #ifdef BLOOM
        float noise = texture2D(uDithering, vUv * ditherScale).r;
        noise = noise * 2.0 - 1.0;
        bloom += noise / 255.0;
        bloom = linearToGamma(bloom);
        c += bloom;
    #endif

        if (uContain > 0.5) {
            vec2 cp = vUv - uContainC.xy;
            cp.x *= uContainAspect;
            float cd = length(cp) - uContainC.z;
            c *= 1.0 - clamp(1.0 + cd / uContainC.w, 0.0, 1.0);
        }

        float a = max(c.r, max(c.g, c.b));
        gl_FragColor = vec4(c, a);
    }
`;

const bloomPrefilterShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying vec2 vUv;
    uniform sampler2D uTexture;
    uniform vec3 curve;
    uniform float threshold;

    void main () {
        vec3 c = texture2D(uTexture, vUv).rgb;
        float br = max(c.r, max(c.g, c.b));
        float rq = clamp(br - curve.x, 0.0, curve.y);
        rq = curve.z * rq * rq;
        c *= max(rq, br - threshold) / max(br, 0.0001);
        gl_FragColor = vec4(c, 0.0);
    }
`);

const bloomBlurShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying vec2 vL;
    varying vec2 vR;
    varying vec2 vT;
    varying vec2 vB;
    uniform sampler2D uTexture;

    void main () {
        vec4 sum = vec4(0.0);
        sum += texture2D(uTexture, vL);
        sum += texture2D(uTexture, vR);
        sum += texture2D(uTexture, vT);
        sum += texture2D(uTexture, vB);
        sum *= 0.25;
        gl_FragColor = sum;
    }
`);

const bloomFinalShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying vec2 vL;
    varying vec2 vR;
    varying vec2 vT;
    varying vec2 vB;
    uniform sampler2D uTexture;
    uniform float intensity;

    void main () {
        vec4 sum = vec4(0.0);
        sum += texture2D(uTexture, vL);
        sum += texture2D(uTexture, vR);
        sum += texture2D(uTexture, vT);
        sum += texture2D(uTexture, vB);
        sum *= 0.25;
        gl_FragColor = sum * intensity;
    }
`);

const sunraysMaskShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    uniform sampler2D uTexture;

    void main () {
        vec4 c = texture2D(uTexture, vUv);
        float br = max(c.r, max(c.g, c.b));
        c.a = 1.0 - min(max(br * 20.0, 0.0), 0.8);
        gl_FragColor = c;
    }
`);

const sunraysShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    uniform sampler2D uTexture;
    uniform float weight;

    #define ITERATIONS 16

    void main () {
        float Density = 0.3;
        float Decay = 0.95;
        float Exposure = 0.7;

        vec2 coord = vUv;
        vec2 dir = vUv - 0.5;

        dir *= 1.0 / float(ITERATIONS) * Density;
        float illuminationDecay = 1.0;

        float color = texture2D(uTexture, vUv).a;

        for (int i = 0; i < ITERATIONS; i++)
        {
            coord -= dir;
            float col = texture2D(uTexture, coord).a;
            color += col * illuminationDecay * weight;
            illuminationDecay *= Decay;
        }

        gl_FragColor = vec4(color * Exposure, 0.0, 0.0, 1.0);
    }
`);

const splatShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    uniform sampler2D uTarget;
    uniform float aspectRatio;
    uniform vec3 color;
    uniform vec2 point;
    uniform float radius;

    void main () {
        vec2 p = vUv - point.xy;
        p.x *= aspectRatio;
        vec3 splat = exp(-dot(p, p) / radius) * color;
        vec3 base = texture2D(uTarget, vUv).xyz;
        gl_FragColor = vec4(base + splat, 1.0);
    }
`);

// Mirrors circleSDF + containVelocity exactly (see pure helpers above).
// Boundary is d > 0.0 (strictly outside killed; rim itself slips) to match
// the corrected containVelocity — keep both in lockstep.
const containShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    uniform sampler2D uVelocity;
    uniform float aspectRatio;
    uniform vec2 center;     // GL UV (y up)
    uniform float radius;    // aspect-corrected UV, height units
    uniform float feather;

    void main () {
        vec2 v = texture2D(uVelocity, vUv).xy;
        vec2 p = vUv - center;
        p.x *= aspectRatio;
        float len = length(p);
        float d = len - radius;
        vec2 n = len > 1e-5 ? p / len : vec2(0.0);
        vec2 va = vec2(v.x * aspectRatio, v.y);
        if (d > 0.0) {
            va *= 0.05;
        } else {
            float wall = clamp(1.0 + d / feather, 0.0, 1.0);
            float outward = dot(va, n);
            if (outward > 0.0) va -= n * outward * wall;
        }
        gl_FragColor = vec4(va.x / aspectRatio, va.y, 0.0, 1.0);
    }
`);

const advectionShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    uniform sampler2D uVelocity;
    uniform sampler2D uSource;
    uniform vec2 texelSize;
    uniform vec2 dyeTexelSize;
    uniform float dt;
    uniform float dissipation;

    vec4 bilerp (sampler2D sam, vec2 uv, vec2 tsize) {
        vec2 st = uv / tsize - 0.5;

        vec2 iuv = floor(st);
        vec2 fuv = fract(st);

        vec4 a = texture2D(sam, (iuv + vec2(0.5, 0.5)) * tsize);
        vec4 b = texture2D(sam, (iuv + vec2(1.5, 0.5)) * tsize);
        vec4 c = texture2D(sam, (iuv + vec2(0.5, 1.5)) * tsize);
        vec4 d = texture2D(sam, (iuv + vec2(1.5, 1.5)) * tsize);

        return mix(mix(a, b, fuv.x), mix(c, d, fuv.x), fuv.y);
    }

    void main () {
    #ifdef MANUAL_FILTERING
        vec2 coord = vUv - dt * bilerp(uVelocity, vUv, texelSize).xy * texelSize;
        vec4 result = bilerp(uSource, coord, dyeTexelSize);
    #else
        vec2 coord = vUv - dt * texture2D(uVelocity, vUv).xy * texelSize;
        vec4 result = texture2D(uSource, coord);
    #endif
        float decay = 1.0 + dissipation * dt;
        gl_FragColor = result / decay;
    }`,
    ext.supportLinearFiltering ? null : ['MANUAL_FILTERING']
);

const divergenceShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying highp vec2 vUv;
    varying highp vec2 vL;
    varying highp vec2 vR;
    varying highp vec2 vT;
    varying highp vec2 vB;
    uniform sampler2D uVelocity;

    void main () {
        float L = texture2D(uVelocity, vL).x;
        float R = texture2D(uVelocity, vR).x;
        float T = texture2D(uVelocity, vT).y;
        float B = texture2D(uVelocity, vB).y;

        vec2 C = texture2D(uVelocity, vUv).xy;
        if (vL.x < 0.0) { L = -C.x; }
        if (vR.x > 1.0) { R = -C.x; }
        if (vT.y > 1.0) { T = -C.y; }
        if (vB.y < 0.0) { B = -C.y; }

        float div = 0.5 * (R - L + T - B);
        gl_FragColor = vec4(div, 0.0, 0.0, 1.0);
    }
`);

const curlShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying highp vec2 vUv;
    varying highp vec2 vL;
    varying highp vec2 vR;
    varying highp vec2 vT;
    varying highp vec2 vB;
    uniform sampler2D uVelocity;

    void main () {
        float L = texture2D(uVelocity, vL).y;
        float R = texture2D(uVelocity, vR).y;
        float T = texture2D(uVelocity, vT).x;
        float B = texture2D(uVelocity, vB).x;
        float vorticity = R - L - T + B;
        gl_FragColor = vec4(0.5 * vorticity, 0.0, 0.0, 1.0);
    }
`);

const vorticityShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    varying vec2 vL;
    varying vec2 vR;
    varying vec2 vT;
    varying vec2 vB;
    uniform sampler2D uVelocity;
    uniform sampler2D uCurl;
    uniform float curl;
    uniform float dt;

    void main () {
        float L = texture2D(uCurl, vL).x;
        float R = texture2D(uCurl, vR).x;
        float T = texture2D(uCurl, vT).x;
        float B = texture2D(uCurl, vB).x;
        float C = texture2D(uCurl, vUv).x;

        vec2 force = 0.5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
        force /= length(force) + 0.0001;
        force *= curl * C;
        force.y *= -1.0;

        vec2 velocity = texture2D(uVelocity, vUv).xy;
        velocity += force * dt;
        velocity = min(max(velocity, -1000.0), 1000.0);
        gl_FragColor = vec4(velocity, 0.0, 1.0);
    }
`);

const pressureShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying highp vec2 vUv;
    varying highp vec2 vL;
    varying highp vec2 vR;
    varying highp vec2 vT;
    varying highp vec2 vB;
    uniform sampler2D uPressure;
    uniform sampler2D uDivergence;

    void main () {
        float L = texture2D(uPressure, vL).x;
        float R = texture2D(uPressure, vR).x;
        float T = texture2D(uPressure, vT).x;
        float B = texture2D(uPressure, vB).x;
        float C = texture2D(uPressure, vUv).x;
        float divergence = texture2D(uDivergence, vUv).x;
        float pressure = (L + R + B + T - divergence) * 0.25;
        gl_FragColor = vec4(pressure, 0.0, 0.0, 1.0);
    }
`);

// Jacobi iteration for implicit velocity diffusion: solves (I - nu*dt*Lap) v' = v.
// alpha = 1/(nu*dt), rBeta = 1/(4 + alpha); as viscosity -> 0 this tends to identity.
const viscosityShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying highp vec2 vUv;
    varying highp vec2 vL;
    varying highp vec2 vR;
    varying highp vec2 vT;
    varying highp vec2 vB;
    uniform sampler2D uVelocity;
    uniform sampler2D uSource;
    uniform float alpha;
    uniform float rBeta;

    void main () {
        vec2 L = texture2D(uVelocity, vL).xy;
        vec2 R = texture2D(uVelocity, vR).xy;
        vec2 T = texture2D(uVelocity, vT).xy;
        vec2 B = texture2D(uVelocity, vB).xy;
        vec2 b = texture2D(uSource, vUv).xy;
        gl_FragColor = vec4((L + R + T + B + alpha * b) * rBeta, 0.0, 1.0);
    }
`);

const gradientSubtractShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying highp vec2 vUv;
    varying highp vec2 vL;
    varying highp vec2 vR;
    varying highp vec2 vT;
    varying highp vec2 vB;
    uniform sampler2D uPressure;
    uniform sampler2D uVelocity;

    void main () {
        float L = texture2D(uPressure, vL).x;
        float R = texture2D(uPressure, vR).x;
        float T = texture2D(uPressure, vT).x;
        float B = texture2D(uPressure, vB).x;
        vec2 velocity = texture2D(uVelocity, vUv).xy;
        velocity.xy -= vec2(R - L, T - B);
        gl_FragColor = vec4(velocity, 0.0, 1.0);
    }
`);

const blit = (() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, 1, -1]), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0, 2, 3]), gl.STATIC_DRAW);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(0);

    return (target, clear = false) => {
        if (target == null)
        {
            gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
        else
        {
            gl.viewport(0, 0, target.width, target.height);
            gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
        }
        if (clear)
        {
            gl.clearColor(0.0, 0.0, 0.0, 1.0);
            gl.clear(gl.COLOR_BUFFER_BIT);
        }
        // CHECK_FRAMEBUFFER_STATUS();
        gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    }
})();

function CHECK_FRAMEBUFFER_STATUS () {
    let status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status != gl.FRAMEBUFFER_COMPLETE)
        console.trace("Framebuffer error: " + status);
}

let dye;
let velocity;
let divergence;
let curl;
let pressure;
let bloom;
let bloomFramebuffers = [];
let sunrays;
let sunraysTemp;
let mcVelTemp; // scratch buffer for the viscosity solver (formerly shared with dropped MacCormack advection)

// Dithering texture inlined as data URI (original: LDR_LLL1_0.png) to keep the app single-file.
let ditheringTexture = createTextureAsync('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAbkklEQVR4nD3bZdhVVRMG4KVY2Ah2t2Jid3diYRd2d7fYYAvYIAaCCioo2I2BYHd3d+f43XNd870/99l7rYknZu1z3rbmmmvGb7/9FmPHjo077rgjlltuuejbt2/stttucfbZZ8fxxx8fq622Whx00EExfvz4mHXWWeONN96Iyy+/PPbZZ5/4888/Y7PNNsv7Pv744+jQoUNstdVW8cUXX8TAgQNjscUWix9//DEOPPDAWGihheKkk06KnXfeOZ5++umYd95547PPPov77rsv/v3333juuefi0ksvjammmiq23XbbOOuss+LXX3+NJ554ImN7//33Y+WVV46ddtopzjjjjBgyZEh069YtRo0aFX369Mm9V1pppbjxxhszzmeffTamnHLKjOfxxx+PiSaaKAYMGJD3W8O6bejQofnwTDPNFKecckom6k9wL774Ymy++ebxyCOPxJ133hnnn39+3HzzzTHFFFPEuuuuG6effnrcfffduZnAl1hiiXjooYfCmmuttVYmIrlNNtkkWmu54XXXXZefXXLJJXHrrbfGvvvum4kKfPfdd8/1Pv/88xg0aFAcccQRMc8888SGG24YE044YXz77bd5/f77749JJpkkfvrpp3jzzTdjzjnnzHjE+fPPP2fxrC++33//Pff54IMPcq+vvvoqpp9++nzuqKOOivb1119nFT101VVXZRctNs0008RNN92UDyjOkksuGT169IhjjjkmA3nsscdihx12yEDeeeedrPp+++0XXbp0yQIee+yxGcRLL70Up512Wmy33XZhL5svs8wy8csvv0SnTp0yuWuvvTb3mHTSSePkk0+ORRZZJNZYY4148MEHM9Bdd901Tj311JhxxhkTJYsvvngcdthhcfHFF8c222wTe++9d3zyyScZG5Ttv//+8e6772ah5QatimRtz3puxRVXjMknnzyajqnMK6+8khDq2rVrdkonXNfZCSaYIN577734+++/Y5VVVsmu6CR4q/iqq64azz//fJx55pmx/fbbx5NPPhnzzz9/rLDCCpno7LPPHsOGDctADj/88Ezs5ZdfTsSNGDEiC/r6669nUUEeCmeZZZb4/vvvE01LL710NgeNtthii/jjjz9ittlmy/vFM3z48Ljiiiuic+fOGQe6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');

function createTextureAsync (url) {
    let texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, 1, 1, 0, gl.RGB, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255]));

    let obj = {
        texture,
        width: 1,
        height: 1,
        attach (id) {
            gl.activeTexture(gl.TEXTURE0 + id);
            gl.bindTexture(gl.TEXTURE_2D, texture);
            return id;
        }
    };

    let image = new Image();
    image.onload = () => {
        obj.width = image.width;
        obj.height = image.height;
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image);
    };
    image.src = url;

    return obj;
}

const blurProgram            = new Program(blurVertexShader, blurShader);
const copyProgram            = new Program(baseVertexShader, copyShader);
const clearProgram           = new Program(baseVertexShader, clearShader);
const colorProgram           = new Program(baseVertexShader, colorShader);
const checkerboardProgram    = new Program(baseVertexShader, checkerboardShader);
const bloomPrefilterProgram  = new Program(baseVertexShader, bloomPrefilterShader);
const bloomBlurProgram       = new Program(baseVertexShader, bloomBlurShader);
const bloomFinalProgram      = new Program(baseVertexShader, bloomFinalShader);
const sunraysMaskProgram     = new Program(baseVertexShader, sunraysMaskShader);
const sunraysProgram         = new Program(baseVertexShader, sunraysShader);
const splatProgram           = new Program(baseVertexShader, splatShader);
const containProgram         = new Program(baseVertexShader, containShader);
const advectionProgram       = new Program(baseVertexShader, advectionShader);
const divergenceProgram      = new Program(baseVertexShader, divergenceShader);
const curlProgram            = new Program(baseVertexShader, curlShader);
const vorticityProgram       = new Program(baseVertexShader, vorticityShader);
const pressureProgram        = new Program(baseVertexShader, pressureShader);
const viscosityProgram       = new Program(baseVertexShader, viscosityShader);
const gradienSubtractProgram = new Program(baseVertexShader, gradientSubtractShader);

const displayMaterial = new Material(baseVertexShader, displayShaderSource);

function initFramebuffers () {
    if (sampler) sampler.invalidate();
    let simRes = getResolution(config.SIM_RESOLUTION);
    let dyeRes = getResolution(config.DYE_RESOLUTION);

    const texType = ext.halfFloatTexType;
    const rgba    = ext.formatRGBA;
    const rg      = ext.formatRG;
    const r       = ext.formatR;
    const filtering = ext.supportLinearFiltering ? gl.LINEAR : gl.NEAREST;

    gl.disable(gl.BLEND);

    if (dye == null)
        dye = createDoubleFBO(dyeRes.width, dyeRes.height, rgba.internalFormat, rgba.format, texType, filtering);
    else
        dye = resizeDoubleFBO(dye, dyeRes.width, dyeRes.height, rgba.internalFormat, rgba.format, texType, filtering);

    if (velocity == null)
        velocity = createDoubleFBO(simRes.width, simRes.height, rg.internalFormat, rg.format, texType, filtering);
    else
        velocity = resizeDoubleFBO(velocity, simRes.width, simRes.height, rg.internalFormat, rg.format, texType, filtering);

    // divergence/curl/pressure/mcVelTemp have no persistent-content reason to
    // survive a resize (unlike dye/velocity, which resizeDoubleFBO carries
    // forward) — dispose the previous GPU resources before recreating so a
    // resize doesn't leak a full set of textures/FBOs every time.
    if (divergence != null) disposeFBO(divergence);
    divergence = createFBO      (simRes.width, simRes.height, r.internalFormat, r.format, texType, gl.NEAREST);
    if (curl != null) disposeFBO(curl);
    curl       = createFBO      (simRes.width, simRes.height, r.internalFormat, r.format, texType, gl.NEAREST);
    if (pressure != null) { disposeFBO(pressure.read); disposeFBO(pressure.write); }
    pressure   = createDoubleFBO(simRes.width, simRes.height, r.internalFormat, r.format, texType, gl.NEAREST);

    // Viscosity-solver scratch buffer — recreated on resize like divergence/curl
    if (mcVelTemp != null) disposeFBO(mcVelTemp);
    mcVelTemp  = createFBO(simRes.width, simRes.height, rg.internalFormat, rg.format, texType, filtering);

    initBloomFramebuffers();
    initSunraysFramebuffers();
}

function initBloomFramebuffers () {
    let res = getResolution(config.BLOOM_RESOLUTION);

    const texType = ext.halfFloatTexType;
    const rgba = ext.formatRGBA;
    const filtering = ext.supportLinearFiltering ? gl.LINEAR : gl.NEAREST;

    // Dispose the previous bloom chain before recreating it — this runs on
    // every resize (initFramebuffers → initBloomFramebuffers), so without
    // disposal each resize leaks the old bloom FBO plus every prior
    // bloomFramebuffers[] entry.
    if (bloom != null) disposeFBO(bloom);
    bloom = createFBO(res.width, res.height, rgba.internalFormat, rgba.format, texType, filtering);

    for (const fbo of bloomFramebuffers) disposeFBO(fbo);
    bloomFramebuffers.length = 0;
    for (let i = 0; i < config.BLOOM_ITERATIONS; i++)
    {
        let width = res.width >> (i + 1);
        let height = res.height >> (i + 1);

        if (width < 2 || height < 2) break;

        let fbo = createFBO(width, height, rgba.internalFormat, rgba.format, texType, filtering);
        bloomFramebuffers.push(fbo);
    }
}

function initSunraysFramebuffers () {
    let res = getResolution(config.SUNRAYS_RESOLUTION);

    const texType = ext.halfFloatTexType;
    const r = ext.formatR;
    const filtering = ext.supportLinearFiltering ? gl.LINEAR : gl.NEAREST;

    if (sunrays != null) disposeFBO(sunrays);
    sunrays     = createFBO(res.width, res.height, r.internalFormat, r.format, texType, filtering);
    if (sunraysTemp != null) disposeFBO(sunraysTemp);
    sunraysTemp = createFBO(res.width, res.height, r.internalFormat, r.format, texType, filtering);
}

function disposeFBO (f) {
    gl.deleteTexture(f.texture);
    gl.deleteFramebuffer(f.fbo);
}

function resizeDye () {
    const dyeRes = getResolution(config.DYE_RESOLUTION);
    const texType = ext.halfFloatTexType;
    const rgba = ext.formatRGBA;
    const filtering = ext.supportLinearFiltering ? gl.LINEAR : gl.NEAREST;
    gl.disable(gl.BLEND);
    dye = resizeDoubleFBO(dye, dyeRes.width, dyeRes.height, rgba.internalFormat, rgba.format, texType, filtering);
    renderDirty = true;
}

function resizeSim () {
    const simRes = getResolution(config.SIM_RESOLUTION);
    const texType = ext.halfFloatTexType;
    const rg = ext.formatRG;
    const r  = ext.formatR;
    const filtering = ext.supportLinearFiltering ? gl.LINEAR : gl.NEAREST;
    gl.disable(gl.BLEND);
    velocity = resizeDoubleFBO(velocity, simRes.width, simRes.height, rg.internalFormat, rg.format, texType, filtering);
    disposeFBO(divergence); divergence = createFBO(simRes.width, simRes.height, r.internalFormat, r.format, texType, gl.NEAREST);
    disposeFBO(curl);       curl       = createFBO(simRes.width, simRes.height, r.internalFormat, r.format, texType, gl.NEAREST);
    disposeFBO(pressure.read); disposeFBO(pressure.write);
    pressure = createDoubleFBO(simRes.width, simRes.height, r.internalFormat, r.format, texType, gl.NEAREST);
    disposeFBO(mcVelTemp);  mcVelTemp  = createFBO(simRes.width, simRes.height, rg.internalFormat, rg.format, texType, filtering);
    renderDirty = true;
}

function createFBO (w, h, internalFormat, format, type, param) {
    gl.activeTexture(gl.TEXTURE0);
    let texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, param);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, param);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, type, null);

    let fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.viewport(0, 0, w, h);
    gl.clear(gl.COLOR_BUFFER_BIT);

    let texelSizeX = 1.0 / w;
    let texelSizeY = 1.0 / h;

    return {
        texture,
        fbo,
        width: w,
        height: h,
        texelSizeX,
        texelSizeY,
        attach (id) {
            gl.activeTexture(gl.TEXTURE0 + id);
            gl.bindTexture(gl.TEXTURE_2D, texture);
            return id;
        }
    };
}

function createDoubleFBO (w, h, internalFormat, format, type, param) {
    let fbo1 = createFBO(w, h, internalFormat, format, type, param);
    let fbo2 = createFBO(w, h, internalFormat, format, type, param);

    return {
        width: w,
        height: h,
        texelSizeX: fbo1.texelSizeX,
        texelSizeY: fbo1.texelSizeY,
        get read () {
            return fbo1;
        },
        set read (value) {
            fbo1 = value;
        },
        get write () {
            return fbo2;
        },
        set write (value) {
            fbo2 = value;
        },
        swap () {
            let temp = fbo1;
            fbo1 = fbo2;
            fbo2 = temp;
        }
    }
}

function resizeFBO (target, w, h, internalFormat, format, type, param) {
    let newFBO = createFBO(w, h, internalFormat, format, type, param);
    copyProgram.bind();
    gl.uniform1i(copyProgram.uniforms.uTexture, target.attach(0));
    blit(newFBO);
    // `target`'s content has been copied forward into newFBO — the old
    // texture/framebuffer is now orphaned GPU state; dispose it.
    disposeFBO(target);
    return newFBO;
}

function resizeDoubleFBO (target, w, h, internalFormat, format, type, param) {
    if (target.width == w && target.height == h)
        return target;
    target.read = resizeFBO(target.read, w, h, internalFormat, format, type, param);
    // The write buffer carries no content worth preserving, but the old one
    // must still be disposed before being replaced or it leaks every resize.
    disposeFBO(target.write);
    target.write = createFBO(w, h, internalFormat, format, type, param);
    target.width = w;
    target.height = h;
    target.texelSizeX = 1.0 / w;
    target.texelSizeY = 1.0 / h;
    return target;
}

function updateKeywords () {
    let displayKeywords = [];
    if (config.SHADING) displayKeywords.push("SHADING");
    if (config.BLOOM) displayKeywords.push("BLOOM");
    if (config.SUNRAYS) displayKeywords.push("SUNRAYS");
    displayMaterial.setKeywords(displayKeywords);
}

updateKeywords();
initFramebuffers();


// ---- v0.6.0: lazy low-res readback (sampleVelocity / sampleDye) ----------
// Only ever created by enableSampler(), i.e. after the first sample* call.
// One RGBA8 pixel per cell (see packVel). WebGL2: one STREAM_READ PBO + fence
// polled with clientWaitSync(sync,0,0); WebGL1 / sampleMode:'sync': readPixels.
function createSampler (so) {
    const N = so.grid;
    const isGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    const useAsync = isGL2 && so.mode !== 'sync';
    const bytes = new Uint8Array(N * N * 4);
    const state = {
        w: N, h: N,
        vx: new Float32Array(N * N), vy: new Float32Array(N * N), dye: new Float32Array(N * N),
        get cssW () { return _canvasSize.w; },
        get cssH () { return _canvasSize.h; },
        get age () { return capFrame < 0 ? Infinity : frame - capFrame; }
    };
    const stats = { count: 0, lastMs: 0, mode: useAsync ? 'async' : 'sync' };
    let frame = 0, capFrame = -1, gen = 0, accum = 0, lost = false;
    let pending = null, pbo = null, target = null;

    const SAMPLE_PACK_SHADER = compileShader(gl.FRAGMENT_SHADER, `
        precision highp float;
        precision highp sampler2D;
        varying vec2 vUv;
        uniform sampler2D uVelocity;
        uniform sampler2D uDye;
        uniform vec2 velTap;
        uniform vec2 dyeTap;
        uniform float limit;
        void main () {
            vec2 v = vec2(0.0);
            float d = 0.0;
            for (int i = 0; i < 4; i++) {
                vec2 o = vec2((i < 2) ? -0.25 : 0.25, (i == 0 || i == 2) ? -0.25 : 0.25);
                v += texture2D(uVelocity, vUv + o * velTap).xy;
                vec3 c = texture2D(uDye, vUv + o * dyeTap).rgb;
                d += clamp(max(c.r, max(c.g, c.b)), 0.0, 1.0);
            }
            v *= 0.25; d *= 0.25;
            vec2 q = floor(2048.0 + clamp(v / limit, -1.0, 1.0) * 2047.0 + 0.5);
            vec2 hi = floor(q / 16.0);
            vec2 lo = q - hi * 16.0;
            gl_FragColor = vec4(hi.x / 255.0, hi.y / 255.0, (lo.x * 16.0 + lo.y) / 255.0, d);
        }`);
    const program = new Program(baseVertexShader, SAMPLE_PACK_SHADER);

    const onLost = () => { lost = true; pending = null; };
    canvas.addEventListener('webglcontextlost', onLost);

    function decode (meta) {
        decodeGrid(bytes, N, meta.sx, meta.sy, state.vx, state.vy, state.dye);
        capFrame = meta.frame;
    }

    function finish (meta, t0) {
        stats.retrieveMs = performance.now() - t0;
        accum += stats.retrieveMs;
        stats.lastMs = accum; stats.count++; accum = 0;
        capFrame = meta.frame;
    }

    function pass () {
        // Save every piece of GL state the pass touches, restore after.
        const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
        const vp = gl.getParameter(gl.VIEWPORT);
        const blend = gl.isEnabled(gl.BLEND), dither = gl.isEnabled(gl.DITHER);
        const prog = gl.getParameter(gl.CURRENT_PROGRAM);
        const prevActive = gl.getParameter(gl.ACTIVE_TEXTURE);
        gl.activeTexture(gl.TEXTURE0); const tex0 = gl.getParameter(gl.TEXTURE_BINDING_2D);
        gl.activeTexture(gl.TEXTURE1); const tex1 = gl.getParameter(gl.TEXTURE_BINDING_2D);
        const prevPack = isGL2 ? gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) : null;

        gl.disable(gl.BLEND);
        gl.disable(gl.DITHER);
        if (!target) {
            target = createFBO(N, N, isGL2 ? gl.RGBA8 : gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, gl.NEAREST);
            if (useAsync) {
                pbo = gl.createBuffer();
                gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
                gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes.byteLength, gl.STREAM_READ);
                gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
            }
        }
        program.bind();
        gl.uniform2f(program.uniforms.texelSize, 0.0, 0.0);
        gl.uniform2f(program.uniforms.velTap, velocity.texelSizeX, velocity.texelSizeY);
        gl.uniform2f(program.uniforms.dyeTap, dye.texelSizeX, dye.texelSizeY);
        gl.uniform1f(program.uniforms.limit, SAMPLE_VEL_LIMIT);
        gl.uniform1i(program.uniforms.uVelocity, velocity.read.attach(0));
        gl.uniform1i(program.uniforms.uDye, dye.read.attach(1));
        blit(target);

        const meta = {
            gen, frame,
            sx: _canvasSize.w / velocity.width,
            sy: _canvasSize.h / velocity.height
        };
        let sync = null;
        if (useAsync) {
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
            gl.readPixels(0, 0, N, N, gl.RGBA, gl.UNSIGNED_BYTE, 0);
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
            sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
            gl.flush();
        } else {
            gl.readPixels(0, 0, N, N, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        }

        if (isGL2) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, prevPack);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tex1);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex0);
        gl.activeTexture(prevActive);
        gl.useProgram(prog);
        gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
        gl.viewport(vp[0], vp[1], vp[2], vp[3]);
        if (blend) gl.enable(gl.BLEND);
        if (dither) gl.enable(gl.DITHER);
        return { meta, sync };
    }

    function poll () {
        if (!pending) return;
        const t0 = performance.now();
        if (pending.meta.gen !== gen) { gl.deleteSync(pending.sync); pending = null; return; }
        const st = gl.clientWaitSync(pending.sync, 0, 0);
        if (st === gl.TIMEOUT_EXPIRED) return; // not ready: keep the previous grid
        const meta = pending.meta;
        const ok = st !== gl.WAIT_FAILED;
        gl.deleteSync(pending.sync);
        pending = null;
        if (!ok) return;
        const prevPack = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, bytes);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, prevPack);
        decode(meta);
        finish(meta, t0);
    }

    return {
        state, stats,
        tick (running) {
            if (lost) return;
            if (useAsync) poll();
            if (running && !pending && shouldRefresh(frame, so.every)
                && canvas.width > 0 && canvas.height > 0) {
                const t0 = performance.now();
                const r = pass();
                if (useAsync) {
                    pending = r;
                    accum = stats.submitMs = performance.now() - t0;
                } else {
                    decode(r.meta);
                    accum = 0;
                    finish(r.meta, t0);
                }
            }
            frame++;
        },
        invalidate () { gen++; }, // resize / FBO rebuild: drop any in-flight readback
        dispose () {
            canvas.removeEventListener('webglcontextlost', onLost);
            if (lost) return;
            if (pending) gl.deleteSync(pending.sync);
            pending = null;
            if (pbo) gl.deleteBuffer(pbo);
            if (target) disposeFBO(target);
            gl.deleteProgram(program.program);
        }
    };
}

function enableSampler (so) {
    if (!sampler) sampler = createSampler(so);
    return sampler;
}

let lastUpdateTime = performance.now();
let colorUpdateTimer = 0.0;
let simMs = 0;
let renderDirty = true; // false only while PAUSED with no new input — a static field needs no re-render

function update () {
    const dt = calcDeltaTime();
    if (resizeCanvas()) {
        initFramebuffers();
        renderDirty = true;
    }
    const t0 = performance.now();
    updateColors(dt);
    if (!config.PAUSED) {
        step(dt);
        renderDirty = true;
    }
    if (sampler) sampler.tick(!config.PAUSED);
    if (renderDirty) {
        render(null);
        if (config.PAUSED) renderDirty = false; // static field drawn once; sleep until new input
    }
    // EMA of sim+render CPU-side cost, surfaced in the tweaks perf line
    simMs += (performance.now() - t0 - simMs) * 0.1;
    // No self-scheduling requestAnimationFrame here (unlike Lumora's original
    // update()) — Lumini.mount()'s own rAF loop calls fluid.tick() (== update)
    // once per frame; a second recursive call here would run the sim twice/frame.
}

function calcDeltaTime () {
    let now = performance.now();
    let dt = (now - lastUpdateTime) / 1000;
    dt = Math.min(dt, 0.016666);
    // Floor dt so it can never be 0: two frames in the same tick would give
    // alpha = 1/(VISCOSITY*0) = Infinity in the viscosity solver, producing NaN
    // velocities that poison the whole field (the intermittent rainbow glitch).
    dt = Math.max(dt, 0.000001);
    lastUpdateTime = now;
    return dt;
}

function resizeCanvas () {
    let width = scaleByPixelRatio(_canvasSize.w);
    let height = scaleByPixelRatio(_canvasSize.h);
    if (canvas.width != width || canvas.height != height) {
        canvas.width = width;
        canvas.height = height;
        return true;
    }
    return false;
}

function updateColors (dt) {
    // Original Lumora cycled color on tracked pointer structs; Lumini has no
    // persistent pointer state (callers splat directly), so just advance the
    // timer. Dead under the default COLORFUL:false, kept for parity.
    if (!config.COLORFUL) return;

    colorUpdateTimer += dt * config.COLOR_UPDATE_SPEED;
    if (colorUpdateTimer >= 1) {
        colorUpdateTimer = wrap(colorUpdateTimer, 0, 1);
    }
}

function step (dt) {
    gl.disable(gl.BLEND);

    curlProgram.bind();
    gl.uniform2f(curlProgram.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
    gl.uniform1i(curlProgram.uniforms.uVelocity, velocity.read.attach(0));
    blit(curl);

    vorticityProgram.bind();
    gl.uniform2f(vorticityProgram.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
    gl.uniform1i(vorticityProgram.uniforms.uVelocity, velocity.read.attach(0));
    gl.uniform1i(vorticityProgram.uniforms.uCurl, curl.attach(1));
    gl.uniform1f(vorticityProgram.uniforms.curl, config.CURL);
    gl.uniform1f(vorticityProgram.uniforms.dt, dt);
    blit(velocity.write);
    velocity.swap();

    divergenceProgram.bind();
    gl.uniform2f(divergenceProgram.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
    gl.uniform1i(divergenceProgram.uniforms.uVelocity, velocity.read.attach(0));
    blit(divergence);

    clearProgram.bind();
    gl.uniform1i(clearProgram.uniforms.uTexture, pressure.read.attach(0));
    gl.uniform1f(clearProgram.uniforms.value, config.PRESSURE);
    blit(pressure.write);
    pressure.swap();

    pressureProgram.bind();
    gl.uniform2f(pressureProgram.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
    gl.uniform1i(pressureProgram.uniforms.uDivergence, divergence.attach(0));
    for (let i = 0; i < config.PRESSURE_ITERATIONS; i++) {
        gl.uniform1i(pressureProgram.uniforms.uPressure, pressure.read.attach(1));
        blit(pressure.write);
        pressure.swap();
    }

    gradienSubtractProgram.bind();
    gl.uniform2f(gradienSubtractProgram.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
    gl.uniform1i(gradienSubtractProgram.uniforms.uPressure, pressure.read.attach(0));
    gl.uniform1i(gradienSubtractProgram.uniforms.uVelocity, velocity.read.attach(1));
    blit(velocity.write);
    velocity.swap();

    // Circular containment (v0.4.0): slip-wall re-projection after the pressure
    // solve, before advection. Mirrors circleSDF + containVelocity.
    if (containment) {
        containProgram.bind();
        const aspect = canvas.width / canvas.height;
        gl.uniform1i(containProgram.uniforms.uVelocity, velocity.read.attach(0));
        gl.uniform1f(containProgram.uniforms.aspectRatio, aspect);
        gl.uniform2f(containProgram.uniforms.center, containment.x, 1.0 - containment.y);
        gl.uniform1f(containProgram.uniforms.radius, containment.r);
        gl.uniform1f(containProgram.uniforms.feather, containment.feather);
        blit(velocity.write);
        velocity.swap();
    }

    // Plain single-pass advection (MacCormack path dropped — Task 2 lumini core).
    advectionProgram.bind();
    gl.uniform2f(advectionProgram.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
    if (!ext.supportLinearFiltering)
        gl.uniform2f(advectionProgram.uniforms.dyeTexelSize, velocity.texelSizeX, velocity.texelSizeY);
    let velocityId = velocity.read.attach(0);
    gl.uniform1i(advectionProgram.uniforms.uVelocity, velocityId);
    gl.uniform1i(advectionProgram.uniforms.uSource, velocityId);
    gl.uniform1f(advectionProgram.uniforms.dt, dt);
    gl.uniform1f(advectionProgram.uniforms.dissipation, config.VELOCITY_DISSIPATION);
    blit(velocity.write);
    velocity.swap();

    if (!ext.supportLinearFiltering)
        gl.uniform2f(advectionProgram.uniforms.dyeTexelSize, dye.texelSizeX, dye.texelSizeY);
    gl.uniform1i(advectionProgram.uniforms.uVelocity, velocity.read.attach(0));
    gl.uniform1i(advectionProgram.uniforms.uSource, dye.read.attach(1));
    gl.uniform1f(advectionProgram.uniforms.dissipation, config.DENSITY_DISSIPATION);
    blit(dye.write);
    dye.swap();

    if (config.VISCOSITY > 0) {
        // implicit diffusion on velocity — honey-vs-water feel; skipped entirely at 0
        copyProgram.bind();
        gl.uniform1i(copyProgram.uniforms.uTexture, velocity.read.attach(0));
        blit(mcVelTemp); // stable b term for the Jacobi solve
        const alpha = 1.0 / (config.VISCOSITY * dt);
        const rBeta = 1.0 / (4.0 + alpha);
        viscosityProgram.bind();
        gl.uniform1f(viscosityProgram.uniforms.alpha, alpha);
        gl.uniform1f(viscosityProgram.uniforms.rBeta, rBeta);
        gl.uniform1i(viscosityProgram.uniforms.uSource, mcVelTemp.attach(1));
        for (let i = 0; i < config.VISCOSITY_ITERATIONS; i++) {
            gl.uniform1i(viscosityProgram.uniforms.uVelocity, velocity.read.attach(0));
            blit(velocity.write);
            velocity.swap();
        }
    }
}

function render (target) {
    if (config.BLOOM)
        applyBloom(dye.read, bloom);
    if (config.SUNRAYS) {
        applySunrays(dye.read, dye.write, sunrays);
        blur(sunrays, sunraysTemp, 1);
    }

    // Opaque background always (no TRANSPARENT support in Lumini — Task 2 correction).
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.BLEND);
    drawColor(target, normalizeColor(config.BACK_COLOR));
    drawDisplay(target);
}
function drawColor (target, color) {
    colorProgram.bind();
    gl.uniform4f(colorProgram.uniforms.color, color.r, color.g, color.b, 1);
    blit(target);
}
function drawDisplay (target) {
    let width = target == null ? gl.drawingBufferWidth : target.width;
    let height = target == null ? gl.drawingBufferHeight : target.height;

    displayMaterial.bind();
    if (config.SHADING)
        gl.uniform2f(displayMaterial.uniforms.texelSize, 1.0 / width, 1.0 / height);
    gl.uniform1i(displayMaterial.uniforms.uTexture, dye.read.attach(0));
    gl.uniform1f(displayMaterial.uniforms.uContain, containment ? 1 : 0);
    if (containment) {
        gl.uniform4f(displayMaterial.uniforms.uContainC,
            containment.x, 1.0 - containment.y, containment.r, containment.feather);
        gl.uniform1f(displayMaterial.uniforms.uContainAspect, width / height);
    }
    if (config.BLOOM) {
        gl.uniform1i(displayMaterial.uniforms.uBloom, bloom.attach(1));
        gl.uniform1i(displayMaterial.uniforms.uDithering, ditheringTexture.attach(2));
        let scale = getTextureScale(ditheringTexture, width, height);
        gl.uniform2f(displayMaterial.uniforms.ditherScale, scale.x, scale.y);
    }
    if (config.SUNRAYS)
        gl.uniform1i(displayMaterial.uniforms.uSunrays, sunrays.attach(3));
    blit(target);
}

function applyBloom (source, destination) {
    if (bloomFramebuffers.length < 2)
        return;

    let last = destination;

    gl.disable(gl.BLEND);
    bloomPrefilterProgram.bind();
    let knee = config.BLOOM_THRESHOLD * config.BLOOM_SOFT_KNEE + 0.0001;
    let curve0 = config.BLOOM_THRESHOLD - knee;
    let curve1 = knee * 2;
    let curve2 = 0.25 / knee;
    gl.uniform3f(bloomPrefilterProgram.uniforms.curve, curve0, curve1, curve2);
    gl.uniform1f(bloomPrefilterProgram.uniforms.threshold, config.BLOOM_THRESHOLD);
    gl.uniform1i(bloomPrefilterProgram.uniforms.uTexture, source.attach(0));
    blit(last);

    bloomBlurProgram.bind();
    for (let i = 0; i < bloomFramebuffers.length; i++) {
        let dest = bloomFramebuffers[i];
        gl.uniform2f(bloomBlurProgram.uniforms.texelSize, last.texelSizeX, last.texelSizeY);
        gl.uniform1i(bloomBlurProgram.uniforms.uTexture, last.attach(0));
        blit(dest);
        last = dest;
    }

    gl.blendFunc(gl.ONE, gl.ONE);
    gl.enable(gl.BLEND);

    for (let i = bloomFramebuffers.length - 2; i >= 0; i--) {
        let baseTex = bloomFramebuffers[i];
        gl.uniform2f(bloomBlurProgram.uniforms.texelSize, last.texelSizeX, last.texelSizeY);
        gl.uniform1i(bloomBlurProgram.uniforms.uTexture, last.attach(0));
        gl.viewport(0, 0, baseTex.width, baseTex.height);
        blit(baseTex);
        last = baseTex;
    }

    gl.disable(gl.BLEND);
    bloomFinalProgram.bind();
    gl.uniform2f(bloomFinalProgram.uniforms.texelSize, last.texelSizeX, last.texelSizeY);
    gl.uniform1i(bloomFinalProgram.uniforms.uTexture, last.attach(0));
    gl.uniform1f(bloomFinalProgram.uniforms.intensity, config.BLOOM_INTENSITY);
    blit(destination);
}

function applySunrays (source, mask, destination) {
    gl.disable(gl.BLEND);
    sunraysMaskProgram.bind();
    gl.uniform1i(sunraysMaskProgram.uniforms.uTexture, source.attach(0));
    blit(mask);

    sunraysProgram.bind();
    gl.uniform1f(sunraysProgram.uniforms.weight, config.SUNRAYS_WEIGHT);
    gl.uniform1i(sunraysProgram.uniforms.uTexture, mask.attach(0));
    blit(destination);
}

function blur (target, temp, iterations) {
    blurProgram.bind();
    for (let i = 0; i < iterations; i++) {
        gl.uniform2f(blurProgram.uniforms.texelSize, target.texelSizeX, 0.0);
        gl.uniform1i(blurProgram.uniforms.uTexture, target.attach(0));
        blit(temp);

        gl.uniform2f(blurProgram.uniforms.texelSize, 0.0, target.texelSizeY);
        gl.uniform1i(blurProgram.uniforms.uTexture, temp.attach(0));
        blit(target);
    }
}

function _rawSplat (x, y, dx, dy, color, radius) {
    // Zero-size canvas (hidden container / pre-layout) → aspectRatio 0/0 = NaN,
    // which poisons dye/velocity permanently (resizeDoubleFBO carries old texels forward).
    if (canvas.width === 0 || canvas.height === 0) return;
    renderDirty = true;
    splatProgram.bind();
    gl.uniform1i(splatProgram.uniforms.uTarget, velocity.read.attach(0));
    gl.uniform1f(splatProgram.uniforms.aspectRatio, canvas.width / canvas.height);
    gl.uniform2f(splatProgram.uniforms.point, x, y);
    gl.uniform3f(splatProgram.uniforms.color, dx, dy, 0.0);
    gl.uniform1f(splatProgram.uniforms.radius, correctRadius(resolveSplatRadius(radius, config.SPLAT_RADIUS) / 100.0));
    blit(velocity.write);
    velocity.swap();

    gl.uniform1i(splatProgram.uniforms.uTarget, dye.read.attach(0));
    gl.uniform3f(splatProgram.uniforms.color, color.r, color.g, color.b);
    blit(dye.write);
    dye.swap();
}

function _applyScreenSplat({ x, y, dx, dy, color, radius }) {
    const g = screenToGL(x, y, splatMomentum(dx, config.SPLAT_FORCE), splatMomentum(dy, config.SPLAT_FORCE));
    _rawSplat(g.x, g.y, g.dx, g.dy, color, radius);
}

function correctRadius (radius) {
    let aspectRatio = canvas.width / canvas.height;
    if (aspectRatio > 1)
        radius *= aspectRatio;
    return radius;
}

function generateColor () {
    let c = HSVtoRGB(Math.random(), 1.0, 1.0);
    c.r *= 0.15;
    c.g *= 0.15;
    c.b *= 0.15;
    return c;
}

function HSVtoRGB (h, s, v) {
    let r, g, b, i, f, p, q, t;
    i = Math.floor(h * 6);
    f = h * 6 - i;
    p = v * (1 - s);
    q = v * (1 - f * s);
    t = v * (1 - (1 - f) * s);

    switch (i % 6) {
        case 0: r = v, g = t, b = p; break;
        case 1: r = q, g = v, b = p; break;
        case 2: r = p, g = v, b = t; break;
        case 3: r = p, g = q, b = v; break;
        case 4: r = t, g = p, b = v; break;
        case 5: r = v, g = p, b = q; break;
    }

    return {
        r,
        g,
        b
    };
}

function normalizeColor (input) {
    let output = {
        r: input.r / 255,
        g: input.g / 255,
        b: input.b / 255
    };
    return output;
}

function wrap (value, min, max) {
    let range = max - min;
    if (range == 0) return min;
    return (value - min) % range + min;
}

function getResolution (resolution) {
    let aspectRatio = gl.drawingBufferWidth / gl.drawingBufferHeight;
    if (aspectRatio < 1)
        aspectRatio = 1.0 / aspectRatio;

    let min = Math.round(resolution);
    let max = Math.round(resolution * aspectRatio);

    if (gl.drawingBufferWidth > gl.drawingBufferHeight)
        return { width: max, height: min };
    else
        return { width: min, height: max };
}

function getTextureScale (texture, width, height) {
    return {
        x: width / texture.width,
        y: height / texture.height
    };
}

function scaleByPixelRatio (input) {
    let pixelRatio = Math.min(2, window.devicePixelRatio || 1);
    return Math.floor(input * pixelRatio);
}

function hashCode (s) {
    if (s.length == 0) return 0;
    let hash = 0;
    for (let i = 0; i < s.length; i++) {
        hash = (hash << 5) - hash + s.charCodeAt(i);
        hash |= 0; // Convert to 32bit integer
    }
    return hash;
};

  return {
    rawSplat: _rawSplat,
    _applyScreenSplat,
    setContainment,
    resize() {
      if (resizeCanvas()) {
        initFramebuffers();
        renderDirty = true;
      }
    },
    tick: update,
    enableSampler,
    getSampler: () => sampler,
    disposeSampler () { if (sampler) { sampler.dispose(); sampler = null; } },
    simMs: () => simMs,
    gl,
    config,
  };
}

export const Lumini = {
  mount(container, opts = {}) {
    const preset = PRESETS[opts.preset] || PRESETS.classic;
    const config = resolveMountConfig(opts);
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;';
    if (opts.layer === 'over') {
      canvas.style.mixBlendMode = 'screen';
      canvas.style.pointerEvents = 'none';
    }
    // Host-set layer opacity (v0.5.0), e.g. so UI overlays stay legible.
    // Always set (not just when provided) so the default reads back as '1'
    // rather than the empty string a caller might inspect.
    canvas.style.opacity = String(opts.opacity ?? 1);
    container.appendChild(canvas);

    const fluid = createFluid(canvas, config);
    if (opts.containment) fluid.setContainment(opts.containment);
    const ro = new ResizeObserver(() => fluid.resize());
    ro.observe(container);

    // Live config: createFluid() re-merges its parameter into a NEW object
    // ({ ...DEFAULT_ENGINE_CONFIG, ...config }), so mount's own `config`
    // variable above is a distinct object the sim never reads. Per-tick
    // writes (R5 energy mapping) must target fluid.config instead.
    const liveConfig = fluid.config;
    const baseCurl = liveConfig.CURL, baseBloom = liveConfig.BLOOM_INTENSITY;
    let energyTarget = 0, energyNow = 0, gritNow = 0;

    // v0.5.0 knobs: an explicit opt always wins, else the preset's own value
    // (mellow sets these; classic/ember leave them undefined), else the
    // v0.4.1-identical hard default. Resolved once at mount, not runtime.
    const heatRampCap = opts.heatRampCap ?? preset.heatRampCap ?? 1;
    const hubScale = opts.hubScale ?? preset.hubScale ?? 1;

    // R16 idle breathing: seeded Lissajous emitters keep the medium alive
    // when no input arrives, fading out on the first real splat. idleEmitters
    // (v0.5.0) trims the count; the mellow preset also swaps in its own
    // softer seed pool + velocity gain + heat cap (idleEmitterTick above).
    const idleAfter = opts.idleAfter ?? 4000;
    let lastInput = performance.now();
    let idleFade = 0;
    const idleEmitterPool = preset.idleEmitterSeeds || STOCK_IDLE_EMITTERS;
    const idleEmitterCount = opts.idleEmitters ?? preset.idleEmitters ?? idleEmitterPool.length;
    // .map() copies each seed — resolveIdleEmitters's pool entries must stay
    // pristine (they're shared/frozen), but `e.t` below mutates per frame.
    const emitters = resolveIdleEmitters(idleEmitterCount, idleEmitterPool).map((e) => ({ ...e }));
    const idleEmitterGain = preset.idleEmitterGain || { vx: 0.18, vy: 0.15 };
    const idleEmitterHeat = preset.idleEmitterHeat ?? 0.15;

    // v0.6.0 readback config. Resolved here, but nothing is allocated until the
    // first sample* call (fluid.enableSampler).
    const sampleOpts = resolveSampleOpts(opts);
    const sampleState = () => fluid.enableSampler(sampleOpts).state;

    let raf = 0;

    // Context loss: the sim is unrecoverable mid-loss, so stop ticking and
    // hand off to the host via the (re)assignable onContextLost callback.
    let onContextLost = opts.onContextLost || null;
    const handleContextLost = (e) => {
      e.preventDefault();
      cancelAnimationFrame(raf);
      if (onContextLost) onContextLost();
    };
    canvas.addEventListener('webglcontextlost', handleContextLost);

    // pause/resume write the LIVE config (liveConfig === fluid.config, the
    // object createFluid's internal closures actually read) — mount's own
    // `config` above is a dead pre-merge copy (see liveConfig comment).
    function pause() { liveConfig.PAUSED = true; }
    function resume() { liveConfig.PAUSED = false; }
    const onVisibilityChange = () => { document.hidden ? pause() : resume(); };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const queue = [];
    const loop = () => {
      raf = requestAnimationFrame(loop);

      if (!liveConfig.PAUSED) {
        for (const s of queue) fluid._applyScreenSplat(s);
        queue.length = 0;

        const now = performance.now();
        const idle = idleAfter > 0 && (now - lastInput) > idleAfter;
        idleFade += ((idle ? 1 : 0) - idleFade) * 0.03; // ~1–2s ramp
        if (idleFade > 0.01 && !reducedMotion) {
          const dt = 1 / 60;
          for (const e of emitters) {
            e.t += dt * (e.rate * 8);
            const s = idleEmitterTick(e, idleFade, idleEmitterGain, idleEmitterHeat);
            const c = heatColor(s.heat, heatRampCap); // embers under glass
            fluid._applyScreenSplat({ x: s.x, y: s.y, dx: s.dx, dy: s.dy, color: c });
          }
        }

        energyNow = smoothEnergy(energyNow, energyTarget, 0.5, 0.06); // ~30ms attack / ~250ms release
        const hub = hubConfig(energyNow, gritNow, baseCurl, baseBloom, hubScale);
        liveConfig.CURL = hub.CURL;
        liveConfig.BLOOM_INTENSITY = hub.BLOOM_INTENSITY;
      }

      // Always tick — createFluid's internal renderDirty logic handles
      // sleeping while paused (renders once, then sleeps until new input).
      fluid.tick();
    };
    raf = requestAnimationFrame(loop);

    return {
      config: liveConfig,
      get simMs() { return fluid.simMs(); },
      _rawSplat: fluid.rawSplat,
      set energy(v) { energyTarget = v; },
      get energy() { return energyNow; },
      set grit(v) { gritNow = clamp01(v); },
      get grit() { return gritNow; },
      get onContextLost() { return onContextLost; },
      set onContextLost(fn) { onContextLost = fn; },
      pause,
      resume,
      setContainment(c) { fluid.setContainment(c); },
      /**
       * Low-res velocity grid (v0.6.0). Screen space: px/s, y down, row 0 =
       * top, cells cover the canvas. `age` = frames since capture (Infinity
       * until the first readback lands). Arrays are reused between refreshes:
       * read, don't mutate or retain across frames. First call allocates.
       */
      sampleVelocity() {
        const s = sampleState();
        return { w: s.w, h: s.h, vx: s.vx, vy: s.vy, age: s.age };
      },
      /** Dye intensity 0..1, bilinear. x, y in CSS px relative to the canvas top-left. */
      sampleDye(x, y) {
        const s = sampleState();
        if (!(s.cssW > 0 && s.cssH > 0)) return 0;
        return bilinear(s.dye, s.w, s.h, x / s.cssW, y / s.cssH);
      },
      /** Bilinear velocity { vx, vy } in px/s (y down) at x, y in CSS px relative to the canvas top-left. */
      sampleVelocityAt(x, y) {
        const s = sampleState();
        if (!(s.cssW > 0 && s.cssH > 0)) return { vx: 0, vy: 0 };
        const u = x / s.cssW, v = y / s.cssH;
        return { vx: bilinear(s.vx, s.w, s.h, u, v), vy: bilinear(s.vy, s.w, s.h, u, v) };
      },
      /** { count, lastMs, mode } CPU-side submit+retrieve+decode cost of the last completed sample, or null if sampling never started. */
      get sampleStats() { const sm = fluid.getSampler(); return sm ? sm.stats : null; },
      splat(x, y, dx, dy, color, radius) {
        lastInput = performance.now();
        queue.push({ x, y, dx, dy, color: color || heatColor(0.5, heatRampCap), radius });
      },
      destroy() {
        cancelAnimationFrame(raf); ro.disconnect();
        fluid.disposeSampler();
        document.removeEventListener('visibilitychange', onVisibilityChange);
        // Intentional teardown: silence the context-lost path first. Without
        // this, loseContext() below fires 'webglcontextlost' and the host's
        // onContextLost callback reacts to a deliberate destroy() as if it
        // were an unrecoverable GPU crash.
        onContextLost = null;
        canvas.removeEventListener('webglcontextlost', handleContextLost);
        fluid.gl.getExtension('WEBGL_lose_context')?.loseContext();
        canvas.remove();
      },
    };
  },
};
