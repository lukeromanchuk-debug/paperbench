// Scan to PDF: image processing shared by the page (previews) and a worker (full-size pages).
// Finds the four corners of a sheet of paper in a photo, straightens it, and cleans it up like a scanner.
// Everything here works on plain pixel arrays, so it runs the same in a worker and on the page.

/* ---------------- small helpers ---------------- */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lumOf = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

/** Area-averaged downscale of RGBA pixels to at most `max` on the long side. Returns { L, S, w, h } (luminance, saturation). */
function shrink(px, W, H, max) {
  const k = Math.max(1, Math.max(W, H) / max);
  const w = Math.max(1, Math.round(W / k)), hh = Math.max(1, Math.round(H / k));
  const L = new Float32Array(w * hh), S = new Float32Array(w * hh);
  for (let y = 0; y < hh; y++) {
    const y0 = Math.floor(y * H / hh), y1 = Math.max(y0 + 1, Math.floor((y + 1) * H / hh));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * W / w), x1 = Math.max(x0 + 1, Math.floor((x + 1) * W / w));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0, i = (yy * W + x0) * 4; xx < x1; xx++, i += 4) { r += px[i]; g += px[i + 1]; b += px[i + 2]; n++; }
      r /= n; g /= n; b /= n;
      L[y * w + x] = lumOf(r, g, b);
      S[y * w + x] = Math.max(r, g, b) - Math.min(r, g, b);
    }
  }
  return { L, S, w, h: hh };
}
function boxBlur(a, w, hh, r) {
  const t = new Float32Array(a.length), o = new Float32Array(a.length);
  for (let y = 0; y < hh; y++) {
    let s = 0, n = 0;
    for (let x = -r; x < w + r; x++) {
      if (x + r < w && x + r >= 0) { s += a[y * w + x + r]; n++; }
      if (x - r - 1 >= 0 && x - r - 1 < w) { s -= a[y * w + x - r - 1]; n--; }
      if (x >= 0 && x < w) t[y * w + x] = s / n;
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let y = -r; y < hh + r; y++) {
      if (y + r < hh && y + r >= 0) { s += t[(y + r) * w + x]; n++; }
      if (y - r - 1 >= 0 && y - r - 1 < hh) { s -= t[(y - r - 1) * w + x]; n--; }
      if (y >= 0 && y < hh) o[y * w + x] = s / n;
    }
  }
  return o;
}
function sobel(a, w, hh) {
  const g = new Float32Array(a.length);
  for (let y = 1; y < hh - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    const gx = a[i - w + 1] + 2 * a[i + 1] + a[i + w + 1] - a[i - w - 1] - 2 * a[i - 1] - a[i + w - 1];
    const gy = a[i + w - 1] + 2 * a[i + w] + a[i + w + 1] - a[i - w - 1] - 2 * a[i - w] - a[i - w + 1];
    g[i] = Math.hypot(gx, gy) / 4;
  }
  return g;
}
function percentile(a, p) {
  const hist = new Uint32Array(1024);
  let max = 0; for (const v of a) if (v > max) max = v;
  if (!max) return 0;
  for (const v of a) hist[Math.min(1023, Math.floor(v / max * 1023))]++;
  let need = a.length * p, acc = 0;
  for (let i = 0; i < 1024; i++) { acc += hist[i]; if (acc >= need) return (i + 0.5) / 1023 * max; }
  return max;
}
function otsu(a) {
  const hist = new Float64Array(256);
  let lo = Infinity, hi = -Infinity; for (const v of a) { if (v < lo) lo = v; if (v > hi) hi = v; }
  const span = hi - lo || 1;
  for (const v of a) hist[Math.min(255, Math.floor((v - lo) / span * 255))]++;
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sB = 0, wB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i]; if (!wB) continue;
    const wF = a.length - wB; if (!wF) break;
    sB += i * hist[i];
    const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) ** 2;
    if (v > best) { best = v; t = i; }
  }
  return lo + (t + 0.5) / 255 * span;
}
/** Connected regions of a 0/1 mask (4-neighbour). Returns regions of at least `minArea` pixels, largest first. */
function regions(mask, w, hh, minArea, limit = 6) {
  const lab = new Int32Array(w * hh), out = [], stack = new Int32Array(w * hh);
  let id = 0;
  for (let s = 0; s < w * hh; s++) {
    if (!mask[s] || lab[s]) continue;
    id++;
    let top = 0, n = 0; stack[top++] = s; lab[s] = id;
    while (top) {
      const i = stack[--top]; n++;
      const x = i % w, y = (i / w) | 0;
      if (x > 0 && mask[i - 1] && !lab[i - 1]) { lab[i - 1] = id; stack[top++] = i - 1; }
      if (x < w - 1 && mask[i + 1] && !lab[i + 1]) { lab[i + 1] = id; stack[top++] = i + 1; }
      if (y > 0 && mask[i - w] && !lab[i - w]) { lab[i - w] = id; stack[top++] = i - w; }
      if (y < hh - 1 && mask[i + w] && !lab[i + w]) { lab[i + w] = id; stack[top++] = i + w; }
    }
    if (n >= minArea) out.push({ id, n });
  }
  out.sort((a, b) => b.n - a.n);
  return out.slice(0, limit).map(r => {
    const pts = [];
    for (let i = 0; i < w * hh; i++) {
      if (lab[i] !== r.id) continue;
      const x = i % w, y = (i / w) | 0;
      if (x === 0 || y === 0 || x === w - 1 || y === hh - 1 || lab[i - 1] !== r.id || lab[i + 1] !== r.id || lab[i - w] !== r.id || lab[i + w] !== r.id) pts.push([x, y]);
    }
    return { n: r.n, pts };
  });
}
function hull(pts) {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}
const polyArea = q => { let s = 0; for (let i = 0; i < q.length; i++) { const a = q[i], b = q[(i + 1) % q.length]; s += a[0] * b[1] - b[0] * a[1]; } return Math.abs(s) / 2; };
const tri = (a, b, c) => Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2;
/** The largest four-cornered shape inside a convex hull (local search from the extreme points). */
function bestQuad(hp) {
  const n = hp.length;
  if (n < 4) return null;
  const arg = f => { let bi = 0, bv = -Infinity; hp.forEach((p, i) => { const v = f(p); if (v > bv) { bv = v; bi = i; } }); return bi; };
  let v = [arg(p => -p[0] - p[1]), arg(p => p[0] - p[1]), arg(p => p[0] + p[1]), arg(p => -p[0] + p[1])];
  if (new Set(v).size < 4) { v = [0, Math.floor(n / 4), Math.floor(n / 2), Math.floor(3 * n / 4)]; }
  v.sort((a, b) => a - b);
  for (let it = 0, changed = true; changed && it < 20; it++) {
    changed = false;
    for (let k = 0; k < 4; k++) {
      const a = v[(k + 3) % 4], b = v[(k + 1) % 4];
      let best = v[k], bestA = tri(hp[a], hp[v[k]], hp[b]);
      for (let i = (a + 1) % n; i !== b; i = (i + 1) % n) { const t = tri(hp[a], hp[i], hp[b]); if (t > bestA + 1e-9) { bestA = t; best = i; } }
      if (best !== v[k]) { v[k] = best; changed = true; }
    }
  }
  return v.map(i => hp[i]);
}
/** Orders four points as top-left, top-right, bottom-right, bottom-left. */
export function order(q) {
  const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const s = q.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx)); // clockwise on screen, starting left
  let start = 0, best = Infinity;
  s.forEach((p, i) => { if (p[0] + p[1] < best) { best = p[0] + p[1]; start = i; } });
  return [0, 1, 2, 3].map(i => s[(start + i) % 4]);
}
function angleOk(q) {
  for (let i = 0; i < 4; i++) {
    const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
    const u = [a[0] - b[0], a[1] - b[1]], v = [c[0] - b[0], c[1] - b[1]];
    const cos = (u[0] * v[0] + u[1] * v[1]) / (Math.hypot(...u) * Math.hypot(...v) || 1);
    const deg = Math.acos(clamp(cos, -1, 1)) * 180 / Math.PI;
    if (deg < 40 || deg > 140) return false;
  }
  return true;
}
/** How much of each side runs along a real edge in the picture (0–1 per side), and whether the side lies on the photo's border. */
function support(q, G, w, hh, tE) {
  const out = [];
  for (let k = 0; k < 4; k++) {
    const a = q[k], b = q[(k + 1) % 4];
    const border = (Math.abs(a[0]) < 2 && Math.abs(b[0]) < 2) || (Math.abs(a[0] - (w - 1)) < 2 && Math.abs(b[0] - (w - 1)) < 2) ||
      (Math.abs(a[1]) < 2 && Math.abs(b[1]) < 2) || (Math.abs(a[1] - (hh - 1)) < 2 && Math.abs(b[1] - (hh - 1)) < 2);
    if (border) { out.push({ v: 0.3, border }); continue; }
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
    let hit = 0;
    const N = 40;
    for (let i = 1; i <= N; i++) {
      const t = i / (N + 1), x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
      let m = 0;
      for (let d = -2; d <= 2; d++) {
        const xx = Math.round(x + nx * d), yy = Math.round(y + ny * d);
        if (xx >= 0 && yy >= 0 && xx < w && yy < hh) m = Math.max(m, G[yy * w + xx]);
      }
      if (m >= tE) hit++;
    }
    out.push({ v: hit / N, border });
  }
  return out;
}

/** Share of strong-edge pixels inside and outside a quad. */
function density(q, G, w, hh, tE) {
  const inside = (x, y) => {
    for (let k = 0; k < 4; k++) { const a = q[k], b = q[(k + 1) % 4]; if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < 0) return false; }
    return true;
  };
  let ni = 0, no = 0, ei = 0, eo = 0;
  for (let y = 2; y < hh - 2; y++) for (let x = 2; x < w - 2; x++) {
    const e = G[y * w + x] >= tE ? 1 : 0;
    if (inside(x, y)) { ni++; ei += e; } else { no++; eo += e; }
  }
  return { in: ei / (ni || 1), out: eo / (no || 1), outArea: no / ((w - 4) * (hh - 4)) };
}

/* ---------------- finding the page ---------------- */
/**
 * Finds the sheet of paper in a photo. px: RGBA pixels of a copy about 1000–1600 px across.
 * Returns { quad: [[x,y]×4] as fractions of the width and height (TL, TR, BR, BL), found: bool, score }.
 */
export function detectQuad(px, W, H) {
  const sm = shrink(px, W, H, 360), { w, h: hh } = sm;
  const Lb = boxBlur(boxBlur(sm.L, w, hh, 1), w, hh, 1);
  const G = sobel(Lb, w, hh);
  const tE = Math.max(6, 0.3 * percentile(G, 0.985));
  const N = w * hh, minArea = N * 0.05;
  const cands = [];
  const tryMask = mask => {
    for (const r of regions(mask, w, hh, minArea)) {
      if (r.pts.length < 8) continue;
      const hp = hull(r.pts), q0 = bestQuad(hp);
      if (!q0) continue;
      const q = order(q0), qa = polyArea(q), ha = polyArea(hp);
      if (qa < minArea || !angleOk(q)) continue;
      cands.push({ q, quadness: qa / (ha || 1), frac: qa / N });
    }
  };
  // 1. bright, colourless areas (paper) against the rest
  const P = new Float32Array(N);
  for (let i = 0; i < N; i++) P[i] = Lb[i] - 1.2 * sm.S[i];
  const tP = otsu(P), mA = new Uint8Array(N);
  for (let i = 0; i < N; i++) mA[i] = P[i] > tP ? 1 : 0;
  tryMask(mA);
  // 2. brightness alone
  const tL = otsu(Lb), mB = new Uint8Array(N);
  for (let i = 0; i < N; i++) mB[i] = Lb[i] > tL ? 1 : 0;
  tryMask(mB);
  // 3. brightness compared with the surroundings, which cancels out uneven light across the desk
  const far = boxBlur(boxBlur(Lb, w, hh, Math.round(Math.max(w, hh) / 10)), w, hh, Math.round(Math.max(w, hh) / 10));
  const R = new Float32Array(N);
  for (let i = 0; i < N; i++) R[i] = Lb[i] / Math.max(8, far[i]) - sm.S[i] / 255;
  const tR = otsu(R), mR = new Uint8Array(N);
  for (let i = 0; i < N; i++) mR[i] = R[i] > tR ? 1 : 0;
  tryMask(mR);
  // 4. areas walled in by edges (white paper on a pale desk), at two edge strengths
  for (const t of [tE, tE * 0.6]) {
    const mC = new Uint8Array(N);
    for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) {
      let edge = false;
      for (let dy = -1; dy <= 1 && !edge; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < w && yy < hh && G[yy * w + xx] >= t) { edge = true; break; }
      }
      mC[y * w + x] = edge ? 0 : 1;
    }
    tryMask(mC);
  }
  let best = null;
  for (const c of cands) {
    const sides = support(c.q, G, w, hh, tE * 0.5);
    const sup = sides.reduce((t, x) => t + x.v, 0) / 4;
    // a sheet on a desk shows at least three of its edges clearly
    const real = sides.filter(x => !x.border && x.v >= 0.5).length;
    if (real < 3) continue;
    // with an edge on the photo's border, the page should be busier (text) than what surrounds it;
    // text all around means this is the edge of a shadow on a page that fills the photo
    if (real < 4) {
      const dens = density(c.q, G, w, hh, tE);
      if (dens.outArea > 0.08 && dens.out > dens.in * 0.6) continue;
    }
    c.score = sup * sup * Math.min(1, c.quadness) ** 2 * Math.sqrt(c.frac);
    if (!best || c.score > best.score) best = c;
  }
  const all = [[0, 0], [1, 0], [1, 1], [0, 1]];
  if (!best || best.score < 0.12) return { quad: all, found: false, score: best?.score || 0 };
  // refine each side on the bigger copy, then intersect the sides
  const k = W / w, kq = best.q.map(p => [(p[0] + 0.5) * k - 0.5, (p[1] + 0.5) * k - 0.5]);
  const refined = refine(px, W, H, kq);
  const q = refined || kq;
  return { quad: q.map(p => [clamp(p[0] / (W - 1), 0, 1), clamp(p[1] / (H - 1), 0, 1)]), found: true, score: best.score };
}
function refine(px, W, H, q) {
  const L = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) L[i] = lumOf(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
  const Lb = boxBlur(L, W, H, 1);
  const at = (x, y) => {
    const x0 = clamp(Math.floor(x), 0, W - 2), y0 = clamp(Math.floor(y), 0, H - 2), fx = clamp(x - x0, 0, 1), fy = clamp(y - y0, 0, 1);
    const i = y0 * W + x0;
    return Lb[i] * (1 - fx) * (1 - fy) + Lb[i + 1] * fx * (1 - fy) + Lb[i + W] * (1 - fx) * fy + Lb[i + W + 1] * fx * fy;
  };
  const diag = Math.hypot(W, H), R = Math.max(4, Math.round(diag * 0.012));
  const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const lines = [];
  for (let k = 0; k < 4; k++) {
    const a = q[k], b = q[(k + 1) % 4];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    if ((cx - mx) * nx + (cy - my) * ny > 0) { nx = -nx; ny = -ny; } // normal points out of the page
    const pts = [], M = 70;
    for (let i = 0; i < M; i++) {
      const t = 0.08 + 0.84 * i / (M - 1), x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
      let bestD = null, bestV = 0;
      for (let d = -R; d <= R; d += 0.5) {
        const v = at(x + nx * (d - 1), y + ny * (d - 1)) - at(x + nx * (d + 1), y + ny * (d + 1)); // bright inside, darker outside
        const s = Math.abs(v);
        if (s > bestV) { bestV = s; bestD = d; }
      }
      const xx = x + nx * bestD, yy = y + ny * bestD;
      if (bestD != null && bestV > 4 && xx > 1 && yy > 1 && xx < W - 2 && yy < H - 2) pts.push([xx, yy]);
    }
    const onEdge = (Math.max(a[0], b[0]) < 3 || Math.min(a[0], b[0]) > W - 4 || Math.max(a[1], b[1]) < 3 || Math.min(a[1], b[1]) > H - 4);
    const line = !onEdge && pts.length > M * 0.4 ? fitLine(pts) : null;
    lines.push(line || lineThrough(a, b));
  }
  const out = [];
  for (let k = 0; k < 4; k++) {
    const p = intersect(lines[(k + 3) % 4], lines[k]);
    if (!p || Math.hypot(p[0] - q[k][0], p[1] - q[k][1]) > diag * 0.04) return null;
    out.push(p);
  }
  return out;
}
const lineThrough = (a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1; const nx = -dy / l, ny = dx / l; return { nx, ny, c: nx * a[0] + ny * a[1] }; };
/** Least-squares line (in normal form), dropping outliers twice. */
function fitLine(pts) {
  let use = pts, line = null;
  for (let it = 0; it < 3; it++) {
    let mx = 0, my = 0; for (const p of use) { mx += p[0]; my += p[1]; } mx /= use.length; my /= use.length;
    let sxx = 0, sxy = 0, syy = 0; for (const p of use) { const dx = p[0] - mx, dy = p[1] - my; sxx += dx * dx; sxy += dx * dy; syy += dy * dy; }
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy); // direction of the line
    const nx = -Math.sin(th), ny = Math.cos(th);
    line = { nx, ny, c: nx * mx + ny * my };
    const res = pts.map(p => Math.abs(nx * p[0] + ny * p[1] - line.c));
    const med = res.slice().sort((a, b) => a - b)[res.length >> 1];
    const lim = Math.max(1.5, med * 2.5);
    const next = pts.filter((p, i) => res[i] <= lim);
    if (next.length < 6) break;
    use = next;
  }
  return line;
}
function intersect(l1, l2) {
  const det = l1.nx * l2.ny - l1.ny * l2.nx;
  if (Math.abs(det) < 1e-6) return null;
  return [(l1.c * l2.ny - l1.ny * l2.c) / det, (l1.nx * l2.c - l1.c * l2.nx) / det];
}

/* ---------------- straightening ---------------- */
/** Homography taking the output rectangle (0,0)-(w,h) onto the quad (pixels). */
function homography(q, w, hh) {
  const src = [[0, 0], [w, 0], [w, hh], [0, hh]];
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = q[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  // Gaussian elimination
  for (let c = 0; c < 8; c++) {
    let p = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const m = b.map((v, i) => v / A[i][i]);
  return [m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], 1];
}
/** Natural size of the straightened page, from the quad's side lengths; snaps to A4 or Letter shape when close. */
export function pageSize(q) {
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let w = Math.max(d(q[0], q[1]), d(q[3], q[2])), hh = Math.max(d(q[0], q[3]), d(q[1], q[2]));
  const r = hh / w, tall = r >= 1, ar = tall ? r : 1 / r;
  for (const t of [Math.SQRT2, 11 / 8.5]) if (Math.abs(ar - t) / t < 0.07) { if (tall) hh = w * t; else w = hh * t; break; }
  return [w, hh];
}
/** Straightens the quad (pixels in the source) into a w × h image, sampling bicubically. */
export function warp(px, W, H, q, w, hh) {
  const out = new Uint8ClampedArray(w * hh * 4);
  const [a, b, c, d, e, f, g, h2] = homography(q, w, hh);
  const cub = t => { // Catmull-Rom weights
    const t2 = t * t, t3 = t2 * t;
    return [(-t3 + 2 * t2 - t) / 2, (3 * t3 - 5 * t2 + 2) / 2, (-3 * t3 + 4 * t2 + t) / 2, (t3 - t2) / 2];
  };
  for (let y = 0; y < hh; y++) {
    const yy = y + 0.5;
    for (let x = 0; x < w; x++) {
      const xx = x + 0.5, z = g * xx + h2 * yy + 1;
      const sx = (a * xx + b * yy + c) / z - 0.5, sy = (d * xx + e * yy + f) / z - 0.5;
      const x0 = Math.floor(sx), y0 = Math.floor(sy), wx = cub(sx - x0), wy = cub(sy - y0);
      let r = 0, gg = 0, bb = 0;
      for (let j = 0; j < 4; j++) {
        const yi = clamp(y0 - 1 + j, 0, H - 1) * W;
        let rr = 0, rg = 0, rb = 0;
        for (let i = 0; i < 4; i++) {
          const k = (yi + clamp(x0 - 1 + i, 0, W - 1)) * 4, wt = wx[i];
          rr += px[k] * wt; rg += px[k + 1] * wt; rb += px[k + 2] * wt;
        }
        r += rr * wy[j]; gg += rg * wy[j]; bb += rb * wy[j];
      }
      const o = (y * w + x) * 4;
      out[o] = r; out[o + 1] = gg; out[o + 2] = bb; out[o + 3] = 255;
    }
  }
  return out;
}

/* ---------------- looks ---------------- */
/** The paper's colour and brightness at every point (lighting and shadows), estimated from the brightest pixels nearby. */
function paperLight(px, w, hh) {
  const B = Math.max(6, Math.round(Math.min(w, hh) / 50));
  const gw = Math.ceil(w / B), gh = Math.ceil(hh / B);
  const grid = new Float32Array(gw * gh * 3);
  for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) {
    const x0 = bx * B, y0 = by * B, x1 = Math.min(w, x0 + B), y1 = Math.min(hh, y0 + B);
    let mx = 0;
    for (let y = y0; y < y1; y++) for (let x = x0, i = (y * w + x0) * 4; x < x1; x++, i += 4) { const l = lumOf(px[i], px[i + 1], px[i + 2]); if (l > mx) mx = l; }
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = y0; y < y1; y++) for (let x = x0, i = (y * w + x0) * 4; x < x1; x++, i += 4) {
      if (lumOf(px[i], px[i + 1], px[i + 2]) >= mx - 14) { r += px[i]; g += px[i + 1]; b += px[i + 2]; n++; }
    }
    const j = by * gw + bx;
    grid[j * 3] = r / n; grid[j * 3 + 1] = g / n; grid[j * 3 + 2] = b / n;
  }
  // (small blocks follow the sharp edges of shadows; text is thin enough that every block still holds some paper)
  const cur = grid;
  // smooth
  const ch = [0, 1, 2].map(c => { const a = new Float32Array(gw * gh); for (let j = 0; j < gw * gh; j++) a[j] = cur[j * 3 + c]; return boxBlur(boxBlur(a, gw, gh, 1), gw, gh, 1); });
  return { ch, gw, gh, B };
}
/** Applies a look in place. look: 'original' | 'enhanced' | 'grey' | 'bw'. Returns the pixels (and, for 'bw', packed 1-bit rows in .bits). */
export function applyLook(px, w, hh, look) {
  if (look === 'original') return { px };
  const { ch, gw, gh, B } = paperLight(px, w, hh);
  const curve = n => { const v = clamp((n - 0.1) / 0.78, 0, 1); return Math.pow(v, 1.45) * 255; };
  const bits = look === 'bw' ? new Uint8Array(Math.ceil(w / 8) * hh) : null;
  const gray = look === 'bw' ? new Uint8Array(w * hh) : null;
  for (let y = 0; y < hh; y++) {
    const gy = clamp((y + 0.5) / B - 0.5, 0, gh - 1), y0 = Math.min(gh - 2, Math.floor(gy)), fy = gh > 1 ? gy - y0 : 0;
    for (let x = 0; x < w; x++) {
      const gx = clamp((x + 0.5) / B - 0.5, 0, gw - 1), x0 = Math.min(gw - 2, Math.floor(gx)), fx = gw > 1 ? gx - x0 : 0;
      const j = Math.max(0, y0) * gw + Math.max(0, x0), j1 = gw > 1 ? j + 1 : j, j2 = gh > 1 ? j + gw : j, j3 = gh > 1 ? j2 + (gw > 1 ? 1 : 0) : j1;
      const i = (y * w + x) * 4;
      const n = [0, 1, 2].map(c => {
        const a = ch[c], bg = a[j] * (1 - fx) * (1 - fy) + a[j1] * fx * (1 - fy) + a[j2] * (1 - fx) * fy + a[j3] * fx * fy;
        return px[i + c] / Math.max(24, bg);
      });
      if (look === 'enhanced') {
        // whiten paper, deepen ink, keep (and lift a little) colour
        const l = lumOf(n[0], n[1], n[2]);
        for (let c = 0; c < 3; c++) px[i + c] = curve(l + (n[c] - l) * 1.25);
      } else {
        const v = curve(lumOf(n[0], n[1], n[2]));
        if (look === 'grey') { px[i] = px[i + 1] = px[i + 2] = v; }
        else gray[y * w + x] = lumOf(n[0], n[1], n[2]) < 0.66 ? 0 : 255;
      }
    }
  }
  if (look === 'bw') {
    // tidy single stray dots, then pack eight pixels to a byte (1 = white)
    const rb = Math.ceil(w / 8);
    for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let v = gray[i];
      if (x > 0 && y > 0 && x < w - 1 && y < hh - 1) {
        let blacks = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && !gray[i + dy * w + dx]) blacks++;
        if (!v && blacks === 0) v = 255;
        else if (v && blacks >= 7) v = 0;
      }
      const o = i * 4; px[o] = px[o + 1] = px[o + 2] = v;
      if (v) bits[y * rb + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return { px, bits };
}

/* ---------------- worker ---------------- */
/** Turns a photo region into a finished page. Used directly for previews and through the worker for full pages. */
export function makePage({ px, W, H, quad, w, h: hh, rot = 0, look }) {
  let out = warp(px, W, H, quad, w, hh), ow = w, oh = hh;
  if (rot) [out, ow, oh] = rotate(out, w, hh, rot);
  const res = applyLook(out, ow, oh, look);
  return { px: res.px, bits: res.bits, w: ow, h: oh };
}
/** Rotates RGBA pixels by rot quarter turns clockwise. */
export function rotate(px, w, hh, rot) {
  rot = ((rot % 4) + 4) % 4;
  if (!rot) return [px, w, hh];
  const W2 = rot % 2 ? hh : w, H2 = rot % 2 ? w : hh, out = new Uint8ClampedArray(px.length);
  const o32 = new Uint32Array(out.buffer), i32 = new Uint32Array(px.buffer, px.byteOffset, w * hh);
  for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) {
    let nx, ny;
    if (rot === 1) { nx = hh - 1 - y; ny = x; } else if (rot === 2) { nx = w - 1 - x; ny = hh - 1 - y; } else { nx = y; ny = w - 1 - x; }
    o32[ny * W2 + nx] = i32[y * w + x];
  }
  return [out, W2, H2];
}
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = ({ data }) => {
    try {
      if (data.detect) {
        postMessage({ id: data.id, out: detectQuad(data.px, data.W, data.H) });
        return;
      }
      const r = makePage(data);
      const tr = [r.px.buffer]; if (r.bits) tr.push(r.bits.buffer);
      postMessage({ id: data.id, out: r }, tr);
    } catch (e) { postMessage({ id: data.id, error: e?.message || String(e) }); }
  };
}
