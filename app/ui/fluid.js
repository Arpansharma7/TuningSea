'use strict';
/* fluid.js — FluidType: outlined wordmark revealed by a liquid glass cursor.
 * Classic-script port of the FluidType web component (TSX source provided
 * by the user). A WebGL2 canvas paints the words as an outlined mask and
 * reveals a chromatic, liquid-glass trail where the pointer passes. At rest
 * a slow light sweep travels across the words. Mount with
 * window.TS.fluid.mount(host, options); the host is a positioned block sized
 * by CSS (its computed font styles are used to draw the words). Returns an
 * unmount function, or null when WebGL 2 / float targets are unavailable.
 * Under reduced motion the trail is disabled but the outline + sweep still
 * render as a static frame.
 */
window.TS = window.TS || {};

(function () {
  const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

  const head = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
`;

  const COPY = `${head}
uniform sampler2D uTexture;
void main() { o = texture(uTexture, vUv); }`;

  // A 9-tap gaussian, one direction per pass.
  const BLUR = `${head}
uniform sampler2D uTexture;
uniform vec2 uDelta;
void main() {
  vec4 c = texture(uTexture, vUv) * 0.1633;
  vec2 d = uDelta;
  c += (texture(uTexture, vUv - d) + texture(uTexture, vUv + d)) * 0.1531; d += uDelta;
  c += (texture(uTexture, vUv - d) + texture(uTexture, vUv + d)) * 0.12245; d += uDelta;
  c += (texture(uTexture, vUv - d) + texture(uTexture, vUv + d)) * 0.0918; d += uDelta;
  c += (texture(uTexture, vUv - d) + texture(uTexture, vUv + d)) * 0.051;
  o = c;
}`;

  // The paint: a quarter-size texture that remembers the trail. xy is its
  // velocity (0.5 is still), z and w two weights that fade at different rates.
  const PAINT = `${head}
uniform sampler2D uLow, uPrev;
uniform vec2 uTexel;
uniform vec4 uFrom, uTo; // xy: pixels, z: radius, w: weight
uniform float uPush;
uniform vec3 uFade; // velocity, weight 1, weight 2
uniform vec2 uVel;
vec2 segment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return vec2(length(pa - ba * h), h);
}
void main() {
  vec2 s = segment(gl_FragCoord.xy, uFrom.xy, uTo.xy);
  vec2 rw = mix(uFrom.zw, uTo.zw, s.y);
  float d = (1.0 - smoothstep(-0.01, max(rw.x, 1e-4), s.x)) * step(1e-4, rw.x);
  vec2 push = (0.5 - texture(uLow, vUv).xy) * uPush;
  vec4 data = texture(uPrev, vUv + push * uTexel);
  data.xy -= 0.5;
  vec4 delta = (uFade.xxyz - 1.0) * data;
  delta += vec4(uVel * d, rw.yy * d);
  delta.zw = sign(delta.zw) * max(vec2(0.004), abs(delta.zw));
  data += delta;
  data.xy += 0.5;
  o = clamp(data, 0.0, 1.0);
}`;

  // The lens: the trail is glass over a dark, streaky field of colour.
  const DISPLAY = `${head}
uniform sampler2D uPaint, uMask, uLow, uLine;
uniform vec2 uPaintTexel, uMaskTexel;
uniform float uDisp, uSeed, uTime, spill, still, uInk;
uniform vec3 outline, c0, c1, c2, c3;
// A chrome ramp: black, into the deep colour, up to the light one, and a white highlight at the top.
vec3 ramp(vec3 deep, vec3 light, float x) {
  vec3 c = mix(vec3(0.0), deep, smoothstep(0.08, 0.42, x));
  c = mix(c, light, smoothstep(0.42, 0.78, x));
  return mix(c, vec3(1.0), smoothstep(0.93, 1.0, x));
}
// Under reduced motion there's no paint, only the resting sweep, held still.
vec4 paint(vec2 uv) {
  if (still > 0.5) return vec4(0.5, 0.5, 0.0, 0.0);
  return texture(uPaint, uv);
}
float weightAt(vec2 p) { vec4 d = paint(p); return (d.z + d.w) * 0.5; }
// What sits behind the glass: a dark chrome, like a lit scene seen through liquid.
vec3 scene(vec2 p) {
  vec2 q = p * vec2(4.2, 2.6);
  q += 0.5 * sin(q.yx * 1.1 + vec2(uTime * 0.16, -uTime * 0.12));
  q += 0.22 * sin(q.yx * 2.7 - uTime * 0.1);
  // Streaks alternate warm and cool, so colours only change in the dark between them.
  float phase = q.x * 2.6 + 1.7 * sin(q.y * 1.3 + q.x * 0.4);
  float v = 0.5 + 0.5 * sin(phase);
  float k = floor((phase - 1.5708) / 6.2832 + 0.5);
  float warm = mod(k, 2.0);
  float light = pow(v, 2.4);
  return mix(ramp(c0, c1, light), ramp(c2, c3, light), warm);
}
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
// How much of a letter edge there is at a point.
float edgeAt(vec2 p) {
  vec2 t = uMaskTexel * 1.5;
  float ex = texture(uMask, p + vec2(t.x, 0.0)).r - texture(uMask, p - vec2(t.x, 0.0)).r;
  float ey = texture(uMask, p + vec2(0.0, t.y)).r - texture(uMask, p - vec2(0.0, t.y)).r;
  return smoothstep(0.15, 0.8, length(vec2(ex, ey)));
}
void main() {
  float inside = texture(uMask, vUv).r;
  // The outline comes from its own stroked, anti-aliased mask (2026-12-30):
  // a texture derivative over the filled glyph mask produced jagged, uneven
  // 1-2 texel lines that read as "distorted text" on thin strokes.
  float edge = texture(uLine, vUv).r;
  vec4 data = paint(vUv);
  float weight = (data.z + data.w) * 0.5;
  vec3 rgb = vec3(0.0);
  vec3 rim = vec3(0.0);
  float a = 0.0;
  float cover = smoothstep(0.004, 0.12, weight);
  if (weight > 0.004) {
    vec2 vel = (0.5 - data.xy - 0.001) * 2.0 * weight;
    float bn = hash(gl_FragCoord.xy + uSeed);
    // The glass body: a normal from the trail's thickness.
    vec2 e = uPaintTexel * 2.5;
    vec2 g = vec2(weightAt(vUv + vec2(e.x, 0.0)) - weightAt(vUv - vec2(e.x, 0.0)), weightAt(vUv + vec2(0.0, e.y)) - weightAt(vUv - vec2(0.0, e.y)));
    vec3 n = normalize(vec3(-g * 10.0, 1.0));
    float body = smoothstep(0.0, 0.5, weight);
    vec2 refr = n.xy * 0.09 * body;
    vec4 soft = still > 0.5 ? vec4(0.5, 0.5, 0.0, 0.0) : texture(uLow, vUv);
    float softWeight = (soft.z + soft.w) * 0.5;
    float age = clamp(soft.z - soft.w, 0.0, 1.0);
    vec2 look = vUv * 0.3 + n.xy * 0.6 * body + (0.5 - soft.xy) * 2.2 + vec2(0.9, -0.5) * softWeight + vec2(age * 1.8, age * 0.45);
    // Nine taps along the motion, jittered so they never band.
    vec2 velocity = vel * 6.0 * uPaintTexel;
    vec2 p = look + bn * velocity;
    vec2 disp = (refr * uDisp * 4.0 + velocity * uDisp * 2.0 + n.xy * uDisp * 0.04) * mix(0.2, 1.0, body);
    vec3 col = vec3(0.0);
    for (int i = 0; i < 9; i++) {
      vec2 q = p + velocity * 2.0 * float(i);
      col.r += scene(q + disp).r;
      col.g += scene(q).g;
      col.b += scene(q - disp).b;
    }
    col /= 9.0;
    float fres = pow(1.0 - n.z, 1.2);
    col *= 0.42 + fres * 2.2;
    col += vec3(0.13, 0.15, 0.18) * body * (0.7 + fres) * (1.0 - min(1.0, max(col.r, max(col.g, col.b))));
    col += sin(vec3(vel.x + vel.y) * 40.0 + vec3(0.0, 2.0, 4.0) * 0.5 + bn * 0.6) * (1.0 - smoothstep(-0.9, 0.4, weight)) * max(abs(vel.x), abs(vel.y)) * 0.6;
    float spec = pow(max(dot(n, normalize(vec3(-0.45, 0.6, 0.9))), 0.0), 28.0);
    col += vec3(1.0, 0.98, 0.95) * spec * 1.0 * body;
    col = max(col, 0.0);
    // The bevel: the letter outlines seen through the same lens.
    vec2 rq = vUv - n.xy * uMaskTexel * 3.0;
    vec2 rd = (n.xy * 2.0 + normalize(vel + 1e-5) * 1.5) * uMaskTexel * (0.5 + uDisp * 10.0) * mix(0.3, 1.0, body);
    vec3 rgbRim = vec3(edgeAt(rq + rd), edgeAt(rq), edgeAt(rq - rd));
    rim = mix(vec3(dot(rgbRim, vec3(0.333))), rgbRim, 0.6) * smoothstep(0.03, 0.3, weight) * (0.5 + fres);
    // Inside the letters the glass shows in full; outside it's a dark, tinted smoke.
    float show = mix(spill * smoothstep(0.02, 0.45, weight), 1.0, inside);
    col = mix(mix(vec3(dot(col, vec3(0.3, 0.59, 0.11))), col, 0.45) * 0.7, col, inside);
    rgb = col * cover * show;
    a = clamp(max(max(rgb.r, rgb.g), rgb.b) + cover * 0.3 * show, 0.0, 1.0);
  }
  // At rest a band of light travels right to left across the words.
  // Owner pass 2026-12-30: outline only — the letters stay hollow so the
  // sea shows through and the glass trail fills them on hover. No body
  // fill; the resting outline is bright enough to read between waves.
  float w = fract((vUv.x + uTime * 0.25) / 1.5);
  float sweep = smoothstep(0.0, 0.2, w) * (1.0 - smoothstep(0.5, 0.72, w));
  vec3 tint = mix(vec3(1.0, 0.86, 0.8), vec3(1.0), sweep);
  float lineK = mix(0.85, 1.0, sweep);
  vec3 line = outline * tint * lineK;
  if (uInk < 0.5) {
    // Dark theme: light is added over the abyss.
    rgb += line * edge * (1.0 - cover);
    rgb += rim * 0.9;
    a = max(a, max(max(line.r, line.g), line.b) * edge);
    a = max(a, max(rim.r, max(rim.g, rim.b)) * 0.9);
  } else {
    // Light theme: additive light cannot darken a pale wave, so the outline
    // is painted as ink over the scene (premultiplied over).
    float inkA = clamp(lineK * edge * (1.0 - cover), 0.0, 1.0);
    rgb = outline * inkA + rgb * (1.0 - inkA);
    a = inkA + a * (1.0 - inkA);
    rgb += rim * 0.85;
    a = max(a, max(rim.r, max(rim.g, rim.b)) * 0.85);
  }
  o = vec4(rgb, a);
}`;

  const hex = (h) => {
    const v = parseInt(String(h).replace('#', ''), 16);
    return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
  };

  function motionReduced() {
    return document.documentElement.classList.contains('reduce-motion')
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  let activeUnmount = null;

  function mount(host, options) {
    if (!host || !host.isConnected) return null;
    // One live instance at a time (same rule as shader/ascii mounts).
    if (activeUnmount) { activeUnmount(); activeUnmount = null; }

    const opts = options || {};
    const lines = Array.isArray(opts.lines) && opts.lines.length ? opts.lines : [String(opts.text || host.textContent || '').trim()];
    // Dark wordmark: monochrome bone/greige only (owner request: single
    // previous colour family, no extra hue). Light keeps the iris family.
    const themeLight = document.documentElement.dataset.theme === 'light';
    const defaultColors = themeLight
      ? ['#4f46e5', '#7c3aed', '#0e7490', '#be185d']
      : ['#d1cfc0', '#e8e3da', '#8e8a83', '#d1cfc0'];
    const colors = (Array.isArray(opts.colors) && opts.colors.length ? opts.colors : defaultColors).slice();
    const spill = typeof opts.spill === 'number' ? opts.spill : 0.16;
    const linger = typeof opts.linger === 'number' ? opts.linger : 2.8;
    const swirl = typeof opts.swirl === 'number' ? opts.swirl : 1;
    const aberration = typeof opts.aberration === 'number' ? opts.aberration : 50;
    const mark = opts.mark || null;
    // Outline colour follows the theme: bone white over the near-black
    // dark hero, deep iris ink over the pale light-theme waves (white on
    // the light hero washed out completely).
    const inkMode = themeLight ? 1 : 0;
    const outlineDefault = inkMode
      ? 'rgba(58,45,166,1)'
      : 'rgba(232,227,218,0.95)';
    const fallbackInk = inkMode
      ? 'rgba(58,45,166,0.95)'
      : 'rgba(232,227,218,0.92)';
    const outline = typeof opts.outline === 'string' ? opts.outline : outlineDefault;

    const reduced = motionReduced();
    // Probe WebGL2 before touching the DOM so we can leave a fallback.
    const glProbe = document.createElement('canvas').getContext('webgl2');
    if (!glProbe) {
      host.textContent = lines.join(' ');
      host.style.setProperty('color', fallbackInk, 'important');
      host.style.setProperty('-webkit-text-fill-color', fallbackInk, 'important');
      return null;
    }

    // Build DOM: canvas + sr-only heading (accessible name).
    host.innerHTML = '';
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    const canvas = document.createElement('canvas');
    canvas.className = 'fluid-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    const sr = document.createElement('h2');
    sr.className = 'sr-only';
    sr.textContent = lines.join(' ');
    host.appendChild(canvas);
    host.appendChild(sr);

    const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, alpha: true, antialias: false });
    if (!gl) {
      host.textContent = lines.join(' ');
      host.style.setProperty('color', fallbackInk, 'important');
      host.style.setProperty('-webkit-text-fill-color', fallbackInk, 'important');
      return null;
    }
    const float = gl.getExtension('EXT_color_buffer_float');
    const still = reduced || !float;
    const words = lines.slice();
    const logo = mark;

    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.warn('FluidType shader:', gl.getShaderInfoLog(s));
      return s;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT);
    const shaders = [vs];
    const program = (src) => {
      const fs = compile(gl.FRAGMENT_SHADER, src);
      shaders.push(fs);
      const p = gl.createProgram();
      gl.attachShader(p, vs);
      gl.attachShader(p, fs);
      gl.bindAttribLocation(p, 0, 'aPos');
      gl.linkProgram(p);
      const uniforms = {};
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < n; i++) {
        const name = gl.getActiveUniform(p, i).name;
        uniforms[name] = gl.getUniformLocation(p, name);
      }
      return { p, u: uniforms };
    };
    const P = { copy: program(COPY), blur: program(BLUR), paint: program(PAINT), display: program(DISPLAY) };

    // One triangle that covers the screen.
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const made = [];
    const target = (w, h) => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.viewport(0, 0, w, h);
      gl.clearColor(0.5, 0.5, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const t = { tex, fbo, w, h };
      made.push(t);
      return t;
    };
    const freeTargets = () => {
      made.forEach((t) => { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); });
      made.length = 0;
    };

    let W = 0;
    let H = 0;
    let dpr = 1;
    let curr = null;
    let prevT = null;
    let low = null;
    let lowTmp = null;
    const mask = gl.createTexture();
    const lineMask = gl.createTexture();

    const draw = (dest) => {
      if (dest) {
        gl.viewport(0, 0, dest.w, dest.h);
        gl.bindFramebuffer(gl.FRAMEBUFFER, dest.fbo);
      } else {
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    const bind = (unit, t) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, t.tex);
      return unit;
    };

    // The words as a texture, filled, at the screen's own size.
    const paintMask = () => {
      const MS = 2; // supersample the mask: smooth downsampled stroke edges
      const c = document.createElement('canvas');
      c.width = canvas.width * MS;
      c.height = canvas.height * MS;
      const g = c.getContext('2d');
      const cs = getComputedStyle(host);
      const family = cs.fontFamily;
      const weight = cs.fontWeight;
      const track = parseFloat(cs.letterSpacing) / parseFloat(cs.fontSize) || 0;
      const font = (px) => {
        g.font = `${weight} ${px}px ${family}`;
        if ('letterSpacing' in g) g.letterSpacing = `${track * px}px`;
      };
      // Second canvas: the same words as a stroked outline (the visible line).
      const lc = document.createElement('canvas');
      lc.width = c.width;
      lc.height = c.height;
      const lg = lc.getContext('2d');
      const fontLine = (px) => {
        lg.font = `${weight} ${px}px ${family}`;
        if ('letterSpacing' in lg) lg.letterSpacing = `${track * px}px`;
      };
      const MARK = 1.08;
      const GAP = 0.2;
      const widthAt = (px, i) => {
        font(px);
        const cap = g.measureText('H').actualBoundingBoxAscent;
        return g.measureText(words[i]).width + (logo && i === 0 ? cap * MARK + px * GAP : 0);
      };
      const widest = Math.max(...words.map((_, i) => widthAt(100, i)));
      // Wordmark scale (2026-12-30): 1.3 filled the whole hero band edge to
      // edge; 1.1 keeps it a confident centrepiece with air around it.
      const scale = typeof opts.sizeScale === 'number' ? opts.sizeScale : 0.8;
      const size = Math.min((c.width * 0.96 * 100) / Math.max(1, widest), (c.height * 0.92) / Math.max(1, words.length * 0.86)) * scale;
      font(size);
      const cap = g.measureText('H').actualBoundingBoxAscent;
      const lead = size * 0.86;
      const top = c.height / 2 - (lead * (words.length - 1)) / 2;
      g.textAlign = 'left';
      g.textBaseline = 'alphabetic';
      g.fillStyle = 'rgb(255,0,0)';
      g.strokeStyle = 'rgb(255,0,0)';
      words.forEach((w, i) => {
        const mid = top + i * lead;
        let x = c.width / 2 - widthAt(size, i) / 2;
        font(size);
        if (logo && i === 0) {
          const m = cap * MARK;
          g.save();
          g.translate(x + m / 2, mid);
          g.scale(m / 100, m / 100);
          (logo.paths || []).forEach((d) => g.fill(new Path2D(d)));
          if (logo.cut) {
            g.globalCompositeOperation = 'destination-out';
            g.lineWidth = logo.cutWidth || 2.6;
            g.stroke(new Path2D(logo.cut));
            g.globalCompositeOperation = 'source-over';
            g.fill(new Path2D(logo.cut));
          }
          g.restore();
          x += m + size * GAP;
        }
        g.fillText(w, x, mid + cap / 2);
        // Outline pass: measured in CSS px so it stays hairline-thin on a
        // tall wordmark and never closes the counters of a small one.
        fontLine(size);
        lg.textAlign = 'left';
        lg.textBaseline = 'alphabetic';
        lg.lineJoin = 'round';
        lg.lineCap = 'round';
        lg.lineWidth = Math.max(1.1, Math.min(2.6, size * 0.016));
        lg.strokeStyle = 'rgb(255,0,0)';
        lg.strokeText(w, x, mid + cap / 2);
      });
      gl.bindTexture(gl.TEXTURE_2D, lineMask);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, lc);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, mask);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    };

    // The pointer, in CSS pixels from the host's corner.
    const mouse = { x: 0, y: 0 };
    const prevMouse = { x: 0, y: 0 };
    let seen = false;
    let fresh = true;
    let idle = 0;
    const from = [0, 0, 0, 0];
    const to = [0, 0, 0, 0];
    const vel = [0, 0];

    const rebuildTargets = () => {
      if (still) return;
      freeTargets();
      const pw = Math.max(16, Math.round(W / 4));
      const ph = Math.max(16, Math.round(H / 4));
      const lw = Math.max(8, Math.round(W / 8));
      const lh = Math.max(8, Math.round(H / 8));
      curr = target(pw, ph);
      prevT = target(pw, ph);
      low = target(lw, lh);
      lowTmp = target(lw, lh);
      vel[0] = vel[1] = 0;
      fresh = true;
    };

    const layout = (opts = {}) => {
      W = host.clientWidth;
      H = host.clientHeight;
      // Render the canvas at >=1.5x and the masks at 2x of that (2026-12-30):
      // a 1:1 canvas made the thin stroke alias into a jagged, uneven line.
      dpr = Math.min(2, Math.max(1.5, window.devicePixelRatio || 1));
      canvas.width = Math.max(1, Math.round(W * dpr));
      canvas.height = Math.max(1, Math.round(H * dpr));
      if (opts.rebuild !== false) rebuildTargets();
      if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(() => { if (!disposed) { paintMask(); wake(true); } });
      }
      paintMask();
    };

    // One step of the paint.
    const step = (dt) => {
      if (!curr || !prevT || !low || !lowTmp) return;
      const f = dt * 60;
      const moved = Math.hypot(mouse.x - prevMouse.x, mouse.y - prevMouse.y);
      idle = moved > 0.5 ? 0 : idle + dt;
      let radius = 70 * Math.min(moved / 90, 1);
      if (!seen) radius = 0;
      radius = (radius / Math.max(1, H)) * curr.h;
      const fade = Math.min(Math.max((idle - 0.6) * 1.2, 0), 1);
      const keep = 1 / Math.max(0.2, linger);
      from[0] = to[0]; from[1] = to[1]; from[2] = to[2]; from[3] = to[3];
      to[0] = (mouse.x / Math.max(1, W)) * curr.w;
      to[1] = (1 - mouse.y / Math.max(1, H)) * curr.h;
      to[2] = radius;
      to[3] = 1;
      if (fresh && seen) {
        from[0] = to[0]; from[1] = to[1]; from[2] = to[2]; from[3] = to[3];
        fresh = false;
      }
      const damp = Math.pow(0.8, f);
      vel[0] = vel[0] * damp + (to[0] - from[0]) * dt * 0.8;
      vel[1] = vel[1] * damp + (to[1] - from[1]) * dt * 0.8;
      prevMouse.x = mouse.x;
      prevMouse.y = mouse.y;

      const tmp = curr; curr = prevT; prevT = tmp;
      gl.useProgram(P.paint.p);
      const u = P.paint.u;
      gl.uniform1i(u.uPrev, bind(0, prevT));
      gl.uniform1i(u.uLow, bind(1, low));
      gl.uniform2f(u.uTexel, 1 / curr.w, 1 / curr.h);
      gl.uniform4f(u.uFrom, from[0], from[1], from[2], from[3]);
      gl.uniform4f(u.uTo, to[0], to[1], to[2], to[3]);
      gl.uniform1f(u.uPush, 22 * swirl);
      gl.uniform3f(u.uFade, Math.pow(0.96 - fade * 0.06, f), Math.pow(0.92 - fade * 0.1, f * keep), Math.pow(0.75 - fade * 0.1, f * keep));
      gl.uniform2f(u.uVel, vel[0], vel[1]);
      draw(curr);

      gl.useProgram(P.copy.p);
      gl.uniform1i(P.copy.u.uTexture, bind(0, curr));
      draw(low);
      gl.useProgram(P.blur.p);
      for (let i = 0; i < 2; i++) {
        gl.uniform1i(P.blur.u.uTexture, bind(0, low));
        gl.uniform2f(P.blur.u.uDelta, 1 / low.w, 0);
        draw(lowTmp);
        gl.uniform1i(P.blur.u.uTexture, bind(0, lowTmp));
        gl.uniform2f(P.blur.u.uDelta, 0, 1 / low.h);
        draw(low);
      }
    };

    const probe = document.createElement('canvas').getContext('2d');
    const parsed = new Map();
    const parseColor = (col) => {
      if (parsed.has(col)) return parsed.get(col);
      probe.clearRect(0, 0, 1, 1);
      probe.fillStyle = col;
      probe.fillRect(0, 0, 1, 1);
      const d = probe.getImageData(0, 0, 1, 1).data;
      const v = [d[0] / 255, d[1] / 255, d[2] / 255, d[3] / 255];
      parsed.set(col, v);
      return v;
    };

    const show = () => {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const u = P.display.u;
      gl.useProgram(P.display.p);
      if (curr) {
        gl.uniform1i(u.uPaint, bind(0, curr));
        gl.uniform2f(u.uPaintTexel, 1 / curr.w, 1 / curr.h);
        if (low) gl.uniform1i(u.uLow, bind(3, low));
      } else {
        gl.uniform2f(u.uPaintTexel, 4 / Math.max(1, W), 4 / Math.max(1, H));
      }
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, mask);
      gl.uniform1i(u.uMask, 1);
      gl.uniform2f(u.uMaskTexel, 1 / canvas.width, 1 / canvas.height);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, lineMask);
      gl.uniform1i(u.uLine, 2);
      gl.uniform1f(u.spill, spill);
      gl.uniform1f(u.uDisp, (aberration / 100) * 0.2);
      gl.uniform1f(u.uSeed, still ? 0 : Math.random() * 100);
      gl.uniform1f(u.still, still ? 1 : 0);
      gl.uniform1f(u.uInk, inkMode);
      gl.uniform1f(u.uTime, still ? 2 : (performance.now() - born) / 1000);
      const o = parseColor(outline);
      gl.uniform3f(u.outline, o[0] * o[3], o[1] * o[3], o[2] * o[3]);
      const cs = colors.map(hex);
      gl.uniform3fv(u.c0, cs[0]);
      gl.uniform3fv(u.c1, cs[1 % cs.length]);
      gl.uniform3fv(u.c2, cs[2 % cs.length]);
      gl.uniform3fv(u.c3, cs[3 % cs.length]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disable(gl.BLEND);
    };

    // The loop: runs only while on screen. The paint steps only while the trail
    // is still fading (a few seconds after the last input or the intro).
    let raf = 0;
    let then = performance.now();
    let running = false;
    let visible = false;
    let busyUntil = 0;
    let disposed = false;
    let intro = -1; // when the opening sweep started
    let pointing = false;
    const born = performance.now();
    const frame = (now) => {
      if (!document.contains(host) || !document.contains(canvas)) { unmount(); return; }
      const dt = Math.min(1 / 20, Math.max(1 / 240, (now - then) / 1000));
      then = now;
      if (!still) {
        // The opening sweep: a loose figure across the words.
        if (intro >= 0 && !pointing) {
          const t = (now - intro) / 2600;
          if (t <= 1) {
            mouse.x = W * (0.14 + 0.72 * t);
            mouse.y = H * (0.5 + Math.sin(t * Math.PI * 2.5) * 0.12);
            if (!seen) { prevMouse.x = mouse.x; prevMouse.y = mouse.y; seen = true; fresh = true; }
            busyUntil = now + 5000;
          } else {
            intro = -2;
            seen = false;
          }
        }
        if (now < busyUntil) step(dt);
      }
      show();
      // The gradient keeps sweeping while the words are on screen.
      if (visible && !still) raf = requestAnimationFrame(frame);
      else running = false;
    };
    const wake = (redraw) => {
      if (running) return;
      if (!visible && !redraw) return;
      running = true;
      then = performance.now();
      raf = requestAnimationFrame(frame);
    };
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      if (visible && intro === -1 && !still) intro = performance.now();
      wake(false);
    }, { threshold: 0.25 });
    io.observe(host);

    const onMove = (e) => {
      const b = host.getBoundingClientRect();
      mouse.x = e.clientX - b.left;
      mouse.y = e.clientY - b.top;
      if (!seen || !pointing) { prevMouse.x = mouse.x; prevMouse.y = mouse.y; seen = true; fresh = true; }
      pointing = true;
      busyUntil = performance.now() + 5000;
      wake(false);
    };
    const onLeave = () => { pointing = false; seen = false; };
    host.addEventListener('pointermove', onMove);
    host.addEventListener('pointerleave', onLeave);

    let resizeRaf = 0;
    let resizeSettle = 0;
    let lastW = 0;
    let lastH = 0;
    const ro = new ResizeObserver(() => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        if (disposed) return;
        const nw = host.clientWidth;
        const nh = host.clientHeight;
        if (nw === lastW && nh === lastH) return;
        lastW = nw; lastH = nh;
        // Repaint mask/canvas each frame (no sim-target reset) so text tracks
        // the sidebar transition without going blank or jumping at settle.
        layout({ rebuild: false });
        wake(true);
      });
      clearTimeout(resizeSettle);
      resizeSettle = window.setTimeout(() => {
        if (disposed) return;
        // Final crisp repaint at settled size (no target reset = no jump).
        lastW = 0; lastH = 0;
        layout({ rebuild: false });
        wake(true);
      }, 150);
    });
    ro.observe(host);
    layout();

    function unmount() {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(raf);
      cancelAnimationFrame(resizeRaf);
      clearTimeout(resizeSettle);
      io.disconnect();
      ro.disconnect();
      host.removeEventListener('pointermove', onMove);
      host.removeEventListener('pointerleave', onLeave);
      freeTargets();
      gl.deleteTexture(mask);
      gl.deleteTexture(lineMask);
      gl.deleteBuffer(vbo);
      gl.deleteVertexArray(vao);
      Object.values(P).forEach((prog) => gl.deleteProgram(prog.p));
      shaders.forEach((s) => gl.deleteShader(s));
      if (activeUnmount === unmount) activeUnmount = null;
    }

    activeUnmount = unmount;
    return unmount;
  }

  window.TS.fluid = { mount };
})();
