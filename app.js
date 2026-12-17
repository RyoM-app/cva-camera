'use strict';
// CVAカメラ 0.3.0 — 1人で使える側面CVA計測
// 流れ：カメラを開始 → セルフタイマーで1枚撮影 → 写真の上でマーカーをタップ → 記録スタート（ライブ映像で追跡）
// 0.3.0：案内中・移行中のラベル、うなずきの自動検出、重力センサーによる傾き補正、外カメラ、映像の保存（任意）
// 0.4.0：姿勢の間に基準を挟む、posture-labとの同時計測用の案内、色の判定を厳しく（マーカー自身の色の幅から決める）、大きさの急変を除外、色の重なりの警告
// 0.5.0：本実験用。被験者・条件・回の入力とファイル名、「スタンド固定」の案内、猫背、時計の組、画面の消灯防止、終了時の品質判定
// 0.8.0：部分の取り直し・追加の収録（区間ごとの検出率、選んだ区間だけの短い進行表、取り直しコード）
// 0.8.0：「同じ設定で次の回へ」（マーカーを今の映像で確かめてから引き継ぐ）、スクロールしても映像が上部についてくる（畳める）
// 0.9.0：進行表 P-20261208（手持ちに「腕を伸ばす」、手持ちの基準の文）、4つ目のマーカー phone（スマホの側面。任意。行に phone_x・phone_y・phone_area・phone_x_cm・phone_y_cm、meta.scale）
// 0.8.0：進行表 P-20261127（読み上げの見直し、長い文の区間は案内5秒）、進行表の外の読み上げの見直し
// 0.7.0：開始・終了の音（posture-lab がマイクで聞いて自動で始まる）
// 0.7.0：本実験の手順（stand・dual）を進行表（protocol.js、posture-lab と同じファイル）で固定の長さに。基準は6秒、最後のうなずきの前に基準、うなずきの声かけ
// 0.6.0：手順に「自然」「悪い姿勢」「読書」を追加、声かけの変更（guidanceVersion 20261115）、途中の基準で戻れているかを音声で知らせる
// 0.5.1：うなずきの検出を緩める（10°下がって深さの半分戻る、12秒）、1/2は「注意」、各行に wall_ms、固定の「うつむく」の声かけ
// 0.13.0：マーカー・水平線・物差しの点を、照準で狙って「決定」で指定する（aim.js、依頼 B-20261217）。計算は変えない
// 0.14.0：耳珠と C7 の取り違えを防ぐ（同じ色の警告・間隔が外れたフレームは valid = 0、依頼 C-20261217）。色の重なりの判定で、ほかのマーカーのまわりを数えない・肩峰は「注意」（依頼 20261216）。計算は変えない
// 角度の定義は cva_tracker.py（Python版）と同じ。
const VERSION = '0.14.0';
// 終了時の品質判定（本実験の「事前に決める除外基準」に合わせる）。満たさなければ「やり直し推奨」
const QUALITY = {
  minDetectionRate: 0.95,       // 耳珠・C7の検出率がこれ未満 → その回を除外
  requiredMarkers: ['tragus', 'c7'],
  nodsRequired: 2,              // うなずきの検出（最初と最後）。1/2 は「注意」（解析でCVAの谷と相互相関で救える）、0/2 だけ「やり直し推奨」
  nodsMinimum: 1,
  maxColorClash: 0.3,           // 同じ色が肌・服・背景にマーカーの30%以上 → 追跡が外れやすい（0.14.0：肩峰は CVA に使わないので「注意」だけ）
  // 0.14.0：耳珠〜C7 の間隔が、マーカーを指定した写真での間隔の 50% 未満・150% 超のフレームは「重なり」（追跡がもう一方に乗り移った）として valid = 0
  gapRatioMin: 0.5, gapRatioMax: 1.5,
  overlapRedoSec: 1,            // 重なりが続けてこの秒数以上 → 「やり直し推奨」。それより短いだけなら「注意」
  overlapJoinMs: 500,           // 重なりのフレームの間がこれ以下なら、続いている 1 つの時間帯とみなす
  sameHueDeg: 30,               // 指定したマーカーの色相の差がこれ未満 → 同じ色（耳珠と C7 は大きく警告、C7 と肩峰は知らせるだけ）
};
const ATTEMPT_KEY = 'cva-camera.attempts.v1';   // 0.11.0：被験者・条件ごとの試みの回数
const SUBJECT_KEY = 'cva-camera.subject.v1', SUBJECTS_KEY = 'cva-camera.subjects.v1', RETAKE_KEY = 'cva-camera.retakes.v1';   // RETAKE_KEY：元の回ごとの取り直しの回数   // 前回の入力と、被験者ごとの L・眼鏡
const $ = id => document.getElementById(id);
const video = $('video'), snap = $('snap'), overlay = $('overlay'), octx = overlay.getContext('2d');
const proc = document.createElement('canvas'), pctx = proc.getContext('2d', { willReadFrequently: true });
const comp = document.createElement('canvas'), cctx = comp.getContext('2d');   // 映像の保存用（計測結果を重ねる）
const NAMES = { tragus: '耳珠', c7: 'C7', acromion: '肩峰', phone: 'スマホ' };
const OPTIONAL_MARKERS = ['phone'];   // 0.9.0：見失っても回の判定・引き継ぎを止めないマーカー（スマホは手で動くので、画面の外に出ることがある）
// 案内の手順。姿勢と姿勢の間には必ず「基準」を挟む。各要素は [ラベル, 声かけ, 決めた秒数（省略時は「1姿勢の時間」）]
const BACK = '頭を楽な位置に戻して、正面を見てください';   // basic（CVAカメラだけ）で使う
// 0.6.0：声かけの版。基準の意味が「楽な姿勢」から「姿勢を正す」に変わったので、解析で区別するため meta.protocol に入れる
const GUIDANCE_VERSION = '20261115';
// 区間の長さ（秒）。自然・悪い姿勢・読書は CVA の安定を待たず、この秒数で次へ進む
const DURATION_SEC = { firstBase: 10, natural: 30, bad: 15, reading: 120 };
// 途中の基準で、最初の基準に戻れているかを音声で知らせる（本実験の手順だけ。ほかの区間では知らせない）
// CVA が最初の基準の中央値 ±tolDeg に inMs 続いたら「ピッ」で次へ。promptMs たっても入らなければ1回だけ声をかける。最長 maxMs
const BASE_FB = { tolDeg: 4, inMs: 2000, promptMs: 5000, maxMs: 12000, prompt: 'もう少し、姿勢を正してください' };
const SAY = {
  stand: { base0: '姿勢を正して、画面を見てください', base: '基準の姿勢に戻ってください', slouch: '猫背になってください' },
  hand: { base0: '姿勢を正して、スマホを目の高さに持ってください', base: '基準の姿勢に戻って、スマホを目の高さに持ってください', slouch: 'スマホを胸の高さに下げて、猫背になってください' },
  natural: '普段スマホを見るときの、楽な姿勢になってください',
  bad: '画面を見たまま、自分にとって一番悪いと思う姿勢になってください',
  reading: '画面の文章を読んでください。姿勢は気にしなくて大丈夫です',
  free: '姿勢を正して、画面を見てください。そのあとは、画面の指示に従ってください',
};
// 0.7.0：本実験の手順（stand・dual）は進行表 protocol.js から作る（区間・秒数・声かけ。posture-lab も同じ表で進む）
const PP = window.POSTURE_PROTOCOL;
const TIMETABLE = { stand: PP.buildSchedule('stand'), dual: PP.buildSchedule('dual') };
const fromTimetable = sch => sch.segments.filter(x => !x.nod).map(x => [x.label, x.say, x.holdSec]);
const PRESETS = {
  basic: [
    ['基準', '楽な姿勢で、正面を見てください'],
    ['うつむく', 'スマホを見るように、うつむいてください'], ['基準', BACK],
    ['顎を突き出す', '顎を前に突き出してください'], ['基準', BACK],
    ['目線だけ下げる', '頭は楽な位置のまま、目線だけを下げてください'], ['基準', BACK],
  ],
  stand: fromTimetable(TIMETABLE.stand),   // 本実験の主条件：posture-labのスマホをスタンドに固定して同時に計測する（17区間＋うなずき2回）
  dual: fromTimetable(TIMETABLE.dual),     // posture-labのスマホを手に持って同時に計測するとき（19区間＋うなずき2回）
};
// posture-vection-lab と同時に計測するとき：基準(10秒) → 実験者が「終了の合図へ」を押すまで自由に記録 → うなずき
PRESETS.free = [['基準', SAY.free, DURATION_SEC.firstBase], ['ベクション実験', '画面の文章を読んでください。姿勢は自由です', 'manual']];
const PRESET_FOR = { fixed: 'stand', hand: 'dual', v1: 'free' };   // 条件から案内の内容を選ぶ（練習は選んだまま）
let PROTOCOL = PRESETS.basic.map(x => x[0]), SAYS = PRESETS.basic.map(x => x[1]), SECS = PRESETS.basic.map(() => null);
// うなずき（0.5.1）：基準＝合図の直前1秒のCVAの中央値（記録開始から1秒以内のフレームは使わない）。
// 基準から drop 度以上下がり、その最小値から深さ（基準−最小値）の backFraction 以上戻ったら検出。待ち時間は最初・最後とも12秒
const NOD = { drop: 10, backFraction: 0.5, baseWindowMs: 1000, skipFirstMs: 1000, startMax: 12000, endMax: 12000, after: 1500, back: null };   // back は 0.4.x の「基準から3°以内に戻る」（使わない）

const S = {
  stream: null, running: false, phase: 'idle',   // idle | live | frozen | countdown | recording
  cam: 'user', target: 'tragus', label: '基準', showMask: false,
  stage: 'manual', rowLabel: '基準', step: -1,    // 記録中の区間（prep | nod | guide | transition | hold | manual）
  markers: {}, level: [], roll: 0, rollSrc: 'none', sensorRoll: null, snapGrav: null, facing: 1,
  grav: null, gravHist: [], devRoll: null, devPitch: null, lastMotion: 0,
  k: 1, img: null, snapImg: null, fps: 0, lastT: 0, frame: 0,
  rec: null, last: null, timers: [], nodWatch: null, vr: null, lastVideo: null,
  hTol: 18, minArea: 8, procLong: 640,
};

// ---------------------------------------------------------------- 音と声
let audio = null;
function beep(freq = 880, ms = 150) {
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = freq; o.connect(g); g.connect(audio.destination);
    g.gain.setValueAtTime(0.25, audio.currentTime); g.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + ms / 1000);
    o.start(); o.stop(audio.currentTime + ms / 1000);
  } catch (e) {}
}
function say(text) {
  if (!text) return;
  try { const u = new SpeechSynthesisUtterance(text); u.lang = 'ja-JP'; speechSynthesis.cancel(); speechSynthesis.speak(u); } catch (e) {}
}
// 読み上げが終わるまで待つ（終わりの通知が来ない端末に備えて、文の長さから上限を決める）
function sayWait(text) {
  const t0 = performance.now();
  return new Promise(res => {
    let done = false; const fin = () => { if (!done) { done = true; res(); } };
    try { const u = new SpeechSynthesisUtterance(text); u.lang = 'ja-JP'; u.onend = fin; u.onerror = fin; speechSynthesis.cancel(); speechSynthesis.speak(u); } catch (e) { fin(); }
    S.timers.push(setTimeout(fin, 1000 + text.length * 250));
  }).then(() => sleep(Math.max(0, t0 + text.length * 110 - performance.now())));   // 終わりの通知が早すぎる端末でも、読み上げにかかる時間は案内中にする
}
const sleep = ms => new Promise(r => S.timers.push(setTimeout(r, ms)));
function countdown(sec, done) {
  const el = $('countdown');
  if (sec <= 0) { el.hidden = true; done(); return; }
  let n = sec; el.hidden = false; el.textContent = n; beep(660, 120);
  const id = setInterval(() => {
    n--;
    if (n <= 0) { clearInterval(id); el.hidden = true; beep(1200, 250); done(); }
    else { el.textContent = n; beep(660, 120); }
  }, 1000);
  S.timers.push(id);
}

// ---------------------------------------------------------------- 重力センサー（端末の傾き）
// 端末の座標（x：画面の右、y：画面の上、z：画面の手前）での重力の反力 g から、
//   左右の傾き θ = atan2(-gx, gy)（画面を見て時計回りが正）、前後の傾き = atan2(gz, gy)（画面が上を向くほど正）
// 内カメラ（左右反転なし）の画像では、本当の水平線が θ だけ傾いて写る。外カメラでは -θ。
function onGrav(x, y, z, src) {
  if (x === null || y === null || x === undefined) return;
  let gx = x, gy = y, gz = z || 0;
  if (gy < 0) { gx = -gx; gy = -gy; gz = -gz; }   // 符号が逆の端末（一部のiOS）でも、端末を縦に立てている前提で揃える
  const t = performance.now();
  S.grav = { x: +x, y: +y, z: +(z || 0), src };
  S.devRoll = Math.atan2(-gx, gy) * 180 / Math.PI;
  S.devPitch = Math.atan2(gz, gy) * 180 / Math.PI;
  S.gravHist.push([t, S.devRoll]); while (S.gravHist.length && S.gravHist[0][0] < t - 2000) S.gravHist.shift();
}
function sensorImgRoll(devRoll) { return devRoll === null ? null : (S.cam === 'user' ? devRoll : -devRoll); }
function meanRoll(ms = 1000) {
  const t = performance.now(), v = S.gravHist.filter(h => h[0] >= t - ms).map(h => h[1]);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}
let sensorsOn = false;
async function startSensors() {
  try { if (typeof DeviceMotionEvent !== 'undefined' && DeviceMotionEvent.requestPermission) await DeviceMotionEvent.requestPermission(); } catch (e) {}
  try { if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) await DeviceOrientationEvent.requestPermission(); } catch (e) {}
  if (sensorsOn) return; sensorsOn = true;
  addEventListener('devicemotion', e => {
    const g = e.accelerationIncludingGravity; if (!g || g.x === null || g.y === null) return;
    if (g.x === 0 && g.y === 0 && (g.z === 0 || g.z === null)) return;   // 値が来ていない
    S.lastMotion = performance.now(); onGrav(g.x, g.y, g.z, 'devicemotion');
  });
  addEventListener('deviceorientation', e => {   // 加速度が使えない端末の代わり
    if (performance.now() - S.lastMotion < 500 || e.beta === null || e.gamma === null) return;
    const b = e.beta * Math.PI / 180, c = e.gamma * Math.PI / 180;
    onGrav(-9.81 * Math.cos(b) * Math.sin(c), 9.81 * Math.sin(b), 9.81 * Math.cos(b) * Math.cos(c), 'deviceorientation');
  });
}

// ---------------------------------------------------------------- 色
function rgb2hsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) { if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4; h *= 60; if (h < 0) h += 360; }
  return [h, mx ? d / mx : 0, mx];
}
function matches(data, i, c) {
  const [h, s, v] = rgb2hsv(data[i], data[i + 1], data[i + 2]);
  if (s < c.sMin || v < c.vMin) return false;
  const dh = Math.abs(h - c.h); return Math.min(dh, 360 - dh) <= c.hTol;
}
function sampleColor(img, px, py) {
  const { width: W, height: H, data } = img, hs = [], ss = [], vs = [];
  for (let y = Math.max(0, py - 2); y <= Math.min(H - 1, py + 2); y++)
    for (let x = Math.max(0, px - 2); x <= Math.min(W - 1, px + 2); x++) {
      const i = (y * W + x) * 4, [h, s, v] = rgb2hsv(data[i], data[i + 1], data[i + 2]); hs.push(h); ss.push(s); vs.push(v);
    }
  const sx = hs.reduce((a, h) => a + Math.cos(h * Math.PI / 180), 0), sy = hs.reduce((a, h) => a + Math.sin(h * Math.PI / 180), 0);
  let h = Math.atan2(sy, sx) * 180 / Math.PI; if (h < 0) h += 360;
  const med = a => a.sort((p, q) => p - q)[a.length >> 1], s = med(ss), v = med(vs);
  return { h, s, v, hTol: S.hTol, sMin: Math.max(0.3, s - 0.28), vMin: Math.max(0.2, v - 0.3) };  // Python版と同じ幅
}

// マーカー自身の画素から色の幅を決める（肌や背景を拾いにくくする）
function hsvStats(img, c, cx, cy, r, keepTop = 1) {   // (cx,cy)から半径rで色cに合う画素の色の統計。keepTop：彩度の高い順に使う割合
  const { width: W, height: H, data } = img, px = [];
  for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(H - 1, Math.ceil(cy + r)); y++)
    for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(W - 1, Math.ceil(cx + r)); x++) {
      if (Math.hypot(x - cx, y - cy) > r) continue;
      const i = (y * W + x) * 4; if (c && !matches(data, i, c)) continue;
      px.push(rgb2hsv(data[i], data[i + 1], data[i + 2]));
    }
  px.sort((a, b) => b[1] - a[1]); const use = px.slice(0, Math.max(1, Math.ceil(px.length * keepTop)));
  if (use.length < 5) return null;
  const hs = use.map(p => p[0]), ss = use.map(p => p[1]), vs = use.map(p => p[2]);
  const sx = hs.reduce((a, h) => a + Math.cos(h * Math.PI / 180), 0), sy = hs.reduce((a, h) => a + Math.sin(h * Math.PI / 180), 0);
  let h = Math.atan2(sy, sx) * 180 / Math.PI; if (h < 0) h += 360;
  const pct = (a, q) => { const t = [...a].sort((p, q2) => p - q2); return t[Math.min(t.length - 1, Math.floor(q * t.length))]; };
  const dev = hs.map(x => { const d = Math.abs(x - h); return Math.min(d, 360 - d); });
  const hAuto = Math.max(8, Math.min(30, 1.5 * pct(dev, 0.9) + 4));
  return { h, s: pct(ss, 0.5), v: pct(vs, 0.5), hAuto, hTol: Math.min(S.hTol, hAuto), sMin: Math.max(0.35, pct(ss, 0.1) - 0.08), vMin: Math.max(0.2, pct(vs, 0.1) - 0.15) };
}
// マーカー自身の画素から色の幅を決める（肌や背景を拾いにくくする）
// ① タップ位置の近く（半径5画素）で、彩度の高い半分だけを使って色を決める（マーカーは肌より鮮やか）
// ② その色で塊を探し、塊の内側の画素で色を決め直す
function markerColor(img, px, py) {
  const c0 = sampleColor(img, px, py);
  let c1 = hsvStats(img, c0, px, py, 5, 0.5) || { ...c0, hAuto: c0.hTol };
  let b = findBlob(img, c1, px, py, 40, 1); if (!b) { b = findBlob(img, c0, px, py, 40, 1); if (!b) return null; c1 = { ...c0, hAuto: c0.hTol }; }
  const c2 = hsvStats(img, c1, b.x, b.y, Math.max(2, 0.8 * Math.sqrt(b.area / Math.PI)), 1);
  const color = c2 || c1;
  const b2 = findBlob(img, color, b.x, b.y, 40, 1) || b;
  return { color, blob: b2 };
}
// 同じ色が、マーカー以外（肌・服・背景）にどれだけあるか。マーカーの面積に対する比
// 0.14.0：others（ほかの指定済みのマーカー。{x, y, area} 処理画素）のまわりも数えない
function colorClash(img, color, blob, others = []) {
  const { width: W, height: H, data } = img, rad = b => 2.5 * Math.sqrt(b.area / Math.PI) + 3, ex = [blob, ...others].map(b => [b.x, b.y, rad(b)]); let n = 0;
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
    if (ex.some(([bx, by, r]) => Math.hypot(x - bx, y - by) < r)) continue;
    if (matches(data, (y * W + x) * 4, color)) n += 4;
  }
  return n / blob.area;
}

// ---------------------------------------------------------------- 検出
function findBlob(img, c, cx, cy, R, step = 1, aRef = 0) {   // aRef：期待する大きさ。0.3〜3倍の外は除外し、近い大きさを優先
  const { width: W, height: H, data } = img;
  const x0 = Math.max(0, Math.floor(cx - R)), x1 = Math.min(W - 1, Math.ceil(cx + R));
  const y0 = Math.max(0, Math.floor(cy - R)), y1 = Math.min(H - 1, Math.ceil(cy + R));
  const ww = Math.floor((x1 - x0) / step) + 1, wh = Math.floor((y1 - y0) / step) + 1;
  const m = new Uint8Array(ww * wh), lab = new Int32Array(ww * wh), q = new Int32Array(ww * wh);
  for (let j = 0; j < wh; j++) for (let i = 0; i < ww; i++) if (matches(data, ((y0 + j * step) * W + x0 + i * step) * 4, c)) m[j * ww + i] = 1;
  let best = null, bestScore = -Infinity, n = 0;
  for (let p = 0; p < m.length; p++) {
    if (!m[p] || lab[p]) continue;
    n++; let head = 0, tail = 0, a = 0, sx = 0, sy = 0; q[tail++] = p; lab[p] = n;
    while (head < tail) {
      const u = q[head++], ui = u % ww, uj = (u / ww) | 0; a++; sx += ui; sy += uj;
      if (ui > 0 && m[u - 1] && !lab[u - 1]) { lab[u - 1] = n; q[tail++] = u - 1; }
      if (ui < ww - 1 && m[u + 1] && !lab[u + 1]) { lab[u + 1] = n; q[tail++] = u + 1; }
      if (uj > 0 && m[u - ww] && !lab[u - ww]) { lab[u - ww] = n; q[tail++] = u - ww; }
      if (uj < wh - 1 && m[u + ww] && !lab[u + ww]) { lab[u + ww] = n; q[tail++] = u + ww; }
    }
    const area = a * step * step; if (area < S.minArea) continue;
    if (aRef && (area < 0.3 * aRef || area > 3 * aRef)) continue;
    const bx = x0 + (sx / a) * step, by = y0 + (sy / a) * step, d = Math.hypot(bx - cx, by - cy);
    const size = aRef ? -8 * Math.abs(Math.log(area / aRef)) : 0.02 * area;
    const score = step === 1 ? -d + size : (aRef ? size : area);
    if (score > bestScore) { bestScore = score; best = { x: bx, y: by, area }; }
  }
  return best;
}
function track() {
  for (const mk of Object.values(S.markers)) {
    const aRef = mk.aRef * S.k * S.k;   // 期待する大きさ（処理画素）
    let b = findBlob(S.img, mk.color, mk.prev[0], mk.prev[1], Math.max(25, mk.rad * 4), 1, aRef);
    if (!b && mk.lost >= 3) b = findBlob(S.img, mk.color, mk.prev[0], mk.prev[1], Math.max(S.img.width, S.img.height), 2, aRef);
    if (b) {
      mk.prev = [b.x, b.y]; mk.rad = 0.7 * mk.rad + 0.3 * Math.sqrt(b.area / Math.PI); mk.lost = 0; mk.pos = [b.x / S.k, b.y / S.k]; mk.area = b.area / (S.k * S.k);
      mk.aRef = 0.95 * mk.aRef + 0.05 * mk.area; mk.found++;
    } else { mk.lost++; mk.pos = null; mk.area = null; }
    mk.frames++;
  }
}

// C7 から見たスマホのマーカーの位置（画素）。画像の傾き roll を補正し、前（顔の向いている側）を＋x、上を＋y にする。純粋な関数
function phoneFromC7(p, c, rollDeg, facing) { const t = -rollDeg * Math.PI / 180, x = p[0] - c[0], y = p[1] - c[1]; return [(x * Math.cos(t) - y * Math.sin(t)) * facing, -(x * Math.sin(t) + y * Math.cos(t))]; }
// 物差し（cm/画素）：L ÷ マーカーを指定した写真での耳珠〜C7 の画素数。L が未入力なら null
// 0.10.0：物差しの写真があれば、その 2 点から cm/画素を出し、横から見た耳珠〜C7（L_sag）も求める。なければ今までどおりメジャーの L から
function markerScale(L) {
  const T = S.markers.tragus?.snapPos, C = S.markers.c7?.snapPos; if (!T || !C) return null;
  const px = Math.hypot(T[0] - C[0], T[1] - C[1]); if (!(px > 0)) return null;
  const R = S.ruler && S.ruler.p2 ? S.ruler : null, tape = L > 0 ? L : null;
  if (R) { const cmPerPx = R.cm / R.px, sag = px * cmPerPx;
    return { cmPerPx, source: 'ruler', ruler: { p1: R.p1, p2: R.p2, px: +R.px.toFixed(2), cm: R.cm, takenAt: R.takenAt, carried: !!R.carried }, tragusC7SnapshotPx: +px.toFixed(2), tragusC7SagCm: +sag.toFixed(2), tragusC7TapeCm: tape, tragusC7Cm: tape, tapeRatio: tape ? +(sag / tape).toFixed(3) : null, note: 'cmPerPx = 物差しの写真の 2 点の間隔(cm) ÷ 2 点の画素数。tragusC7SagCm = 写真での耳珠〜C7 の画素数 × cmPerPx' }; }
  if (!tape) return null;
  return { cmPerPx: tape / px, source: 'tape', ruler: null, tragusC7SnapshotPx: +px.toFixed(2), tragusC7SagCm: null, tragusC7TapeCm: tape, tragusC7Cm: tape, note: 'L（メジャー）÷ マーカーを指定した写真での耳珠〜C7 の画素数（回の中では固定）' };
}
// ---------------------------------------------------------------- 角度（Python版と同じ定義）
function rot(p, c) { const t = -S.roll * Math.PI / 180, x = p[0] - c[0], y = p[1] - c[1]; return [c[0] + x * Math.cos(t) - y * Math.sin(t), c[1] + x * Math.sin(t) + y * Math.cos(t)]; }
function angles() {
  const c = [video.videoWidth / 2, video.videoHeight / 2], P = {};
  for (const [n, mk] of Object.entries(S.markers)) if (mk.pos) P[n] = rot(mk.pos, c);
  const out = { cva: null, wat: null };
  if (P.tragus && P.c7) out.cva = Math.atan2(P.c7[1] - P.tragus[1], (P.tragus[0] - P.c7[0]) * S.facing) * 180 / Math.PI;
  if (P.tragus && P.acromion) out.wat = Math.atan2((P.tragus[0] - P.acromion[0]) * S.facing, P.acromion[1] - P.tragus[1]) * 180 / Math.PI;
  return out;
}

// ---------------------------------------------------------------- 表示
function layout() {
  const r = overlay.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2);
  overlay.width = Math.round(r.width * dpr); overlay.height = Math.round(r.height * dpr);
  const vw = video.videoWidth || 1, vh = video.videoHeight || 1, s = Math.min(r.width / vw, r.height / vh);
  S.view = { s, ox: (r.width - vw * s) / 2, oy: (r.height - vh * s) / 2, dpr };
}
function toVideo(ev) { const r = overlay.getBoundingClientRect(), v = S.view; return [(ev.clientX - r.left - v.ox) / v.s, (ev.clientY - r.top - v.oy) / v.s]; }
function hline(ctx, deg, color, lw, dash) {   // 画像の中心を通り、deg だけ傾いた線
  const W = video.videoWidth, H = video.videoHeight, a = deg * Math.PI / 180, L = Math.hypot(W, H);
  ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.setLineDash(dash);
  ctx.beginPath(); ctx.moveTo(W / 2 - L * Math.cos(a), H / 2 - L * Math.sin(a)); ctx.lineTo(W / 2 + L * Math.cos(a), H / 2 + L * Math.sin(a)); ctx.stroke(); ctx.restore();
}
function draw(ang) {
  const v = S.view; if (!v) return;
  octx.setTransform(1, 0, 0, 1, 0, 0); octx.clearRect(0, 0, overlay.width, overlay.height);
  octx.setTransform(v.dpr * v.s, 0, 0, v.dpr * v.s, v.dpr * v.ox, v.dpr * v.oy);
  const lw = 2 / v.s, img = S.phase === 'frozen' ? S.snapImg : S.img;
  // センサーから求めた水平線（点線）：撮影前はいまの傾き、写真では補正に使う傾き
  const sr = S.phase === 'live' ? sensorImgRoll(S.devRoll) : S.phase === 'frozen' ? sensorImgRoll(S.sensorRoll) : null;
  if (sr !== null) hline(octx, sr, 'rgba(80,220,255,.9)', lw, [10 / v.s, 8 / v.s]);
  if (S.showMask && img) {
    const { width: W, height: H, data } = img, md = new ImageData(W, H);
    for (const mk of Object.values(S.markers)) for (let i = 0; i < data.length; i += 4) if (matches(data, i, mk.color)) { md.data[i] = 255; md.data[i + 2] = 255; md.data[i + 3] = 150; }
    const tmp = document.createElement('canvas'); tmp.width = W; tmp.height = H; tmp.getContext('2d').putImageData(md, 0, 0);
    octx.drawImage(tmp, 0, 0, video.videoWidth, video.videoHeight);
  }
  const T = S.markers.tragus?.pos, C = S.markers.c7?.pos;
  if (T && C && ang.cva !== null) {
    const r = Math.hypot(T[0] - C[0], T[1] - C[1]), a0 = (S.facing > 0 ? S.roll : 180 + S.roll) * Math.PI / 180;
    const a1 = a0 + (S.facing > 0 ? -1 : 1) * ang.cva * Math.PI / 180;
    // 扇形と線も白と黒（マーカーの色と混ざらないように）
    octx.fillStyle = 'rgba(255,255,255,.35)'; octx.beginPath(); octx.moveTo(C[0], C[1]); octx.arc(C[0], C[1], r, Math.min(a0, a1), Math.max(a0, a1)); octx.closePath(); octx.fill();
    const seg = (x1, y1, x2, y2) => { for (const [w, c] of [[3.5 * lw, 'rgba(0,0,0,.7)'], [1.6 * lw, '#fff']]) { octx.strokeStyle = c; octx.lineWidth = w; octx.beginPath(); octx.moveTo(x1, y1); octx.lineTo(x2, y2); octx.stroke(); } };
    seg(C[0], C[1], C[0] + 1.3 * r * Math.cos(a0), C[1] + 1.3 * r * Math.sin(a0)); seg(C[0], C[1], T[0], T[1]);
  }
  for (const [n, mk] of Object.entries(S.markers)) {   // 円は白と黒で描く（保存した映像を後で解析しても、マーカーの色と混ざらない）
    const p = mk.pos || [mk.prev[0] / S.k, mk.prev[1] / S.k], rr = Math.max(8 / v.s, mk.rad / S.k * 1.3);
    octx.lineWidth = 4 * lw; octx.strokeStyle = 'rgba(0,0,0,.75)'; octx.beginPath(); octx.arc(p[0], p[1], rr, 0, Math.PI * 2); octx.stroke();
    octx.lineWidth = 2 * lw; octx.strokeStyle = mk.pos ? '#ffffff' : '#888888'; octx.setLineDash(mk.pos ? [] : [6 / v.s, 5 / v.s]); octx.beginPath(); octx.arc(p[0], p[1], rr, 0, Math.PI * 2); octx.stroke(); octx.setLineDash([]);
    const fs = 12 / v.s; octx.font = `700 ${fs}px system-ui, sans-serif`; const tw = octx.measureText(NAMES[n]).width, tx = p[0] + rr + 3 / v.s, ty = p[1] - rr;
    octx.fillStyle = 'rgba(0,0,0,.6)'; octx.fillRect(tx - 2 / v.s, ty - fs, tw + 4 / v.s, fs * 1.3); octx.fillStyle = '#fff'; octx.fillText(NAMES[n], tx, ty);
  }
  if (S.level.length) {
    octx.fillStyle = '#ffd34d'; S.level.forEach(p => { octx.beginPath(); octx.arc(p[0], p[1], 6 / v.s, 0, Math.PI * 2); octx.fill(); });
    if (S.level.length === 2) { octx.strokeStyle = '#ffd34d'; octx.lineWidth = lw; octx.beginPath(); octx.moveTo(...S.level[0]); octx.lineTo(...S.level[1]); octx.stroke(); }
  }
}
function readouts(ang) {
  $('cvaValue').textContent = ang.cva === null ? '—' : ang.cva.toFixed(1) + '°';
  $('watValue').textContent = ang.wat === null ? '—' : ang.wat.toFixed(1) + '°';
  const chip = (id, n) => { const mk = S.markers[n]; $(id).textContent = `${NAMES[n]}：${!mk ? '未設定' : mk.pos ? '検出' : (S.phase === 'recording' ? '見失い' : '設定済み')}`; };
  chip('chipT', 'tragus'); chip('chipC', 'c7'); chip('chipA', 'acromion'); chip('chipP', 'phone');
  $('chipFps').textContent = S.phase === 'frozen' ? '写真' : `${S.fps.toFixed(0)} fps`;
  $('chipTilt').textContent = S.devRoll === null ? '端末の傾き：センサーなし' : `端末の傾き：左右 ${S.devRoll.toFixed(1)}°・前後 ${S.devPitch.toFixed(1)}°`;
  $('chipTilt').classList.toggle('warn', S.devRoll !== null && (Math.abs(S.devRoll) > 5 || Math.abs(S.devPitch) > 10));
  const tgt = S.rec && S.stage !== 'hold' && S.stage !== 'manual' && S.label && S.step >= 0 && S.step < PROTOCOL.length ? `（次：${PROTOCOL[S.step]}）` : '';
  $('modeLabel').textContent = { idle: '待機中', live: 'ライブ映像', frozen: '撮影した写真（タップで指定）', countdown: 'まもなく記録開始', recording: `記録中：${S.rowLabel}${tgt}` }[S.phase];
}
function setPhase(p) {
  S.phase = p;
  const frozen = p === 'frozen', busy = p === 'recording' || p === 'countdown';
  snap.hidden = !frozen; video.style.visibility = frozen ? 'hidden' : 'visible';
  $('tapPanel').hidden = !frozen;
  $('snapBtn').disabled = !(p === 'live' || frozen);
  $('retakeBtn').disabled = !frozen;
  // 記録スタートは、写真でマーカーを指定した直後か、「同じ設定で次の回へ」で今の映像のマーカーを確かめた後（0.8.0）
  $('recBtn').disabled = !(busy || ((frozen || (p === 'live' && S.carry?.carried)) && S.markers.tragus && S.markers.c7));
  $('recBtn').textContent = busy ? '記録停止' : '記録スタート';
  $('syncBtn').disabled = p !== 'recording';
  $('camSel').disabled = $('vidMode').disabled = busy;
}

// ---------------------------------------------------------------- フレーム処理
function grab() {
  const vw = video.videoWidth, vh = video.videoHeight; if (!vw || !vh) return null;
  const k = S.procLong / Math.max(vw, vh);
  if (S.k !== k) { for (const mk of Object.values(S.markers)) { mk.prev = [mk.prev[0] * k / S.k, mk.prev[1] * k / S.k]; mk.rad *= k / S.k; } S.k = k; }
  const pw = Math.round(vw * k), ph = Math.round(vh * k);
  if (proc.width !== pw || proc.height !== ph) { proc.width = pw; proc.height = ph; layout(); }
  pctx.drawImage(video, 0, 0, pw, ph);
  return pctx.getImageData(0, 0, pw, ph);
}
function loop(now, meta) {
  if (!S.running) return;
  if (S.phase !== 'frozen') {
    const img = grab();
    if (img) {
      S.img = img;
      const rec = S.phase === 'recording', ver = !!S.verify && S.phase === 'live';   // ver：次の回へ引き継ぐ前の確かめ（数秒だけ追跡する）
      if (rec || ver) track(); else for (const mk of Object.values(S.markers)) mk.pos = null;
      const ang = rec || ver ? angles() : { cva: null, wat: null };
      draw(ang); readouts(ang);
      const t = performance.now(); if (S.lastT) S.fps = 0.9 * S.fps + 0.1 * (1000 / (t - S.lastT)); S.lastT = t; S.frame++;
      if (rec) { record(t, meta, ang); watchNod(t, ang.cva); }
      if (S.vr && S.vr.mode === 'overlay') composite(ang, t);
    }
  }
  video.requestVideoFrameCallback ? video.requestVideoFrameCallback(loop) : requestAnimationFrame(t => loop(t, null));
}
function record(t, meta, ang) {
  const cap = meta && meta.captureTime ? meta.captureTime : null;
  const target = S.stage === 'manual' ? S.label : (S.step >= 0 && S.step < PROTOCOL.length && ['guide', 'transition', 'hold'].includes(S.stage) ? PROTOCOL[S.step] : '');
  const row = { epoch_ms: +(performance.timeOrigin + t).toFixed(1), perf_ms: +t.toFixed(1), capture_perf_ms: cap === null ? '' : +cap.toFixed(1), media_time_s: meta ? +meta.mediaTime.toFixed(4) : '', frame: S.frame,
    label: S.rowLabel, target_label: target, stage: S.stage, step: S.step };
  for (const n of ['tragus', 'c7', 'acromion']) {
    const mk = S.markers[n];
    row[`${n}_x`] = mk && mk.pos ? +mk.pos[0].toFixed(2) : ''; row[`${n}_y`] = mk && mk.pos ? +mk.pos[1].toFixed(2) : ''; row[`${n}_area`] = mk && mk.pos ? Math.round(mk.area) : '';
  }
  row.cva_deg = ang.cva === null ? '' : +ang.cva.toFixed(2); row.watanabe_deg = ang.wat === null ? '' : +ang.wat.toFixed(2);
  row.valid = ang.cva === null ? 0 : 1;
  row.device_roll_deg = S.devRoll === null ? '' : +S.devRoll.toFixed(2); row.device_pitch_deg = S.devPitch === null ? '' : +S.devPitch.toFixed(2);
  row.wall_ms = wallMs(t);   // 0.5.1：最後の列に追加（既存の列の位置は変えない）
  row.retake_index = S.rec.retake && S.retakeIndex !== null && S.retakeIndex !== undefined ? S.retakeIndex : '';   // 0.8.0：取り直しの回の中での区間の順番（取り直し以外は空）
  // 0.9.0：スマホのマーカー（最後の列に追加）。見失い・未設定は空。cm は、その行の C7 を原点に、前が＋・上が＋（画像の傾きを補正）。物差しは meta.scale（写真での耳珠〜C7 の画素数と L から。回の中では固定）
  const ph = S.markers.phone, c7 = S.markers.c7, sc = S.rec.scale;
  row.phone_x = ph && ph.pos ? +ph.pos[0].toFixed(2) : ''; row.phone_y = ph && ph.pos ? +ph.pos[1].toFixed(2) : ''; row.phone_area = ph && ph.pos ? Math.round(ph.area) : '';
  if (ph && ph.pos && c7 && c7.pos && sc) { const [dx, dy] = phoneFromC7(ph.pos, c7.pos, S.roll, S.facing); row.phone_x_cm = +(dx * sc.cmPerPx).toFixed(2); row.phone_y_cm = +(dy * sc.cmPerPx).toFixed(2); }
  else { row.phone_x_cm = ''; row.phone_y_cm = ''; }
  // 0.14.0：耳珠〜C7 の間隔 ÷ 写真での間隔（最後の列に追加）。50% 未満・150% 超は重なり（marker_overlap = 1）として valid = 0。cva_deg は消さずに残す
  const g = gapRatio(); row.tragus_c7_gap_ratio = g === null ? '' : +g.toFixed(3);
  row.marker_overlap = g !== null && (g < QUALITY.gapRatioMin || g > QUALITY.gapRatioMax) ? 1 : 0;
  if (row.marker_overlap) row.valid = 0;
  $('overlapWarn').hidden = !row.marker_overlap;
  S.rec.rows.push(row);
  if (t - VAULT.lastAt >= VAULT.everyMs) vaultAppend();
  if (S.rec.rows.length % 15 === 0) $('recStatus').textContent = `記録中：${S.rec.rows.length}行（${((t - S.rec.t0) / 1000).toFixed(0)}秒）・${S.rowLabel}`;
}

function gapRatio() {
  const T = S.markers.tragus, C = S.markers.c7; if (!T?.pos || !C?.pos || !T.snapPos || !C.snapPos) return null;
  const g0 = Math.hypot(T.snapPos[0] - C.snapPos[0], T.snapPos[1] - C.snapPos[1]); return g0 > 0 ? Math.hypot(T.pos[0] - C.pos[0], T.pos[1] - C.pos[1]) / g0 : null;
}
// 0.14.0：重なりのまとめ（解析用。meta.quality.markerOverlap）
function overlapSummary(rows) {
  const both = rows.filter(r => r.tragus_c7_gap_ratio !== '' && r.tragus_c7_gap_ratio !== undefined), bad = rows.filter(r => r.marker_overlap === 1), periods = [];
  for (const r of bad) { const p = periods[periods.length - 1];
    if (p && r.perf_ms - p.endPerfMs <= QUALITY.overlapJoinMs) { p.endPerfMs = r.perf_ms; p.endWallMs = r.wall_ms; p.frames++; if (!p.labels.includes(r.label)) p.labels.push(r.label); }
    else periods.push({ startPerfMs: r.perf_ms, endPerfMs: r.perf_ms, startWallMs: r.wall_ms, endWallMs: r.wall_ms, frames: 1, labels: [r.label] }); }
  for (const p of periods) { p.durationSec = +((p.endPerfMs - p.startPerfMs) / 1000).toFixed(2); p.startIso = p.startWallMs ? new Date(p.startWallMs).toISOString() : null; }
  const longest = periods.reduce((a, p) => Math.max(a, p.durationSec), 0);
  return { frames: bad.length, framesBothFound: both.length, fraction: both.length ? +(bad.length / both.length).toFixed(4) : null, longestSec: longest, periods,
    rule: { gapRatioMin: QUALITY.gapRatioMin, gapRatioMax: QUALITY.gapRatioMax, redoSec: QUALITY.overlapRedoSec, joinMs: QUALITY.overlapJoinMs, note: '耳珠〜C7 の間隔 ÷ マーカーを指定した写真での間隔が範囲の外のフレーム。続けて redoSec 秒以上で「やり直し推奨」' } };
}
// ---------------------------------------------------------------- うなずきの検出
// 純粋な関数（nodBase・nodStep）は、記録済みのデータで確かめられるようにしてある
function nodBase(rows, t, t0) {   // 合図の直前 baseWindowMs のCVAの中央値。記録開始から skipFirstMs 以内の行は除く
  const v = rows.filter(r => r.valid && r.perf_ms >= t - NOD.baseWindowMs && r.perf_ms <= t && r.perf_ms >= t0 + NOD.skipFirstMs).map(r => r.cva_deg).sort((a, b) => a - b);
  return v.length >= 3 ? v[v.length >> 1] : null;
}
function nodStep(w, t, cva) {     // 1フレームぶん進める。検出したら true
  if (cva === null) return false;
  if (w.base === null) { if (t >= w.recT0 + NOD.skipFirstMs) w.base = cva; return false; }   // 直前のデータがなければ、使える最初の値を基準にする
  if (cva < w.min) { w.min = cva; w.minT = t; }
  if (w.base - cva >= NOD.drop) w.deep = true;
  return w.deep && cva - w.min >= NOD.backFraction * (w.base - w.min);
}
function startNodWatch(which) {
  const t = performance.now();
  return new Promise(res => { S.nodWatch = { which, t0: t, recT0: S.rec.t0, base: nodBase(S.rec.rows, t, S.rec.t0), min: Infinity, minT: null, deep: false, res }; });
}
function watchNod(t, cva) {
  const w = S.nodWatch; if (!w) return;
  if (nodStep(w, t, cva)) {
    S.rec.events.push(ev('nod_detected', { which: w.which, base_cva: +w.base.toFixed(2), min_cva: +w.min.toFixed(2), depth_deg: +(w.base - w.min).toFixed(2), back_deg: +(cva - w.min).toFixed(2),
      min_epoch_ms: +(performance.timeOrigin + w.minT).toFixed(1), min_wall_ms: wallMs(w.minT), latency_ms: Math.round(w.minT - w.t0) }));
    S.nodWatch = null; beep(1400, 80); w.res(true);
  }
}
function nodOrTimeout(which, max) {
  const p = startNodWatch(which);
  return Promise.race([p, sleep(max).then(() => false)]).then(ok => { if (!ok && S.nodWatch) { const w = S.nodWatch; S.rec?.events.push(ev('nod_timeout', { which, base_cva: w.base === null ? null : +w.base.toFixed(2), min_cva: Number.isFinite(w.min) ? +w.min.toFixed(2) : null })); S.nodWatch = null; } return ok; });
}

// ---------------------------------------------------------------- 映像の保存（任意）
function pickMime() {
  if (typeof MediaRecorder === 'undefined') return null;
  return ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(m => MediaRecorder.isTypeSupported?.(m)) || '';
}
function startVideo() {
  const mode = $('vidMode').value; S.lastVideo = null; $('videoBtn').disabled = true;
  if (mode === 'none') return;
  const mime = pickMime(); if (mime === null) { setStatus('このブラウザは映像の保存に対応していません。データだけ記録します。', true); return; }
  let stream;
  if (mode === 'overlay') {
    const sc = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
    comp.width = Math.round(video.videoWidth * sc); comp.height = Math.round(video.videoHeight * sc);
    stream = comp.captureStream(30);
  } else stream = S.stream;
  const mr = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 4e6 } : { videoBitsPerSecond: 4e6 }), chunks = [];
  S.vr = { mode, mime: mime || mr.mimeType, mr, chunks, startEpoch: null };
  mr.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  mr.onstart = () => { S.vr.startEpoch = +(performance.timeOrigin + performance.now()).toFixed(1); S.rec?.events.push(ev('video_start', { mode })); };
  mr.start(1000);
}
function stopVideo() {
  const vr = S.vr; if (!vr) return; S.vr = null;
  vr.mr.onstop = () => {
    const type = vr.mime || vr.chunks[0]?.type || 'video/webm', blob = new Blob(vr.chunks, { type });
    S.lastVideo = { blob, ext: type.includes('mp4') ? 'mp4' : 'webm', mode: vr.mode, mime: type, startEpoch: vr.startEpoch, bytes: blob.size };
    $('videoBtn').disabled = false; $('videoBtn').textContent = `映像を保存（${(blob.size / 1e6).toFixed(1)} MB）`;
  };
  try { vr.mr.stop(); } catch (e) {}
}
function composite(ang, t) {
  const v = S.view; if (!v) return;
  const W = comp.width, H = comp.height;
  cctx.drawImage(video, 0, 0, W, H);
  cctx.drawImage(overlay, v.ox * v.dpr, v.oy * v.dpr, video.videoWidth * v.s * v.dpr, video.videoHeight * v.s * v.dpr, 0, 0, W, H);
  const fs = Math.round(Math.max(14, H * 0.032)), lines = [
    `CVA ${ang.cva === null ? '—' : ang.cva.toFixed(1) + '°'}   渡邉角 ${ang.wat === null ? '—' : ang.wat.toFixed(1) + '°'}`,
    `${S.rowLabel}${S.stage === 'guide' || S.stage === 'transition' ? '（次：' + (PROTOCOL[S.step] || '') + '）' : ''}`,
    `${((t - S.rec.t0) / 1000).toFixed(1)} s`];
  cctx.font = `600 ${fs}px system-ui, sans-serif`;
  const bw = Math.max(...lines.map(l => cctx.measureText(l).width)) + fs;
  cctx.fillStyle = 'rgba(0,0,0,.55)'; cctx.fillRect(0, 0, bw, fs * (lines.length + 0.6));
  cctx.fillStyle = '#fff'; lines.forEach((l, i) => cctx.fillText(l, fs / 2, fs * (i + 1.1)));
}

// ---------------------------------------------------------------- 操作
async function start() {
  beep(440, 1);   // iOSで音を鳴らせるよう、ユーザー操作の中で初期化
  await startSensors();   // iOSはユーザー操作の中で許可を求める必要がある
  S.cam = $('camSel').value;
  try {
    S.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: S.cam, width: { ideal: 1920 }, height: { ideal: 1080 } } });
  } catch (e) { setStatus('カメラを開始できません：' + e.message, true); return; }
  video.srcObject = S.stream; await video.play();
  $('previewHint').hidden = true; S.running = true; layout(); setPhase('live');
  $('startBtn').disabled = true; $('stopBtn').disabled = false;
  const st = S.stream.getVideoTracks()[0].getSettings();
  setStatus(`${S.cam === 'user' ? '内' : '外'}カメラ：${st.width}×${st.height}、${st.frameRate ? st.frameRate.toFixed(0) : '?'} fps。画面は左右反転していません（記録と同じ向き）。水色の点線が、センサーで求めた水平です。`);
  await keepAwake();
  video.requestVideoFrameCallback ? video.requestVideoFrameCallback(loop) : requestAnimationFrame(t => loop(t, null));
}
// 画面が消えないようにする。画面が非表示になると解除されるので、記録の開始時にも取り直す
async function keepAwake() {
  try { if ('wakeLock' in navigator && (!S.wake || S.wake.released)) S.wake = await navigator.wakeLock.request('screen'); } catch (e) {}
}
function stopCamera() {
  if (S.phase === 'recording' || S.phase === 'countdown') stopRec('カメラを停止したため記録を停止しました。');
  S.running = false; if (S.stream) S.stream.getTracks().forEach(t => t.stop());
  $('startBtn').disabled = false; $('stopBtn').disabled = true; setPhase('idle'); setStatus('カメラを停止しました。');
}
function setStatus(m, err) { $('status').textContent = m; $('status').classList.toggle('error', !!err); }

function applySensorRoll() {
  if (S.sensorRoll === null) { S.roll = 0; S.rollSrc = 'none'; return; }
  S.roll = sensorImgRoll(S.sensorRoll); S.rollSrc = 'sensor';
}
function rollText() {
  return S.rollSrc === 'sensor' ? `傾き補正：センサー ${S.roll.toFixed(1)}°` : S.rollSrc === 'manual' ? `傾き補正：手動の水平線 ${S.roll.toFixed(1)}°` : '傾き補正：なし（センサーが使えません）';
}
function takeSnapshot() {
  if (S.phase === 'frozen') setPhase('live');
  $('snapBtn').disabled = true; $('retakeBtn').disabled = true;
  const sec = +$('snapTimer').value;
  if (sec) say('撮影します。姿勢を正して、正面を見てください');
  countdown(sec, () => {
    const img = grab(); if (!img) return;
    S.snapImg = img; S.img = img;
    snap.width = video.videoWidth; snap.height = video.videoHeight; snap.getContext('2d').drawImage(video, 0, 0);
    S.markers = {}; S.level = [];
    S.sensorRoll = meanRoll(1000); S.snapGrav = S.grav ? { ...S.grav, devRoll: S.devRoll, devPitch: S.devPitch } : null; applySensorRoll();
    setPhase('frozen'); selectTarget('tragus'); draw({ cva: null, wat: null }); readouts({ cva: null, wat: null });
    // 0.13.0：自動の提案（前の回の色と位置、なければ彩度の高いかたまり）を置いて、照準の画面を開く
    const sg = aimSuggest(); S.pick = { ui: AIM.version, suggested: sg.sug, suggestSource: sg.src, method: {}, snapshotAt: new Date().toISOString() };
    say('撮影しました');   // 0.13.0：マーカーの指定（実験者への案内）は読み上げない
    setStatus(`撮影しました。${rollText()}。照準の画面で、耳珠 → C7 → 肩峰 → スマホ の順に「決定」を押してください。`);
    $('rollInfo').textContent = rollText();
    aimOpen('markers', 'tragus');
  });
}
function onTap(ev) {
  if (S.phase !== 'frozen' || !S.snapImg) return;
  const [x, y] = toVideo(ev);
  if (x < 0 || y < 0 || x > video.videoWidth || y > video.videoHeight) return;
  if (S.target === 'level') {
    if (S.level.length >= 2) S.level = [];
    S.level.push([x, y]);
    if (S.level.length === 2) setLevel(S.level);
    redrawSnap(); return;
  }
  const px = Math.round(x * S.k), py = Math.round(y * S.k), mc = markerColor(S.snapImg, px, py);   // 写真の上で実際に検出できるか確かめる
  if (!mc) { setStatus(`${NAMES[S.target]}の色を検出できません。マーカーの中心をタップし直してください。`, true); return; }
  const t = S.target; setMarker(t, mc, 'tap');
  const order = ['tragus', 'c7', 'acromion', 'phone'], i = order.indexOf(t);
  if (i >= 0 && i < order.length - 1) selectTarget(order[i + 1]); else hint();
  setPhase('frozen'); redrawSnap();
  if (!(S.markers.tragus && S.markers.c7)) setStatus(`${NAMES[t]}を設定しました（色相 ${mc.color.h.toFixed(0)}°、彩度 ${(mc.color.s * 100).toFixed(0)}%）。`, S.markers[t].clash > 0.3);
}
// マーカーを確定する（タップでも照準でも同じ。mc は markerColor の結果、method：tap | aim | auto）
function setMarker(t, mc, method) {
  const { color, blob: b } = mc, clash = colorClash(S.snapImg, color, b);
  S.markers[t] = { color, clash, prev: [b.x, b.y], rad: Math.sqrt(b.area / Math.PI), lost: 0, found: 0, frames: 0, pos: [b.x / S.k, b.y / S.k], area: b.area / (S.k * S.k), aRef: b.area / (S.k * S.k), snapArea: b.area / (S.k * S.k), snapPos: [b.x / S.k, b.y / S.k], pickMethod: method };
  if (S.pick) S.pick.method[t] = method;
  recomputeClash(); updateClash();
  if (S.markers.tragus && S.markers.c7) S.facing = S.markers.tragus.prev[0] > S.markers.c7.prev[0] ? 1 : -1;
}
// 手動の水平線（2 点）
function setLevel(pts) {
  S.level = pts.slice(0, 2); if (S.level.length < 2) return;
  let [p, q] = S.level; if (q[0] < p[0]) [p, q] = [q, p]; S.roll = Math.atan2(q[1] - p[1], q[0] - p[0]) * 180 / Math.PI; S.rollSrc = 'manual'; setStatus(`水平線を設定しました。${rollText()}`); $('rollInfo').textContent = rollText();
}
// 0.14.0：写真の上で、すべてのマーカーの色の重なりを、ほかのマーカーのまわりを除いて数え直す
function snapBlob(m) { return { x: m.snapPos[0] * S.k, y: m.snapPos[1] * S.k, area: m.snapArea * S.k * S.k }; }
function recomputeClash() {
  if (!S.snapImg) return;
  for (const [n, m] of Object.entries(S.markers)) m.clash = colorClash(S.snapImg, m.color, snapBlob(m), Object.entries(S.markers).filter(([o]) => o !== n).map(([, o]) => snapBlob(o)));
}
// 0.14.0：色相の差（0〜180°）と、同じ色のマーカーの知らせ
function hueDiff(a, b) { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; }
function sameColor() {
  const M = S.markers, same = (a, b) => M[a] && M[b] && hueDiff(M[a].color.h, M[b].color.h) < QUALITY.sameHueDeg;
  return { tragusC7: !!same('tragus', 'c7'), c7Acromion: !!same('c7', 'acromion') };
}
const SAME_TC7 = '耳珠と C7 が同じ色です。違う色のマーカーにしてください', SAME_CA = 'C7 と肩峰が同じ色です（離れていれば問題ありません）';
// 色の重なりの警告：マーカーと同じ色が、ほかの場所にマーカーの30%以上あれば知らせる
function updateClash() {
  const sc = sameColor();
  $('sameColorInfo').hidden = !sc.tragusC7; $('sameColorInfo').textContent = sc.tragusC7 ? `⚠ ${SAME_TC7}（色相の差 ${hueDiff(S.markers.tragus.color.h, S.markers.c7.color.h).toFixed(0)}°）` : '';
  $('sameColorNote').hidden = !sc.c7Acromion; $('sameColorNote').textContent = sc.c7Acromion ? SAME_CA : '';
  const bad = Object.entries(S.markers).filter(([, m]) => m.clash > 0.3);
  $('clashInfo').hidden = !bad.length;
  $('clashInfo').textContent = bad.length ? `注意：${bad.map(([n, m]) => `${NAMES[n]}の色が、肌・服・背景にもあります（マーカーの${Math.round(m.clash * 100)}%）`).join('、')}。追跡が外れやすいので、別の色のマーカーに替えるか、色相の許容幅を狭めてください。紫の範囲で確認できます。` : '';
}
function redrawSnap() { S.img = S.snapImg; const ang = angles(); draw(ang); readouts(ang); showLsag(); if (ang.cva !== null) setStatus(`写真でのCVA：${ang.cva.toFixed(1)}°（${rollText()}）。問題なければ「記録スタート」を押してください。`); }
function selectTarget(t) { S.target = t; document.querySelectorAll('[data-target]').forEach(b => b.classList.toggle('sel', b.dataset.target === t)); hint(); }
function hint() { $('tapHint').textContent = S.target === 'level' ? '水色の点線（センサーの水平）がずれているときだけ使います。壁の水平なテープなど、本当に水平な線の上の 2 点を照準で指定します。' : `ボタンを押すと照準の画面が開きます（${NAMES[S.target]}から）。写真を直接タップしても指定できます。`; }

function ev(type, extra = {}) { const t = performance.now(); return { type, epoch_ms: +(performance.timeOrigin + t).toFixed(1), perf_ms: +t.toFixed(1), wall_ms: wallMs(t), label: S.rowLabel, ...extra }; }
// 0.5.1：wall_ms = 記録開始時の Date.now() ＋（perf − 記録開始時の perf）。Android で画面がスリープしていると
// performance.now() が止まり、timeOrigin + perf（epoch_ms）が実際の時刻より遅れる（dual_test3 で約13分）。解析では wall_ms を使う
function wallMs(t) { const c = S.rec?.clock; return c ? +(c.dateNowMs + (t - c.perfNowMs)).toFixed(1) : null; }
function setLabel(l, log = true) {   // 手動のラベル
  S.label = l; if (S.stage === 'manual') S.rowLabel = l;
  document.querySelectorAll('[data-label]').forEach(x => x.classList.toggle('sel', x.dataset.label === l));
  if (log && S.rec) S.rec.events.push(ev('label', { label: l }));
}
function setStage(stage, rowLabel, step = S.step) {   // 自動の案内の区間
  S.stage = stage; S.rowLabel = rowLabel; S.step = step;
  if (stage === 'hold') setLabel(PROTOCOL[step], false);
  if (S.rec) S.rec.events.push(ev('stage', { stage, label: rowLabel, step, target_label: step >= 0 && step < PROTOCOL.length ? PROTOCOL[step] : '', retakeIndex: S.retakeIndex ?? null }));
}
// ---------------------------------------------------------------- 被験者・条件・回（前回の値を覚える）
const COND_NAMES = { fixed: '固定', hand: '手持ち', v1: 'V1', practice: '練習' };
const COND_BIG = { fixed: '固定（スタンド）', hand: '手持ち', v1: 'V1（ベクションアプリと同時）', practice: '練習' };
const NEXT_COND = { fixed: 'hand', hand: 'v1', v1: 'v1', practice: 'fixed' };   // 来室の順（固定 → 手持ち → V1）
// 0.11.0：今の被験者と条件を大きく出す（手持ちは色を変える）
function showCondBig() {
  const el = $('condBig'); if (!el) return; const c = $('condition').value, id = $('subjId').value.trim().toUpperCase();
  el.textContent = `${id || '（被験者ID 未入力）'}　${COND_BIG[c] || c}`; el.className = 'cond-big c-' + c;
}
function readJSON(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (e) { return d; } }
function writeJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
function subjectForm() {
  const id = $('subjId').value.trim().toUpperCase(), L = $('tragusC7').value === '' ? null : +$('tragusC7').value;
  return { id, condition: $('condition').value, run: null, memo: $('memo').value.trim(), tragusC7Cm: L, glasses: $('glasses').value || null };
}
function checkSubject(f) {
  if (!/^P\d{2}$/.test(f.id)) return '被験者IDを P01 の形（Pと数字2桁）で入力してください';
  if (f.tragusC7Cm !== null && !(f.tragusC7Cm >= 5 && f.tragusC7Cm <= 30)) return '耳珠〜C7の長さ L は5〜30 cmで入力してください';
  return null;
}
function rememberSubject(f) {
  writeJSON(SUBJECT_KEY, f);
  const all = readJSON(SUBJECTS_KEY, {}); all[f.id] = { tragusC7Cm: f.tragusC7Cm, glasses: f.glasses }; writeJSON(SUBJECTS_KEY, all);
}
function restoreSubject() {
  const f = readJSON(SUBJECT_KEY, null); if (!f) return;
  $('subjId').value = f.id || ''; $('condition').value = COND_NAMES[f.condition] ? f.condition : 'fixed'; $('memo').value = f.memo || '';
  $('tragusC7').value = f.tragusC7Cm ?? ''; $('glasses').value = f.glasses || '';
}
function fillSubjectInfo() {   // 同じ被験者の2回目以降は、L と眼鏡を引き継ぐ
  const p = readJSON(SUBJECTS_KEY, {})[$('subjId').value.trim().toUpperCase()];
  if (p) { $('tragusC7').value = p.tragusC7Cm ?? ''; $('glasses').value = p.glasses || ''; }
}
function applyCondition() { const pr = PRESET_FOR[$('condition').value]; if (pr) $('preset').value = pr; protocolNote(); showCondBig(); }
// 0.11.0：被験者・条件ごとに、何回目の試みかを数える（この端末で）
function nextAttempt(id, cond) { const c = readJSON(ATTEMPT_KEY, {}), k = `${id}_${cond}`; c[k] = (c[k] || 0) + 1; writeJSON(ATTEMPT_KEY, c); return c[k]; }

// ---------------------------------------------------------------- 終了時の品質判定
function judgeQuality(last) {
  const reasons = [], warnings = [], rates = {};
  for (const n of QUALITY.requiredMarkers) {
    const d = last.detection[n]; rates[n] = d ? d.rate : null;
    if (!d || d.rate === null) reasons.push(`${NAMES[n]}のマーカーが設定されていません`);
    else if (d.rate < QUALITY.minDetectionRate) reasons.push(`${NAMES[n]}の検出率が ${Math.round(d.rate * 100)}%（${Math.round(QUALITY.minDetectionRate * 100)}%以上が必要）`);
  }
  const nods = last.events.filter(e => e.type === 'nod_detected').length;
  if (last.protocol) {
    if (nods < QUALITY.nodsMinimum) reasons.push(`うなずきの検出が ${nods}/${QUALITY.nodsRequired}（時刻合わせができない可能性があります）`);
    else if (nods < QUALITY.nodsRequired) { const miss = ['start', 'end'].filter(w => !last.events.some(e => e.type === 'nod_detected' && e.which === w)).map(w => w === 'start' ? '最初' : '最後'); warnings.push(`うなずきの検出が ${nods}/${QUALITY.nodsRequired}（${miss.join('・')}を検出できませんでした。もう一方で時刻を合わせられます）`); }
    if (!last.events.some(e => e.type === 'sync_cue' && e.which === 'end')) reasons.push('案内が最後まで進んでいません（途中で停止しました）');
  }
  for (const [n, d] of Object.entries(last.detection)) if (d.colorClash > QUALITY.maxColorClash) (OPTIONAL_MARKERS.includes(n) || n === 'acromion' ? warnings : reasons).push(`${NAMES[n]}の色が肌・服・背景にもあります（マーカーの${Math.round(d.colorClash * 100)}%）`);   // 0.14.0：肩峰は CVA に使わないので「注意」
  const ov = overlapSummary(last.rows || []);
  if (ov.frames) (ov.longestSec >= QUALITY.overlapRedoSec ? reasons : warnings).push(`耳珠と C7 のマーカーが重なった時間があります（${ov.periods.length}回、最長 ${ov.longestSec.toFixed(1)} 秒、両方が見えたフレームの ${(100 * (ov.fraction ?? 0)).toFixed(1)}%）`);
  return { ok: !reasons.length, verdict: reasons.length ? 'やり直し推奨' : warnings.length ? '注意' : 'OK', reasons, warnings, detectionRates: rates, nodsDetected: nods, rules: QUALITY, markerOverlap: ov };
}
function showQuality(q) {
  const box = $('qualityBox'); box.hidden = false; box.className = 'quality ' + (q.ok ? (q.warnings.length ? 'warn' : 'ok') : 'ng');
  const list = a => a.length ? '<ul>' + a.map(r => `<li>${r}</li>`).join('') + '</ul>' : '';
  box.innerHTML = `<strong>${q.verdict}</strong>${q.ok ? (q.warnings.length ? list(q.warnings) + '<span>やり直さなくてかまいません。</span>' : '<span>検出率・うなずき・色の判定は、すべて基準を満たしています。</span>') : list(q.reasons) + list(q.warnings) + '<span>この回だけやり直してください。</span>'}`;
}

function startRec(opts = {}) {
  const subj = subjectForm(), bad = checkSubject(subj);
  if (bad) { setStatus(bad, true); return; }
  // 0.12.0：前の回が未保存（「保存できた」を押していない）なら、大きく止める（保存する／このまま進む）
  if (!opts.passedGuard && S.last && lastUnsaved()) { SAVE_GATE.guard(saveItemFor(S.last)).then(go => { if (go) startRec({ passedGuard: true }); }); return; }
  rememberSubject(subj); keepAwake();
  subj.attempt = nextAttempt(subj.id, subj.condition);   // 0.11.0
  try { audio ??= new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch (e) {}   // 開始の音のため、押した時点で音を使えるようにする
  for (const mk of Object.values(S.markers)) { mk.lost = 0; mk.found = 0; mk.frames = 0; mk.aRef = mk.snapArea; mk.prev = [mk.snapPos[0] * S.k, mk.snapPos[1] * S.k]; }
  setPhase('countdown');
  const auto = $('protocol').value === 'auto', hold = Math.max(3, +$('holdSec').value || 10) * 1000, trans = Math.max(0, +$('transSec').value || 0) * 1000, sec = +$('recTimer').value;
  if (sec) say('記録を始めます。写真と同じ位置で、正面を向いてください');
  countdown(sec, () => {
    const preset = $('preset').value, rt = auto && S.retake && S.retake.kind === preset ? S.retake : null, sched = auto ? (rt ? rt.sch : TIMETABLE[preset] ?? null) : null; PROTOCOL = PRESETS[preset].map(x => x[0]); SAYS = PRESETS[preset].map(x => x[1]); SECS = PRESETS[preset].map(x => x[2] ?? null);
    S.rec = { rows: [], events: [], t0: performance.now(), startedAt: new Date().toISOString(), protocol: auto ? { preset, steps: PROTOCOL, guidance: SAYS, guidanceVersion: preset === 'basic' ? null : GUIDANCE_VERSION, fixedSec: SECS, durationSec: DURATION_SEC, baseFeedback: preset === 'basic' || !$('quickBase').checked ? null : BASE_FB, holdMs: hold, transitionMs: trans, nod: NOD, quickBaseline: $('quickBase').checked && !sched ? { minMs: 5000, windowMs: 3000, rangeDeg: 2 } : null, protocolVersion: sched ? sched.protocolVersion : null, timetable: sched } : null };
    if (sched) { S.rec.protocol.holdMs = S.rec.protocol.transitionMs = null; S.rec.protocol.baseFeedback = BASE_FB; }
    S.rec.scale = markerScale(subj.tragusC7Cm);   // 0.9.0：phone_x_cm・phone_y_cm の物差し
    if (S.ruler) S.ruler.carried = true;   // 0.10.0：次の回からは「引き継ぎ」
    S.step = -1;
    if (auto) { S.stage = 'prep'; S.rowLabel = '準備'; } else { S.stage = 'manual'; S.rowLabel = S.label; }
    S.rec.subject = subj;
    S.rec.carriedOver = S.carry ?? null; S.carry = null; $('nextRunPanel').hidden = true; $('retakePanel').hidden = true;
    if (rt) {   // 取り直し：ファイル名に r1, r2… を付ける（元の回ごとに数える）
      const counts = readJSON(RETAKE_KEY, {}); rt.k = (counts[rt.of.file] || 0) + 1; counts[rt.of.file] = rt.k; writeJSON(RETAKE_KEY, counts);
      S.rec.retake = { code: rt.code, steps: rt.steps, labels: rt.labels, k: rt.k, of: rt.of, retakeOf: rt.of?.startedAt ?? null, version: rt.sch.retake.version };
      S.retake = null;
    } else $('retakeBig').hidden = true;
    S.rec.clock = { dateNowMs: Date.now(), perfNowMs: +performance.now().toFixed(3), timeOrigin: performance.timeOrigin, note: '記録開始時の Date.now() と performance.now() の組。2台の時計のずれを後で見積もるため' };
    S.rec.events.push(ev('record_start'));
    vaultBegin();   // 0.10.0：記録中も端末の中（IndexedDB）に書き足す
    startVideo();
    setPhase('recording'); $('recStatus').classList.add('on'); $('recStatus').textContent = '記録中…';
    if (sched) runTimetable(sched); else if (auto) runProtocol(hold, trans);
  });
}
// 途中の基準：CVAが3秒間ほぼ一定（変動2°以内）になったら次へ。最短5秒、最長は1姿勢の時間。
// 「最初の基準と同じ値に戻ったか」では判定しない（再現性の評価が甘くなるため）。
const median = a => { const v = a.slice().sort((x, y) => x - y); return v.length ? v[v.length >> 1] : null; };
// 最初の基準（step 0）の CVA の中央値を、途中の基準の正解にする
function setBaseReference() {
  const v = S.rec.rows.filter(r => r.stage === 'hold' && r.step === 0 && r.valid).map(r => r.cva_deg);
  S.rec.baseRef = v.length >= 10 ? median(v) : null;
  S.rec.events.push(ev('base_reference', { step: 0, cva_deg: S.rec.baseRef === null ? null : +S.rec.baseRef.toFixed(2), frames: v.length }));
}
async function holdBaseFeedback(step) {
  const t0 = performance.now(), ref = S.rec.baseRef;
  let prompted = false, promptMs = null;
  const recent = t => S.rec.rows.filter(r => r.perf_ms >= Math.max(t0, t - BASE_FB.inMs));
  const finish = (result, el, v) => {
    const m = median(v), r = S.rec.baseRef ?? ref;
    S.rec.events.push(ev('base_feedback', { step, result, prompted, prompt_ms: promptMs, ref_cva: +r.toFixed(2), cva_deg: m === null ? null : +m.toFixed(2), diff_deg: m === null ? null : +(m - r).toFixed(2), ms: Math.round(el), tol_deg: BASE_FB.tolDeg }));
    S.rec.events.push(ev('hold_end', { step, reason: result === 'in_range' ? 'base_in_range' : 'timeout', ms: Math.round(el) }));
  };
  for (;;) {
    await sleep(100); if (!S.rec) return;
    const t = performance.now(), el = t - t0, r = S.rec.baseRef ?? ref, w = recent(t), v = w.filter(x => x.valid).map(x => x.cva_deg);
    if (el >= BASE_FB.inMs && v.length >= 5 && v.length >= 0.8 * w.length && v.every(c => Math.abs(c - r) <= BASE_FB.tolDeg)) { beep(1200, 70); finish('in_range', el, v); return; }
    if (el >= BASE_FB.maxMs) { finish('timeout', el, v); return; }
    if (!prompted && el >= BASE_FB.promptMs) { prompted = true; promptMs = Math.round(el); say(BASE_FB.prompt); }
  }
}
async function holdUntilStable(step, maxMs) {
  const t0 = performance.now(), minMs = Math.min(5000, maxMs), win = 3000, tol = 2;
  for (;;) {
    await sleep(200); if (!S.rec) return;
    const t = performance.now(), el = t - t0;
    if (el >= maxMs) { S.rec.events.push(ev('hold_end', { step, reason: 'timeout', ms: Math.round(el) })); return; }
    if (el < minMs) continue;
    const v = S.rec.rows.filter(r => r.perf_ms >= t - win && r.valid).map(r => r.cva_deg), all = S.rec.rows.filter(r => r.perf_ms >= t - win).length;
    if (v.length >= 10 && v.length >= 0.8 * all && Math.max(...v) - Math.min(...v) <= tol) {
      S.rec.events.push(ev('hold_end', { step, reason: 'stable', ms: Math.round(el), range_deg: +(Math.max(...v) - Math.min(...v)).toFixed(2) })); return;
    }
  }
}
function waitFreeEnd() {
  const btn = $('freeEndBtn');
  return new Promise(res => {
    const done = why => { btn.hidden = true; btn.onclick = null; S.rec?.events.push(ev('free_end', { why })); res(); };
    btn.hidden = false; btn.onclick = () => done('operator');
    S.timers.push(setTimeout(() => done('timeout_30min'), 30 * 60 * 1000));
  });
}
// ---------------------------------------------------------------- 進行表で進める（0.7.0、stand・dual）
// 区間の開始時刻は t0（開始の音の鳴り始め）＋ 進行表の秒。待つたびに「目標の時刻まで」寝るので、誤差がたまらない
const untilT = (t0, sec) => sleep(Math.max(0, t0 + sec * 1000 - performance.now()));
// 途中の基準の「戻れたか」：移行の始まりから見て、±tolDeg に inMs 続いたら「ピッ」（1回だけ）。promptMs で入っていなければ1回だけ声をかける。区間の長さは変えない
function watchBase(step, fromT, endT) {
  const w = { step, fromT, endT, inRangeMs: null, prompted: false, promptMs: null };
  const id = setInterval(() => {
    if (!S.rec) { clearInterval(id); return; }
    const t = performance.now(), r = S.rec.baseRef;
    if (t >= endT || r === null || r === undefined) return;
    const rows = S.rec.rows.filter(x => x.perf_ms >= Math.max(fromT, t - BASE_FB.inMs)), v = rows.filter(x => x.valid).map(x => x.cva_deg);
    if (w.inRangeMs === null && t - fromT >= BASE_FB.inMs && v.length >= 5 && v.length >= 0.8 * rows.length && v.every(c => Math.abs(c - r) <= BASE_FB.tolDeg)) { w.inRangeMs = Math.round(t - fromT); beep(1200, 70); }
    if (w.inRangeMs === null && !w.prompted && t - fromT >= BASE_FB.promptMs) { w.prompted = true; w.promptMs = Math.round(t - fromT); say(BASE_FB.prompt); }
  }, 100);
  S.timers.push(id);
  w.finish = () => {
    clearInterval(id); if (!S.rec) return;
    const r = S.rec.baseRef, last = S.rec.rows.filter(x => x.perf_ms >= endT - BASE_FB.inMs && x.perf_ms <= endT && x.valid).map(x => x.cva_deg), m = median(last);
    S.rec.events.push(ev('base_feedback', { step, result: w.inRangeMs !== null ? 'in_range' : 'not_in_range', fixed_length: true, in_range_ms: w.inRangeMs, prompted: w.prompted, prompt_ms: w.promptMs,
      ref_cva: r === null || r === undefined ? null : +r.toFixed(2), cva_deg: m === null ? null : +m.toFixed(2), diff_deg: m === null || r == null ? null : +(m - r).toFixed(2), ms: Math.round(endT - fromT), tol_deg: BASE_FB.tolDeg }));
    S.rec.events.push(ev('hold_end', { step, reason: 'fixed', ms: Math.round(endT - fromT) }));
  };
  return w;
}
// 開始・終了の音（protocol.js の TONES）を、音の時計（AudioContext）で決めた時刻に鳴らす。鳴り始めの時刻（perf）を返す
function playTone(kind, atPerf = null) {
  audio ??= new (window.AudioContext || window.webkitAudioContext)();
  if (audio.state === 'suspended') audio.resume();
  const seq = PP.TONES[kind], now = performance.now(), lead = atPerf === null ? 0.06 : Math.max(0.02, (atPerf - now) / 1000);
  const startAt = audio.currentTime + lead; let t = startAt;
  for (const [f, d] of seq) {
    const o = audio.createOscillator(), g = audio.createGain(); o.type = 'sine'; o.frequency.value = f; o.connect(g); g.connect(audio.destination);
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(PP.TONES.gain, t + 0.005); g.gain.setValueAtTime(PP.TONES.gain, t + d - 0.005); g.gain.linearRampToValueAtTime(0, t + d);
    o.start(t); o.stop(t + d + 0.01); t += d;
  }
  const perf = now + lead * 1000;
  return { perf, info: { pattern: seq.map(x => x[0]), duration_s: +seq.reduce((a, x) => a + x[1], 0).toFixed(3), ctx_time: +startAt.toFixed(4), output_latency_ms: audio.outputLatency ? +(audio.outputLatency * 1000).toFixed(1) : null, base_latency_ms: audio.baseLatency ? +(audio.baseLatency * 1000).toFixed(1) : null, audio_state: audio.state } };
}
function toneEvent(type, perf, info) {   // 鳴り始めの時刻で記録する（ev() の perf_ms などを上書き）
  S.rec.events.push(ev(type, { ...info, perf_ms: +perf.toFixed(1), epoch_ms: +(performance.timeOrigin + perf).toFixed(1), wall_ms: wallMs(perf), called_perf_ms: +performance.now().toFixed(1) }));
}
async function runTimetable(sch) {
  const tok = S.rec, alive = () => S.rec === tok;
  // 開始の音：鳴り始めが進行表の t = 0（posture-lab はこの音を聞いて、同じ t = 0 から進む）
  const toneName = PP.START_TONE_FOR?.[sch.kind] || 'start', tone = playTone(toneName), t0 = tone.perf;   // 0.11.0：固定と手持ちで違う開始の音
  toneEvent('sync_tone_start', t0, { ...tone.info, tone: toneName, kind: sch.kind });
  S.rec.timetableStart = { perf_ms: +t0.toFixed(1), wall_ms: wallMs(t0), protocolVersion: sch.protocolVersion, kind: sch.kind };
  S.rec.events.push(ev('timetable_start', { protocolVersion: sch.protocolVersion, kind: sch.kind, t0_perf_ms: +t0.toFixed(1), t0_wall_ms: wallMs(t0) }));
  setStage('prep', '準備', -1);
  for (const g of sch.segments) {
    S.retakeIndex = g.retakeIndex ?? null;
    await untilT(t0, g.guideStart); if (!alive()) return;
    if (g.nod) {
      setStage('nod', 'うなずき', g.step); beep(1000, 200); S.rec.events.push(ev('sync_cue', { which: g.nod })); say(g.say);
      const found = await Promise.race([startNodWatch(g.nod), untilT(t0, g.end).then(() => false)]);
      if (!found && S.nodWatch) { const w = S.nodWatch; S.rec.events.push(ev('nod_timeout', { which: g.nod, base_cva: w.base === null ? null : +w.base.toFixed(2), min_cva: Number.isFinite(w.min) ? +w.min.toFixed(2) : null })); S.nodWatch = null; }
      await untilT(t0, g.end); if (!alive()) return;
      continue;
    }
    setStage('guide', '案内中', g.step); beep(880, 150); say(g.say);
    await untilT(t0, g.transStart); if (!alive()) return;
    setStage('transition', '移行中', g.step);
    const bw = g.base === 'middle' ? watchBase(g.step, t0 + g.transStart * 1000, t0 + g.end * 1000) : null;
    await untilT(t0, g.holdStart); if (!alive()) return;
    setStage('hold', g.label, g.step);
    await untilT(t0, g.end); if (!alive()) return;
    if (g.base === 'first') setBaseReference();
    if (bw) bw.finish();
  }
  // 終了の音：t0 ＋ endToneAt に鳴らす（少し前に予約する）
  await untilT(t0, sch.endToneAt - 0.3); if (!alive()) return;
  const endTone = playTone('end', t0 + sch.endToneAt * 1000); toneEvent('sync_tone_end', endTone.perf, endTone.info);
  await untilT(t0, sch.endToneAt); if (!alive()) return;
  setStage('done', '終了', sch.segments.length);
  await untilT(t0, sch.stopAt); if (!alive()) return;
  const nods = S.rec.events.filter(e => e.type === 'nod_detected').length;
  stopRec(`進行表の最後まで進みました（うなずき検出 ${nods}/2）。保存してください。`);
}
// 自動の案内：準備 → うなずき（検出まで）→［案内中 → 移行中 → 姿勢］×5 → うなずき（検出まで）→ 終了
async function runProtocol(hold, trans) {
  const tok = S.rec, alive = () => S.rec === tok;
  setStage('prep', '準備', -1); await sleep(2000); if (!alive()) return;
  setStage('nod', 'うなずき', -1); beep(1000, 200); S.rec.events.push(ev('sync_cue', { which: 'start' })); say('大きく、素早く1回うなずいてください');
  await nodOrTimeout('start', NOD.startMax); if (!alive()) return;
  await sleep(NOD.after); if (!alive()) return;
  for (let i = 0; i < PROTOCOL.length; i++) {
    const l = PROTOCOL[i];
    setStage('guide', '案内中', i); beep(880, 150); await sayWait(SAYS[i]); if (!alive()) return;
    if (trans) { setStage('transition', '移行中', i); await sleep(trans); if (!alive()) return; }
    setStage('hold', l, i);
    if (SECS[i] === 'manual') await waitFreeEnd();   // 実験者が「終了の合図へ」を押すまで（free）。最長30分
    else if (SECS[i] !== null) await sleep(SECS[i] * 1000);   // 決めた秒数（最初の基準・自然・悪い姿勢・読書）
    else if (l === '基準' && i > 0 && $('quickBase').checked) await (S.rec.protocol.guidanceVersion && S.rec.baseRef !== null ? holdBaseFeedback(i) : holdUntilStable(i, hold));
    else await sleep(hold);
    if (!alive()) return;
    if (i === 0) setBaseReference();
  }
  setStage('nod', 'うなずき', PROTOCOL.length); beep(1000, 200); S.rec.events.push(ev('sync_cue', { which: 'end' })); say('最後に、大きく、素早く1回うなずいてください');
  const ok = await nodOrTimeout('end', NOD.endMax); if (!alive()) return;
  if (ok) await sleep(NOD.after + 500); if (!alive()) return;
  stopRec(ok ? '最後のうなずきを検出しました。自動の案内が終わりました。保存してください。' : '最後のうなずきを検出できないまま、待ち時間が終わりました。保存してください。');
}
function stopRec(msg) {
  S.timers.forEach(id => { clearTimeout(id); clearInterval(id); }); S.timers = []; $('countdown').hidden = true; S.nodWatch = null; $('freeEndBtn').hidden = true;
  if (S.rec) {
    S.rec.events.push(ev('record_stop')); S.rec.stoppedAt = new Date().toISOString(); S.last = S.rec; S.rec = null;
    stopVideo();
    $('csvBtn').disabled = $('jsonBtn').disabled = false;
    const v = S.last.rows.filter(r => r.valid).length, nods = S.last.events.filter(e => e.type === 'nod_detected').length;
    S.last.detection = Object.fromEntries(Object.entries(S.markers).map(([n, m]) => [n, { found: m.found, frames: m.frames, rate: m.frames ? +(m.found / m.frames).toFixed(3) : null, colorClash: +m.clash.toFixed(3) }]));
    // 0.13.0：マーカーの指定のしかた（auto：自動の提案をそのまま決定／aim：照準を動かして決定／tap：写真を直接タップ）
    S.last.markerPicking = S.pick ? { ui: S.pick.ui, snapshotAt: S.pick.snapshotAt ?? null, method: Object.fromEntries(Object.entries(S.markers).map(([n, m]) => [n, m.pickMethod ?? null])), suggested: S.pick.suggested, suggestSource: S.pick.suggestSource, carried: !!S.last.carriedOver?.carried } : null;
    const det = Object.entries(S.last.detection).map(([n, d]) => `${NAMES[n]} ${Math.round(100 * (d.rate ?? 0))}%`).join('・');
    $('recStatus').textContent = `${msg || '記録を停止しました。'}（${S.last.rows.length}行、CVAが求まった割合 ${(v / Math.max(1, S.last.rows.length) * 100).toFixed(0)}%、検出：${det}${S.last.protocol ? `、うなずき検出 ${nods}/2` : ''}）`;
    $('overlapWarn').hidden = true;
    S.last.quality = judgeQuality(S.last); showQuality(S.last.quality);
    say('記録を終了しました'); beep(520, 300);
    { const r = S.last; vaultFinish(r).then(() => offerSave(r)); }   // 0.12.0：保管庫に入れてから、画面を覆う「記録を保存する」を出す（自動では保存しない。JSON 1 つだけ）
  }
  S.stage = 'manual'; S.rowLabel = S.label; S.step = -1;
  $('recStatus').classList.remove('on');
  setPhase('live'); showNextRun(); showRetake();
}
function meta() {
  const st = S.stream ? S.stream.getVideoTracks()[0].getSettings() : {};
  return {
    app: 'cva-camera', version: VERSION, subject: S.last.subject ?? null, carriedOver: S.last.carriedOver ?? null, retake: S.last.retake ?? null, clock: S.last.clock ?? null, quality: S.last.quality ?? null, camera: S.cam === 'user' ? 'user (front)' : 'environment (rear)', createdAt: S.last.startedAt, stoppedAt: S.last.stoppedAt,
    timeOrigin: performance.timeOrigin, userAgent: navigator.userAgent,
    video: { width: video.videoWidth, height: video.videoHeight, settings: st, mirrored: false },
    processing: { longSide: S.procLong, minArea: S.minArea }, protocol: S.last.protocol,
    facing: S.facing > 0 ? 'right' : 'left',
    roll: { deg: S.roll, source: S.rollSrc, sensorDeviceRollDeg: S.sensorRoll, gravityAtSnapshot: S.snapGrav, levelPoints: S.level,
      note: '端末の左右の傾き θ = atan2(-gx, gy)。内カメラの画像では水平線が θ、外カメラでは -θ 傾く' },
    recordedVideo: S.lastVideo ? { mode: S.lastVideo.mode, mime: S.lastVideo.mime, startEpochMs: S.lastVideo.startEpoch, bytes: S.lastVideo.bytes } : null,
    markers: Object.fromEntries(Object.entries(S.markers).map(([n, m]) => [n, { color: m.color, snapshotPosition: m.snapPos, snapshotArea: m.snapArea, colorClash: m.clash, pickMethod: m.pickMethod ?? null }])),
    markerPicking: S.last.markerPicking ?? null,
    detection: S.last.detection,
    scale: S.last.scale ?? null,
    tones: { use: PP.TONE_USE ?? null, startToneFor: PP.START_TONE_FOR ?? null, patterns: PP.TONES },
    naming: { file: '被験者ID_条件_cva_開始時刻（取り直しは末尾に _retake）', attempt: 'subject.attempt：この端末で、同じ被験者・条件の何回目の試みか（取り直しも数える）', run: 'subject.run は 0.11.0 から使わない（null）' },
    columns: { label: '自動：準備・うなずき・案内中・移行中・各姿勢／手動：押したラベル', target_label: 'その区間で目標にしている姿勢', stage: 'prep | nod | guide | transition | hold | manual', step: '姿勢の番号（0から。基準は何度も出てくるので step で区別する）' },
    units: { epoch_ms: 'Unix時刻[ms] = performance.timeOrigin + perf_ms（posture-lab の meta.timeOrigin + t と同じ基準）', wall_ms: 'Unix時刻[ms] = clock.dateNowMs + (perf_ms − clock.perfNowMs)。端末のスリープで performance.now が止まっても、記録開始時の Date.now に合う。解析ではこちらを使う', coords: '映像の画素（左上が原点、左右反転なし）', phone_cm: 'phone_x_cm・phone_y_cm：その行の C7 を原点に、前が＋・上が＋（画像の傾きを補正）。cm = 画素 × scale.cmPerPx', angles: '度' },
    definitions: { cva: 'C7を通る水平線と C7→耳珠 のなす角（画像の傾きを補正）', watanabe: '肩峰→耳珠 と鉛直線のなす角（前傾が正）' },
  };
}
function save(name, blobOrText, type) {
  const blob = blobOrText instanceof Blob ? blobOrText : new Blob([blobOrText], { type });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}
// ファイル名：P01_fixed1_cva_<時刻>（被験者の入力がない古い記録は cva-<時刻>）
// 0.11.0：P01_fixed_cva_<時刻>（取り直しは末尾に _retake）。0.10.0 以前の記録（回番号あり）は今までの形
const fileId = () => { const t = S.last.startedAt.replace(/[:.]/g, '-'), sj = S.last.subject; if (!sj) return 'cva-' + t; if (sj.run) return `${sj.id}_${sj.condition}${sj.run}${S.last.retake ? `r${S.last.retake.k}` : ''}_cva_${t}`; return `${sj.id}_${sj.condition}_cva_${t}${S.last.retake ? '_retake' : ''}`; };
function toCSV(rows) { if (!rows.length) return ''; const k = Object.keys(rows[0]); return '﻿' + [k.join(','), ...rows.map(r => k.map(x => r[x]).join(','))].join('\n'); }

// ---------------------------------------------------------------- 結線
$('startBtn').onclick = start; $('stopBtn').onclick = stopCamera;
$('snapBtn').onclick = takeSnapshot; $('retakeBtn').onclick = takeSnapshot;
overlay.addEventListener('pointerdown', onTap);
document.querySelectorAll('[data-target]').forEach(b => b.onclick = () => { selectTarget(b.dataset.target); if (S.phase === 'frozen') b.dataset.target === 'level' ? aimOpen('level') : aimOpen('markers', b.dataset.target); });
document.querySelectorAll('[data-label]').forEach(b => b.onclick = () => setLabel(b.dataset.label));
$('recBtn').onclick = () => (S.phase === 'recording' || S.phase === 'countdown') ? stopRec() : startRec();
$('syncBtn').onclick = () => { if (S.rec) { S.rec.events.push(ev('sync')); setStatus('同期の合図を記録しました。'); } };
function protocolNote() {
  if ($('protocol').value !== 'auto') { $('protocolNote').textContent = '手動：姿勢を変えるたびにラベルを押してください。記録停止も手動です。'; return; }
  const sch = TIMETABLE[$('preset').value];
  if (sch) { $('protocolNote').textContent = `進行表 ${sch.protocolVersion}（${PP.NAMES[sch.kind]}）：${sch.segments.map(x => x.nod ? 'うなずき' : `${x.label}(${x.holdSec})`).join(' → ')}。区間の長さは固定（案内${sch.sec.guide}秒、長い文は${sch.sec.longGuide}秒＋移行${sch.sec.trans}秒＋区間）。全${Math.floor(Math.round(sch.total) / 60)}分${String(Math.round(sch.total) % 60).padStart(2, '0')}秒。posture-lab でも同じ進行表を選んでください。`; return; }
  const steps = PRESETS[$('preset').value].map(x => x[0]);
  $('protocolNote').textContent = `自動：うなずき → ${steps.join(' → ')} → うなずき（姿勢と基準で${steps.length}区間）。姿勢の間には必ず基準が入ります。うなずきを検出したら次へ進み、最後のうなずきを検出したら終わります。`;
}
$('protocol').onchange = protocolNote; $('preset').onchange = protocolNote;
$('condition').onchange = applyCondition; $('subjId').oninput = showCondBig;
$('subjId').onchange = () => {
  // 0.11.0：前回と違う被験者IDにしたら、条件を「固定」、メモを空に戻す（前の人の条件で始めないように）
  const prev = readJSON(SUBJECT_KEY, null)?.id || '', now = $('subjId').value.trim().toUpperCase();
  if (now && now !== prev) { $('condition').value = 'fixed'; $('memo').value = ''; applyCondition(); setStatus(`新しい被験者（${now}）なので、条件を「固定」に戻しました。`); }
  showCondBig(); fillSubjectInfo(); if (S.ruler && S.ruler.subjectId !== $('subjId').value.trim().toUpperCase()) clearRuler('被験者IDが変わったので、物差しの写真を消しました。撮り直してください。'); };
restoreSubject(); applyCondition();
$('camSel').onchange = () => { if (S.running) { stopCamera(); start(); } };
$('csvBtn').onclick = () => { if (S.last?.vaultId) saveFromVault(S.last.vaultId, 'csv'); else { save(fileId() + '.csv', toCSV(S.last.rows), 'text/csv'); S.last.savedCsv = true; showNextRun(); } };
$('jsonBtn').onclick = () => { if (S.last?.vaultId) saveFromVault(S.last.vaultId, 'json'); else { save(fileId() + '.json', JSON.stringify({ meta: meta(), events: S.last.events, rows: S.last.rows }), 'application/json'); S.last.savedJson = true; showNextRun(); } };
$('videoBtn').onclick = () => { if (S.lastVideo) save(fileId() + '.' + S.lastVideo.ext, S.lastVideo.blob); };
$('maskBtn').onclick = () => { S.showMask = !S.showMask; $('maskBtn').textContent = S.showMask ? '検出範囲の表示を消す' : '色の検出範囲を表示'; if (S.phase === 'frozen') redrawSnap(); };
$('resetBtn').onclick = () => { S.markers = {}; if (S.pick) S.pick.method = {}; updateClash(); S.level = []; applySensorRoll(); $('rollInfo').textContent = rollText(); selectTarget('tragus'); if (S.phase === 'frozen') { setPhase('frozen'); redrawSnap(); } };
$('levelResetBtn').onclick = () => { S.level = []; applySensorRoll(); $('rollInfo').textContent = rollText(); if (S.phase === 'frozen') redrawSnap(); };
const bind = (id, key) => { $(id).oninput = e => { S[key] = +e.target.value; $(id + 'V').textContent = e.target.value; if (key === 'hTol') { Object.values(S.markers).forEach(m => { m.color.hTol = Math.min(S.hTol, m.color.hAuto ?? S.hTol); }); recomputeClash(); updateClash(); if (S.phase === 'frozen') redrawSnap(); } }; };
bind('hTol', 'hTol'); bind('minArea', 'minArea'); bind('proc', 'procLong');
addEventListener('resize', () => { layout(); if (S.phase === 'frozen') redrawSnap(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && (S.phase === 'recording' || S.phase === 'countdown')) stopRec('画面が非表示になったため記録を停止しました。保存してください。'); });
window.__cva = S;   // 動作確認用
window.__cvaGrav = onGrav;
// ---------------------------------------------------------------- 同じ設定で次の回へ（0.8.0）
// 引き継ぐ：マーカーの色・傾きの補正・被験者の情報（ID・L・眼鏡・メモ）。変える：条件と回番号（自動で1つ進める）
// 引き継ぐ前に、今の映像で数秒だけ追跡して、3つのマーカーが見つかるか・同じ色がほかに出ていないかを確かめる
const VERIFY = { ms: 3000, minRate: 0.8 };
function showNextRun() {
  if (!S.last || S.phase === 'recording' || S.phase === 'countdown') return;
  const sj = S.last.subject; $('nextRunPanel').hidden = false;
  if (sj && !$('nextRunPanel').dataset.for?.includes(S.last.startedAt)) { $('nextCond').value = S.last.retake ? (sj.condition || 'fixed') : (NEXT_COND[sj.condition] || 'fixed'); $('nextRunPanel').dataset.for = S.last.startedAt; }
  $('nextRunNote').textContent = S.last.savedJson ? `前の回（${fileId()}）は保存の操作をしました。` : '注意：前の回の全記録JSONをまだ保存していません。先に保存してください。';
  $('nextRunNote').classList.toggle('warn', !S.last.savedJson);
}
// 今の映像で数秒追跡し、マーカーごとの検出率と、今の位置での色の重なりを返す
function verifyMarkers(ms = VERIFY.ms) {
  return new Promise(res => {
    const set = Object.entries(S.markers);
    if (!S.running || !S.markers.tragus || !S.markers.c7) { res({ ok: false, reasons: ['マーカーが設定されていません'], rates: {}, clash: {} }); return; }
    for (const [, mk] of set) { mk.lost = 0; mk.found = 0; mk.frames = 0; mk.aRef = mk.snapArea; mk.prev = [mk.snapPos[0] * S.k, mk.snapPos[1] * S.k]; mk.rad = Math.sqrt(mk.snapArea * S.k * S.k / Math.PI); }
    if (S.phase === 'frozen') setPhase('live');
    S.verify = { t0: performance.now() };
    setTimeout(() => {
      S.verify = null;
      const rates = {}, clash = {}, reasons = [];
      for (const [n, mk] of set) {
        rates[n] = mk.frames ? +(mk.found / mk.frames).toFixed(3) : 0;
        clash[n] = S.img && mk.found ? +colorClash(S.img, mk.color, { x: mk.prev[0], y: mk.prev[1], area: (mk.aRef || mk.snapArea) * S.k * S.k }, set.filter(([o]) => o !== n).map(([, o]) => ({ x: o.prev[0], y: o.prev[1], area: (o.aRef || o.snapArea) * S.k * S.k }))).toFixed(3) : null;
        if (OPTIONAL_MARKERS.includes(n)) { /* スマホは見つからなくても引き継ぐ（記録中に見えたところから追跡する） */ }
        else if (rates[n] < VERIFY.minRate) reasons.push(`${NAMES[n]}が見つかりません（${Math.round(rates[n] * 100)}%）`);
        else if (clash[n] > QUALITY.maxColorClash) reasons.push(`${NAMES[n]}と同じ色が、肌・服・背景にも出ています（${Math.round(clash[n] * 100)}%）`);
        mk.found = 0; mk.frames = 0; mk.lost = 0; mk.pos = null;
      }
      res({ ok: !reasons.length, reasons, rates, clash, ms });
    }, ms);
  });
}
async function carryToNextRun(cond, why = 'next_run') {
  const from = { file: fileId(), startedAt: S.last.startedAt, condition: S.last.subject?.condition ?? null, run: S.last.subject?.run ?? null, savedJson: !!S.last.savedJson };
  $('nextRunBtn').disabled = true; setStatus('今の映像でマーカーを確かめています（3秒）。そのまま動かないでください…');
  const v = await verifyMarkers();
  $('nextRunBtn').disabled = false;
  $('condition').value = cond; applyCondition();
  const rateText = Object.entries(v.rates).map(([n, r]) => `${NAMES[n]} ${Math.round(r * 100)}%`).join('・');
  if (v.ok) {
    S.carry = { carried: true, why, from, check: v, checkedAt: new Date().toISOString() };
    $('nextRunPanel').hidden = true; setPhase('live');
    setStatus(`マーカーを確かめました（${rateText}）。マーカーの色・傾きの補正・被験者の情報を引き継ぎました。次の回（${COND_NAMES[cond] || cond}）をそのまま始められます。`);
    return true;
  }
  // 見つからない → 今までの指定の手順に戻る
  S.carry = { carried: false, why, from, check: v, checkedAt: new Date().toISOString(), note: 'マーカーを指定し直した' };
  S.markers = {}; updateClash(); selectTarget('tragus');
  setStatus(`マーカーを指定し直してください：${v.reasons.join('、')}。写真を撮って、耳珠 → C7 → 肩峰 → スマホ の順にタップしてください（被験者の情報と傾きの補正は引き継いでいます）。`, true);
  document.getElementById('snapBtn')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  return false;
}
$('nextRunBtn').onclick = () => carryToNextRun($('nextCond').value);

// ---------------------------------------------------------------- 部分の取り直し・追加の収録（0.8.0）
// 終了画面に区間ごとの検出率（耳珠・C7 の両方が見えて CVA が求まったフレームの割合）。半分以上欠けた区間は赤くし、最初からチェックを入れる
const RETAKE = { minRate: 0.5 };
function segmentRates(last) {
  const sch = last.protocol?.timetable; if (!sch) return null;
  return sch.segments.filter(g => !g.nod).map(g => {
    const rows = last.rows.filter(r => r.stage === 'hold' && r.step === g.step && (g.retakeIndex === undefined || r.retake_index === g.retakeIndex));
    const v = rows.filter(r => r.valid).length; return { step: g.step, label: g.label, holdSec: g.holdSec, frames: rows.length, rate: rows.length ? v / rows.length : null, inserted: !!g.inserted };
  });
}
function retakeKind() { return S.last?.protocol?.timetable?.kind ?? null; }
function showRetake() {
  const sr = S.last ? segmentRates(S.last) : null, kind = retakeKind();
  $('retakePanel').hidden = !sr || !kind; if (!sr || !kind) return;
  const pc = r => r === null ? '—' : `${Math.round(r * 100)}%`;
  const all = PP.selectable(kind), rateOf = Object.fromEntries(sr.map(x => [x.step, x]));   // 取り直しの回では、その回に入っていた区間だけに率がある
  $('retakeTable').innerHTML = all.map(x => { const r = rateOf[x.step], bad = r && r.rate !== null && r.rate < RETAKE.minRate;
    return `<label class="rt-row${bad ? ' bad' : ''}"><input type="checkbox" value="${x.step}"${bad ? ' checked' : ''}><span class="rt-step">${String(x.step).padStart(2, '0')}</span><span class="rt-label">${x.label}</span><span class="rt-rate">${r ? pc(r.rate) : '—'}</span></label>`; }).join('');
  $('retakeTable').querySelectorAll('input').forEach(c => c.onchange = syncRetakeSteps);
  syncRetakeSteps();
}
function syncRetakeSteps() { $('retakeSteps').value = [...$('retakeTable').querySelectorAll('input:checked')].map(c => String(c.value).padStart(2, '0')).join(' '); previewRetake(); }
function readRetakeSteps() { return ($('retakeSteps').value.match(/\d+/g) || []).map(Number); }
function previewRetake() {
  const kind = retakeKind(), steps = readRetakeSteps(); $('retakeBtn').disabled = true;
  if (!kind || !steps.length) { $('retakePreview').textContent = '取り直す区間を選んでください（同じ区間を2回録るときは、下の欄に番号を2回書く）。'; return null; }
  try {
    const sch = PP.buildRetake(kind, steps), r = Math.round(sch.total);
    $('retakePreview').innerHTML = `<b>${sch.retake.code}</b>：${sch.segments.map(g => g.nod ? 'うなずき' : `${g.label}(${g.holdSec})`).join(' → ')}　全${Math.floor(r / 60)}分${String(r % 60).padStart(2, '0')}秒`;
    $('retakeBtn').disabled = false; return sch;
  } catch (e) { $('retakePreview').textContent = e.message; return null; }
}
$('retakeSteps').oninput = previewRetake;
$('retakeBtn').onclick = async () => {
  const sch = previewRetake(); if (!sch) return;
  const kind = retakeKind(), root = S.last.retake ? S.last.retake.of : { file: fileId(), startedAt: S.last.startedAt, condition: S.last.subject?.condition ?? null, run: S.last.subject?.run ?? null };
  S.retake = { kind, sch, code: sch.retake.code, steps: sch.retake.steps, labels: sch.retake.labels, of: root };
  // 条件・回番号は元の回のまま。マーカーなどは「次の回へ」と同じく、今の映像で確かめてから引き継ぐ
  const ok = await carryToNextRun(root.condition ?? $('condition').value, 'retake');
  $('preset').value = kind; protocolNote();
  $('retakeBig').hidden = false; $('retakeBigCode').textContent = sch.retake.code;
  $('retakeBigList').textContent = `${sch.retake.labels.join('・')}（元の回 ${root.file}）。posture-lab の待機画面でこのコードを入力してください。`;
  if (ok) setStatus(`取り直しの準備ができました：${sch.retake.code}。posture-lab でコードを入力して合図待ちにしてから、「記録スタート」を押してください。`);
};

// ---------------------------------------------------------------- 映像を上部に固定（0.8.0）
// 設定を下にスクロールして映像が見えなくなったら、映像を画面の上部に小さく固定する。畳める（状態を覚える）
function pinPreview(el, key, onChange) {
  const holder = document.createElement('div'); holder.className = 'pin-holder'; el.parentNode.insertBefore(holder, el); holder.appendChild(el);
  const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'pin-toggle'; btn.hidden = true; document.body.appendChild(btn);
  let pinned = false, folded = false; try { folded = localStorage.getItem(key) === '1'; } catch (e) {}
  const apply = () => {
    el.classList.toggle('pinned', pinned && !folded); el.classList.toggle('pin-folded', pinned && folded);
    btn.hidden = !pinned; btn.textContent = folded ? '▼ 映像を表示' : '▲ 映像を畳む'; btn.classList.toggle('folded', folded);
    onChange && onChange();
  };
  const check = () => {
    const r = holder.getBoundingClientRect(), want = r.bottom < 60 && !document.documentElement.classList.contains('recording');
    if (want !== pinned) { if (want) holder.style.minHeight = holder.offsetHeight + 'px'; else holder.style.minHeight = ''; pinned = want; apply(); }
  };
  btn.onclick = () => { folded = !folded; try { localStorage.setItem(key, folded ? '1' : '0'); } catch (e) {} apply(); };
  addEventListener('scroll', check, { passive: true }); addEventListener('resize', check);
  check();
}
pinPreview($('preview'), 'cva-camera.previewFolded', () => { layout(); if (S.phase === 'frozen') redrawSnap(); });

window.__cvaMeta = () => (S.last ? meta() : null);

// ---------------------------------------------------------------- 0.10.0：記録の保管（IndexedDB）と自動保存
// 記録中は 5 秒ごとに行・イベントを書き足す（chunks）。回が終わったら全体を保管庫（archives）に入れ、chunks は空にする。
// ページが閉じた・落ちたなどで chunks が残っていれば、次に開いたときに保管庫へ移す（recovered）。保管庫は直近 VAULT.keep 件を残す（保存していない回は消さない）。
const wait = ms => new Promise(r => setTimeout(r, ms));   // stopRec が消す S.timers を使わない
const VAULT = { name: 'cva-camera-vault', everyMs: 5000, keep: 30, lastAt: 0, saved: { rows: 0, events: 0 }, chunk: 1, busy: null, list: [], db: null };
function vdb() {
  return VAULT.db ??= new Promise((res, rej) => {
    const r = indexedDB.open(VAULT.name, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('chunks', { keyPath: 'id' }); r.result.createObjectStore('archives', { keyPath: 'id' }); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }).catch(e => { VAULT.db = null; throw e; });
}
function vtx(store, mode, fn) {
  return vdb().then(d => new Promise((res, rej) => { const tx = d.transaction(store, mode), st = tx.objectStore(store); const out = fn(st); tx.oncomplete = () => res(out?.result ?? out); tx.onerror = tx.onabort = () => rej(tx.error); }));
}
function recHead(r) {   // 保管庫の一覧に出す情報
  const sj = r.subject || {}, rows = r.rows || [], t0 = rows[0]?.perf_ms, t1 = rows[rows.length - 1]?.perf_ms;
  return { subjectId: sj.id || '', condition: sj.condition || '', run: sj.run ?? null, attempt: sj.attempt ?? null, startedAt: r.startedAt, durationSec: t0 != null && t1 != null ? Math.round((t1 - t0) / 1000) : 0, preset: r.protocol?.preset ?? null };
}
function vaultBegin() {
  VAULT.saved = { rows: 0, events: 0 }; VAULT.chunk = 1; VAULT.lastAt = performance.now();
  const r = S.rec, head = { subject: r.subject, startedAt: r.startedAt, protocol: r.protocol, scale: r.scale, clock: r.clock, retake: r.retake ?? null, carriedOver: r.carriedOver ?? null };
  VAULT.busy = vtx('chunks', 'readwrite', st => { st.clear(); st.put({ id: 0, head, metaAtStart: safeMeta(r) }); }).catch(() => setStatus('端末内への書き込みができません（記録は続けます）。終わったら必ず保存してください。', true));
}
function safeMeta(r) { const keep = S.last; try { S.last = r; return meta(); } catch (e) { return null; } finally { S.last = keep; } }
function vaultAppend() {
  const r = S.rec; if (!r || VAULT.pending) return; VAULT.lastAt = performance.now();
  const c = { id: VAULT.chunk, rows: r.rows.slice(VAULT.saved.rows), events: r.events.slice(VAULT.saved.events) }, n = { rows: r.rows.length, events: r.events.length };
  VAULT.pending = true;
  Promise.resolve(VAULT.busy).then(() => vtx('chunks', 'readwrite', st => st.put(c))).then(() => { VAULT.saved = n; VAULT.chunk++; }).catch(() => {}).finally(() => { VAULT.pending = false; });
}
async function vaultFinish(r, recovered = false) {
  try {
    await VAULT.busy;
    const keep = S.last; S.last = r; const m = recovered ? r.meta : meta(); const id = recovered ? r.id : fileId(); S.last = keep;
    if (m) SAVE_GATE.mark(m);   // 0.12.0：「保存できた」を押すまで未保存
    const item = { id, ...recHead(r), recovered, savedJson: false, savedCsv: false, archivedAt: new Date().toISOString(), saveConfirm: { confirmedAt: null }, record: { meta: m, events: r.events, rows: r.rows } };
    r.vaultRecord = item.record;
    await vtx('archives', 'readwrite', st => st.put(item));
    await vtx('chunks', 'readwrite', st => st.clear());
    r.vaultId = id; await vaultPrune(); await vaultRefresh();
    return id;
  } catch (e) { setStatus('端末内の保管庫に入れられませんでした。すぐに「記録を保存する」で JSON を保存してください。', true); return null; }
}
async function vaultPrune() {
  const all = (await vtx('archives', 'readonly', st => st.getAll())).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const drop = all.slice(VAULT.keep).filter(x => x.savedJson && !(x.saveConfirm && !x.saveConfirm.confirmedAt));   // 0.12.0：「保存できた」を押していない回は消さない
  if (drop.length) await vtx('archives', 'readwrite', st => drop.forEach(x => st.delete(x.id)));
}
async function vaultRefresh() {
  try { VAULT.list = (await vtx('archives', 'readonly', st => st.getAll())).map(({ record, ...h }) => h).sort((a, b) => b.startedAt.localeCompare(a.startedAt)); } catch (e) { VAULT.list = []; }
  renderVault();
}
async function saveFromVault(id, kind) {
  const item = await vtx('archives', 'readonly', st => st.get(id)); if (!item) return false;
  const rec = item.record;
  if (kind === 'json') save(id + '.json', JSON.stringify(rec), 'application/json');
  else save(id + '.csv', toCSV(rec.rows), 'text/csv');
  item[kind === 'json' ? 'savedJson' : 'savedCsv'] = true; item[kind + 'SavedAt'] = new Date().toISOString();
  await vtx('archives', 'readwrite', st => st.put(item));
  if (S.last && S.last.vaultId === id) { S.last[kind === 'json' ? 'savedJson' : 'savedCsv'] = true; showNextRun(); }
  await vaultRefresh(); return true;
}
// 回が終わったら、押さなくても JSON と CSV のダウンロードを始める。失敗したら画面いっぱいに知らせる
async function autoSave(r) {
  if (!r?.vaultId) return;
  try { await saveFromVault(r.vaultId, 'json'); await wait(900); await saveFromVault(r.vaultId, 'csv'); $('autoSaveNote').hidden = false; $('autoSaveNote').textContent = `自動で保存しました（${r.vaultId}）。ファイルが保存されたかは、端末のダウンロードの一覧で確かめてください。`; }
  catch (e) { showUnsavedBig(r); }
}
function showUnsavedBig(r) { $('unsavedBig').hidden = false; $('unsavedBig').dataset.id = r?.vaultId || ''; }
function renderVault() {
  const box = $('vaultList'); if (!box) return; box.replaceChildren();
  if (!VAULT.list.length) { box.textContent = '端末に残っている記録はありません。'; return; }
  const t = document.createElement('table'); t.innerHTML = '<tr><th>被験者</th><th>条件</th><th>開始</th><th>長さ</th><th>保存</th><th></th></tr>';
  for (const x of VAULT.list) {
    const tr = document.createElement('tr'), d = new Date(x.startedAt);
    const cells = [x.subjectId || '—', (x.condition || '') + (x.run ?? '') + (x.attempt ? `（${x.attempt}回目）` : ''), `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`, `${x.durationSec} 秒`, (x.savedJson ? 'JSON 済' : 'JSON 未') + '・' + (x.savedCsv ? 'CSV 済' : 'CSV 未') + (x.recovered ? '（復元）' : '')];
    for (const c of cells) { const td = document.createElement('td'); td.textContent = c; tr.append(td); }
    tr.classList.toggle('unsaved', !x.savedJson || (x.saveConfirm && !x.saveConfirm.confirmedAt));
    if (x.saveConfirm && !x.saveConfirm.confirmedAt) tr.cells[4].textContent = '【未保存】' + tr.cells[4].textContent;
    const td = document.createElement('td');
    for (const k of ['json', 'csv']) { const b = document.createElement('button'); b.textContent = k.toUpperCase(); b.onclick = () => saveFromVault(x.id, k); td.append(b); }
    tr.append(td); t.append(tr);
  }
  box.append(t);
}
// 開いたときに、前に途中で終わった記録（chunks）が残っていれば保管庫へ移す
async function vaultRecover() {
  try {
    const chunks = (await vtx('chunks', 'readonly', st => st.getAll())).sort((a, b) => a.id - b.id);
    if (chunks.length && chunks[0].head) {
      const h = chunks[0].head, rows = [], events = [];
      for (const c of chunks.slice(1)) { rows.push(...(c.rows || [])); events.push(...(c.events || [])); }
      const sj = h.subject, t = h.startedAt.replace(/[:.]/g, '-');
      const id = (sj ? (sj.run ? `${sj.id}_${sj.condition}${sj.run}_cva_${t}` : `${sj.id}_${sj.condition}_cva_${t}`) : 'cva-' + t) + '_recovered';
      const m = { ...(chunks[0].metaAtStart || {}), recovered: true, recoveredAt: new Date().toISOString(), note: '記録の途中でページが閉じたため、端末内に書き足した分から復元（最後の 5 秒ほどは欠けることがある）' };
      await vaultFinish({ ...h, id, meta: m, rows, events }, true);
      setStatus(`前に途中で終わった記録を復元して、端末の保管庫に入れました（${id}）。下の一覧から保存できます。`, true);
    }
  } catch (e) {}
  await vaultRefresh();
  // 0.12.0：開いたときに未保存の回があれば、最初に大きく知らせる（一覧から 1 回押せば JSON を保存できる）
  try {
    const un = (await vtx('archives', 'readonly', st => st.getAll())).filter(x => x.saveConfirm && !x.saveConfirm.confirmedAt).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    if (un.length) SAVE_GATE.notice(un.map(x => vaultItem(x.id, x.record)));
  } catch (e) {}
}
$('unsavedSave').onclick = async () => { const id = $('unsavedBig').dataset.id; if (id) { await saveFromVault(id, 'json'); await wait(900); await saveFromVault(id, 'csv'); } else { $('jsonBtn').click(); setTimeout(() => $('csvBtn').click(), 900); } $('unsavedBig').hidden = true; };
$('unsavedClose').onclick = () => { $('unsavedBig').hidden = true; };
vaultRecover();

// ---------------------------------------------------------------- 0.10.0：物差しの写真
// 映像を 1 枚止め、定規の 2 点（既定 0 cm と 10 cm）をタップ。座標は映像の画素（マーカーと同じ）。画像は保存しない
const RULER = { minPx: 80, zoom: 5 };
function rulerDraw() {
  const R = S.ruler, cv = $('rulerCv'); if (!R?.img) return;
  cv.width = R.img.width; cv.height = R.img.height; const g = cv.getContext('2d'); g.drawImage(R.img, 0, 0);
  const lw = Math.max(2, R.img.width / 300);
  for (const [i, p] of [R.p1, R.p2].entries()) if (p) { g.strokeStyle = i ? '#ff3b30' : '#ffd60a'; g.lineWidth = lw; g.beginPath(); g.arc(p[0], p[1], lw * 6, 0, 7); g.moveTo(p[0] - lw * 10, p[1]); g.lineTo(p[0] + lw * 10, p[1]); g.moveTo(p[0], p[1] - lw * 10); g.lineTo(p[0], p[1] + lw * 10); g.stroke(); }
  if (R.p1 && R.p2) { g.strokeStyle = '#30d158'; g.lineWidth = lw; g.beginPath(); g.moveTo(...R.p1); g.lineTo(...R.p2); g.stroke(); }
  rulerZoomDraw();
}
function rulerZoomDraw() {
  const R = S.ruler, z = $('rulerZoom'), g = z.getContext('2d'), p = R?.[R.active]; g.fillStyle = '#000'; g.fillRect(0, 0, z.width, z.height); if (!p) return;
  const half = z.width / RULER.zoom / 2; g.imageSmoothingEnabled = false;
  g.drawImage(R.img, p[0] - half, p[1] - half, half * 2, half * 2, 0, 0, z.width, z.height);
  g.strokeStyle = R.active === 'p1' ? '#ffd60a' : '#ff3b30'; g.lineWidth = 1.5; g.beginPath(); g.moveTo(z.width / 2, 0); g.lineTo(z.width / 2, z.height); g.moveTo(0, z.height / 2); g.lineTo(z.width, z.height / 2); g.stroke();
}
function rulerInfo() {
  const R = S.ruler, el = $('rulerInfo');
  if (!R) { el.textContent = '物差しの写真：なし（メジャーの L を使います）'; el.classList.remove('warn'); return; }
  if (!R.p2) { el.textContent = R.p1 ? `2 点目（${$('rulerCm').value} cm の目盛り）をタップしてください。` : '1 点目（0 cm の目盛り）をタップしてください。'; return; }
  R.cm = +$('rulerCm').value || 10; R.px = Math.hypot(R.p2[0] - R.p1[0], R.p2[1] - R.p1[1]);
  const small = R.px < RULER.minPx;
  el.textContent = `物差しの写真：${R.cm} cm ＝ ${R.px.toFixed(1)} 画素（${(R.cm / R.px * 10).toFixed(3)} mm/画素）${R.carried ? '・前の回から引き継ぎ' : ''}。` + (small ? `2 点の間が ${RULER.minPx} 画素より狭いので、誤差が大きくなります。カメラを近づけるか、定規の長い範囲（例 0〜20 cm）を使ってください。` : '撮り直すときは「物差しの写真を撮る」。');
  el.classList.toggle('warn', small); showLsag();
}
function clearRuler(msg) { S.ruler = null; $('rulerPanel').hidden = true; rulerInfo(); showLsag(); if (msg) setStatus(msg, true); }
function showLsag() {
  const el = $('lsagBig'), sc = markerScale(+$('tragusC7').value || null);
  if (!sc || sc.source !== 'ruler') { el.hidden = true; return; }
  const r = sc.tapeRatio, bad = r !== null && (r < 0.8 || r > 1.05);
  el.hidden = false; el.classList.toggle('warn', bad);
  el.innerHTML = `横から見た耳珠〜C7 L = <b>${sc.tragusC7SagCm.toFixed(1)} cm</b><small>ベクションアプリの L にはこの値を入れてください。${r !== null ? `メジャーの値との比 ${r.toFixed(2)}${bad ? '：マーカーの位置か物差しを確かめてください（記録は止めません）' : ''}` : ''}</small>`;
}
$('rulerShot').onclick = () => {
  if (!S.running || !video.videoWidth) { setStatus('先にカメラを開始してください。', true); return; }
  const c = document.createElement('canvas'); c.width = video.videoWidth; c.height = video.videoHeight; c.getContext('2d').drawImage(video, 0, 0);
  S.ruler = { img: c, p1: null, p2: null, active: 'p1', cm: +$('rulerCm').value || 10, px: 0, takenAt: new Date().toISOString(), subjectId: $('subjId').value.trim().toUpperCase(), carried: false };
  $('rulerPanel').hidden = false; rulerDraw(); rulerInfo(); say('物差しの写真を撮りました'); aimOpen('ruler');
};
$('rulerCv').addEventListener('pointerdown', e => {
  const R = S.ruler; if (!R?.img) return; const r = e.target.getBoundingClientRect();
  const p = [(e.clientX - r.left) / r.width * R.img.width, (e.clientY - r.top) / r.height * R.img.height];
  if (!R.p1 || (R.p1 && R.p2)) { R.p1 = p; R.p2 = null; R.active = 'p1'; } else { R.p2 = p; R.active = 'p2'; }
  rulerDraw(); rulerInfo();
});
$('rulerZoom').addEventListener('pointerdown', e => {   // 拡大図の上で、今の点を細かく直す
  const R = S.ruler, p = R?.[R?.active]; if (!p) return; const r = e.target.getBoundingClientRect(), z = $('rulerZoom'), half = z.width / RULER.zoom / 2;
  R[R.active] = [p[0] - half + (e.clientX - r.left) / r.width * half * 2, p[1] - half + (e.clientY - r.top) / r.height * half * 2];
  rulerDraw(); rulerInfo();
});
$('rulerCm').oninput = () => { if (S.ruler) rulerInfo(); };
$('rulerClear').onclick = () => clearRuler();
$('rulerAim').onclick = () => aimOpen('ruler');
$('tragusC7').addEventListener('input', showLsag);

// ---------------------------------------------------------------- 0.12.0：回が終わったときの保存（save-gate.js）
// 自動では保存しない。画面を覆う「記録を保存する」を実験者が 1 回押し、その操作の中で JSON 1 つだけを保存する。「保存できた」を押すまで未保存
async function markVault(id, fn) { try { const item = await vtx('archives', 'readonly', st => st.get(id)); if (!item) return; fn(item); await vtx('archives', 'readwrite', st => st.put(item)); await vaultRefresh(); } catch (e) {} }
function vaultItem(id, record, r = null) {
  return { name: id + '.json', label: id, getText: () => JSON.stringify(record),
    onRequested: res => { const at = new Date().toISOString(); if (record.meta) { const c = SAVE_GATE.mark(record.meta); c.requestedAt = at; c.method = res; }
      if (res === 'cancelled' || res === 'error') return;
      if (r) { r.savedJson = true; showNextRun(); }
      markVault(id, it => { it.savedJson = true; it.jsonSavedAt = at; if (it.record?.meta) { const c = SAVE_GATE.mark(it.record.meta); c.requestedAt = at; c.method = res; } }); },
    onConfirmed: () => { const at = new Date().toISOString(); if (record.meta) SAVE_GATE.mark(record.meta).confirmedAt = at; if (r) r.saveConfirmedAt = at;
      markVault(id, it => { it.saveConfirm = { ...(it.saveConfirm || {}), confirmedAt: at }; if (it.record?.meta) SAVE_GATE.mark(it.record.meta).confirmedAt = at; });
      setStatus(`保存できたことを記録しました（${id}）。`); } };
}
function saveItemFor(r) {
  if (r.vaultId && r.vaultRecord) return vaultItem(r.vaultId, r.vaultRecord, r);
  // 保管庫に入れられなかったとき：手元の記録から JSON を作る
  const keep = S.last; S.last = r; const id = fileId(); let m = null; try { m = meta(); } finally { S.last = keep; }
  if (m) SAVE_GATE.mark(m);
  const record = { meta: m, events: r.events, rows: r.rows };
  return { ...vaultItem(id, record, r), onRequested: res => { if (res !== 'cancelled' && res !== 'error') { r.savedJson = true; showNextRun(); } }, onConfirmed: () => { r.saveConfirmedAt = new Date().toISOString(); setStatus(`保存できたことを記録しました（${id}）。`); } };
}
function lastUnsaved() { return !!S.last && !S.last.saveConfirmedAt; }
function offerSave(r) {
  if (!r) return;
  SAVE_GATE.offer(saveItemFor(r)).then(res => { if (res === 'later') setStatus('この回はまだ保存されていません。下の「全記録JSON」か保管庫の一覧、または次の回の前に出る画面から保存してください。', true); });
}
