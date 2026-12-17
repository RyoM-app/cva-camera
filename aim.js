'use strict';
// CVAカメラ 0.13.0：照準で狙って「決定」（依頼 B-20261217）
// 写真を画面いっぱいに出し、照準（十字）を指でなぞって動かす（指の真下ではなく、照準が指の動きの分だけ動く）。
// 2 本指で写真だけを拡大・縮小・移動。隅に拡大鏡（照準のまわり約 4 倍）。「決定」で照準の近くのマーカーを確定する。
// 色の決め方・追跡・角度の計算は今までと同じ（見つけたかたまりの中心を、今までの「タップ」と同じ関数 markerColor に渡す）。
// app.js の関数（markerColor・findBlob・rgb2hsv・setMarker・setLevel・rulerDraw など）と S を使う。app.js の後に読み込む。
const AIM = {
  version: 'B-20261217',
  searchR: 40,          // 照準のまわりを探す半径（処理画素）。拡大しているときは小さくする（40 ÷ √倍率、最小 12）
  sMin: 0.4, vMin: 0.2, // 「彩度の高い色」とみなす下限（マーカーは肌・服より鮮やか）
  hueTol: 25,           // 見つけた画素と同じ色のかたまりを集める幅（度）
  mag: 4,               // 拡大鏡の倍率（画面の写真に対して）
  zMax: 12,
  lastKey: 'cva-camera.lastMarkers.v1',   // 前の回のマーカーの色と位置（自動の提案で優先する）
};
const A = { open: false, mode: null, src: null, W: 0, H: 0, steps: [], i: 0, cur: [0, 0], z: 1, cx: 0, cy: 0, cand: null, pts: [], ptr: new Map(), pinch: null, drag: null, ignore: false, autoAt: null, raf: 0, msgErr: false };

// ---------------------------------------------------------------- 画面（app.js の HTML に足す）
(function build() {
  const d = document.createElement('div'); d.id = 'aim'; d.hidden = true;
  d.innerHTML = `<div class="aim-top"><b id="aimTitle"></b><span id="aimMsg"></span></div>
<canvas id="aimCv"></canvas><canvas id="aimMag"></canvas>
<div class="aim-bar"><button id="aimBack">1つ戻る</button><button id="aimOut" aria-label="縮小">－</button><button id="aimIn" aria-label="拡大">＋</button><button id="aimFit">全体</button><button id="aimSkip">飛ばす</button><button id="aimClose">閉じる</button></div>
<button id="aimOk" class="primary">決定</button>`;
  document.body.appendChild(d);
})();
const aimCv = $('aimCv'), aimG = aimCv.getContext('2d'), aimMag = $('aimMag'), aimMg = aimMag.getContext('2d');

// ---------------------------------------------------------------- 座標
function aimSize() { const r = aimCv.getBoundingClientRect(); return { w: r.width, h: r.height, left: r.left, top: r.top }; }
function aimScale() { const { w, h } = aimSize(); return Math.min(w / A.W, h / A.H) * A.z; }
function img2scr(p) { const { w, h } = aimSize(), s = aimScale(); return [w / 2 + (p[0] - A.cx) * s, h / 2 + (p[1] - A.cy) * s]; }
function scr2img(q) { const { w, h } = aimSize(), s = aimScale(); return [A.cx + (q[0] - w / 2) / s, A.cy + (q[1] - h / 2) / s]; }
const clampImg = p => [Math.max(0, Math.min(A.W - 1, p[0])), Math.max(0, Math.min(A.H - 1, p[1]))];
function clampView() {   // 写真が画面から外れすぎないように
  const { w, h } = aimSize(), s = aimScale(), hw = w / 2 / s, hh = h / 2 / s;
  A.cx = A.W / 2 <= hw ? A.W / 2 : Math.max(hw, Math.min(A.W - hw, A.cx));
  A.cy = A.H / 2 <= hh ? A.H / 2 : Math.max(hh, Math.min(A.H - hh, A.cy));
}
function keepCurVisible() {   // 照準が画面の外に出たら、写真をずらして見えるようにする
  const { w, h } = aimSize(), q = img2scr(A.cur), m = 40, s = aimScale();
  if (q[0] < m) A.cx -= (m - q[0]) / s; if (q[0] > w - m) A.cx += (q[0] - w + m) / s;
  if (q[1] < m) A.cy -= (m - q[1]) / s; if (q[1] > h - m) A.cy += (q[1] - h + m) / s;
  clampView();
}
function zoomAt(f, q) { const p = scr2img(q), { w, h } = aimSize(); A.z = Math.max(1, Math.min(AIM.zMax, A.z * f)); const s = aimScale(); A.cx = p[0] - (q[0] - w / 2) / s; A.cy = p[1] - (q[1] - h / 2) / s; clampView(); }
const searchR = () => Math.max(12, AIM.searchR / Math.sqrt(A.z));   // 処理画素

// ---------------------------------------------------------------- 照準の近くのマーカーを探す（判定をゆるく）
// ① 照準から半径 R の中で、彩度の高い画素のうち照準に一番近いものを選ぶ
// ② その画素と同じ色のかたまりを集めて中心を出し、今までのタップと同じ markerColor で色とかたまりを決める
function aimNearest(img, cx, cy, R) {
  const { width: W, height: H, data } = img; let best = null, bd = Infinity;
  for (let y = Math.max(0, Math.floor(cy - R)); y <= Math.min(H - 1, Math.ceil(cy + R)); y++)
    for (let x = Math.max(0, Math.floor(cx - R)); x <= Math.min(W - 1, Math.ceil(cx + R)); x++) {
      const d = Math.hypot(x - cx, y - cy); if (d > R || d >= bd) continue;
      const i = (y * W + x) * 4, [h, s, v] = rgb2hsv(data[i], data[i + 1], data[i + 2]);
      if (s < AIM.sMin || v < AIM.vMin) continue; bd = d; best = { x, y, h };
    }
  return best ? { ...best, d: bd } : null;
}
function aimFind(p) {   // p：映像の画素。返り値は markerColor の結果（{color, blob}、処理画素）
  const img = S.snapImg; if (!img) return null; const k = S.k, cx = p[0] * k, cy = p[1] * k, R = searchR();
  const n = aimNearest(img, cx, cy, R); if (!n) return null;
  const b = findBlob(img, { h: n.h, hTol: AIM.hueTol, sMin: AIM.sMin, vMin: AIM.vMin }, n.x, n.y, R + 20, 1);
  const tries = b ? [[b.x, b.y], [n.x, n.y]] : [[n.x, n.y]];
  for (const [x, y] of tries) { const mc = markerColor(img, Math.round(x), Math.round(y)); if (mc) return mc; }
  return null;
}

// ---------------------------------------------------------------- 自動の提案
// 前の回の色と位置が分かっていれば、その色のかたまりを前の位置の近くで探す。なければ、彩度の高いかたまりから形の配置で選ぶ
function aimSaturatedBlobs(img) {
  const { width: W, height: H, data } = img, st = 2, ww = Math.ceil(W / st), wh = Math.ceil(H / st);
  const hs = new Float32Array(ww * wh).fill(-1), sat = new Float32Array(ww * wh);
  for (let j = 0; j < wh; j++) for (let i = 0; i < ww; i++) { const o = ((j * st) * W + i * st) * 4, [h, s, v] = rgb2hsv(data[o], data[o + 1], data[o + 2]); if (s >= 0.5 && v >= 0.25) { hs[j * ww + i] = h; sat[j * ww + i] = s; } }
  const lab = new Int32Array(ww * wh), q = new Int32Array(ww * wh), out = []; let n = 0;
  const same = (a, b) => { const d = Math.abs(hs[a] - hs[b]); return Math.min(d, 360 - d) <= AIM.hueTol; };
  for (let p = 0; p < hs.length; p++) {
    if (hs[p] < 0 || lab[p]) continue; n++; let head = 0, tail = 0, a = 0, sx = 0, sy = 0, ss = 0; q[tail++] = p; lab[p] = n;
    while (head < tail) { const u = q[head++], ui = u % ww, uj = (u / ww) | 0; a++; sx += ui; sy += uj; ss += sat[u];
      for (const v of [ui > 0 ? u - 1 : -1, ui < ww - 1 ? u + 1 : -1, uj > 0 ? u - ww : -1, uj < wh - 1 ? u + ww : -1]) if (v >= 0 && hs[v] >= 0 && !lab[v] && same(u, v)) { lab[v] = n; q[tail++] = v; } }
    const area = a * st * st; if (area < Math.max(S.minArea, 12) || area > 0.02 * W * H) continue;
    out.push({ x: sx / a * st, y: sy / a * st, area, s: ss / a });
  }
  return out.sort((p, q2) => q2.s - p.s).slice(0, 6);
}
function aimSuggest() {
  const img = S.snapImg, k = S.k, sug = {}, src = {}; if (!img) return { sug, src };
  let last = null; try { last = JSON.parse(localStorage.getItem(AIM.lastKey)); } catch (e) {}
  const sid = $('subjId').value.trim().toUpperCase();
  if (last && last.subjectId === sid && last.w === video.videoWidth && last.h === video.videoHeight)
    for (const [t, m] of Object.entries(last.markers || {})) {
      const b = findBlob(img, m.color, m.snapPos[0] * k, m.snapPos[1] * k, 0.25 * Math.max(img.width, img.height), 1, m.snapArea * k * k);
      if (b) { sug[t] = [b.x / k, b.y / k]; src[t] = 'previous'; }
    }
  const need = ['tragus', 'c7', 'acromion'].filter(t => !sug[t]);
  if (need.length) {
    const used = Object.values(sug).map(p => [p[0] * k, p[1] * k]);
    const bl = aimSaturatedBlobs(img).filter(b => !used.some(u => Math.hypot(u[0] - b.x, u[1] - b.y) < 15)).sort((p, q) => p.y - q.y);
    // 横から見ると、耳珠がいちばん上。その下の 2 つのうち、耳珠から横に遠いほうが C7、近いほうが肩峰
    const T = sug.tragus ? [sug.tragus[0] * k, sug.tragus[1] * k] : bl.length ? [bl[0].x, bl[0].y] : null;
    if (T && !sug.tragus) { sug.tragus = [T[0] / k, T[1] / k]; src.tragus = 'saturation'; bl.shift(); }
    if (T) {
      const below = bl.filter(b => b.y > T[1] && b.y - T[1] < 0.4 * img.height).slice(0, 2).sort((p, q) => Math.abs(q.x - T[0]) - Math.abs(p.x - T[0]));
      if (!sug.c7 && below[0]) { sug.c7 = [below[0].x / k, below[0].y / k]; src.c7 = 'saturation'; below.shift(); }
      if (!sug.acromion && below[0]) { sug.acromion = [below[0].x / k, below[0].y / k]; src.acromion = 'saturation'; }
    }
  }
  return { sug, src };
}
function aimRemember() {   // 決定したマーカーを、次の写真の提案のために覚える（被験者IDと映像の大きさが同じときだけ使う）
  try { localStorage.setItem(AIM.lastKey, JSON.stringify({ subjectId: $('subjId').value.trim().toUpperCase(), w: video.videoWidth, h: video.videoHeight, savedAt: new Date().toISOString(),
    markers: Object.fromEntries(Object.entries(S.markers).filter(([, m]) => m.snapPos).map(([n, m]) => [n, { color: m.color, snapPos: m.snapPos, snapArea: m.snapArea }])) })); } catch (e) {}
}

// ---------------------------------------------------------------- 開く・閉じる・進む
const MARKER_ORDER = ['tragus', 'c7', 'acromion', 'phone'], AIM_OPTIONAL = ['acromion', 'phone'];
function aimOpen(mode, start) {
  if (mode === 'ruler') { if (!S.ruler?.img) return; A.src = S.ruler.img; }
  else { if (S.phase !== 'frozen' || !S.snapImg) return; A.src = snap; }
  A.mode = mode; A.W = A.src.width; A.H = A.src.height; A.z = 1; A.cx = A.W / 2; A.cy = A.H / 2; A.pts = []; A.cand = null;
  if (mode === 'markers') {
    A.steps = MARKER_ORDER.slice(); A.i = Math.max(0, A.steps.indexOf(start));
    if (!S.pick) S.pick = { ui: AIM.version, suggested: {}, suggestSource: {}, method: {} };
  } else if (mode === 'level') A.steps = ['level1', 'level2'];
  else A.steps = ['ruler1', 'ruler2'];
  if (mode !== 'markers') A.i = 0;
  A.open = true; $('aim').hidden = false; document.documentElement.classList.add('aim-open');
  aimResize(); aimEnter(); aimDraw();
}
function aimClose() {
  A.open = false; $('aim').hidden = true; document.documentElement.classList.remove('aim-open'); A.ptr.clear(); A.pinch = A.drag = null;
  if (A.mode === 'ruler') { rulerDraw(); rulerInfo(); } else if (S.phase === 'frozen') { setPhase('frozen'); redrawSnap(); }
}
function stepName(t) {
  const cm = $('rulerCm').value || 10;
  return { level1: '水平線の 1 点目（本当に水平な線の上）', level2: '水平線の 2 点目（同じ線の上で、離れた位置）', ruler1: '物差しの 0 cm の目盛り', ruler2: `物差しの ${cm} cm の目盛り` }[t] || `${NAMES[t]}のマーカー${AIM_OPTIONAL.includes(t) ? '（任意）' : ''}`;
}
function aimEnter() {   // 今の手順に入ったとき：照準を置く位置を決める
  const t = A.steps[A.i]; A.autoAt = null;
  if (A.mode === 'markers') {
    const mk = S.markers[t], s = S.pick?.suggested?.[t];
    if (mk?.snapPos) A.cur = mk.snapPos.slice(); else if (s) { A.cur = s.slice(); A.autoAt = s.slice(); }
    else if (A.i > 0 && S.markers[A.steps[A.i - 1]]?.snapPos) { const p = S.markers[A.steps[A.i - 1]].snapPos; A.cur = clampImg([p[0], p[1] + 0.08 * A.H]); }
    else A.cur = [A.W / 2, A.H / 2];
    selectTarget(t);
  } else if (A.mode === 'ruler') { const R = S.ruler, p = R[t === 'ruler1' ? 'p1' : 'p2'] || (t === 'ruler2' && R.p1 ? [R.p1[0], R.p1[1] + 0.15 * A.H] : null); A.cur = clampImg(p || [A.W / 2, A.H / 2]); }
  else A.cur = A.pts[0] ? clampImg([A.pts[0][0] + 0.25 * A.W, A.pts[0][1]]) : [A.W / 4, A.H / 2];
  keepCurVisible(); aimUpdateCand();
  $('aimTitle').textContent = `${A.i + 1}/${A.steps.length}　${stepName(t)}`;
  $('aimSkip').hidden = !(A.mode === 'markers' && AIM_OPTIONAL.includes(t));
  $('aimBack').disabled = A.i === 0;
  const sc = A.mode === 'markers' ? sameColor() : {}, warn = sc.tragusC7 ? `⚠ ${SAME_TC7}。` : ''; A.warnMsg = warn;   // 0.14.0：耳珠と C7 が同じ色なら大きく出す
  aimMsg(warn + (A.mode !== 'markers' ? '照準を目盛り・線に合わせて「決定」を押してください。指は写真のどこをなぞってもかまいません。'
    : A.autoAt ? '自動で候補に照準を置きました。合っていれば「決定」。違えば、写真をなぞって照準を動かしてください。' : '写真をなぞって照準をマーカーに近づけ、「決定」を押してください。') + (sc.c7Acromion ? `（${SAME_CA}）` : ''), !!warn);
}
function aimMsg(m, err) { $('aimMsg').textContent = m; $('aimMsg').classList.toggle('err', !!err); A.msgErr = !!err; }
function aimNext() { A.i++; if (A.i >= A.steps.length) { aimFinish(); return; } aimEnter(); aimDraw(); }
function aimFinish() {
  if (A.mode === 'level') setLevel(A.pts);
  aimClose();
}
function aimOk() {
  const t = A.steps[A.i];
  if (A.mode === 'markers') {
    const mc = A.cand || aimFind(A.cur);
    if (!mc) { aimMsg('近くにマーカーが見つかりません。照準をマーカーに近づけてください。', true); return; }
    const auto = A.autoAt && Math.hypot(A.cur[0] - A.autoAt[0], A.cur[1] - A.autoAt[1]) < 1;
    setMarker(t, mc, auto ? 'auto' : 'aim'); aimRemember();
  } else if (A.mode === 'ruler') { const R = S.ruler; if (t === 'ruler1') { R.p1 = A.cur.slice(); R.p2 = null; R.active = 'p1'; } else { R.p2 = A.cur.slice(); R.active = 'p2'; } }
  else A.pts[A.i] = A.cur.slice();
  aimNext();
}
function aimBack() { if (A.i > 0) { A.i--; aimEnter(); aimDraw(); } }

// ---------------------------------------------------------------- 描く
function aimResize() { const r = aimCv.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2); aimCv.width = Math.round(r.width * dpr); aimCv.height = Math.round(r.height * dpr); A.dpr = dpr; clampView(); }
function aimUpdateCand() { A.cand = A.mode === 'markers' ? aimFind(A.cur) : null; }
function ring(g, x, y, r, color, lw, dash) { g.save(); g.setLineDash(dash || []); for (const [w, c] of [[lw + 2.5, 'rgba(0,0,0,.8)'], [lw, color]]) { g.lineWidth = w; g.strokeStyle = c; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.stroke(); } g.restore(); }
function cross(g, x, y, r, gap) { for (const [w, c] of [[4, 'rgba(0,0,0,.85)'], [1.8, '#fff']]) { g.lineWidth = w; g.strokeStyle = c; g.beginPath(); g.moveTo(x - r, y); g.lineTo(x - gap, y); g.moveTo(x + gap, y); g.lineTo(x + r, y); g.moveTo(x, y - r); g.lineTo(x, y - gap); g.moveTo(x, y + gap); g.lineTo(x, y + r); g.stroke(); } }
function aimDraw() {
  if (!A.open) return; const g = aimG, dpr = A.dpr, { w, h } = aimSize(), s = aimScale();
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
  const o = img2scr([0, 0]); g.imageSmoothingEnabled = A.z < 3; g.drawImage(A.src, o[0], o[1], A.W * s, A.H * s);
  const k = S.k;
  if (A.mode === 'markers') for (const [n, mk] of Object.entries(S.markers)) {   // 決めたマーカー
    if (!mk.snapPos) continue; const q = img2scr(mk.snapPos), rr = Math.max(8, Math.sqrt(mk.snapArea / Math.PI) * s * 1.3);
    ring(g, q[0], q[1], rr, '#fff', 2); g.font = '700 13px system-ui,sans-serif'; const tw = g.measureText(NAMES[n]).width;
    g.fillStyle = 'rgba(0,0,0,.65)'; g.fillRect(q[0] + rr + 2, q[1] - rr - 14, tw + 6, 18); g.fillStyle = '#fff'; g.fillText(NAMES[n], q[0] + rr + 5, q[1] - rr);
  }
  const pts = A.mode === 'ruler' ? [S.ruler.p1, S.ruler.p2].filter(Boolean) : A.mode === 'level' ? A.pts.filter(Boolean) : [];
  pts.forEach(p => { const q = img2scr(p); ring(g, q[0], q[1], 7, '#ffd34d', 2); });
  if (pts.length === 2) { const a = img2scr(pts[0]), b = img2scr(pts[1]); g.strokeStyle = '#ffd34d'; g.lineWidth = 2; g.beginPath(); g.moveTo(...a); g.lineTo(...b); g.stroke(); }
  const c = img2scr(A.cur);
  if (A.mode === 'markers') ring(g, c[0], c[1], searchR() / k * s, 'rgba(255,255,255,.55)', 1, [5, 5]);   // 探す範囲
  if (A.cand) { const b = A.cand.blob, q = img2scr([b.x / k, b.y / k]); ring(g, q[0], q[1], Math.max(6, Math.sqrt(b.area / Math.PI) / k * s + 4), '#30d158', 3); }
  cross(g, c[0], c[1], 22, 5);
  aimDrawMag(c);
}
function aimDrawMag(c) {   // 隅の拡大鏡（照準と反対側の上の隅）
  const { w } = aimSize(), size = Math.round(Math.min(220, Math.max(140, 0.42 * Math.min(w, innerHeight))));
  aimMag.style.width = aimMag.style.height = size + 'px'; aimMag.style.left = c[0] < w / 2 ? 'auto' : '8px'; aimMag.style.right = c[0] < w / 2 ? '8px' : 'auto';
  const dpr = A.dpr, px = Math.round(size * dpr); if (aimMag.width !== px) { aimMag.width = aimMag.height = px; }
  const g = aimMg, ms = Math.min(AIM.mag * aimScale(), size / 12), half = size / 2 / ms;   // half：拡大鏡の半分の幅（映像の画素）
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.fillStyle = '#000'; g.fillRect(0, 0, size, size); g.imageSmoothingEnabled = false;
  g.drawImage(A.src, A.cur[0] - half, A.cur[1] - half, half * 2, half * 2, 0, 0, size, size);
  const k = S.k, toM = p => [size / 2 + (p[0] - A.cur[0]) * ms, size / 2 + (p[1] - A.cur[1]) * ms];
  if (A.cand) {   // 拾えている画素（追跡に使う色の範囲）を水色で塗る。球の影の側が抜けていないかを見る
    const b = A.cand.blob, I = S.snapImg, c = A.cand.color, r = 2.5 * Math.sqrt(b.area / Math.PI) + 3, cs = ms / k;
    g.fillStyle = 'rgba(80,220,255,.55)';
    for (let y = Math.max(0, Math.floor(b.y - r)); y <= Math.min(I.height - 1, Math.ceil(b.y + r)); y++)
      for (let x = Math.max(0, Math.floor(b.x - r)); x <= Math.min(I.width - 1, Math.ceil(b.x + r)); x++)
        if (matches(I.data, (y * I.width + x) * 4, c)) { const q = toM([x / k, y / k]); g.fillRect(q[0] - cs / 2, q[1] - cs / 2, cs, cs); }
    const q = toM([b.x / k, b.y / k]); ring(g, q[0], q[1], Math.max(6, Math.sqrt(b.area / Math.PI) / k * ms + 4), '#30d158', 3);
  }
  cross(g, size / 2, size / 2, size / 2, 6);
}
function aimRequest() { if (!A.raf) A.raf = requestAnimationFrame(() => { A.raf = 0; aimUpdateCand(); aimDraw(); }); }

// ---------------------------------------------------------------- 指の操作
// 1 本指：照準を動かす（指の動きの分だけ。写真の上の距離で 1:1）。指を動かさずに短く触れると、照準がその位置に跳ぶ
// 2 本指：写真を拡大・縮小・移動（照準は動かさない）
const pt = e => { const { left, top } = aimSize(); return [e.clientX - left, e.clientY - top]; };
aimCv.addEventListener('pointerdown', e => {
  e.preventDefault(); aimCv.setPointerCapture?.(e.pointerId); A.ptr.set(e.pointerId, pt(e));
  if (A.ptr.size === 1 && !A.ignore) A.drag = { last: pt(e), start: pt(e), t0: performance.now(), moved: false };
  if (A.ptr.size === 2) { const [a, b] = [...A.ptr.values()], mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    A.pinch = { d0: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, z0: A.z, p0: scr2img(mid) }; A.drag = null; A.ignore = true; }
});
aimCv.addEventListener('pointermove', e => {
  if (!A.ptr.has(e.pointerId)) return; e.preventDefault(); A.ptr.set(e.pointerId, pt(e));
  if (A.pinch && A.ptr.size >= 2) {
    const [a, b] = [...A.ptr.values()], mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], { w, h } = aimSize();
    A.z = Math.max(1, Math.min(AIM.zMax, A.pinch.z0 * Math.hypot(a[0] - b[0], a[1] - b[1]) / A.pinch.d0));
    const s = aimScale(); A.cx = A.pinch.p0[0] - (mid[0] - w / 2) / s; A.cy = A.pinch.p0[1] - (mid[1] - h / 2) / s; clampView(); aimRequest(); return;
  }
  if (!A.drag) return; const q = pt(e), s = aimScale();
  if (Math.hypot(q[0] - A.drag.start[0], q[1] - A.drag.start[1]) > 8) A.drag.moved = true;
  if (A.drag.moved) { A.cur = clampImg([A.cur[0] + (q[0] - A.drag.last[0]) / s, A.cur[1] + (q[1] - A.drag.last[1]) / s]); keepCurVisible(); if (A.msgErr) aimMsg(A.warnMsg || '', !!A.warnMsg); aimRequest(); }
  A.drag.last = q;
});
function aimUp(e) {
  if (!A.ptr.has(e.pointerId)) return; A.ptr.delete(e.pointerId);
  if (A.drag && !A.drag.moved && performance.now() - A.drag.t0 < 350 && e.type === 'pointerup') { A.cur = clampImg(scr2img(pt(e))); keepCurVisible(); if (A.msgErr) aimMsg(A.warnMsg || '', !!A.warnMsg); aimRequest(); }
  A.drag = null; if (A.ptr.size < 2) A.pinch = null; if (A.ptr.size === 0) A.ignore = false;
}
aimCv.addEventListener('pointerup', aimUp); aimCv.addEventListener('pointercancel', aimUp);
aimCv.addEventListener('wheel', e => { e.preventDefault(); zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, pt(e)); aimDraw(); }, { passive: false });
$('aimIn').onclick = () => { zoomAt(1.6, img2scr(A.cur)); keepCurVisible(); aimRequest(); };
$('aimOut').onclick = () => { zoomAt(1 / 1.6, img2scr(A.cur)); keepCurVisible(); aimRequest(); };
$('aimFit').onclick = () => { A.z = 1; clampView(); aimRequest(); };
$('aimOk').onclick = aimOk; $('aimBack').onclick = aimBack; $('aimSkip').onclick = aimNext; $('aimClose').onclick = aimClose;
addEventListener('resize', () => { if (A.open) { aimResize(); keepCurVisible(); aimDraw(); } });
window.__aim = A;   // 動作確認用
