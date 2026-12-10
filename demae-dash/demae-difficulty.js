// 出前ダッシュ!! — コース難易度評価モジュール（2026-12-10）
// ChatGPTとの相談で得た設計仕様（難易度を6指標に分解して各0〜100点、
// 重み付けで総合スコアとランクを出し、スコアだけでなく「理由」を出す）を
// このゲームのコース構造（トップビュー・自由移動・自動加速＋ドラッグ
// 操舵＋ブレーキ）に合わせて実装したもの。Phase 1（基本解析：通行可能
// 領域・通路幅・障害物間隔・A*到達可能性・狭さ・複雑さ）と Phase 2
// （操作難易度：判断ポイント検出・回避余裕・接近時間・危険箇所の特定・
// 総合スコア＋理由レポート）まで。自動プレイシミュレーション（Phase 3）
// と評価画面UI（Phase 4）は範囲外。
//
// ゲーム本体とは独立した読み取り専用モジュールで、コースデータと
// 本体の定数（PHYS など）を引数で受け取って解析するだけ。速度・半径・
// 車線幅などの数値はここに複製せず、呼び出し側（index.html）が本体の
// 定数を渡す。遊びの数値・物理・しきい値には触れない。
// 読み込みは <script src="demae-difficulty.js">（demae-course.js と同じ
// 流儀）で、window.DemaeDifficulty に置く。node で eval したときは
// globalThis。入口は index.html 側の ?difficulty=1（コンソールに
// レポートを出す）と DemaeDifficulty.evaluate(course, params)。
(function (root) {
"use strict";

// ---------- 評価の重みとしきい値（設計仕様の初期値。プレイデータで調整する前提） ----------
const WEIGHTS = { space: 0.20, decision: 0.20, risk: 0.25, reachability: 0.15, timing: 0.15, complexity: 0.05 };
const RANKS = [
  { max: 19, stars: 1, label: "非常に簡単" },
  { max: 39, stars: 2, label: "簡単" },
  { max: 59, stars: 3, label: "普通" },
  { max: 79, stars: 4, label: "難しい" },
  { max: 100, stars: 5, label: "非常に難しい" },
];

function clamp01(v) { return Math.min(1, Math.max(0, v)); }
function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)));
  return sorted[i];
}
function round1(v) { return Math.round(v * 10) / 10; }

// ---------- 速度プロファイル（本体の自動加速をなぞる） ----------
// 上限速度は speedBase から speedRise/秒で上がり speedCap まで。加速は
// accel/秒。ブレーキなし・衝突なしの「きれいな走行」で、距離 d に
// 到達する時刻とその地点の速度を数値積分で求める（dt=0.02秒）。
function speedProfile(course, params) {
  const dt = 0.02;
  const samples = [{ d: 0, t: 0, v: 0 }];
  let d = 0, t = 0, v = 0;
  while (d < course.goalDist && t < 600) {
    const vmax = Math.min(params.speedCap, params.speedBase + t * params.speedRise);
    v = Math.min(vmax, v + params.accel * dt);
    d += v * dt; t += dt;
    samples.push({ d, t, v });
  }
  function at(dist) {
    // samples は d の昇順。二分探索で挟んで線形補間する。
    let lo = 0, hi = samples.length - 1;
    if (dist <= 0) return samples[0];
    if (dist >= samples[hi].d) return samples[hi];
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (samples[mid].d <= dist) lo = mid; else hi = mid; }
    const a = samples[lo], b = samples[hi];
    const u = (dist - a.d) / Math.max(1e-9, b.d - a.d);
    return { d: dist, t: a.t + (b.t - a.t) * u, v: a.v + (b.v - a.v) * u };
  }
  return { at, totalTime: t };
}

// ---------- 通行可能領域（横方向の自由区間） ----------
// 横位置 laneX は [-steerLimit, +steerLimit]。障害物は中心
// (lane-1)*laneW、半幅 halfW の区間を塞ぐ（本体の当たり判定
// |laneX - 中心| < halfW と同じ）。前後方向は障害物の半分の長さ＋
// バイクの半分の長さの範囲で塞ぐ（本体の判定の流儀）。
function obstacleCenter(o, params) { return (o.lane - 1) * params.laneW; }
function obstacleHalfLen(o, params) {
  const table = params.obstacleHalfLen || {};
  return table[o.type] !== undefined ? table[o.type] : 35;
}
function freeIntervalsAt(course, params, dist) {
  const limit = params.steerLimit;
  const blocked = [];
  for (const o of course.obstacles) {
    const reach = obstacleHalfLen(o, params) + params.bikeHalfLen;
    if (Math.abs(dist - o.x) <= reach) {
      const c = obstacleCenter(o, params);
      blocked.push([Math.max(-limit, c - o.halfW), Math.min(limit, c + o.halfW)]);
    }
  }
  blocked.sort((a, b) => a[0] - b[0]);
  const free = [];
  let cur = -limit;
  for (const [a, b] of blocked) {
    if (a > cur) free.push([cur, a]);
    cur = Math.max(cur, b);
  }
  if (cur < limit) free.push([cur, limit]);
  return free;
}
function widestFree(course, params, dist) {
  let best = 0, bestInterval = null;
  for (const iv of freeIntervalsAt(course, params, dist)) {
    if (iv[1] - iv[0] > best) { best = iv[1] - iv[0]; bestInterval = iv; }
  }
  return { width: best, interval: bestInterval };
}

// ---------- A* 到達可能性（グリッド化） ----------
// 横10・前後20のコース単位でグリッド化し、スタート行のどこかから
// ゴール行のどこかへ到達できるかを A* で確かめる。到達不能は
// 「高難易度」ではなく設計ミスとして検証エラーで返す（設計仕様）。
function checkReachability(course, params) {
  const latStep = 10, lonStep = 20;
  const limit = params.steerLimit;
  const cols = Math.floor((2 * limit) / latStep) + 1;
  const rows = Math.floor(course.goalDist / lonStep) + 1;
  const blocked = new Uint8Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    const dist = r * lonStep;
    const free = freeIntervalsAt(course, params, dist);
    for (let c = 0; c < cols; c++) {
      const lat = -limit + c * latStep;
      const ok = free.some(iv => lat >= iv[0] && lat <= iv[1]);
      if (!ok) blocked[r * cols + c] = 1;
    }
  }
  // A*（前後・横・斜めの8方向。コストはユークリッド距離）
  const gScore = new Float64Array(rows * cols).fill(Infinity);
  const cameFrom = new Int32Array(rows * cols).fill(-1);
  const open = []; // [f, index] の単純な優先度付きキュー（小さいグリッドなので線形探索で十分）
  function push(f, idx) { open.push([f, idx]); }
  function popMin() {
    let bi = 0;
    for (let i = 1; i < open.length; i++) if (open[i][0] < open[bi][0]) bi = i;
    return open.splice(bi, 1)[0];
  }
  for (let c = 0; c < cols; c++) {
    if (!blocked[c]) { gScore[c] = 0; push(rows, c); }
  }
  let goalIdx = -1;
  const dirs = [[1, 0, lonStep], [1, -1, Math.hypot(lonStep, latStep)], [1, 1, Math.hypot(lonStep, latStep)], [0, -1, latStep], [0, 1, latStep]];
  while (open.length) {
    const [, idx] = popMin();
    const r = Math.floor(idx / cols), c = idx % cols;
    if (r === rows - 1) { goalIdx = idx; break; }
    for (const [dr, dc, cost] of dirs) {
      const nr = r + dr, nc = c + dc;
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
      const nidx = nr * cols + nc;
      if (blocked[nidx]) continue;
      const ng = gScore[idx] + cost;
      if (ng < gScore[nidx]) {
        gScore[nidx] = ng; cameFrom[nidx] = idx;
        push(ng + (rows - 1 - nr) * lonStep, nidx);
      }
    }
  }
  if (goalIdx < 0) return { reachable: false, path: null, minClearance: 0 };
  const path = [];
  for (let idx = goalIdx; idx >= 0; idx = cameFrom[idx]) {
    path.push({ dist: Math.floor(idx / cols) * lonStep, lat: -limit + (idx % cols) * latStep });
  }
  path.reverse();
  // 経路上の最狭地点（その距離での最大自由幅の最小値）
  let minClearance = Infinity, minAt = 0;
  for (const p of path) {
    const w = widestFree(course, params, p.dist).width;
    if (w < minClearance) { minClearance = w; minAt = p.dist; }
  }
  return { reachable: true, path, minClearance, minClearanceAt: minAt, pathLength: gScore[goalIdx] };
}

// ---------- 判断ポイントの検出 ----------
// 障害物＝回避の判断。重みは設計仕様の流儀（連続障害物・切り返しは重い）。
// 段差・ジャンプ台も「構える判断」として数える（衝撃への備え・着地後の
// 立て直し）。鳥居（チェックポイント）は通過記録のみなので数えない。
function detectDecisionPoints(course, params, profile) {
  const pts = [];
  const obs = [...course.obstacles].sort((a, b) => a.x - b.x);
  obs.forEach((o, i) => {
    const prev = obs[i - 1];
    let weight = 1.0, kind = "obstacle_avoidance";
    const gapTime = prev ? profile.at(o.x).t - profile.at(prev.x).t : Infinity;
    if (prev && gapTime < 3) { weight = 2.0; kind = "consecutive_obstacles"; }
    // 前の障害物を避けた側と反対側が安全な配置（切り返し）はさらに重い
    if (prev && gapTime < 5 && Math.sign(obstacleCenter(o, params)) !== 0 &&
        Math.sign(obstacleCenter(prev, params)) === -Math.sign(obstacleCenter(o, params))) {
      weight = Math.max(weight, 2.5); kind = "switchback";
    }
    const free = widestFree(course, params, o.x);
    if (free.width < params.laneW) { weight = Math.max(weight, 1.5); if (kind === "obstacle_avoidance") kind = "narrow_passage"; }
    pts.push({ dist: o.x, kind, weight, obstacle: o, safeWidth: free.width, safeInterval: free.interval, time: profile.at(o.x).t });
  });
  pts.push({ dist: course.step, kind: "step", weight: 1.0, time: profile.at(course.step).t });
  pts.push({ dist: course.jump, kind: "jump", weight: 1.0, time: profile.at(course.jump).t });
  pts.sort((a, b) => a.dist - b.dist);
  return pts;
}

// ---------- 各指標のスコア（0〜100、高いほど難しい） ----------
function scoreSpace(course, params) {
  // 前後20ごとに最大自由幅を測る。障害物がまばらなコースでは全区間の
  // 下位10%が「何もない区間」で埋まってしまうため、下位10%は
  // 「狭まっている区間」（自由幅 < 全幅）の中だけで取る（このゲーム
  // 向けの適応。最小値は全体から取る）。
  const full = 2 * params.steerLimit;
  const widths = [];
  let minW = full, minAt = 0;
  for (let d = 0; d <= course.goalDist; d += 20) {
    const w = widestFree(course, params, d).width;
    widths.push(w);
    if (w < minW) { minW = w; minAt = d; }
  }
  const constrained = widths.filter(w => w < full).sort((a, b) => a - b);
  const p10 = constrained.length ? percentile(constrained, 0.10) : full;
  const cRef = 2 * params.laneW; // 基準：車線2つ分の余裕（設計仕様の「半径の2倍程度」の読み替え）
  const score = 100 * clamp01(1 - (0.5 * minW + 0.5 * p10) / cRef);
  return { score, minWidth: minW, minAt, p10Width: p10, constrainedRatio: constrained.length / widths.length };
}

function scoreDecision(course, params, points) {
  const totalWeight = points.reduce((s, p) => s + p.weight, 0);
  const density = totalWeight / (course.goalDist / 1000); // コース長1000あたりの判断の重み
  const intervals = [];
  for (let i = 1; i < points.length; i++) intervals.push(points[i].time - points[i - 1].time);
  const sorted = [...intervals].sort((a, b) => a - b);
  const p10Interval = sorted.length ? percentile(sorted, 0.10) : Infinity;
  // 密度の上限と間隔の基準は仮の初期値（設計仕様）。密度 2.0/1000 で満点、
  // 判断間隔の下位10%が 5秒で0点・0秒で満点。
  const densityScore = 100 * clamp01(density / 2.0);
  const intervalScore = 100 * clamp01(1 - p10Interval / 5);
  return { score: 0.5 * densityScore + 0.5 * intervalScore, totalWeight, density, p10Interval, intervals };
}

function scoreRisk(course, params, profile, points) {
  // 障害物ごとに回避余裕率 M =（横方向速度×使える時間）÷必要な横移動距離。
  // 横方向速度は、本体のキー操舵速度 keySteerRate を「塔を揺らしすぎずに
  // 持続できる横移動速度」の目安として使う（ドラッグ自体はもっと速く
  // 動けるが、速い横移動は塔の横揺れ sway を生むため）。
  // 使える時間は、前の判断ポイントからその障害物までの時間（上限2.5秒。
  // それ以上前から構える判断は「余裕」として数えすぎない）。
  // 必要な横移動距離は、前の判断でいたはずの安全位置（前の障害物の
  // 安全区間の中心、最初は中央0）から、この障害物の安全区間へ入る
  // までに必要な移動量。
  const vLat = params.keySteerRate;
  const details = [];
  let prevSafeLat = 0, prevTime = 0;
  for (const p of points) {
    if (!p.obstacle) { prevTime = p.time; continue; }
    const iv = p.safeInterval || [-params.steerLimit, params.steerLimit];
    const need = prevSafeLat < iv[0] ? iv[0] - prevSafeLat : prevSafeLat > iv[1] ? prevSafeLat - iv[1] : 0;
    const tAvail = Math.min(2.5, Math.max(0.1, p.time - prevTime));
    const margin = need <= 0 ? Infinity : (vLat * tAvail) / need;
    // M≥2 で0点、M=1 で70点、M→0 で100点の読み替え
    const risk = margin === Infinity ? 0 : 100 * clamp01(1 - Math.log2(Math.max(margin, 0.01)) / 2) * (margin < 1 ? 1 : 0.7);
    details.push({ dist: p.dist, type: p.obstacle.type, need, tAvail, margin, risk, safeWidth: p.safeWidth });
    prevSafeLat = (iv[0] + iv[1]) / 2;
    prevTime = p.time;
  }
  const score = details.length ? Math.max(...details.map(d => d.risk)) * 0.6 +
    (details.reduce((s, d) => s + d.risk, 0) / details.length) * 0.4 : 0;
  return { score, details };
}

function scoreTiming(course, params, points) {
  const intervals = [];
  for (let i = 1; i < points.length; i++) intervals.push(points[i].time - points[i - 1].time);
  const sorted = [...intervals].sort((a, b) => a - b);
  const p10 = sorted.length ? percentile(sorted, 0.10) : Infinity;
  const min = sorted.length ? sorted[0] : Infinity;
  // 反応時間の下位10%が 5秒で0点・0秒で満点（設計仕様の基準5秒）
  return { score: 100 * clamp01(1 - p10 / 5), p10Interval: p10, minInterval: min };
}

function scoreComplexity(course, params) {
  // 中心線の方向転換（見た目だけだが、進路の読み取り負荷として数える）＋
  // 標高の変化＋障害物の種類・配置の多様さ＋目印（段差・ジャンプ）。
  let turns = 0, prevSlope = null;
  const cl = course.centerline || [];
  for (let i = 1; i < cl.length; i++) {
    const slope = (cl[i].x - cl[i - 1].x) / Math.max(1, cl[i].d - cl[i - 1].d);
    if (prevSlope !== null && Math.sign(slope) !== Math.sign(prevSlope) && slope !== 0 && prevSlope !== 0) turns++;
    if (slope !== 0) prevSlope = slope;
  }
  const types = new Set(course.obstacles.map(o => o.type)).size;
  // 係数は初期値。現行コース（方向転換2回・3種・障害物4）で50前後に
  // なるよう置いた（重み自体が5%と小さい指標なので、飽和させない）。
  const raw = turns * 8 + types * 6 + course.obstacles.length * 2 + 6; // 目印2つ分
  return { score: Math.min(100, raw), turns, types };
}

function scoreReachability(reach, params) {
  // 到達不能は検証エラー（呼び出し側で total を確定しない）。到達できる
  // 場合は、最狭地点の安全幅が車線幅に対してどれだけ狭いかで採点する。
  if (!reach.reachable) return { score: 100 };
  return { score: 100 * clamp01(1 - reach.minClearance / (2 * params.laneW)) };
}

// ---------- 理由レポート ----------
const KIND_LABEL = {
  obstacle_avoidance: "障害物回避", consecutive_obstacles: "連続障害物",
  switchback: "切り返し", narrow_passage: "狭い通路", step: "段差", jump: "ジャンプ台",
};
const TYPE_LABEL = { truck: "軽トラ", cones: "コーン", crates: "荷物" };

function buildReasons(course, params, m, points, risk) {
  const reasons = [];
  const pct = d => Math.round((d / course.goalDist) * 100);
  if (m.space.minWidth < 2 * params.steerLimit) {
    reasons.push("最狭地点は進行度" + pct(m.space.minAt) + "%付近（距離" + m.space.minAt + "）で、安全に通れる幅は" +
      Math.round(m.space.minWidth) + "（全幅" + (2 * params.steerLimit) + "・車線幅" + params.laneW + "）");
  }
  for (const d of risk.details) {
    const marginTxt = d.margin === Infinity ? "移動不要" : "回避余裕率M=" + round1(d.margin) +
      (d.margin >= 2 ? "（余裕あり）" : d.margin >= 1 ? "（注意）" : "（通常操作では厳しい）");
    reasons.push("距離" + d.dist + "（進行度" + pct(d.dist) + "%）の" + (TYPE_LABEL[d.type] || d.type) +
      "：安全幅" + Math.round(d.safeWidth) + "、必要な横移動" + Math.round(d.need) +
      "、使える時間" + round1(d.tAvail) + "秒、" + marginTxt);
  }
  // 判断が薄い区間（判断の連続の観点で一番長い空白）
  let longestGap = 0, gapFrom = 0, gapTo = 0, prevT = 0, prevD = 0;
  for (const p of points) {
    if (p.time - prevT > longestGap) { longestGap = p.time - prevT; gapFrom = prevD; gapTo = p.dist; }
    prevT = p.time; prevD = p.dist;
  }
  reasons.push("判断ポイントは" + points.length + "か所（重み合計" + round1(points.reduce((s, p) => s + p.weight, 0)) +
    "）。一番長い判断の空白は距離" + gapFrom + "〜" + gapTo + "の約" + round1(longestGap) + "秒");
  const heavy = points.filter(p => p.weight >= 2);
  for (const p of heavy) {
    reasons.push("距離" + p.dist + "（進行度" + pct(p.dist) + "%）は" + (KIND_LABEL[p.kind] || p.kind) +
      "で判断の重み" + p.weight);
  }
  return reasons;
}

// ---------- 評価の入口 ----------
// course: コースJSON（DemaeCourse の形）。params: 本体の定数
// { speedBase, speedRise, speedCap, accel, keySteerRate, laneW,
//   steerLimit, bikeHalfLen, obstacleHalfLen: {truck, cones, crates} }
function evaluate(course, params) {
  const profile = speedProfile(course, params);
  const reach = checkReachability(course, params);
  const points = detectDecisionPoints(course, params, profile);
  const space = scoreSpace(course, params);
  const decision = scoreDecision(course, params, points);
  const risk = scoreRisk(course, params, profile, points);
  const timing = scoreTiming(course, params, points);
  const complexity = scoreComplexity(course, params);
  const reachability = scoreReachability(reach, params);
  const metrics = { space, decision, risk, reachability, timing, complexity };
  const warnings = [];
  let total = null, rank = null;
  if (!reach.reachable) {
    warnings.push("検証エラー：スタートからゴールへ到達できる経路がありません（難易度ではなく設計ミスとして扱います）");
  } else {
    total = WEIGHTS.space * space.score + WEIGHTS.decision * decision.score +
      WEIGHTS.risk * risk.score + WEIGHTS.reachability * reachability.score +
      WEIGHTS.timing * timing.score + WEIGHTS.complexity * complexity.score;
    rank = RANKS.find(r => total <= r.max) || RANKS[RANKS.length - 1];
  }
  for (const d of risk.details) {
    if (d.margin < 1) warnings.push("距離" + d.dist + "の" + (TYPE_LABEL[d.type] || d.type) +
      "は回避余裕率M=" + round1(d.margin) + "で、通常操作では避けにくい配置です");
  }
  return {
    courseName: course.name || "(名前なし)",
    total: total === null ? null : round1(total),
    rank: rank ? { stars: rank.stars, label: rank.label } : null,
    metrics: {
      space: { score: round1(space.score), minWidth: Math.round(space.minWidth), minAt: space.minAt, p10Width: Math.round(space.p10Width) },
      decision: { score: round1(decision.score), totalWeight: round1(decision.totalWeight), density: round1(decision.density), p10Interval: round1(decision.p10Interval) },
      risk: { score: round1(risk.score), details: risk.details.map(d => ({ dist: d.dist, type: d.type, need: Math.round(d.need), tAvail: round1(d.tAvail), margin: d.margin === Infinity ? null : round1(d.margin), safeWidth: Math.round(d.safeWidth) })) },
      reachability: { score: round1(reachability.score), reachable: reach.reachable, minClearance: Math.round(reach.minClearance || 0), minClearanceAt: reach.minClearanceAt || 0 },
      timing: { score: round1(timing.score), p10Interval: round1(timing.p10Interval), minInterval: round1(timing.minInterval) },
      complexity: { score: round1(complexity.score), turns: complexity.turns, types: complexity.types },
    },
    decisionPoints: points.map(p => ({ dist: p.dist, kind: p.kind, weight: p.weight, time: round1(p.time) })),
    reasons: buildReasons(course, params, metrics, points, risk),
    warnings,
    clearTime: round1(profile.totalTime),
  };
}

// コンソール向けの整形レポート
function formatReport(report) {
  const lines = [];
  lines.push("=== コース難易度評価：" + report.courseName + " ===");
  if (report.total === null) lines.push("総合スコア：確定できません（検証エラー）");
  else lines.push("総合スコア：" + report.total + " / 100　" + "★".repeat(report.rank.stars) + " " + report.rank.label);
  const m = report.metrics;
  lines.push("狭さ " + m.space.score + "（最狭幅" + m.space.minWidth + " @距離" + m.space.minAt + "、下位10%幅" + m.space.p10Width + "）");
  lines.push("判断回数 " + m.decision.score + "（重み合計" + m.decision.totalWeight + "、密度" + m.decision.density + "/1000、間隔下位10% " + m.decision.p10Interval + "秒）");
  lines.push("失敗しやすさ " + m.risk.score);
  lines.push("到達可能性 " + m.reachability.score + "（経路" + (m.reachability.reachable ? "あり" : "なし") + "、最狭の安全幅" + m.reachability.minClearance + " @距離" + m.reachability.minClearanceAt + "）");
  lines.push("時間的余裕 " + m.timing.score + "（判断間隔の下位10% " + m.timing.p10Interval + "秒、最短" + m.timing.minInterval + "秒）");
  lines.push("複雑さ " + m.complexity.score + "（中心線の方向転換" + m.complexity.turns + "回、障害物の種類" + m.complexity.types + "）");
  lines.push("きれいな走行の想定タイム：約" + report.clearTime + "秒");
  lines.push("--- 理由 ---");
  for (const r of report.reasons) lines.push("・" + r);
  for (const w of report.warnings) lines.push("⚠ " + w);
  return lines.join("\n");
}

root.DemaeDifficulty = { evaluate, formatReport, WEIGHTS };
})(typeof window !== "undefined" ? window : globalThis);
