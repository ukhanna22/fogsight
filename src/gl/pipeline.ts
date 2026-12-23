/**
 * WebGL2 renderer. All image processing runs on the phone's GPU; only a
 * 64x36 statistics image is read back (asynchronously) for the fog estimator.
 */
import * as S from './shaders';

export const STATS_W = 64;
export const STATS_H = 36;

export type View = 'enhanced' | 'original' | 'split';

export interface PipelineParams {
  /** Global airlight, linear RGB. */
  airlight: [number, number, number];
  /** Dehaze strength (0 = none, 0.95 = full dark channel prior). */
  omega: number;
  /** Lower bound on transmission (noise-adaptive). */
  t0: number;
  /** 0 = global airlight, 1 = fully local airlight (night glare). */
  nightMix: number;
  /** Local contrast gain and its clip limit (log units). */
  lcBoost: number;
  lcLimit: number;
  levelsLo: number;
  levelsHi: number;
  levelsMix: number;
  denoise: number;
  sharpen: number;
  /** Strength of the soft highlight shoulder (0 = hard clip, i.e. untouched). */
  shoulder: number;
  /** Pixel noise sigma in the sqrt-luminance domain. */
  noise: number;
  mono: boolean;
  zoom: number;
  view: View;
  dim: number;
}

export const IDENTITY_PARAMS: PipelineParams = {
  airlight: [0.8, 0.8, 0.8],
  omega: 0,
  t0: 0.1,
  nightMix: 0,
  lcBoost: 0,
  lcLimit: 0.35,
  levelsLo: 0,
  levelsHi: 1,
  levelsMix: 0,
  denoise: 0,
  sharpen: 0,
  shoulder: 0,
  noise: 0.005,
  mono: false,
  zoom: 1,
  view: 'enhanced',
  dim: 1,
};

interface Prog {
  prog: WebGLProgram;
  u: Record<string, WebGLUniformLocation | null>;
}

interface Target {
  tex: WebGLTexture;
  fbo: WebGLFramebuffer;
  w: number;
  h: number;
}

export class PipelineError extends Error {}

export class Pipeline {
  readonly gl: WebGL2RenderingContext;
  readonly floatTargets: boolean;
  readonly renderer: string;
  private vao: WebGLVertexArrayObject;
  private progs: Record<string, Prog> = {};
  private srcTex: WebGLTexture;
  private t: Record<string, Target> = {};
  private w = 0;
  private h = 0;
  private pbos: WebGLBuffer[] = [];
  private pboFence: (WebGLSync | null)[] = [null, null];
  private pboNext = 0;
  private frameFence: WebGLSync | null = null;
  private statsBuf = new Uint8Array(STATS_W * STATS_H * 4);
  /** CPU time of the last frame upload and pass submission (debug panel). */
  timing = { uploadMs: 0, passesMs: 0 };
  private hasSource = false;

  constructor(public canvas: HTMLCanvasElement | OffscreenCanvas) {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
      desynchronized: true,
    } as WebGLContextAttributes) as WebGL2RenderingContext | null;
    if (!gl) throw new PipelineError('WebGL2 is not available on this device.');
    this.gl = gl;
    this.floatTargets = !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    this.renderer = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));

    this.vao = gl.createVertexArray()!;
    const pre = S.prelude(this.floatTargets);
    const mk = (name: string, fs: string) => (this.progs[name] = this.compile(pre + fs));
    mk('linearize', S.LINEARIZE);
    mk('airmap', S.AIRMAP);
    mk('box2', '#define RADIUS 2\n' + S.BOX);
    mk('box4', '#define RADIUS 4\n' + S.BOX);
    mk('dark', S.DARK);
    mk('erode', S.ERODE_PACK);
    mk('ab', S.GUIDED_AB);
    mk('recover', S.RECOVER);
    mk('final', S.FINAL);
    mk('stats', S.STATS);
    mk('blit', S.BLIT);

    this.srcTex = this.texture(gl.LINEAR);
    for (let i = 0; i < 2; i++) {
      const b = gl.createBuffer()!;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, b);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, STATS_W * STATS_H * 4, gl.STREAM_READ);
      this.pbos.push(b);
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.DITHER);
  }

  /** True when the device can run the full enhancement (float render targets). */
  get canEnhance(): boolean {
    return this.floatTargets;
  }

  get size(): { width: number; height: number } {
    return { width: this.w, height: this.h };
  }

  isContextLost(): boolean {
    return this.gl.isContextLost();
  }

  private compile(fsSrc: string): Prog {
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) {
        throw new PipelineError('Shader compile failed: ' + gl.getShaderInfoLog(s));
      }
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, S.VERTEX));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost()) {
      throw new PipelineError('Shader link failed: ' + gl.getProgramInfoLog(prog));
    }
    const u: Record<string, WebGLUniformLocation | null> = {};
    const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(prog, i);
      if (info) u[info.name] = gl.getUniformLocation(prog, info.name);
    }
    return { prog, u };
  }

  private texture(filter: number): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  private target(w: number, h: number, float: boolean, filter: number): Target {
    const gl = this.gl;
    const tex = this.texture(filter);
    if (float) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) {
      throw new PipelineError('Render target not supported (status ' + status + ').');
    }
    return { tex, fbo, w, h };
  }

  private freeTargets(): void {
    const gl = this.gl;
    for (const t of Object.values(this.t)) {
      gl.deleteTexture(t.tex);
      gl.deleteFramebuffer(t.fbo);
    }
    this.t = {};
  }

  /** Allocates internal targets. Width and height are rounded to multiples of 16. */
  setProcessingSize(width: number, height: number): void {
    const w = Math.max(64, Math.round(width / 16) * 16);
    const h = Math.max(64, Math.round(height / 16) * 16);
    if (w === this.w && h === this.h) return;
    this.freeTargets();
    this.w = w;
    this.h = h;
    const gl = this.gl;
    const f = this.floatTargets;
    this.t.lin = this.target(w, h, f, gl.LINEAR);
    this.t.stats = this.target(STATS_W, STATS_H, false, gl.NEAREST);
    if (f) {
      this.t.s0 = this.target(w / 16, h / 16, true, gl.LINEAR);
      this.t.s1 = this.target(w / 16, h / 16, true, gl.LINEAR);
      this.t.dark = this.target(w / 4, h / 4, true, gl.NEAREST);
      this.t.q0 = this.target(w / 4, h / 4, true, gl.LINEAR);
      this.t.q1 = this.target(w / 4, h / 4, true, gl.LINEAR);
      this.t.J = this.target(w, h, true, gl.NEAREST);
      this.t.out = this.target(w, h, false, gl.LINEAR);
    }
  }

  private use(name: string, dst: Target | null, vw?: number, vh?: number): Prog {
    const gl = this.gl;
    const p = this.progs[name];
    gl.useProgram(p.prog);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst ? dst.fbo : null);
    gl.viewport(0, 0, dst ? dst.w : vw!, dst ? dst.h : vh!);
    return p;
  }

  private bind(p: Prog, name: string, unit: number, tex: WebGLTexture): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(p.u[name], unit);
  }

  private draw(): void {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private box(prog: 'box2' | 'box4', a: Target, b: Target): void {
    // a -> b horizontally, b -> a vertically. Result ends in a.
    let p = this.use(prog, b);
    this.bind(p, 'uTex', 0, a.tex);
    this.gl.uniform2i(p.u.uDir, 1, 0);
    this.draw();
    p = this.use(prog, a);
    this.bind(p, 'uTex', 0, b.tex);
    this.gl.uniform2i(p.u.uDir, 0, 1);
    this.draw();
  }

  /**
   * True while the GPU has not finished the previous frame. The caller then
   * skips this camera frame instead of queueing work, so latency stays low.
   */
  gpuBusy(): boolean {
    const gl = this.gl;
    if (!this.frameFence) return false;
    const status = gl.getSyncParameter(this.frameFence, gl.SYNC_STATUS);
    if (status === gl.SIGNALED) {
      gl.deleteSync(this.frameFence);
      this.frameFence = null;
      return false;
    }
    return true;
  }

  /**
   * Runs the processing passes on one frame. `upload` may be false only for a
   * still test image that is already on the GPU; camera frames are always uploaded.
   */
  process(source: TexImageSource, params: PipelineParams, wantStats: boolean, upload = true): void {
    const gl = this.gl;
    if (!this.w) throw new PipelineError('setProcessingSize() must be called first.');

    const tUp = performance.now();
    if (upload || !this.hasSource) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      this.hasSource = true;
    }
    const tPass = performance.now();
    this.timing.uploadMs = tPass - tUp;

    const T = this.t;
    let p = this.use('linearize', T.lin);
    this.bind(p, 'uSrc', 0, this.srcTex);
    gl.uniform1f(p.u.uZoom, params.zoom);
    gl.uniform2f(p.u.uCenter, 0.5, 0.5);
    this.draw();

    if (wantStats) {
      p = this.use('stats', T.stats);
      this.bind(p, 'uLin', 0, T.lin.tex);
      gl.uniform2f(p.u.uCells, STATS_W, STATS_H);
      this.draw();
      this.requestStatsReadback();
    }

    if (params.view === 'original' || !this.floatTargets) {
      this.timing.passesMs = performance.now() - tPass;
      return;
    }

    // Local veil (night airlight) at 1/16 resolution, blurred.
    p = this.use('airmap', T.s0);
    this.bind(p, 'uLin', 0, T.lin.tex);
    this.draw();
    this.box('box2', T.s0, T.s1);

    // Dark channel + guide at 1/4 resolution.
    p = this.use('dark', T.dark);
    this.bind(p, 'uLin', 0, T.lin.tex);
    this.bind(p, 'uAir', 1, T.s0.tex);
    gl.uniform3fv(p.u.uA, params.airlight);
    gl.uniform1f(p.u.uNightMix, params.nightMix);
    this.draw();

    p = this.use('erode', T.q0);
    this.bind(p, 'uDark', 0, T.dark.tex);
    gl.uniform1f(p.u.uOmega, params.omega);
    this.draw();

    // Fast guided filter at 1/4 resolution.
    this.box('box4', T.q0, T.q1);
    p = this.use('ab', T.q1);
    this.bind(p, 'uMean', 0, T.q0.tex);
    gl.uniform1f(p.u.uEps, 5e-4);
    gl.uniform1f(p.u.uEpsBase, 2e-3);
    this.draw();
    this.box('box4', T.q1, T.q0);

    p = this.use('recover', T.J);
    this.bind(p, 'uLin', 0, T.lin.tex);
    this.bind(p, 'uAB', 1, T.q1.tex);
    this.bind(p, 'uAir', 2, T.s0.tex);
    gl.uniform3fv(p.u.uA, params.airlight);
    gl.uniform1f(p.u.uNightMix, params.nightMix);
    gl.uniform1f(p.u.uT0, params.t0);
    gl.uniform1f(p.u.uBoost, params.lcBoost);
    gl.uniform1f(p.u.uLimit, params.lcLimit);
    gl.uniform1f(p.u.uLo, params.levelsLo);
    gl.uniform1f(p.u.uHi, params.levelsHi);
    gl.uniform1f(p.u.uLevelsMix, params.levelsMix);
    gl.uniform1f(p.u.uNoise, params.noise);
    gl.uniform1f(p.u.uShoulder, params.shoulder);
    gl.uniform1i(p.u.uMono, params.mono ? 1 : 0);
    this.draw();

    p = this.use('final', T.out);
    this.bind(p, 'uJ', 0, T.J.tex);
    this.bind(p, 'uLin', 1, T.lin.tex);
    gl.uniform1f(p.u.uDenoise, params.denoise);
    gl.uniform1f(p.u.uSharpen, params.sharpen);
    gl.uniform1f(p.u.uNoise, params.noise);
    // Global stretch gain, so the denoiser knows how much the noise was amplified.
    const stretch = 1 / Math.max(params.levelsHi - params.levelsLo, 0.5);
    gl.uniform1f(p.u.uGain, 1 + (stretch - 1) * params.levelsMix);
    this.draw();
    this.timing.passesMs = performance.now() - tPass;
  }

  /** Draws the last processed frame into `rect` (device pixels) of the canvas. */
  present(rect: { x: number; y: number; w: number; h: number }, params: PipelineParams): void {
    const gl = this.gl;
    const cw = gl.drawingBufferWidth;
    const ch = gl.drawingBufferHeight;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, cw, ch);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const p = this.progs.blit;
    gl.useProgram(p.prog);
    gl.viewport(rect.x, rect.y, rect.w, rect.h);
    const enhancedAvailable = this.floatTargets;
    this.bind(p, 'uEnh', 0, enhancedAvailable ? this.t.out.tex : this.t.lin.tex);
    this.bind(p, 'uLin', 1, this.t.lin.tex);
    const view = enhancedAvailable ? params.view : 'original';
    gl.uniform1i(p.u.uView, view === 'original' ? 1 : view === 'split' ? 2 : 0);
    gl.uniform1f(p.u.uDim, params.dim);
    gl.uniform1f(p.u.uLineW, 1.5 / Math.max(1, rect.w));
    this.draw();
    this.endFrame();
  }

  /** Clears the screen to black (used when the view must not show an old frame). */
  clearScreen(): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** Marks the end of a frame's GPU work so gpuBusy() can detect a backlog. */
  endFrame(): void {
    const gl = this.gl;
    if (this.frameFence) gl.deleteSync(this.frameFence);
    this.frameFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
  }

  private requestStatsReadback(): void {
    const gl = this.gl;
    const i = this.pboNext;
    if (this.pboFence[i]) return; // previous readback in this slot not collected yet
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.t.stats.fbo);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbos[i]);
    gl.readPixels(0, 0, STATS_W, STATS_H, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    this.pboFence[i] = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    this.pboNext = 1 - i;
  }

  /**
   * Returns the newest completed statistics readback without blocking, or
   * null. Rows are bottom-to-top (GL order).
   */
  pollStats(): Uint8Array | null {
    const gl = this.gl;
    let result: Uint8Array | null = null;
    // Collect the older slot first so the newest data wins.
    for (const i of [this.pboNext, 1 - this.pboNext]) {
      const f = this.pboFence[i];
      if (!f) continue;
      if (gl.getSyncParameter(f, gl.SYNC_STATUS) !== gl.SIGNALED) continue;
      gl.deleteSync(f);
      this.pboFence[i] = null;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbos[i]);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.statsBuf);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      result = this.statsBuf;
    }
    return result;
  }

  /** Blocking statistics read (tests only). */
  readStatsSync(): Uint8Array {
    const gl = this.gl;
    const out = new Uint8Array(STATS_W * STATS_H * 4);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.t.stats.fbo);
    gl.readPixels(0, 0, STATS_W, STATS_H, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    return out;
  }

  /** Blocking read of the enhanced frame at processing size, sRGB, bottom-to-top (tests only). */
  readOutputSync(): Uint8Array {
    const gl = this.gl;
    const out = new Uint8Array(this.w * this.h * 4);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, (this.t.out || this.t.lin).fbo);
    gl.readPixels(0, 0, this.w, this.h, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    return out;
  }

  dispose(): void {
    const gl = this.gl;
    this.freeTargets();
    for (const p of Object.values(this.progs)) gl.deleteProgram(p.prog);
    for (const b of this.pbos) gl.deleteBuffer(b);
    gl.deleteTexture(this.srcTex);
    gl.deleteVertexArray(this.vao);
    this.w = this.h = 0;
  }
}
