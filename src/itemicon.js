// Inventory-style icons for Minecraft items from the client jar's resource files: flat items are their (tinted,
// layered) texture; block items are rendered as a small isometric 3D model like the in-game inventory does
// (top face + two sides, with shading). readAsset(rel) returns a Buffer for "assets/minecraft/<rel>" or null.
import { decodePng, encodePng } from './png.js';

const SIZE = 64;              // output size for 3D block icons (4 px per model unit)
const DEFAULT_GUI = { rotation: [30, 225, 0], translation: [0, 0, 0], scale: [0.625, 0.625, 0.625] };
const SHADE = { up: 1, down: 0.5, north: 0.8, south: 0.8, east: 0.6, west: 0.6 };
const NORMALS = { north: [0, 0, -1], south: [0, 0, 1], east: [1, 0, 0], west: [-1, 0, 0], up: [0, 1, 0], down: [0, -1, 0] };
const GRASS = [124, 189, 107]; const FOLIAGE = [72, 181, 24];

export function makeIconRenderer(readAsset) {
  const jsonCache = new Map(); const texCache = new Map();
  const readJson = (rel) => {
    if (jsonCache.has(rel)) return jsonCache.get(rel);
    let v = null; try { const b = readAsset(rel); v = b ? JSON.parse(b.toString('utf8')) : null; } catch { v = null; }
    jsonCache.set(rel, v); return v;
  };
  const strip = (id) => String(id).replace(/^minecraft:/, '');
  const texture = (ref) => { // "minecraft:block/stone" → decoded first frame
    if (!ref) return null;
    const rel = `textures/${strip(ref)}.png`;
    if (texCache.has(rel)) return texCache.get(rel);
    let t = null;
    try { const b = readAsset(rel); if (b) { t = decodePng(b); if (t.height > t.width && /^(block|item)\//.test(strip(ref))) t = { width: t.width, height: t.width, data: t.data.subarray(0, t.width * t.width * 4) }; } } catch { t = null; }
    texCache.set(rel, t); return t;
  };

  // Item definition (assets/minecraft/items/<id>.json, 1.21.4+) → { model, tints, special }
  function pickModel(node, depth = 0) {
    if (!node || depth > 12) return null;
    const type = strip(node.type || 'model');
    if (type === 'model') return { model: node.model, tints: node.tints || [] };
    if (type === 'condition') return pickModel(node.on_false, depth + 1) || pickModel(node.on_true, depth + 1);
    if (type === 'select') {
      const gui = /display_context$/.test(node.property || '') ? node.cases?.find((c) => [].concat(c.when).includes('gui')) : null;
      return pickModel(gui?.model, depth + 1) || pickModel(node.fallback, depth + 1) || pickModel(node.cases?.[0]?.model, depth + 1);
    }
    if (type === 'range_dispatch') return pickModel(node.fallback, depth + 1) || pickModel(node.entries?.[0]?.model, depth + 1);
    if (type === 'composite') {
      const parts = (node.models || []).map((m) => ({ ...pickModel(m, depth + 1), offset: (m.transformation?.translation || [0, 0, 0]).map((t) => t * 16) })).filter((p) => p.model);
      return parts.length > 1 && parts.every((p) => !p.special) ? { model: parts[0].model, tints: parts[0].tints, parts } : parts[0] || null;
    }
    if (type === 'special') return { model: node.base, tints: [], special: strip(node.model?.type || ''), kind: node.model?.kind || null };
    return null;
  }

  // Model + parents merged: { textures, elements, display, flat }
  function resolveModel(ref) {
    const textures = {}; let elements = null; let display = null; let flat = false; let builtin = false;
    let cur = ref; let guard = 0;
    while (cur && guard++ < 20) {
      const name = strip(cur);
      if (name === 'item/generated' || name === 'builtin/generated') { flat = true; break; }
      if (name === 'builtin/entity') { builtin = true; break; }
      const m = readJson(`models/${name}.json`);
      if (!m) break;
      for (const [k, v] of Object.entries(m.textures || {})) if (!(k in textures)) textures[k] = v;
      if (!elements && m.elements) elements = m.elements;
      if (!display && m.display?.gui) display = m.display.gui;
      cur = m.parent;
    }
    const tex = (key, n = 0) => { let v = textures[key]; while (typeof v === 'string' && v.startsWith('#') && n++ < 10) v = textures[v.slice(1)]; return typeof v === 'string' && !v.startsWith('#') ? v : null; };
    return { textures, elements, display, flat: flat || (!elements && !!textures.layer0), builtin, tex };
  }

  function tintOf(t, idHint) {
    if (!t) return null;
    const v = t.value ?? t.default;
    if (typeof v === 'number') return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
    const type = strip(t.type || '');
    if (type === 'grass') return GRASS;
    if (type === 'foliage' || /leaves/.test(idHint)) return FOLIAGE;
    return null;
  }

  function renderFlat(layers) {
    const base = layers.find((l) => l.tex)?.tex; if (!base) return null;
    const w = base.width, h = base.height; const out = new Uint8Array(w * h * 4);
    for (const { tex, tint } of layers) {
      if (!tex || tex.width !== w) continue;
      for (let i = 0; i < w * h; i++) {
        const a = tex.data[i * 4 + 3] / 255; if (!a) continue;
        for (let c = 0; c < 3; c++) {
          const src = tint ? (tex.data[i * 4 + c] * tint[c]) / 255 : tex.data[i * 4 + c];
          out[i * 4 + c] = Math.round(src * a + out[i * 4 + c] * (1 - a));
        }
        out[i * 4 + 3] = Math.max(out[i * 4 + 3], tex.data[i * 4 + 3]);
      }
    }
    return encodePng({ width: w, height: h, data: out });
  }

  function render3d(model, tints, idHint, forceCube = null) {
    const img = new Float32Array(SIZE * SIZE * 4);
    const gui = { ...DEFAULT_GUI, ...(model.display || {}) };
    const [rx, ry, rz] = (gui.rotation || [0, 0, 0]).map((d) => (d * Math.PI) / 180);
    const tr = gui.translation || [0, 0, 0]; const sc = gui.scale || [1, 1, 1];
    const rotX = (v, a) => [v[0], v[1] * Math.cos(a) - v[2] * Math.sin(a), v[1] * Math.sin(a) + v[2] * Math.cos(a)];
    const rotY = (v, a) => [v[0] * Math.cos(a) + v[2] * Math.sin(a), v[1], -v[0] * Math.sin(a) + v[2] * Math.cos(a)];
    const rotZ = (v, a) => [v[0] * Math.cos(a) - v[1] * Math.sin(a), v[0] * Math.sin(a) + v[1] * Math.cos(a), v[2]];
    const view = (p) => {
      let v = [(p[0] - 8) * sc[0], (p[1] - 8) * sc[1], (p[2] - 8) * sc[2]];
      v = rotX(rotY(rotZ(v, rz), ry), rx);
      v = [v[0] + tr[0], v[1] + tr[1], v[2] + tr[2]];
      // x mirrored so front faces land on the left like the in-game inventory
      return [SIZE / 2 - v[0] * (SIZE / 16), SIZE / 2 - v[1] * (SIZE / 16), v[2]];
    };
    const elements = forceCube ? [{ from: forceCube.from || [0, 0, 0], to: forceCube.to || [16, 16, 16], faces: forceCube.faces || forceCube }]
      : model.parts ? model.parts.flatMap((p) => { const m = resolveModel(p.model); return (m.elements || []).map((e) => ({ ...e, model: m, offset: p.offset })); })
        : (model.elements || []).map((e) => ({ ...e, model }));
    const faces = [];
    for (const el of elements) {
      const off = el.offset || [0, 0, 0];
      const [x0, y0, z0] = el.from.map((v, i) => v + off[i]); const [x1, y1, z1] = el.to.map((v, i) => v + off[i]);
      const corners = {
        north: [[x1, y1, z0], [x0, y1, z0], [x0, y0, z0], [x1, y0, z0]],
        south: [[x0, y1, z1], [x1, y1, z1], [x1, y0, z1], [x0, y0, z1]],
        east: [[x1, y1, z1], [x1, y1, z0], [x1, y0, z0], [x1, y0, z1]],
        west: [[x0, y1, z0], [x0, y1, z1], [x0, y0, z1], [x0, y0, z0]],
        up: [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]],
        down: [[x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [x0, y0, z0]],
      };
      const defUv = {
        north: [16 - x1, 16 - y1, 16 - x0, 16 - y0], south: [x0, 16 - y1, x1, 16 - y0], east: [16 - z1, 16 - y1, 16 - z0, 16 - y0],
        west: [z0, 16 - y1, z1, 16 - y0], up: [x0, z0, x1, z1], down: [x0, 16 - z1, x1, 16 - z0],
      };
      const rot = el.rotation;
      const rotate = (p) => {
        if (!rot || !rot.angle) return p;
        const o = (rot.origin || [8, 8, 8]).map((v, i) => v + off[i]); const a = (rot.angle * Math.PI) / 180;
        const v = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
        const r = rot.axis === 'x' ? rotX(v, a) : rot.axis === 'y' ? rotY(v, a) : rotZ(v, a);
        return [r[0] + o[0], r[1] + o[1], r[2] + o[2]];
      };
      for (const [dir, f] of Object.entries(el.faces || {})) {
        if (!corners[dir]) continue;
        const tex = f.tex || texture(forceCube ? f.texture : el.model.tex(String(f.texture || '').replace(/^#/, ''))); if (!tex) continue;
        const vs = corners[dir].map(rotate).map(view);
        // back-face cull: keep faces whose outward normal points at the viewer (+z after the display rotation)
        let n = NORMALS[dir];
        if (rot?.angle) { const a = (rot.angle * Math.PI) / 180; n = rot.axis === 'x' ? rotX(n, a) : rot.axis === 'y' ? rotY(n, a) : rotZ(n, a); }
        if (rotX(rotY(rotZ(n, rz), ry), rx)[2] <= 1e-4) continue;
        const uv = f.uv || (f.tex ? [0, 0, 16, 16] : defUv[dir]);
        const tint = f.tintindex != null && f.tintindex >= 0 ? tintOf(tints?.[f.tintindex], idHint) || (/grass|fern|vine|lily|sugar_cane/.test(idHint) ? GRASS : /leaves/.test(idHint) ? FOLIAGE : null) : null;
        faces.push({ vs, uv, tex, tint, shade: SHADE[dir], rot: ((f.rotation || 0) / 90) & 3, z: vs.reduce((a, v) => a + v[2], 0) / 4 });
      }
    }
    if (!faces.length) return null;
    faces.sort((a, b) => a.z - b.z);
    for (const f of faces) drawFace(img, f);
    const out = new Uint8Array(SIZE * SIZE * 4);
    for (let i = 0; i < img.length; i++) out[i] = Math.max(0, Math.min(255, Math.round(img[i])));
    return encodePng({ width: SIZE, height: SIZE, data: out });
  }

  function drawFace(img, { vs, uv, tex, tint, shade, rot }) {
    // vertex k shows uv corner (k - rot): corners TL, TR, BR, BL
    const [u0, v0, u1, v1] = uv;
    const uvc = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
    const at = (k) => uvc[(k - rot + 4) % 4];
    const P0 = vs[0]; const ex = [vs[1][0] - P0[0], vs[1][1] - P0[1]]; const ey = [vs[3][0] - P0[0], vs[3][1] - P0[1]];
    const det = ex[0] * ey[1] - ex[1] * ey[0]; if (Math.abs(det) < 1e-6) return;
    const minX = Math.max(0, Math.floor(Math.min(...vs.map((v) => v[0])))); const maxX = Math.min(SIZE - 1, Math.ceil(Math.max(...vs.map((v) => v[0]))));
    const minY = Math.max(0, Math.floor(Math.min(...vs.map((v) => v[1])))); const maxY = Math.min(SIZE - 1, Math.ceil(Math.max(...vs.map((v) => v[1]))));
    const A = at(0), B = at(1), D = at(3);
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
      const px = x + 0.5 - P0[0], py = y + 0.5 - P0[1];
      const s = (px * ey[1] - py * ey[0]) / det; const t = (ex[0] * py - ex[1] * px) / det;
      if (s < -1e-4 || s > 1 + 1e-4 || t < -1e-4 || t > 1 + 1e-4) continue;
      const u = A[0] + s * (B[0] - A[0]) + t * (D[0] - A[0]); const v = A[1] + s * (B[1] - A[1]) + t * (D[1] - A[1]);
      const tx = Math.min(tex.width - 1, Math.max(0, Math.floor((u / 16) * tex.width))); const ty = Math.min(tex.height - 1, Math.max(0, Math.floor((v / 16) * tex.height)));
      const o = (ty * tex.width + tx) * 4; const a = tex.data[o + 3] / 255; if (a < 0.02) continue;
      const d = (y * SIZE + x) * 4;
      for (let c = 0; c < 3; c++) {
        let col = tex.data[o + c] * shade; if (tint) col = (col * tint[c]) / 255;
        img[d + c] = col * a + img[d + c] * (1 - a);
      }
      img[d + 3] = Math.min(255, a * 255 + img[d + 3] * (1 - a));
    }
  }

  // id like "minecraft:diamond_sword" → PNG Buffer or null
  function render(id) {
    const name = strip(id).toLowerCase();
    if (!/^[a-z0-9_./-]+$/.test(name)) return null;
    const def = readJson(`items/${name}.json`);
    let pick = def ? pickModel(def.model) : null;
    if (!pick && readJson(`models/item/${name}.json`)) pick = { model: `minecraft:item/${name}`, tints: [] };
    if (pick?.model) {
      const m = resolveModel(pick.model);
      if (m.flat) {
        const layers = []; for (let i = 0; i < 8; i++) { const r = m.tex(`layer${i}`); if (!r) break; layers.push({ tex: texture(r), tint: tintOf(pick.tints?.[i], name) }); }
        const png = renderFlat(layers); if (png) return png;
      }
      if (m.elements || pick.parts) { const png = render3d(pick.parts ? { ...m, parts: pick.parts } : m, pick.tints, name); if (png) return png; }
      // special renderers (heads, shields, chests...): approximations from the entity textures
      const sp = pick.special || '';
      if (sp === 'head' || sp === 'player_head') {
        const src = texture(HEADS[sp === 'player_head' ? 'player' : pick.kind] || HEADS.player);
        if (src) {
          const c = (x, y) => ({ tex: crop(src, x, y, 8, 8) });
          const png = render3d({ display: DEFAULT_GUI }, [], name, { from: [2, 2, 2], to: [14, 14, 14], faces: { up: c(8, 0), north: c(8, 8), east: c(0, 8), south: c(24, 8), west: c(16, 8) } });
          if (png) return png;
        }
      }
      if (sp === 'shield') {
        const src = texture('entity/shield/shield_base_nopattern') || texture('entity/shield_base_nopattern') || texture('entity/shield/base_nopattern');
        if (src) { const s = src.width / 64; return renderFlat([{ tex: pad(crop(src, 2 * s, 2 * s, 10 * s, 20 * s), 22 * s) }]); }
      }
      const particle = m.tex('particle');
      if (particle && /chest|shulker|decorated_pot/.test(sp || name)) {
        const f = { texture: particle }; const png = render3d({ display: m.display }, [], name, { up: f, north: f, east: f, south: f, west: f, down: f }); if (png) return png;
      }
      if (particle) { const png = renderFlat([{ tex: texture(particle), tint: null }]); if (png) return png; }
    }
    // no model information: plain textures
    const it = texture(`item/${name}`); if (it) return renderFlat([{ tex: it }]);
    const top = texture(`block/${name}_top`) || texture(`block/${name}`); const side = texture(`block/${name}_side`) || texture(`block/${name}`) || top;
    if (top && side) {
      const T = { texture: `block/${texture(`block/${name}_top`) ? name + '_top' : name}` }; const Sd = { texture: `block/${texture(`block/${name}_side`) ? name + '_side' : name}` };
      return render3d({}, [], name, { up: T, north: Sd, east: Sd, south: Sd, west: Sd });
    }
    return null;
  }

  return { render, texture, readJson };
}

const HEADS = {
  player: 'entity/player/wide/steve', skeleton: 'entity/skeleton/skeleton', wither_skeleton: 'entity/skeleton/wither_skeleton',
  zombie: 'entity/zombie/zombie', creeper: 'entity/creeper/creeper', piglin: 'entity/piglin/piglin', dragon: 'entity/enderdragon/dragon',
};
// Sub-image of a decoded texture.
function crop(t, x, y, w, h) {
  const out = new Uint8Array(w * h * 4);
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
    const sx = x + c, sy = y + r; if (sx >= t.width || sy >= t.height) continue;
    out.set(t.data.subarray((sy * t.width + sx) * 4, (sy * t.width + sx) * 4 + 4), (r * w + c) * 4);
  }
  return { width: w, height: h, data: out };
}
// Center a texture on a transparent square canvas.
function pad(t, size) {
  const out = new Uint8Array(size * size * 4); const ox = Math.floor((size - t.width) / 2), oy = Math.floor((size - t.height) / 2);
  for (let r = 0; r < t.height; r++) out.set(t.data.subarray(r * t.width * 4, (r + 1) * t.width * 4), ((r + oy) * size + ox) * 4);
  return { width: size, height: size, data: out };
}

// Neutral placeholder (a dim rounded square with a "?"), 16×16.
export function placeholderIcon() {
  const px = [
    '................', '..############..', '.#............#.', '.#....####....#.', '.#...##..##...#.', '.#.......##...#.', '.#......##....#.', '.#.....##.....#.',
    '.#.....##.....#.', '.#............#.', '.#.....##.....#.', '.#.....##.....#.', '.#............#.', '..############..', '................', '................'];
  const data = new Uint8Array(16 * 16 * 4);
  px.forEach((row, y) => [...row].forEach((c, x) => { if (c === '#') { const o = (y * 16 + x) * 4; data[o] = 122; data[o + 1] = 103; data[o + 2] = 90; data[o + 3] = 200; } }));
  return encodePng({ width: 16, height: 16, data });
}
