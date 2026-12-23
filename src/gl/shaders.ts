/**
 * GLSL ES 3.00 shaders for the FogSight pipeline. Every output pixel is a
 * deterministic function of the current camera frame plus a few smoothed
 * scalar parameters. There is no learned model and no blending with earlier
 * frames, so nothing can appear that the camera did not capture.
 */

export function prelude(floatTargets: boolean): string {
  return `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
#define FLOAT_RT ${floatTargets ? 1 : 0}
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
#if FLOAT_RT
vec3 enc(vec3 c) { return c; }
vec3 dec(vec3 c) { return c; }
#else
// 8-bit fallback for the linear frame: store sqrt to keep shadow precision.
vec3 enc(vec3 c) { return sqrt(clamp(c, 0.0, 1.0)); }
vec3 dec(vec3 c) { return c * c; }
#endif
vec3 srgbToLin(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}
vec3 linToSrgb(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
in vec2 vUv;
out vec4 outColor;
`;
}

/** Full-screen triangle; no vertex buffers needed. */
export const VERTEX = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

/** 1. Camera frame (sRGB) -> linear light, with centre-crop digital zoom. */
export const LINEARIZE = `
uniform sampler2D uSrc;
uniform float uZoom;
uniform vec2 uCenter;
void main() {
  vec2 uv = uCenter + (vUv - 0.5) / uZoom;
  vec3 c = texture(uSrc, uv).rgb;
  outColor = vec4(enc(srgbToLin(c)), 1.0);
}
`;

/** 1/16-resolution local veil for night mode: per block, the colour of the
 *  darkest samples. Glare from headlights is a smooth veil, so the block floor
 *  follows it while small bright light sources do not raise it. The result is
 *  then Gaussian-blurred and used as a spatially varying airlight, so glare is
 *  removed as veil instead of being amplified as if it were scene detail. */
export const AIRMAP = `
uniform sampler2D uLin;
void main() {
  vec2 size = vec2(textureSize(uLin, 0));
  vec2 origin = floor(gl_FragCoord.xy) * 16.0;
  vec3 lo = vec3(1e9);
  float yl = 1e9;
  for (int j = 0; j < 4; j++) {
    for (int i = 0; i < 4; i++) {
      // Sampling exactly between texels averages a 2x2 group with one fetch.
      vec2 px = origin + vec2(float(i) * 4.0 + 2.0, float(j) * 4.0 + 2.0);
      vec3 c = dec(texture(uLin, px / size).rgb);
      float y = dot(c, LUMA);
      if (y < yl) { yl = y; lo = c; }
    }
  }
  outColor = vec4(lo, yl);
}
`;

/** Separable Gaussian (sigma = RADIUS / 2), injected at compile time. A box
 *  filter would turn a point light into a visible square; a Gaussian is the
 *  only separable kernel whose response is round. */
export const BOX = `
uniform sampler2D uTex;
uniform ivec2 uDir;
void main() {
  ivec2 size = textureSize(uTex, 0);
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 acc = vec4(0.0);
  float wsum = 0.0;
  const float inv2s2 = 2.0 / float(RADIUS * RADIUS);
  for (int k = -RADIUS; k <= RADIUS; k++) {
    float w = exp(-float(k * k) * inv2s2);
    acc += w * texelFetch(uTex, clamp(p + uDir * k, ivec2(0), size - 1), 0);
    wsum += w;
  }
  outColor = acc / wsum;
}
`;

/** 3a. Quarter resolution: per-block dark channel of I/A (r) and mean luminance guide (g). */
export const DARK = `
uniform sampler2D uLin;
uniform sampler2D uAir;
uniform vec3 uA;
uniform float uNightMix;
void main() {
  ivec2 size = textureSize(uLin, 0);
  ivec2 q = ivec2(gl_FragCoord.xy);
  ivec2 base = q * 4;
  vec2 uv = (vec2(base) + 2.0) / vec2(size);
  vec3 A = max(mix(uA, texture(uAir, uv).rgb, uNightMix), vec3(0.02));
  vec3 invA = 1.0 / A;
  float dmin = 1e9;
  float ysum = 0.0;
  for (int j = 0; j < 4; j++) {
    for (int i = 0; i < 4; i++) {
      vec3 c = dec(texelFetch(uLin, min(base + ivec2(i, j), size - 1), 0).rgb);
      vec3 n = c * invA;
      dmin = min(dmin, min(n.r, min(n.g, n.b)));
      ysum += dot(c, LUMA);
    }
  }
  outColor = vec4(dmin, ysum / 16.0, 0.0, 1.0);
}
`;

/** 3b. Min filter (patch) over the dark channel, raw transmission, and the
 *  guided-filter packing (I, p, I*I, I*p). */
export const ERODE_PACK = `
uniform sampler2D uDark;
uniform float uOmega;
void main() {
  ivec2 size = textureSize(uDark, 0);
  ivec2 p = ivec2(gl_FragCoord.xy);
  float d = 1e9;
  for (int dy = -2; dy <= 2; dy++) {
    for (int dx = -2; dx <= 2; dx++) {
      d = min(d, texelFetch(uDark, clamp(p + ivec2(dx, dy), ivec2(0), size - 1), 0).r);
    }
  }
  float g = texelFetch(uDark, p, 0).g;
  float t = 1.0 - uOmega * clamp(d, 0.0, 1.0);
  outColor = vec4(g, t, g * g, g * t);
}
`;

/** 3c. Guided filter coefficients from box-filtered moments:
 *  (a, b) refine transmission with the luminance guide; (as, bs) are a
 *  self-guided, edge-preserving smoothing of luminance used as the local
 *  contrast base, so strong edges get no halo. */
export const GUIDED_AB = `
uniform sampler2D uMean;
uniform float uEps;
uniform float uEpsBase;
void main() {
  vec4 m = texelFetch(uMean, ivec2(gl_FragCoord.xy), 0);
  float varI = max(m.z - m.x * m.x, 0.0);
  float cov = m.w - m.x * m.y;
  float a = cov / (varI + uEps);
  float b = m.y - a * m.x;
  float as = varI / (varI + uEpsBase);
  float bs = m.x * (1.0 - as);
  outColor = vec4(a, b, as, bs);
}
`;

/** 4 + 5. Full resolution: refined transmission (fast guided filter upsample),
 *  scene recovery J = (I - A) / max(t, t0) + A, then contrast-limited local
 *  contrast on luminance only (edge-preserving base, noise-cored, clipped)
 *  plus a gentle global stretch. */
export const RECOVER = `
uniform sampler2D uLin;
uniform sampler2D uAB;
uniform sampler2D uAir;
uniform vec3 uA;
uniform float uNightMix;
uniform float uT0;
uniform float uBoost;
uniform float uLimit;
uniform float uLo;
uniform float uHi;
uniform float uLevelsMix;
uniform float uNoise;
uniform float uShoulder;
uniform int uMono;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 uv = gl_FragCoord.xy / vec2(textureSize(uLin, 0));
  vec3 I = dec(texelFetch(uLin, p, 0).rgb);
  float Y = dot(I, LUMA);
  vec4 ab = texture(uAB, uv);
  float t = clamp(ab.x * Y + ab.y, 0.0, 1.0);
  float base1 = max(ab.z * Y + ab.w, 0.0); // edge-preserving local mean of I
  vec4 air = texture(uAir, uv);
  vec3 A = max(mix(uA, air.rgb, uNightMix), vec3(0.02));
  float AY = dot(A, LUMA);
  float tt = max(t, uT0);
  // Pixels clearly brighter than the (local) airlight are light sources or
  // glare, not attenuated scene: do not dehaze them, or glare would be
  // amplified into a blob that swallows nearby lights.
  tt = mix(tt, 1.0, smoothstep(1.05, 1.6, Y / max(AY, 1e-3)));
  vec3 J = max((I - A) / tt + A, vec3(0.0));

  float YJ = max(dot(J, LUMA), 0.0);
  // The base of J follows from the base of I because J is affine in I for a smooth t.
  float b1 = max((base1 - AY) / tt + AY, 0.0);
  const float E = 0.004;
  float lj = log(YJ + E);
  float l1 = log(b1 + E);
  // Expected pixel noise of log(YJ): sensor noise, amplified by 1/t.
  float nLog = 2.0 * sqrt(max(Y, 0.0)) * uNoise / tt / (YJ + E);
  float d1 = lj - l1;
  // Coring: detail weaker than ~3x the noise is not boosted (grain stays grain-sized).
  d1 *= smoothstep(1.5 * nLog, 4.0 * nLog, abs(d1));
  // Contrast limit: the added detail is clipped, as CLAHE clips its histogram.
  // (A coarser second scale was tried and removed: its non-edge-aware base made halos.)
  float add = clamp(d1 * uBoost, -uLimit, uLimit);
  float Yn = exp(lj + add) - E;
  float Ys = clamp((Yn - uLo) / max(uHi - uLo, 0.5), 0.0, 1.0);
  Yn = mix(Yn, Ys, uLevelsMix);
  float ratio = clamp((Yn + E) / (YJ + E), 0.0, 4.0);
  vec3 o = J * ratio;
  // Soft highlight shoulder instead of hard clipping, so bright neighbours
  // (two headlights) stay distinct. Scaled by the processing amount.
  float yo = dot(o, LUMA);
  const float KNEE = 0.7;
  if (yo > KNEE && uShoulder > 0.0) {
    float ys = KNEE + (1.0 - KNEE) * (1.0 - exp(-(yo - KNEE) / (1.0 - KNEE)));
    // Compress only what processing added: never below the input's own brightness.
    ys = max(ys, min(yo, Y));
    o *= mix(1.0, ys / yo, uShoulder);
  }
  if (uMono == 1) o = vec3(dot(o, LUMA));
  // Alpha carries the effective transmission, i.e. how much noise was amplified.
  outColor = vec4(clamp(o, 0.0, 1.0), tt);
}
`;

/** 6 + 7. Edge-aware (bilateral) denoise, strongest where transmission is
 *  lowest, cored mild sharpening, red/amber light preservation, sRGB encode. */
export const FINAL = `
uniform sampler2D uJ;
uniform sampler2D uLin;
uniform float uDenoise;
uniform float uSharpen;
uniform float uNoise;
uniform float uGain;
void main() {
  ivec2 size = textureSize(uJ, 0);
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 c0 = texelFetch(uJ, p, 0);
  vec3 c = c0.rgb;
  float t = c0.a;
  float sc = sqrt(dot(c, LUMA));
  vec3 O = dec(texelFetch(uLin, p, 0).rgb);
  float yI = dot(O, LUMA);
  float yJ = dot(c, LUMA);
  // Noise is measured on the input in the sqrt-luminance domain. In the output
  // it is amplified by 1/t, by the global stretch, and by sqrt(yI / yJ) where
  // recovery made a region darker.
  float rel = sqrt((yI + 0.002) / (yJ + 0.002));
  float rs = max(0.004, 3.0 * uNoise * uGain * rel / max(t, 0.15));
  float inv2rs2 = 1.0 / (2.0 * rs * rs);
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  vec3 box = vec3(0.0);
  for (int dy = -2; dy <= 2; dy++) {
    for (int dx = -2; dx <= 2; dx++) {
      vec3 s = texelFetch(uJ, clamp(p + ivec2(dx, dy), ivec2(0), size - 1), 0).rgb;
      float dl = sqrt(dot(s, LUMA)) - sc;
      float w = exp(-float(dx * dx + dy * dy) * 0.2222 - dl * dl * inv2rs2);
      acc += s * w;
      wsum += w;
      if (abs(dx) <= 1 && abs(dy) <= 1) box += s;
    }
  }
  vec3 den = acc / wsum;
  // Denoise by the total visible noise gain: strongest where t is lowest.
  float ampl = uGain / max(t, 0.12) * pow((yI + 0.01) / (yJ + 0.01), 0.58);
  float k = uDenoise * smoothstep(1.1, 2.5, ampl);
  vec3 d = mix(c, den, k);
  vec3 m3 = box / 9.0;
  float hfl = abs(sqrt(dot(d, LUMA)) - sqrt(dot(m3, LUMA)));
  float core = smoothstep(rs * 0.7, rs * 2.0, hfl);
  vec3 o = max(d + uSharpen * core * (d - m3), vec3(0.0));

  // Red and amber lights (including fog-pinkened tail lights): the output
  // must be at least as bright in red and at least as saturated as the input.
  float mxO = max(O.r, max(O.g, O.b));
  float satO = (mxO - min(O.r, min(O.g, O.b))) / max(mxO, 1e-4);
  float gr = O.g / max(O.r, 1e-4);
  float br = O.b / max(O.r, 1e-4);
  float mask = smoothstep(0.12, 0.25, O.r)
             * (1.0 - smoothstep(0.75, 0.87, gr))
             * (1.0 - smoothstep(0.75, 0.87, br))
             * smoothstep(0.1, 0.2, satO);
  float mxo = max(o.r, max(o.g, o.b));
  float sato = (mxo - min(o.r, min(o.g, o.b))) / max(mxo, 1e-4);
  float ok = step(O.r, o.r + 1e-4) * step(satO - 1e-4, sato);
  float lo = dot(o, LUMA);
  float lO = max(dot(O, LUMA), 1e-5);
  float scale = min(max(1.0, lo / lO), 1.0 / max(mxO, 1e-4));
  vec3 keep = mix(O * scale, o, ok);
  o = mix(o, keep, mask);
  // Bright light sources of any colour (headlights, street lamps) are never
  // output darker than they came in.
  float lw = smoothstep(0.6, 0.85, yI);
  float lnow = max(dot(o, LUMA), 1e-5);
  o *= mix(1.0, max(1.0, yI / lnow), lw);
  outColor = vec4(linToSrgb(o), 1.0);
}
`;

/** Low-resolution statistics read back to the CPU: block mean colour in sRGB
 *  (rgb) and mean |Laplacian| of sqrt-luminance (a, x4) as a noise probe. */
export const STATS = `
uniform sampler2D uLin;
uniform vec2 uCells;
float sl(ivec2 q, ivec2 size) {
  return sqrt(max(dot(dec(texelFetch(uLin, clamp(q, ivec2(0), size - 1), 0).rgb), LUMA), 0.0));
}
void main() {
  ivec2 isize = textureSize(uLin, 0);
  vec2 size = vec2(isize);
  vec2 cell = size / uCells;
  vec2 origin = floor(gl_FragCoord.xy) * cell;
  vec3 acc = vec3(0.0);
  for (int j = 0; j < 4; j++) {
    for (int i = 0; i < 4; i++) {
      vec2 px = origin + cell * (vec2(float(i), float(j)) + 0.5) / 4.0;
      acc += dec(texture(uLin, px / size).rgb);
    }
  }
  acc /= 16.0;
  float lap = 0.0;
  for (int j = 0; j < 2; j++) {
    for (int i = 0; i < 2; i++) {
      ivec2 q = ivec2(origin + cell * vec2(0.25 + 0.5 * float(i), 0.25 + 0.5 * float(j)));
      float c = sl(q, isize);
      lap += abs(4.0 * c - sl(q + ivec2(1, 0), isize) - sl(q - ivec2(1, 0), isize)
                         - sl(q + ivec2(0, 1), isize) - sl(q - ivec2(0, 1), isize));
    }
  }
  outColor = vec4(linToSrgb(acc), clamp(lap, 0.0, 1.0));
}
`;

/** Draws to the screen: enhanced, original, or a split (original left, enhanced right). */
export const BLIT = `
uniform sampler2D uEnh;
uniform sampler2D uLin;
uniform int uView;
uniform float uDim;
uniform float uLineW;
void main() {
  vec3 c;
  bool left = vUv.x < 0.5;
  if (uView == 1 || (uView == 2 && left)) c = linToSrgb(dec(texture(uLin, vUv).rgb));
  else c = texture(uEnh, vUv).rgb;
  if (uView == 2 && abs(vUv.x - 0.5) < uLineW) c = vec3(0.85);
  outColor = vec4(c * uDim, 1.0);
}
`;
