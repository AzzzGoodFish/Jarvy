/** Every picture of a Bot — the small still avatar and the large live one in a DM — is one model (A76), drawn by this
 * fragment shader: a flattened ball with two cat ears in one saturated colour, a soft light, a rim and a thin outline,
 * and a face of white lines wrapped across its 3D ellipsoid surface. The face is a set of numbers (eye shape, lids,
 * mouth, ears, squash), so a mood is a face and an action is the same face moving; nothing is drawn by hand at any
 * size, and 22 px and 88 px cannot drift apart. */

/** How the face looks. `look` rotates the eyes/face across the 3D surface; `yaw` turns the head (positive to the
 * viewer's right); `squash` above 1 flattens the body and below 1 makes it taller. `closed` morphs pill eyes smoothly
 * into the downward sleeping arc (`0..1`), and `mouthScale` smoothly scales mouth appearances/swaps (`0..1`). */
export interface Face {
  open: number; happy: number; closed: number; eyeScale: number; kind: number; lid: number; lidTilt: number; smile: number; blush: number;
  mouth: number; mouthOpen: number; mouthScale: number; earL: number; earR: number; tilt: number; lift: number; squash: number; yaw: number; look: [number, number];
  /** Turned about its own axis, in radians: a whole circle spins the cat around once (an act, A86). */
  spin: number;
}

/** A resting face: two pill eyes, ears up, nothing else. */
export const FACE: Face = { open: 1, happy: 0, closed: 0, eyeScale: 1, kind: 0, lid: 0, lidTilt: 0, smile: 0, blush: 0, mouth: 0, mouthOpen: 1, mouthScale: 1,
  earL: .22, earR: .22, tilt: 0, lift: 0, squash: 1, yaw: 0, look: [0, 0], spin: 0 };

/** The body all sizes share: a flattened ellipsoid, slightly narrower at the bottom, with the standard ears. */
export const BODY = { body: .85, waist: .10, ears: 1, earSize: 1.1, earX: .30, earY: .26, earW: .16, earH: .32, earBlend: .03,
  earThick: .060, eyeGap: .205, eyeSize: 1.22 };
/** The chosen lighting: a soft light from the upper left and a rim on the far edge, at every size. */
export const LIGHT = { lit: .55, rim: .5 };

const VERT = `attribute vec2 p; void main(){ gl_Position = vec4(p, 0., 1.); }`;
const FRAG = `
precision highp float;
uniform vec2 uRes, uLook;
uniform vec3 uColor, uInk;
uniform float uSquash, uEarL, uEarR, uOpen, uHappy, uClosed, uTilt, uLift, uZoom, uShadow, uYaw, uSpin;
uniform float uEars, uEarSize, uBody, uEyeGap, uEyeSize, uWaist, uEarX, uEarY, uEarW, uEarH, uEarBlend;
uniform float uKind, uEyeScale, uLid, uLidTilt, uSmile, uBlush, uMouth, uMouthOpen, uMouthScale, uEarThick;
uniform float uLit, uRim;

float smin(float a, float b, float k){ float h = max(k - abs(a - b), 0.) / k; return min(a, b) - h * h * k * .25; }
float sdEllipsoid(vec3 p, vec3 r){ float k0 = length(p / r), k1 = length(p / (r * r)); return k0 * (k0 - 1.) / k1; }
float sdTri(vec2 p, vec2 q){
  p.x = abs(p.x);
  vec2 a = p - q * clamp(dot(p, q) / dot(q, q), 0., 1.);
  vec2 b = p - q * vec2(clamp(p.x / q.x, 0., 1.), 1.);
  float s = -sign(q.y);
  vec2 d = min(vec2(dot(a, a), s * (p.x * q.y - p.y * q.x)), vec2(dot(b, b), s * (p.y - q.y)));
  return -sqrt(d.x) * sign(d.y);
}
float sdPill(vec2 q, float a, float r){ return length(vec2(q.x, q.y - clamp(q.y, -a, a))) - r; }
float sdSeg(vec2 p, vec2 a, vec2 b){ vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0., 1.); return length(pa - ba * h); }
float sdStar5(vec2 p, float r, float rf){
  const vec2 k1 = vec2(.809016994375, -.587785252292);
  const vec2 k2 = vec2(-k1.x, k1.y);
  p.x = abs(p.x);
  p -= 2. * max(dot(k1, p), 0.) * k1; p -= 2. * max(dot(k2, p), 0.) * k2;
  p.x = abs(p.x); p.y -= r;
  vec2 ba = rf * vec2(-k1.y, k1.x) - vec2(0., 1.);
  float h = clamp(dot(p, ba) / dot(ba, ba), 0., r);
  return length(p - ba * h) * sign(p.y * ba.x - p.x * ba.y);
}
mat2 rot(float a){ float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
float fill(float d){ return 1. - smoothstep(-.0035, .0035, d); }

// An ear: a fin standing on the head, thick down the middle and thin at both edges, thinner toward the tip — so from the
// side it is a pointed rhombus, not a slab. Melted in at the base, so it grows out of the ball instead of sitting on it.
float sdEar(vec3 q, float ang){
  q.xy = rot(ang) * q.xy;
  float h = uEarH * uEarSize, w = uEarW * uEarSize, round_ = .030 * uEarSize;
  float d2 = sdTri(q.xy - vec2(0., h), vec2(w, -h));
  float up = clamp((q.y + h * .05) / (h * 1.45), 0., 1.), across = clamp(abs(q.x) / w, 0., 1.);
  float half_ = uEarThick * uEarSize * (1. - .45 * up) * (1. - .55 * across * across);
  vec2 e = vec2(d2, abs(q.z) - half_);
  return min(max(e.x, e.y), 0.) + length(max(e, 0.)) - round_;
}

// Down to body space: lifted, tilted about the bottom edge, then squashed at a constant volume, so a squat ball widens.
vec3 toBody(vec3 p){
  p.y -= uLift;
  p.xz = rot(uYaw + uSpin) * p.xz;
  float floorY = -.58 * uBody;
  p.y -= floorY; p.xy = rot(uTilt) * p.xy; p.y += floorY;
  float widen = 1. / sqrt(max(uSquash, .55));
  p.x *= widen; p.z *= widen; p.y = (p.y - floorY) * uSquash + floorY;
  return p;
}
float map(vec3 p){
  vec3 b = toBody(p);
  vec3 bp = b;
  bp.x /= (1. + uWaist * clamp(-b.y, 0., 1.));
  float d = sdEllipsoid(bp, vec3(.58, .58 * uBody, .55));
  if (uEars > .5){
    float el = sdEar(bp - vec3(-uEarX, uEarY, -.01), uEarL);
    float er = sdEar(bp - vec3(uEarX, uEarY, -.01), -uEarR);
    d = smin(d, min(el, er), uEarBlend);
  }
  return d;
}
vec3 normal(vec3 p){ vec2 e = vec2(.0015, 0.); return normalize(vec3(map(p + e.xyy) - map(p - e.xyy), map(p + e.yxy) - map(p - e.yxy), map(p + e.yyx) - map(p - e.yyx))); }
float ao(vec3 p, vec3 n){ float o = 0., s = 1.; for (int i = 1; i <= 5; i++){ float h = .02 + .05 * float(i); o += (h - map(p + n * h)) * s; s *= .7; } return clamp(1. - 1.5 * o, 0., 1.); }

// One eye. 0 pill (with lids, continuous smile arc via uHappy, continuous closed arc via uClosed),
// 1 squeezed chevron, 2 star, 3 spiral, 4 closed in content (legacy discrete shortcut).
float eye(vec2 q, float side){
  q /= uEyeScale;
  float open = max(uOpen, .10), H = .105 * open, d;
  if (uKind < .5){
    float dPill = sdPill(vec2(q.x, q.y / open), .055, .05) * min(open, 1.);
    // Lids: the top cut slants (inner corner low = cross, high = worried); the bottom cut is a curve (a smiling eye).
    dPill = max(dPill, q.y - (H - 2. * H * uLid + uLidTilt * side * q.x));
    vec2 c = vec2(0., -H - .10 + uSmile * .14);
    dPill = max(dPill, -(length(q - c) - .10));
    vec2 qa = q - vec2(0., -.04);
    float dArc = max(abs(length(qa) - .062 * uEyeSize) - .0155, -qa.y + .004);
    vec2 qc = q - vec2(0., .035);
    float dClosed = max(abs(length(qc) - .062 * uEyeSize) - .0155, qc.y + .004);
    d = mix(dPill * uEyeSize, dArc, uHappy);
    d = mix(d, dClosed, uClosed);
  } else if (uKind < 1.5){
    vec2 tip = vec2(-side * .045, 0.);
    d = min(sdSeg(q, tip, vec2(side * .04, .060)), sdSeg(q, tip, vec2(side * .04, -.060))) - .016;
  } else if (uKind < 2.5){
    d = sdStar5(q * rot(side * .12), .090, .48) - .009;
  } else if (uKind < 3.5){
    float r = length(q), a = atan(q.y, q.x) * side, k = .036;
    d = max(abs(fract(r / k - a / 6.2831853) - .5) * k - .0085, r - .086);
  } else {
    vec2 qa = q - vec2(0., .035);
    d = max(abs(length(qa) - .062 * uEyeSize) - .0155, qa.y + .004);
  }
  return d * uEyeScale;
}

// Every mouth is a white line, the same pen as the eyes: no filled cavity, no tongue.
// 1 cat ω, 2 a smile, 3 an O (a yawn), 4 a short line, 5 wavy (a wry face), 6 a frown
float mouth(vec2 q){
  if (uMouth < .5 || uMouthScale < .02) return 0.;
  float sc = max(uMouthScale, .08);
  q /= sc;
  float w = .0115, d = 1.;
  if (uMouth < 1.5){
    float r = .032;
    float a = max(abs(length(q - vec2(-r, .010)) - r) - w, q.y - .010);
    float b = max(abs(length(q - vec2(r, .010)) - r) - w, q.y - .010);
    d = min(a, b);
  } else if (uMouth < 2.5){
    vec2 c = vec2(0., .044 * uMouthOpen);
    float R = .056 * uMouthOpen;
    d = max(abs(length(q - c) - R) - w, max(q.y - c.y + .004, abs(q.x) - R * .92));
  } else if (uMouth < 3.5){
    // Petite solid rounded pill-oval (same visual DNA as the pill eyes): blooms from a tiny sleepy dot into a cute
    // chibi yawn without a thick hollow ring.
    float r = .011 + .016 * uMouthOpen;
    float a = .016 * max(0., uMouthOpen - .22);
    d = sdPill(q, a, r);
  } else if (uMouth < 4.5){
    d = sdSeg(q, vec2(-.030, 0.), vec2(.030, 0.)) - w;
  } else if (uMouth < 5.5){
    d = max(abs(q.y - .009 * sin(q.x * 98.)) - .0105, abs(q.x) - .046);
  } else {
    d = max(abs(length(q - vec2(0., -.048)) - .048) - w, -(q.y + .020));
  }
  return fill(d * sc) * smoothstep(.02, .24, uMouthScale);
}

// Rotate a unit-sphere surface point by 3D spherical gaze angles so features wrap organically around the 3D ellipsoid
// with authentic foreshortening as the cat looks or turns, while matching exact front-facing proportions at rest.
vec3 gazeSphere(vec3 s, vec2 look){
  float gx = look.x / .58;
  float gy = look.y / (.58 * uBody);
  s.xz = rot(-gx) * s.xz;
  s.yz = rot(-gy) * s.yz;
  return s;
}

// The face is painted on the ball's curved 3D surface, so gaze and head turns exhibit true spherical parallax.
vec3 paintFace(vec3 b, vec3 base){
  if (b.z < -.06) return base;
  vec3 radii = vec3(.58, .58 * uBody, .55);
  vec3 s = normalize(b / radii);
  vec3 se = gazeSphere(s, uLook);
  vec2 pe = se.xy * radii.xy;
  float eyeMask = smoothstep(.05, .20, se.z);

  vec3 sb = gazeSphere(s, uLook * .42);
  vec2 pb = sb.xy * radii.xy;
  float blushMask = smoothstep(.05, .20, sb.z);

  vec3 sm = gazeSphere(s, vec2(uLook.x * .68, uLook.y * .50));
  vec2 pm = sm.xy * radii.xy;
  float mouthMask = smoothstep(.05, .20, sm.z);

  float ink = 0., blush = 0.;
  for (int i = 0; i < 2; i++){
    float side = i == 0 ? -1. : 1.;
    vec2 q = pe - vec2(side * uEyeGap, .01);
    ink = max(ink, fill(eye(q, side)) * eyeMask);
    vec2 qb = (pb - vec2(side * (uEyeGap + .092), .01 - .142)) / vec2(.080, .050);
    blush = max(blush, (1. - smoothstep(.75, 1.02, length(qb))) * blushMask);
  }
  base = mix(base, mix(uColor, vec3(1., .56, .72), .86), blush * uBlush);
  base = mix(base, uInk, max(ink, mouth(pm - vec2(0., .01 - .215)) * mouthMask));
  return base;
}

void main(){
  vec2 uv = (gl_FragCoord.xy - .5 * uRes) / uRes.y;
  vec3 ro = vec3(0., .30, 3.4), ta = vec3(0., -.02, 0.);
  vec3 ww = normalize(ta - ro), uu = normalize(cross(ww, vec3(0., 1., 0.))), vv = cross(uu, ww);
  vec3 rd = normalize(uv.x * uu + uv.y * vv + 2.45 * uZoom * ww);
  float t = 0., near = 9.; bool hit = false;
  for (int i = 0; i < 110; i++){
    float d = map(ro + rd * t);
    near = min(near, d);
    if (d < .0008){ hit = true; break; }
    t += d * .8; if (t > 6.) break;
  }
  vec4 col = vec4(0.);
  float tf = (-.585 - ro.y) / rd.y;
  if (tf > 0. && uShadow > 0.){
    vec3 g = ro + rd * tf;
    // Off the ground, the shadow tightens and fades, so a hop reads as a hop rather than as floating.
    float up = clamp(uLift / .35, 0., 1.), wide = 1. - .38 * up;
    float s = exp(-pow(length(vec2(g.x / (.95 * wide), g.z / (.8 * wide))) / (.58 * wide), 2.) * 2.0);
    col = vec4(0., 0., 0., .20 * s * uShadow * (1. - .55 * up));
  }
  if (hit){
    vec3 p = ro + rd * t, n = normal(p);
    vec3 L = normalize(vec3(-.5, .8, .75));
    // One solid colour, deepened toward the bottom edge and in the hollows, then a soft light from the upper left and a
    // rim that catches the far edge — with the outline, that is what makes a flat colour read as a round body.
    vec3 base = uColor * mix(.94, 1., smoothstep(-.62, .30, p.y)) * mix(.90, 1., ao(p, n));
    float lam = clamp((dot(n, L) + .45) / 1.45, 0., 1.);
    vec3 soft = uColor * mix(vec3(.80, .83, .93), vec3(1.), smoothstep(.08, .86, lam)) * mix(.88, 1., ao(p, n));
    base = mix(base, soft, uLit);
    base += uColor * uRim * pow(1. - max(dot(n, -rd), 0.), 3.2) * .55;
    base = paintFace(toBody(p), base);
    // The crease where the ears meet the head turns edge-on when the head turns, and takes the outline with it.
    base = mix(base, uColor * vec3(.55, .57, .65), (1. - smoothstep(.10, .17, max(dot(n, -rd), 0.))) * .85);
    col = vec4(base, 1.);
  }
  if (!hit && near < 9.){
    // The outline is a band of even width just outside the silhouette, so it does not vanish where the surface turns away
    // fast; a near miss inside the band paints the line over the shadow. Its width is a fixed share of the picture, so
    // the DM figure gets a clear edge and a 22 px avatar a hairline, as in the design study.
    float w = .003 * t;
    float edge = 1. - smoothstep(w * .55, w, near);
    if (edge > 0.) col = vec4(mix(col.rgb, uColor * vec3(.55, .57, .65), edge), max(col.a, edge));
  }
  gl_FragColor = vec4(col.rgb * col.a, col.a);
}`;

/** Projects the 3D crown anchor on top of the ellipsoid through the exact same inverse-body transform and perspective
 * camera used by the fragment shader, so the crown stays locked to the 3D head through yaw, spin, tilt, squash & lift. */
export function crownAt(face: Face, zoom: number) {
  const floorY = -0.58 * BODY.body;
  // Crown sits just atop the crown of the head (body-space y ≈ +0.58 * body + 0.045)
  const dy = (0.58 * BODY.body + 0.045 - floorY) / Math.max(face.squash, 0.55);
  // Undo tilt around (0, floorY): inverse of rot(uTilt) on (0, dy) is (-sin(tilt)*dy, cos(tilt)*dy)
  const x2 = -Math.sin(face.tilt) * dy;
  const y2 = Math.cos(face.tilt) * dy + floorY;
  // Undo yaw + spin in XZ: shader rotates by ang = -face.yaw + face.spin, so world point rotates by -ang
  const ang = -face.yaw + face.spin;
  const px = Math.cos(ang) * x2;
  const py = y2 + face.lift;
  const pz = Math.sin(ang) * x2;

  // Exact camera basis from shader: ro = (0, 0.30, 3.4), ta = (0, -0.02, 0)
  const roY = 0.30, roZ = 3.4, taY = -0.02;
  const dz = -roZ, dyc = taY - roY, len = Math.hypot(dyc, dz);
  const wwY = dyc / len, wwZ = dz / len;
  // uu = (1, 0, 0), vv = cross(uu, ww) = (0, -wwZ, wwY)
  const vvY = -wwZ, vvZ = wwY;
  const vx = px, vy = py - roY, vz = pz - roZ;
  const depth = vx * 0 + vy * wwY + vz * wwZ;
  const focal = 2.45 * zoom;
  const uvX = (vx / depth) * focal;
  const uvY = ((vy * vvY + vz * vvZ) / depth) * focal;
  const scale = (zoom / 0.92) * (3.4 / Math.max(depth, 1.5));
  return { x: 0.5 + uvX, y: 0.5 - uvY, scale, angle: -face.tilt * Math.cos(ang) };
}

const hex = (h: number): [number, number, number] => [(h >> 16 & 255) / 255, (h >> 8 & 255) / 255, (h & 255) / 255];

/** The shader decides each pixel with one ray, so a picture drawn at its own size has stair-steps along the silhouette
 * and an outline thinner than a pixel that breaks into dots. The figure is drawn at least this wide instead and halved
 * down to size: each half averages four pixels exactly, in any browser. */
const SHARP = 256;

export interface Figure {
  /** Paints the figure into the top left `pixels` square of `target`, which the caller has cleared. */
  paint(target: CanvasRenderingContext2D, pixels: number, color: number, face: Face, options?: { shadow?: boolean; zoom?: number }): void;
  /** Gives the WebGL context back at once, rather than when it is collected: browsers keep only a few. */
  dispose(): void;
}

/** Renderers that draw WebGL on the CPU: Chrome's own fallback, Mesa's, Windows' basic display driver. */
const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render/i;
/** The renderer's name. Chrome masks the plain one; Firefox gives it, and warns about the extension. */
function renderer(gl: WebGLRenderingContext): string {
  const plain = String(gl.getParameter(gl.RENDERER) ?? "");
  if (plain !== "WebKit WebGL") return plain;
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  return info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL) ?? "") : plain;
}

/** One WebGL figure on its own canvas, painted at any size: caches uniform locations and uploads static BODY/LIGHT
 * parameters once at init rather than repeating 35 `getUniformLocation` lookups every frame (A76/A88). */
export function makeFigure({ gpu = false }: { gpu?: boolean } = {}): Figure | undefined {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl", { premultipliedAlpha: true, preserveDrawingBuffer: true, antialias: false, failIfMajorPerformanceCaveat: gpu });
  if (!gl) return undefined;
  if (gpu && SOFTWARE.test(renderer(gl))) { gl.getExtension("WEBGL_lose_context")?.loseContext(); return undefined; }
  const shader = (type: number, src: string) => { const s = gl.createShader(type)!; gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader"); return s; };
  const prog = gl.createProgram()!;
  gl.attachShader(prog, shader(gl.VERTEX_SHADER, VERT)); gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(prog); gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const at = gl.getAttribLocation(prog, "p"); gl.enableVertexAttribArray(at); gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);

  // Cache dynamic uniform locations once and upload static geometry/lighting uniforms once.
  const u = (name: string) => gl.getUniformLocation(prog, name);
  gl.uniform3fv(u("uInk"), hex(0xffffff));
  for (const [name, value] of Object.entries(BODY)) gl.uniform1f(u("u" + name[0]!.toUpperCase() + name.slice(1)), value);
  gl.uniform1f(u("uLit"), LIGHT.lit); gl.uniform1f(u("uRim"), LIGHT.rim);

  const loc = {
    uRes: u("uRes"), uColor: u("uColor"), uLook: u("uLook"), uSquash: u("uSquash"),
    uEarL: u("uEarL"), uEarR: u("uEarR"), uOpen: u("uOpen"), uHappy: u("uHappy"), uClosed: u("uClosed"),
    uTilt: u("uTilt"), uLift: u("uLift"), uKind: u("uKind"), uEyeScale: u("uEyeScale"),
    uLid: u("uLid"), uLidTilt: u("uLidTilt"), uSmile: u("uSmile"), uBlush: u("uBlush"),
    uMouth: u("uMouth"), uMouthOpen: u("uMouthOpen"), uMouthScale: u("uMouthScale"),
    uYaw: u("uYaw"), uSpin: u("uSpin"), uZoom: u("uZoom"), uShadow: u("uShadow"),
  };

  let lastColor = -1;
  const halves = [document.createElement("canvas"), document.createElement("canvas")];
  const draw = (pixels: number, color: number, face: Face, shadow: boolean, zoom: number) => {
    if (canvas.width !== pixels) canvas.width = canvas.height = pixels;
    gl.viewport(0, 0, pixels, pixels); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform2f(loc.uRes, pixels, pixels);
    if (color !== lastColor) { lastColor = color; gl.uniform3fv(loc.uColor, hex(color)); }
    gl.uniform2fv(loc.uLook, face.look);
    gl.uniform1f(loc.uSquash, face.squash);
    gl.uniform1f(loc.uEarL, face.earL);
    gl.uniform1f(loc.uEarR, face.earR);
    gl.uniform1f(loc.uOpen, face.open);
    gl.uniform1f(loc.uHappy, face.happy);
    gl.uniform1f(loc.uClosed, face.closed);
    gl.uniform1f(loc.uTilt, face.tilt);
    gl.uniform1f(loc.uLift, face.lift);
    gl.uniform1f(loc.uKind, face.kind);
    gl.uniform1f(loc.uEyeScale, face.eyeScale);
    gl.uniform1f(loc.uLid, face.lid);
    gl.uniform1f(loc.uLidTilt, face.lidTilt);
    gl.uniform1f(loc.uSmile, face.smile);
    gl.uniform1f(loc.uBlush, face.blush);
    gl.uniform1f(loc.uMouth, face.mouth);
    gl.uniform1f(loc.uMouthOpen, face.mouthOpen);
    gl.uniform1f(loc.uMouthScale, face.mouthScale);
    gl.uniform1f(loc.uYaw, -face.yaw);
    gl.uniform1f(loc.uSpin, face.spin);
    gl.uniform1f(loc.uZoom, zoom);
    gl.uniform1f(loc.uShadow, shadow ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  return {
    paint(target, pixels, color, face, { shadow = true, zoom = .9 } = {}) {
      let size = pixels * 2;
      while (size < SHARP) size *= 2;
      draw(size, color, face, shadow, zoom);
      let source = canvas;
      for (let i = 0; size > pixels * 2; size /= 2, i ^= 1) {
        const half = halves[i]!, g = half.getContext("2d")!;
        if (half.width !== size / 2) half.width = half.height = size / 2; else g.clearRect(0, 0, size / 2, size / 2);
        g.drawImage(source, 0, 0, size, size, 0, 0, size / 2, size / 2);
        source = half;
      }
      target.drawImage(source, 0, 0, size, size, 0, 0, pixels, pixels);
    },
    dispose() { gl.getExtension("WEBGL_lose_context")?.loseContext(); },
  };
}
