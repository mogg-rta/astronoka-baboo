// バブー戦の道具の画面。計算は WASM（crates/web）に JSON の命令を送って行う（仕様 11）
import { TRAP_NAMES, TRAP_SHORT, TRAP_ROWS, GROUPS, ACTIONS, GENE_SECTIONS, GENE_UNUSED, GENE_HELP, REASONS } from './names.js?v=65e9609497';

const $ = (id) => document.getElementById(id);
const enc = new TextEncoder(), dec = new TextDecoder();
let wasm = null;
let TERRAIN = [], TRAPS = [], GENES = [];
let state = null;
let selected = 0;          // 集団の欄で選んだ席（画面ではランク）
// 画面に出す数は 1 から数える（ふつうの人に合わせる）。中の番号・席・種類・形・大きさは 0 から。座標と行動の番号は詳しく出すの研究用なので 0 のまま
const no = (id) => (id == null ? '?' : id + 1);
let replay = null;         // 再生中の勝負 { tracks: [{ frames, color, trail, r }], layout, i, len, timer }
let placeMap = [];         // 選んでいる罠と向きで、マスごとに中心に置けるか（"ok"・"over"・わけ）
let hover = null;          // カーソルのあるマス [x, y]
let curNo = 1, curDir = 2;  // 選んでいる罠と向き
let paths = null;          // 来た晩の経路 { visits: [{ frames, fit }], others: [{ frames, fit, slot }] }
let night = null;          // 来た日の結果の欄 { s, bat: Map(`種類:番号` → 勝負), preview }。preview は今晩の見込み
let lastSwitch = null;     // 進めた間に予定表で替えた最後の型（state.switched の形）
let boardKey = null;       // 朝の盤の印。替わったら今晩の見込みを出し直す（null は今の盤を元にする）
// 向きの前のマスへのずれ（仕様 07 の 4 節）：0 上、1 右、2 下、3 左
const FRONT = [[0, -1], [1, 0], [0, 1], [-1, 0]];
const DIR_NAMES = ['上', '右', '下', '左'];
const CELL = 40, W = 11, H = 15;
// 描く行の数。バブーは (5, 11) の入口から出て、行 12〜14 は勝負でも置き方でも使わないので描かない（仕様 07 の 7 節）
const SHOW_H = 12;

// ---------------------------------------------------------------- WASM

function send(fn, text, ...rest) {
  const x = wasm.exports;
  const b = enc.encode(text);
  const p = x.alloc(b.length);
  new Uint8Array(x.memory.buffer, p, b.length).set(b);
  const r = x[fn](p, b.length, ...rest);
  x.dealloc(p, b.length);
  const ptr = Number(r >> 32n), len = Number(r & 0xffffffffn);
  return JSON.parse(dec.decode(new Uint8Array(x.memory.buffer, ptr, len).slice()));
}

function call(cmd, args = {}) {
  const r = send('call', JSON.stringify({ cmd, ...args }));
  if (!r.ok) throw new Error(r.error);
  return r.result;
}

// 知らせの 1 行。kind で色を分ける：err まちがい（赤）、warn 注意（黄）、info ふつう（灰）、good 撃退（緑）、bad 突破（赤）
function message(text, kind = 'err') {
  const el = $('message');
  el.textContent = text || '';
  el.className = `message ${kind}`;
}

async function start() {
  const bin = await fetch('baboo_web.wasm?v=65e9609497').then((r) => r.arrayBuffer());
  wasm = (await WebAssembly.instantiate(bin, {})).instance;
  let text;
  try {
    const r = await fetch('gamedata.json?v=65e9609497');
    if (!r.ok) throw new Error();
    text = await r.text();
  } catch {
    message('gamedata.json が見つからない。web/build.sh で写してください');
    return;
  }
  const r = send('init', text, gameSeed());
  if (!r.ok) { message(r.error); return; }
  TERRAIN = call('terrain');
  TRAPS = call('traps');
  GENES = call('genes');
  buildTiles();
  applyDetail();
  call('set_record', { on: true });
  loadSchedule();
  lastSwitch = null;
  noteSwitch();
  message(skipQuiet() || switchNote(), 'info');
  drawTemplates();
  call('set_auto_replace', { on: $('opt-replace').checked });
  refresh();
}

// ---------------------------------------------------------------- 表示

// 新しいゲームの乱数シード値。固定しないときは取り直して欄に出す
function gameSeed() {
  if (!$('opt-seed-fixed').checked) $('seed').value = 1 + Math.floor(Math.random() * 0x7ffffffe);
  return Number($('seed').value) >>> 0 || 1;
}

function dateText(y, d) { return `${y + 1} 年 ${Math.floor(d / 28) + 1} 月 ${(d % 28) + 1} 日`; }
function shortDate(y, d) { return `${y + 1} 年 ${Math.floor(d / 28) + 1}/${(d % 28) + 1}`; }

function refresh() {
  state = call('state');
  const key = boardSig(state);
  if (boardKey === null) boardKey = key;
  else if (key !== boardKey) {
    boardKey = key;
    previewTonight();
    state = call('state');
  }
  $('date').textContent = `${dateText(state.year, state.day)} の朝`;
  drawSchedule();
  // 進めるボタンに今晩来る数を添える（朝に双眼鏡で覗くのと同じ）
  $('btn-night').textContent = state.tonight ? `次の日（${state.tonight} 匹来る）` : '次の日';
  $('btn-back').disabled = !state.mornings;
  showParents();
  const used = 1000 - state.power_left;
  $('power').innerHTML = `電力 ${used} / 1000` + (state.power_left < 0 ? ' <span class="over">上限を超えている</span>' : '');
  $('opt-replace').checked = state.auto_replace;
  updatePlaceMap();
  drawBoard();
  drawPop();
  drawDetail();
  showCursorInfo();
}

// ---------------------------------------------------------------- ふだんの表示と詳しい表示

// 狭い画面（仕様 16）。詳しく出す（属性の書き換え）は出さず、外したものとして扱う。印の保存はそのまま
const narrow = window.matchMedia('(max-width: 760px)');
// 指で触る機器（案内の文を替える）
const touchy = window.matchMedia('(hover: none)');
let detailPref = localStorage.getItem('baboo-detail') === '1';
let detail = detailPref && !narrow.matches;
function applyDetail() {
  detail = detailPref && !narrow.matches;
  document.body.classList.toggle('detail', detail);
  $('opt-detail').checked = detailPref;
  if (!detail && currentTab !== 'trials') showTab('trials');
}

// 行動の言い方。ふだんの表示は言葉で出す
const ACT_WORDS = { 直進: 'まっすぐ', 跳越: '跳び越す', 迂回: 'まわり道', 破壊: '壊す', 押し: '押す' };
// 属性群の呼び名（GROUPS と同じ並び）
const GROUP_WORDS = ['落とし穴', 'ジャンプ台', 'ぐるぐる台', '捕まえる罠', '怪光線', 'パンチング', 'ビリビリ', 'その他'];

// 1 匹の終わり方を言葉で
function endWords(f) {
  if (f.state === 6) return ['突破', '畑に着いた', 'res-bad'];
  if (f.reason === 9) return ['撃退', '川流れ', 'res-good'];
  return ['撃退', REASONS[f.reason] || '', 'res-good'];
}
// 芸術点（本番だけ。仕様 07 の 18 節）。内訳つきは詳しく出すで使う
const artText = (f) => `芸術点 ${f.art.total}`;
const artDetail = (f) => `芸術点 ${f.art.total}（滞在 ${f.art.stay}・かかった罠 ${f.art.meet}・スタミナ ${f.art.motivation}・終わり方 ${f.art.end}）`;
function nightWords(s, preview = false) {
  if (!s.ate) return [preview ? '撃退できる' : '撃退した', 'res-good'];
  const v = preview ? '突破される' : '突破された';
  return [s.ate === s.count ? v : `${s.count} 匹中 ${s.ate} 匹に${v}`, 'res-bad'];
}

function terrainColor(c) {
  // 川：行 11 の列 5 以外。ここへ流されたり飛ばされたりすると撃退になる（仕様 11 の 9 節）
  if (Math.floor(c / W) === 11 && c % W !== 5) return '#9fd3f0';
  const [lo, hi] = TERRAIN[c];
  if (hi !== 0 || lo === 3) return '#8c8c84';
  if (lo === 1) return '#cfe8b0';
  return '#fbfbf6';
}

function trapCells(t) {
  const info = TRAPS[t.no - 1];
  return info.shape[t.dir].map(([dx, dy]) => [t.x + dx, t.y + dy]).filter(([x, y]) => x >= 0 && x < W && y >= 0 && y < H);
}

function hue(no) { return (no * 47) % 360; }

function drawTrap(g, t, shadow) {
  g.save();
  if (shadow) { g.setLineDash([4, 3]); g.globalAlpha = 0.6; }
  for (const [x, y] of trapCells(t)) {
    g.fillStyle = shadow ? 'rgba(255,255,255,0)' : `hsla(${hue(t.no)},60%,60%,0.45)`;
    g.fillRect(x * CELL + 1, y * CELL + 1, CELL - 2, CELL - 2);
    g.strokeStyle = `hsl(${hue(t.no)},50%,35%)`;
    g.strokeRect(x * CELL + 2, y * CELL + 2, CELL - 4, CELL - 4);
  }
  // 盤には略記を描き、番号と名前は罠の列に出す
  const label = TRAP_SHORT[t.no] || `${t.no}`;
  g.fillStyle = '#000';
  g.textAlign = 'center';
  g.font = `bold ${label.length >= 3 ? 11 : 13}px sans-serif`;
  g.fillText(label, t.x * CELL + CELL / 2, t.y * CELL + 24);
  g.restore();
  drawDirMark(g, t, shadow ? 0.45 : 1);
}

// 向きの印：ジャンプ台の類は飛ばす先、扇風機は流す向きと流される先、ほかは正面への矢印
function drawDirMark(g, t, alpha, color) {
  const kind = TRAPS[t.no - 1].kind;
  if (kind === 4) drawJump(g, t, alpha, color);
  else if (kind === 3) drawFan(g, t, alpha, color);
  else drawArrow(g, t, color || `rgba(0,0,0,${alpha})`);
}

const mid = (x) => x * CELL + CELL / 2;

// 印のマス：丸の輪
function ringAt(g, x, y, color) {
  g.beginPath();
  g.arc(mid(x), mid(y), 12, 0, 7);
  g.lineWidth = 3;
  g.strokeStyle = color;
  g.stroke();
}

// ジャンプ台の飛ばす先：表の +0x28 を r、+0x2a を q として、向き 0〜3 で (r,−q)・(q,r)・(−r,q)・(−q,−r)（仕様 07 の 9 節）
function jumpTarget(t) {
  const [r, q] = TRAPS[t.no - 1].push;
  const d = [[r, -q], [q, r], [-r, q], [-q, -r]][t.dir];
  return [t.x + d[0], t.y + d[1]];
}

function drawJump(g, t, alpha, color) {
  const [x, y] = jumpTarget(t);
  const col = color || `rgba(220,110,0,${alpha})`;
  g.save();
  g.setLineDash([5, 4]);
  g.lineWidth = 2;
  g.strokeStyle = col;
  g.beginPath();
  g.moveTo(mid(t.x), mid(t.y));
  g.lineTo(mid(x), mid(y));
  g.stroke();
  g.setLineDash([]);
  ringAt(g, x, y, col);
  g.restore();
}

// 扇風機：形のマスから向きの前へ n マス（n は +0x28 と +0x2a の大きいほう）。列 1〜9・行 1〜14 の外へは出ない（仕様 07 の 10.8）
function fanTargets(t) {
  const [r, q] = TRAPS[t.no - 1].push;
  const n = Math.max(r, q);
  const [dx, dy] = FRONT[t.dir];
  return trapCells(t).map(([x, y]) => {
    let k = 0;
    while (k < n && x + dx >= 1 && x + dx <= 9 && y + dy >= 1 && y + dy <= 14) { x += dx; y += dy; k += 1; }
    return [x, y];
  });
}

function drawFan(g, t, alpha, color) {
  const col = color || `rgba(20,120,200,${alpha})`;
  const [dx, dy] = FRONT[t.dir];
  g.save();
  g.strokeStyle = col;
  g.fillStyle = col;
  g.lineWidth = 2;
  // 効くマス：流す向きの小さな矢印（マスの下寄りに描き、略記と重ねない）
  for (const [x, y] of trapCells(t)) {
    const cx = mid(x), cy = mid(y) + 12;
    g.beginPath();
    g.moveTo(cx - dx * 8, cy - dy * 8);
    g.lineTo(cx + dx * 8, cy + dy * 8);
    g.stroke();
    g.beginPath();
    g.moveTo(cx + dx * 11, cy + dy * 11);
    g.lineTo(cx + dx * 5 - dy * 4, cy + dy * 5 + dx * 4);
    g.lineTo(cx + dx * 5 + dy * 4, cy + dy * 5 - dx * 4);
    g.closePath();
    g.fill();
  }
  // 流される先
  const seen = new Set();
  for (const [x, y] of fanTargets(t)) {
    if (seen.has(`${x},${y}`)) continue;
    seen.add(`${x},${y}`);
    ringAt(g, x, y, col);
  }
  g.restore();
}

// 向きの矢印：中心から正面のマスへ。略記に重ならないよう、マスの縁から出して正面のマスに先を入れる
function drawArrow(g, t, color) {
  const [dx, dy] = FRONT[t.dir] || FRONT[0];
  const cx = t.x * CELL + CELL / 2, cy = t.y * CELL + CELL / 2;
  const x0 = cx + dx * 17, y0 = cy + dy * 17;
  const x1 = cx + dx * 34, y1 = cy + dy * 34;
  g.save();
  g.strokeStyle = color;
  g.fillStyle = color;
  g.lineWidth = 3;
  g.beginPath();
  g.moveTo(x0, y0);
  g.lineTo(x1 - dx * 6, y1 - dy * 6);
  g.stroke();
  // 先の三角
  g.beginPath();
  g.moveTo(x1, y1);
  g.lineTo(x1 - dx * 9 - dy * 6, y1 - dy * 9 + dx * 6);
  g.lineTo(x1 - dx * 9 + dy * 6, y1 - dy * 9 - dx * 6);
  g.closePath();
  g.fill();
  g.restore();
}

function selectedTrap() { return { no: curNo, dir: curDir }; }

// 罠のタイル：種類ごとの段に、盤と同じ色と略記、電力を出す。名前は乗せたときに出す
function buildTiles() {
  const box = $('trap-tiles');
  box.innerHTML = TRAP_ROWS.map(([title, nos]) => `<div class="tile-row"><span class="tile-title">${title}</span>` +
    nos.map((no) => `<button class="tile" data-no="${no}" title="${no} ${TRAP_NAMES[no]}（電力 ${TRAPS[no - 1].power}）" style="background:hsla(${hue(no)},60%,60%,0.45);border-color:hsl(${hue(no)},50%,35%)">` +
      `<b>${TRAP_SHORT[no]}</b><small>${TRAPS[no - 1].power}</small></button>`).join('') + '</div>').join('');
  box.querySelectorAll('.tile').forEach((b) => b.addEventListener('click', () => { curNo = Number(b.dataset.no); trapChanged(); }));
  // 種類のボタン：狭い画面では選んだ種類の段だけを出す（仕様 16 の 5 節）
  $('trap-cats').innerHTML = TRAP_ROWS.map(([title], i) => `<button data-cat="${i}">${title}</button>`).join('');
  $('trap-cats').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => showCat(Number(b.dataset.cat))));
  showCat(TRAP_ROWS.findIndex(([, nos]) => nos.includes(curNo)));
  document.querySelectorAll('#trap-dirs button').forEach((b) => b.addEventListener('click', () => { curDir = Number(b.dataset.dir); trapChanged(); }));
  showSelectedTrap();
}

function showCat(i) {
  document.querySelectorAll('#trap-tiles .tile-row').forEach((r, k) => r.classList.toggle('cat-on', k === i));
  document.querySelectorAll('#trap-cats button').forEach((b) => b.classList.toggle('on', Number(b.dataset.cat) === i));
}

// 選んでいるタイルと向きのボタンに印を付け、名前を出す
function showSelectedTrap() {
  document.querySelectorAll('#trap-tiles .tile').forEach((b) => b.classList.toggle('on', Number(b.dataset.no) === curNo));
  document.querySelectorAll('#trap-dirs button').forEach((b) => b.classList.toggle('on', Number(b.dataset.dir) === curDir));
  $('trap-name').textContent = `${curNo} ${TRAP_NAMES[curNo]}（電力 ${TRAPS[curNo - 1].power}）`;
}

function updatePlaceMap() {
  if (!TRAPS.length) return;
  const { no, dir } = selectedTrap();
  try { placeMap = call('place_map', { no, dir }); } catch { placeMap = []; }
}

function editing() { return state && !replay && !state.stopped; }

// 中心に置けないマスの斜線
function drawHatch(g) {
  g.save();
  g.strokeStyle = 'rgba(90,90,90,0.45)';
  g.lineWidth = 1;
  for (let c = 0; c < placeMap.length; c++) {
    const r = placeMap[c];
    if (r === 'ok' || r === 'over') continue;
    const x = (c % W) * CELL, y = Math.floor(c / W) * CELL;
    g.beginPath();
    for (let k = 8; k < CELL * 2; k += 8) {
      g.moveTo(x + Math.max(0, k - CELL), y + Math.min(k, CELL));
      g.lineTo(x + Math.min(k, CELL), y + Math.max(0, k - CELL));
    }
    g.stroke();
  }
  g.restore();
}

// カーソルの下の形。置けるなら緑、電力の上限を超えるなら黄、置けないなら赤
function drawGhost(g) {
  if (!hover || !editing()) return;
  const [x, y] = hover;
  const { no, dir } = selectedTrap();
  const r = placeMap[y * W + x];
  const col = r === 'ok' ? [40, 160, 80] : r === 'over' ? [220, 160, 0] : [210, 40, 40];
  const t = { no, x, y, dir };
  g.save();
  for (const [cx, cy] of trapCells(t)) {
    g.fillStyle = `rgba(${col},0.35)`;
    g.fillRect(cx * CELL + 1, cy * CELL + 1, CELL - 2, CELL - 2);
    g.strokeStyle = `rgb(${col})`;
    g.lineWidth = 2;
    g.strokeRect(cx * CELL + 2, cy * CELL + 2, CELL - 4, CELL - 4);
  }
  g.restore();
  drawDirMark(g, t, 1, `rgb(${col})`);
}

// 罠の列の下：カーソルのマスで置けるかと、そのマスを占める罠の名前
function showCursorInfo() {
  const el = $('cursor-info');
  if (!hover || !state) {
    // マウスなら、カーソルを乗せたときだけ出す。指で触る機器では乗せられないので、使い方を出しておく
    el.innerHTML = touchy.matches ? '<span class="hint">マスをタップすると、選んだ罠を置く。罠をタップすると、外す・回す</span>' : '';
    return;
  }
  // 場合ごとに、言うことを 1 つに絞る。座標と番号は詳しく出すのときだけ右端に添える
  const [x, y] = hover;
  const at = (t) => trapCells(t).some(([cx, cy]) => cx === x && cy === y);
  const named = (t) => `${TRAP_NAMES[t.no]}（${DIR_NAMES[t.dir]}向き）`;
  let text = '', extra = `(${x},${y})`;
  const on = (replay ? replay.layout : state.board).find(at);
  const shadow = replay ? null : state.shadows.find(at);
  if (on) {
    text = replay ? named(on) : `${named(on)}　<span class="hint">右クリックで外す</span>`;
    extra += `・罠 ${on.no}・中心 (${on.x},${on.y})・向き ${on.dir}`;
  } else if (shadow) {
    text = `<span class="hint">消えた罠：${TRAP_NAMES[shadow.no]}（朝に置き直す）</span>`;
    extra += `・罠 ${shadow.no}・中心 (${shadow.x},${shadow.y})`;
  } else if (editing()) {
    const r = placeMap[y * W + x];
    const sel = selectedTrap();
    const what = named(sel);
    extra += `・罠 ${sel.no}・向き ${sel.dir}`;
    if (r === 'ok') text = `<span class="ok">${what}を置く：クリック</span>　<span class="hint">向きはホイールか R</span>`;
    else if (r === 'over') text = `<span class="warn">置けるが、電力が 1000 を超える（あと ${Math.max(1, TRAPS[sel.no - 1].power - state.power_left)}）</span>`;
    else if (r) text = `<span class="ng">置けない：${r}</span>`;
  }
  el.innerHTML = text + (detail ? `<span class="coord">${extra}</span>` : '');
}

function drawBoard() {
  const g = $('board').getContext('2d');
  g.clearRect(0, 0, W * CELL, SHOW_H * CELL);
  for (let c = 0; c < W * SHOW_H; c++) {
    const x = c % W, y = Math.floor(c / W);
    g.fillStyle = terrainColor(c);
    g.fillRect(x * CELL, y * CELL, CELL, CELL);
    g.strokeStyle = '#ddd';
    g.strokeRect(x * CELL, y * CELL, CELL, CELL);
  }
  if (editing()) drawHatch(g);
  const traps = replay ? replay.layout : state.board;
  for (const t of traps) drawTrap(g, t, false);
  if (!replay) for (const t of state.shadows) drawTrap(g, t, true);
  // 来た晩の経路はいつも重ねる（消すと何が起きたか分からない）
  const showPaths = !replay && paths;
  if (showPaths) drawPaths(g);
  $('paths-legend').hidden = !showPaths;
  drawGhost(g);
  if (replay) {
    // 通った道を先に、玉をあとに描く（玉が線に隠れないように）
    g.save();
    g.lineWidth = 1.5;
    for (const t of replay.tracks) {
      const n = Math.min(replay.i, t.frames.length - 1);
      g.strokeStyle = t.trail;
      g.beginPath();
      t.frames.slice(0, n + 1).forEach(([px, py], k) => {
        const X = px * CELL + CELL / 2, Y = py * CELL + CELL / 2;
        if (k === 0) g.moveTo(X, Y); else g.lineTo(X, Y);
      });
      g.stroke();
    }
    for (const t of replay.tracks) {
      const f = t.frames[Math.min(replay.i, t.frames.length - 1)];
      if (!f) continue;
      const [x, y, z] = f;
      g.fillStyle = t.color;
      g.beginPath();
      g.arc(x * CELL + CELL / 2, y * CELL + CELL / 2 - Math.min(z, 60) / 4, t.r, 0, 7);
      g.fill();
    }
    g.restore();
  }
}

// 組の中で選ぶ行動。勝負は整数で比べ、いちばん大きい値が同じなら乱数で決まる（仕様 07 の 10.2）
function actionPick(values, members) {
  const v = members.map(([k]) => Math.floor(values[k]));
  const best = Math.max(...v);
  return members.filter((_, i) => v[i] === best).map(([, a]) => a);
}

function drawPop() {
  const t = $('pop-table');
  const groups = GROUPS.map(([, full], i) => `<th title="${full} の前で選ぶ行動">${GROUP_WORDS[i]}</th>`).join('');
  let html = `<tr><th>ランク</th><th>番号</th><th title="ビットが多い初めの個体と、その割合（2 番目まで）">血筋</th><th>成績</th>${groups}</tr>`;
  for (const p of state.pop) {
    // 血筋：ビットがいちばん多い初めの個体と、2 番目（いれば）
    const order = p.shares.map((c, k) => [c, k]).filter(([c]) => c > 0).sort((x, y) => y[0] - x[0] || x[1] - y[1]);
    const line = order.slice(0, 2).map(([c, k]) => `${k + 1}（${Math.round((c / 528) * 100)}%）`).join('・');
    const acts = GROUPS.map(([, , m]) => {
      const a = actionPick(p.values, m);
      return a.length === 1 ? `<td class="a-${a[0]}">${ACT_WORDS[a[0]]}</td>` : `<td class="tie-cell" title="同じ値。乱数で決まる">${a.map((x) => `<span>${ACT_WORDS[x]}</span>`).join('か')}</td>`;
    }).join('');
    const cls = [p.slot === selected ? 'sel' : '', state.parents.includes(p.slot) ? 'parent' : ''].join(' ');
    const come = p.slot < (state.tonight || 0) ? `<span class="come" title="今日 ${p.slot + 1} 匹目に来る">来る</span>` : '';
    html += `<tr class="${cls}" data-slot="${p.slot}"><td>${p.slot + 1}${come}</td><td>${no(p.id)}</td><td>${line}</td><td>${p.fitness}</td>${acts}</tr>`;
  }
  t.innerHTML = html;
  t.querySelectorAll('tr[data-slot]').forEach((tr) => tr.addEventListener('click', () => { selected = Number(tr.dataset.slot); drawPop(); drawDetail(); }));
}

// ● の並び：ビット 0（左）〜7（右）。付いていれば ●（仕様 11 の 9 節）
const dotsOf = (bits) => Array.from({ length: 8 }, (_, j) => ((bits >> j) & 1 ? '●' : '○')).join('');
// 値の横に出す小さな ●（「● を出す」に印があるときだけ）
let dotsPref = localStorage.getItem('baboo-dots') === '1';
const miniDots = (bits) => (dotsPref ? `<i class="md">${Array.from({ length: 8 }, (_, j) => `<i class="${(bits >> j) & 1 ? 'on' : ''}"></i>`).join('')}</i>` : '');

// 属性の欄：意味の塊に分ける（仕様 11 の 9 節）
function drawDetail() {
  const p = state.pop[selected];
  if (!p) return;
  const val = (k) => Math.floor(p.values[k]);
  const cell = ([k, label]) => `<span title="${GENE_HELP[k] || ''}（表の名前 ${GENES[k].name.trim()}、${GENES[k].min}〜${GENES[k].max}）&#10;${dotsOf(p.genebits[k])}"><b>${label || GENES[k].name.trim()}</b>${val(k)}${miniDots(p.genebits[k])}</span>`;
  // 罠の前の行動
  let act = `<table class="act-table"><tr><th>属性群</th>${ACTIONS.map((a) => `<th class="a-${a}">${ACT_WORDS[a]}</th>`).join('')}</tr>`;
  for (const [gi, [, full, m]] of GROUPS.entries()) {
    const pick = actionPick(p.values, m);
    act += `<tr><td title="${full}">${GROUP_WORDS[gi]}</td>`;
    for (const a of ACTIONS) {
      const e = m.find(([, b]) => b === a);
      if (!e) { act += '<td class="none">―</td>'; continue; }
      const cls = pick.includes(a) ? (pick.length > 1 ? 'tie' : 'pick') : '';
      act += `<td class="${cls}" title="${pick.includes(a) ? (pick.length > 1 ? '同じ値。乱数で決まる' : 'これを選ぶ') : ''}（表の名前 ${GENES[e[0]].name}）&#10;${dotsOf(p.genebits[e[0]])}">${val(e[0])}${miniDots(p.genebits[e[0]])}</td>`;
    }
    act += '</tr>';
  }
  act += '</table>';
  let html = `<h2>ランク ${selected + 1}（番号 ${no(p.id)}）の属性<label class="dots-toggle" title="値の横に ● の並びを出す。● は左から 1〜8 個目で、付いている ● の重さを下限に足したものが値"><input type="checkbox" id="opt-dots"${dotsPref ? ' checked' : ''}> ● を出す</label></h2>`;
  html += `<h3>罠の前の行動（色の欄を選ぶ。名前に乗せると説明）</h3>${act}`;
  for (const [title, list] of GENE_SECTIONS) html += `<h3>${title}</h3><div class="genes">${list.map(cell).join('')}</div>`;
  html += `<details class="unused"><summary>効かない属性（${GENE_UNUSED.length} 個）</summary><div class="genes">${GENE_UNUSED.map((k) => cell([k])).join('')}</div></details>`;
  $('detail').innerHTML = html;
  $('detail').classList.toggle('with-dots', dotsPref);
  $('opt-dots').addEventListener('change', (ev) => {
    dotsPref = ev.target.checked;
    localStorage.setItem('baboo-dots', dotsPref ? '1' : '0');
    drawDetail();
  });
}

// ---------------------------------------------------------------- 切り替え（タブ）

let currentTab = 'trials';
function showTab(name) {
  currentTab = name;
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  for (const n of ['trials', 'pop', 'parents']) $(`pane-${n}`).hidden = n !== name;
}
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

// ---------------------------------------------------------------- 経路

// 来た晩の勝負をまとめて読む。今晩の見込みは読んだあとで朝に戻すので、あとから読み直せない
function loadBattles(s) {
  const bat = new Map();
  for (const h of s.honban) bat.set(`honban:${h.i}`, call('battle', { kind: 'honban', i: h.i }));
  for (const b of s.trials) bat.set(`trial:${b.i}`, call('battle', { kind: 'trial', i: b.i }));
  for (const b of s.children) bat.set(`child:${b.i}`, call('battle', { kind: 'child', i: b.i }));
  return bat;
}

// 来た晩の経路：来たバブーは本番の勝負、来なかったバブー（来た個体でない席）は試しの勝負（仕様 11 の 9 節）
function pathsOf(s, bat) {
  const came = new Set(s.picks.map((q) => q.slot));
  const visits = s.honban.map((h) => { const b = bat.get(`honban:${h.i}`); return { frames: b.frames, fit: b.fit }; });
  const others = s.trials.filter((b) => !came.has(b.slot))
    .map((b) => { const r = bat.get(`trial:${b.i}`); return { frames: r.frames, fit: r.fit, slot: b.slot }; });
  return { visits, others };
}

// 盤の印：罠・影・毎朝置き直す・群れの属性。替わると今晩の結果も替わりうる
function boardSig(s) {
  return JSON.stringify([s.year, s.day, s.board, s.shadows, s.auto_replace, s.pop.map((p) => p.values)]);
}

// 今晩の見込み：今の置き方で今晩を回し、勝負を読んでから朝に戻す。戻ると同じ運なので、次の日で進めるとこのとおりになる（仕様 13）
function previewTonight() {
  if (!state.tonight || state.stopped) return;
  const before = state.mornings;
  let s = null, bat = null, err = null;
  try {
    const r = call('evening', { stop: false });
    s = r.summary;
    if (s) bat = loadBattles(s);
  } catch (e) { err = e; }
  // 進めた分だけ戻す（来る日の晩は朝を 1 つ残す）
  if (call('state').mornings > before) call('back', {});
  if (err) { message(`今晩の見込みを出せない：${err.message}`); return; }
  if (s && bat) setNight(s, bat, true);
}

// 終わりの印の色：畑に着いた・川流れ・そのほか
function endColor(fit) {
  if (fit.state === 6) return '#d22';
  if (fit.reason === 9) return '#18c';
  return '#777';
}

function drawPath(g, frames, color, width, off) {
  if (!frames.length) return;
  g.strokeStyle = color;
  g.lineWidth = width;
  g.lineJoin = 'round';
  g.beginPath();
  frames.forEach(([x, y], k) => {
    const X = mid(x) + off, Y = mid(y) + off;
    if (k === 0) g.moveTo(X, Y); else g.lineTo(X, Y);
  });
  g.stroke();
}

function drawEnd(g, frames, fit, r, off) {
  const [x, y] = frames[frames.length - 1];
  g.beginPath();
  g.arc(mid(x) + off, mid(y) + off, r, 0, 7);
  g.fillStyle = endColor(fit);
  g.fill();
  g.lineWidth = 1;
  g.strokeStyle = '#fff';
  g.stroke();
}

const otherColor = (slot, a) => `hsla(${(slot * 67) % 360},55%,45%,${a})`;
const VISIT_RGB = ['90,40,140', '10,110,80', '140,90,0'];

function drawPaths(g) {
  g.save();
  // 来なかったバブー：薄い細い線。重なりを少しずらす
  for (const p of paths.others) {
    const off = ((p.slot % 7) - 3) * 1.5;
    drawPath(g, p.frames, otherColor(p.slot, 0.5), 2, off);
    drawEnd(g, p.frames, p.fit, 3.5, off);
  }
  // 来たバブー：濃い太い線
  paths.visits.forEach((p, k) => {
    drawPath(g, p.frames, `rgba(${VISIT_RGB[k % 3]},0.85)`, 4, 0);
    drawEnd(g, p.frames, p.fit, 6.5, 0);
  });
  g.restore();
}

// ---------------------------------------------------------------- 晩

// 来た日の結果の欄に出すものを決める。s が null なら空にする
function setNight(s, bat = null, preview = false) {
  night = null;
  paths = null;
  if (s) {
    try {
      bat = bat || loadBattles(s);
      night = { s, bat, preview };
      paths = pathsOf(s, bat);
    } catch (e) { message(`経路を読めない：${e.message}`); }
  }
  renderNight();
}

// 成績の内訳（仕様 07 の 16 節の式）。優Ａは勝負の結果に入っていないので、成績から残りを引いて出す。
// damage は成績に入る項（罠への余力。ゲームの効き目の符号を反対にしたもの）
const FIT_PARTS = [
  ['reach', '畑の点', '#c0392b'], ['drawn', '罠に近寄った', '#e67e22'], ['meet', 'かかった罠', '#d4ac0d'],
  ['motivation', 'スタミナ', '#27ae60'], ['like', '好み', '#16a085'], ['stay', '滞在', '#2e86c1'],
  ['yuA', '優Ａ', '#8e44ad'], ['damage', '罠への余力', '#7f8c8d'],
];
function fitParts(f) {
  const p = {
    reach: f.reach, drawn: Math.trunc(f.drawn / 2), meet: f.meet, motivation: Math.trunc(f.motivation / 2),
    like: f.like, stay: Math.trunc(f.stay * 3 / 10), damage: f.damage,
  };
  p.yuA = f.fitness - Object.values(p).reduce((a, b) => a + b, 0);
  return p;
}
// 並べる行すべての、マイナスの和の最大とプラスの和の最大（棒の目盛りを行どうしでそろえる）
function fitScale(fits) {
  let neg = 1, pos = 1;
  for (const f of fits) {
    const p = fitParts(f);
    neg = Math.max(neg, -Object.values(p).filter((v) => v < 0).reduce((a, b) => a + b, 0));
    pos = Math.max(pos, Object.values(p).filter((v) => v > 0).reduce((a, b) => a + b, 0));
  }
  return { neg, pos };
}
const shown = (k, v, name) => `${name} ${v}`;
// 1 行の積み上げの棒。0 の線から、プラスは右へ、マイナスは左へ積む。指を当てると数が出る
function fitBar(f, sc) {
  const p = fitParts(f), W = sc.neg + sc.pos;
  let right = sc.neg, left = sc.neg, segs = '';
  for (const [k, name, color] of FIT_PARTS) {
    const v = p[k];
    if (!v) continue;
    const w = Math.abs(v) / W * 100;
    const x = v > 0 ? right / W * 100 : (left -= -v) / W * 100;
    if (v > 0) right += v;
    segs += `<span class="fitseg" style="left:${x}%;width:${w}%;background:${color}" title="${shown(k, v, name)}"></span>`;
  }
  const tip = FIT_PARTS.map(([k, name]) => shown(k, p[k], name)).join('、');
  return `<div class="fitbar" title="${tip}"><span class="fitzero" style="left:${sc.neg / W * 100}%"></span>${segs}</div>`;
}
const fitLegend = () => `<div class="fitlegend">${FIT_PARTS.map(([, name, color]) => `<span><i style="background:${color}"></i>${name}</span>`).join('')}</div>`;

function renderNight() {
  if (!night) { $('night').innerHTML = '<p class="empty">まだ 1 日を終えていない。盤の上の「次の日」で進める。罠を動かすと、今晩の見込みが出る</p>'; return; }
  const { s, preview } = night;
  const [head, headCls] = nightWords(s, preview);
  const title = preview ? `今晩（${dateText(s.year, s.day)}）の見込み` : dateText(s.year, s.day);
  const note = preview ? '<div class="trial-note">今の置き方で今晩を回した結果。このまま次の日で進めると、このとおりになる</div>' : '';
  const n = paths ? paths.visits.length + paths.others.length : 0;
  const all = n ? `<div class="list-item all" data-kind="all">全員（${n} 匹）を同時に再生</div>` : '';
  const bind = () => $('night').querySelectorAll('.list-item').forEach((el) => el.addEventListener('click', () => {
    if (el.dataset.kind === 'all') replayAll(); else startReplay(el.dataset.kind, Number(el.dataset.i));
  }));
  // ふだんの表示：来た 1 匹ごとに 1 行。押すと再生
  let simple = `<div class="night-head">${title}：<span class="${headCls}">${head}</span></div>${note}${all}`;
  for (const h of s.honban) {
    const [w, why, cls] = endWords(h.fit);
    simple += `<div class="list-item" data-kind="honban" data-i="${h.i}">${h.i + 1} 匹目：<span class="${cls}">${w}</span>（${why}）、${artText(h.fit)}</div>`;
  }
  if (!detail) {
    $('night').innerHTML = simple + '<p class="empty">行を押すと盤で再生する</p>';
    bind();
    return;
  }
  const pick = (q) => `ランク${q.slot + 1}・種類${q.variant + 1}・形${q.shape + 1}・大きさ${q.size + 1}`;
  let html = `<div class="night-head">${title}：来た ${s.count} 匹、<span class="${s.ate ? 'ate' : ''}">畑に着いた ${s.ate} 匹</span></div>${note}${all}`;
  html += `<div>来た個体：${s.picks.map(pick).join('、')}</div>`;
  if (s.removed.length) html += `<div>片付けで消えた罠：${s.removed.map((t) => `${t.no} ${TRAP_NAMES[t.no]}（${t.x},${t.y}）`).join('、')}</div>`;
  // 成績の内訳の棒：本番・成績付け・子の全部で目盛りをそろえる
  const fitOf = (kind, i) => { const b = night.bat.get(`${kind}:${i}`); return b && b.fit; };
  const allFits = [...s.honban.map((h) => h.fit), ...s.trials.map((b) => fitOf('trial', b.i)), ...s.children.map((b) => fitOf('child', b.i))].filter(Boolean);
  const sc = fitScale(allFits);
  const bar = (f) => (f ? fitBar(f, sc) : '');
  html += fitLegend();
  html += '<h2>本番</h2>';
  for (const h of s.honban) {
    const f = h.fit;
    const ate = f.state === 6;
    html += `<div class="list-item" data-kind="honban" data-i="${h.i}"><span class="${ate ? 'ate' : ''}">${h.i + 1} 匹目（番号 ${no(h.id)}）：成績 ${f.fitness}${ate ? '、畑に着いた' : ''}</span>　畑の点 ${f.reach}・罠への余力 ${f.damage}・${REASONS[f.reason] || ''}<div>${artDetail(f)}</div>${bar(f)}</div>`;
  }
  html += '<h2>成績付け</h2>';
  html += s.trials.map((b) => `<div class="list-item" data-kind="trial" data-i="${b.i}">ランク ${b.slot + 1}（番号 ${no(b.id)}）：${b.fitness}${bar(fitOf('trial', b.i))}</div>`).join('');
  html += '<h2>子</h2>';
  html += s.children.map((b) => `<div class="list-item" data-kind="child" data-i="${b.i}">番号 ${no(b.id)}（親 ${b.parents ? b.parents.map(no).join('・') : '?'}）：${b.fitness}${bar(fitOf('child', b.i))}</div>`).join('') || '<div>なし（親と同じ子は捨てる）</div>';
  $('night').innerHTML = html;
  bind();
}

// 試し・子の勝負は晩の初めの配置で戦う。本番の 1 匹目の前の配置がそれにあたる
function nightLayout() {
  const h = night && night.bat.get('honban:0');
  return (h && h.layout) || state.board;
}

function runReplay(tracks, layout, info) {
  stopReplay();
  // 狭い画面では結果の欄が盤より下にあるので、盤が見えるところまで動かす（仕様 16）
  if (narrow.matches) $('board').scrollIntoView({ block: 'center', behavior: 'smooth' });
  const len = Math.max(...tracks.map((t) => t.frames.length));
  replay = { tracks, layout, i: 0, len };
  $('replay-info').textContent = info;
  replay.timer = setInterval(() => {
    replay.i += 1;
    if (replay.i >= replay.len) { clearInterval(replay.timer); replay.i = replay.len - 1; }
    drawBoard();
  }, 30);
  drawBoard();
}

function startReplay(kind, i) {
  const b = night && night.bat.get(`${kind}:${i}`);
  if (!b) { message('勝負の記録が無い'); return; }
  const f = b.fit;
  runReplay([{ frames: b.frames, color: '#d33', trail: 'rgba(200,0,0,0.4)', r: 11 }], b.layout || nightLayout(),
    `再生中：${kind === 'honban' ? '本番' : kind === 'trial' ? '成績付け' : '子'}（番号 ${no(b.id)}）　成績 ${f.fitness}、${kind === 'honban' ? `${artText(f)}、` : ''}畑の点 ${f.reach}、罠への余力 ${f.damage}、${REASONS[f.reason] || ''}、${b.frames.length} コマ（盤をクリックで止める）`);
}

// 全員を同時に再生：来なかったバブーは小さい玉、来たバブーは大きい玉。色は経路の線と同じ
function replayAll() {
  if (!paths) return;
  const tracks = [
    ...paths.others.map((p) => ({ frames: p.frames, color: otherColor(p.slot, 0.9), trail: otherColor(p.slot, 0.35), r: 6 })),
    ...paths.visits.map((p, k) => ({ frames: p.frames, color: `rgba(${VISIT_RGB[k % 3]},1)`, trail: `rgba(${VISIT_RGB[k % 3]},0.45)`, r: 10 })),
  ].filter((t) => t.frames.length);
  if (!tracks.length) return;
  runReplay(tracks, nightLayout(), `再生中：全員 ${tracks.length} 匹（大きい玉が来たバブー。盤をクリックで止める）`);
}

function stopReplay() {
  if (replay) clearInterval(replay.timer);
  replay = null;
  $('replay-info').textContent = '';
}

// 書き換える属性の選び（席ごと）。描き直しても残す
const parentPick = {};

// 次の親：子を作るときの 1 世代目の親（席 0・1）を朝に書き換える。
// 属性を選ぶと ● 8 個が出る。クリックで付け外しし、書き換えるで群れに入れる（仕様 11 の 9 節）
function showParents() {
  const box = $('parents');
  const opts = GENES.map((g) => `<option value="${g.k}">${g.k} ${g.name}</option>`).join('');
  const row = (slot) => `<div>ランク ${slot + 1}（番号 ${no(state.pop[slot].id)}、成績 ${state.pop[slot].fitness}）
    <select class="pg" data-slot="${slot}">${opts}</select>
    <div class="dot-edit" data-slot="${slot}"></div>
    <button class="pa" data-slot="${slot}">書き換える</button></div>`;
  box.innerHTML = `<div class="parents-box"><h2>次の親</h2>
    <div>次に来た日に子を作るときの 1 世代目の親は、ランク 1・2（前に来た日に並べた 1 位・2 位）。2 世代目からは、子を入れて並べ替えたあとの上位 2 体が親になる</div>
    <div>ランク 1・2 は今日の本番で先に来る個体でもある。書き換えると、本番・成績付け・子のすべてにその中身で出る</div>
    <div>● をクリックで付け外しする。● の下の数は重さで、付いている ● の重さを下限に足したものが値になる</div>
    ${row(state.parents[0])}${row(state.parents[1])}</div>`;
  box.querySelectorAll('.pg').forEach((s) => { if (parentPick[s.dataset.slot] !== undefined) s.value = parentPick[s.dataset.slot]; });
  const edit = {};   // 席ごとの { k, bits, values }
  const draw = (slot) => {
    const e = edit[slot];
    const w = (j) => state.gene_weights[e.k * 8 + j];
    const cur = state.pop.find((q) => q.slot === slot).genebits[e.k];
    const dots = Array.from({ length: 8 }, (_, j) => {
      const on = (e.bits >> j) & 1;
      return `<button class="dot${on ? ' on' : ''}" data-j="${j}" title="${on ? '外す' : '付ける'}"><span class="disc"></span><small>${w(j).toFixed(1)}</small></button>`;
    }).join('');
    const v = e.values[e.bits];
    const changed = e.bits !== cur ? `（今は ${dotsOf(cur)} ${Math.floor(e.values[cur])}）` : '';
    box.querySelector(`.dot-edit[data-slot="${slot}"]`).innerHTML = `${dots}<span class="dot-val">値 ${Math.floor(v)}<small>（${v.toFixed(2)}）</small>${changed}</span>`;
  };
  const fill = (slot) => {
    const k = Number(box.querySelector(`.pg[data-slot="${slot}"]`).value);
    const values = call('gene_choices', { k }).map(([, v]) => v);   // ビットの組 0〜255 の順
    edit[slot] = { k, bits: state.pop.find((q) => q.slot === slot).genebits[k], values };
    draw(slot);
  };
  box.querySelectorAll('.pg').forEach((s) => { s.addEventListener('change', () => { parentPick[s.dataset.slot] = s.value; fill(Number(s.dataset.slot)); }); fill(Number(s.dataset.slot)); });
  box.querySelectorAll('.dot-edit').forEach((d) => d.addEventListener('click', (ev) => {
    const b = ev.target.closest('.dot');
    if (!b) return;
    const slot = Number(d.dataset.slot);
    edit[slot].bits ^= 1 << Number(b.dataset.j);
    draw(slot);
  }));
  box.querySelectorAll('.pa').forEach((b) => b.addEventListener('click', () => {
    const slot = Number(b.dataset.slot);
    const { k, bits } = edit[slot];
    call('set_gene_bits', { slot, k, bits });
    refresh();
    message(`ランク ${slot + 1} の ${GENES[k].name} を ${dotsOf(bits)} に書き換えた`, 'info');
  }));
}

// 来ない日は止まらない：今日が来ない日なら、来ない日を飛ばして次に来る日の朝まで進める。
// 飛ばした日は知らせない。400 日進めても来ないときだけ、その文を返す
function skipQuiet() {
  for (let k = 0; k < 400; k++) {
    if (call('state').tonight) return '';
    call('evening', { stop: false });
    noteSwitch();
  }
  return call('state').tonight ? '' : '400 日進めても来なかった';
}

// 進めるボタン：今晩を進め、来ない日を飛ばして次に来る日の朝で止まる。日付まで進めたあとの来ない日の朝なら、飛ばすだけ
function advance() {
  boardKey = null;
  lastSwitch = null;
  if (!state.tonight) { message(skipQuiet() || switchNote(), 'info'); previewIfSwitched(); return; }
  const r = call('evening', { stop: false });
  const n = r.summary;
  noteSwitch();
  setNight(n);
  const err = skipQuiet();
  if (err) { message(err); return; }
  // 晩の結果は、撃退したか突破されたかだけを出す。予定表で型を替えた朝なら添える
  const [w, cls] = nightWords(n);
  const sw = switchNote();
  message(sw ? `${w}。${sw}` : w, cls === 'res-good' ? 'good' : 'bad');
  previewIfSwitched();
}

// 進めた間に予定表で罠を替えたら、昨晩の経路でなく、新しい罠での今晩の見込みを出す（手で罠を動かしたときと同じ）
function previewIfSwitched() {
  if (!lastSwitch || !lastSwitch.ok) return;
  state = call('state');
  previewTonight();
}

// 予定表で型を替えた知らせ。次の日で進めた間（来ない日を飛ばした朝も含む）の最後の切り替え。替えていなければ空
function noteSwitch() {
  const w = call('state').switched;
  if (w) lastSwitch = w;
}
function switchNote() {
  const w = lastSwitch;
  if (!w) return '';
  return w.ok ? `予定表で「${w.name}」に替えた` : `予定表の「${w.name}」は置けない罠があり、替えていない`;
}

function guard(fn) {
  return () => {
    message('');
    stopReplay();
    try {
      fn();
    } catch (e) { message(e.message); }
    refresh();
  };
}

$('btn-night').addEventListener('click', guard(advance));
$('opt-detail').addEventListener('change', () => {
  detailPref = $('opt-detail').checked;
  localStorage.setItem('baboo-detail', detailPref ? '1' : '0');
  applyDetail();
  renderNight();
});
$('btn-new').addEventListener('click', () => {
  stopReplay();
  message('');
  call('new_game', { seed: gameSeed() });
  call('set_record', { on: true });
  call('set_auto_replace', { on: $('opt-replace').checked });
  setNight(null);
  boardKey = null;
  lastSwitch = null;
  noteSwitch();
  message(skipQuiet() || switchNote(), 'info');
  refresh();
});
// 戻る（仕様 13）：1 つ前の来る日の朝へ。運はそのまま（置き方を変えなければ同じ結果になる）
$('btn-back').addEventListener('click', guard(() => {
  const r = call('back', {});
  if (!r.ok) { message('これより前の朝には戻れない', 'info'); return; }
  setNight(null);
  boardKey = null;
  message(`${shortDate(r.year, r.day)} の朝に戻った`, 'info');
}));

// 型（仕様 12）：罠の置き方に名前を付けて残し、呼び出す。自分の型はブラウザに保存する
const BUILTIN_TEMPLATES = [
  { name: 'ピートの初期配置', traps: [
    { no: 38, x: 5, y: 3, dir: 1 }, { no: 18, x: 5, y: 5, dir: 3 },
    { no: 24, x: 5, y: 7, dir: 2 }, { no: 25, x: 7, y: 7, dir: 2 },
  ] },
  // 罠を全部外す（食べさせてゴールデン強化種をねらう区切りなど）。突破率では、罠なしの晩を突破に数えない（仕様 14）
  { name: '罠なし', traps: [] },
];
// 保存の形：{ v: 1, list: [{ name, traps: [{ no, x, y, dir }] }] }。読めない型は一覧から外す。
// 中身が丸ごと読めないとき（壊れている、新しい版の形）は、上書きして消さないよう保存を止める
const TPL_KEY = 'baboo-templates', TPL_VERSION = 1;
let tplBroken = false;
function validTemplate(t) {
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  return t && typeof t.name === 'string' && t.name && Array.isArray(t.traps)
    && t.traps.every((q) => q && int(q.no, 1, 46) && int(q.x, 0, W - 1) && int(q.y, 0, H - 1) && int(q.dir, 0, 3));
}
function myTemplates() {
  tplBroken = false;
  const text = localStorage.getItem(TPL_KEY);
  if (!text) return [];
  try {
    const d = JSON.parse(text);
    if (d && d.v === TPL_VERSION && Array.isArray(d.list)) return d.list;
  } catch { /* 下で知らせる */ }
  tplBroken = true;
  return [];
}
function setMyTemplates(list) { localStorage.setItem(TPL_KEY, JSON.stringify({ v: TPL_VERSION, list })); }
// 一覧の値は、組み込みが b番号、自分の型が u番号（保存の並びの番号。読めない型は出さない）
function drawTemplates(select) {
  const opt = (v, t) => `<option value="${v}">${t.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}</option>`;
  $('tpl').innerHTML = BUILTIN_TEMPLATES.map((t, i) => opt(`b${i}`, `${t.name}（組み込み）`)).join('')
    + myTemplates().map((t, i) => (validTemplate(t) ? opt(`u${i}`, t.name) : '')).join('');
  if (select) $('tpl').value = select;
  $('btn-tpl-del').disabled = !$('tpl').value.startsWith('u');
  if (tplBroken) message('保存した型を読めない。型の保存と消すは止めている', 'warn');
  schedDrawn = '';
}
function chosenTemplate() {
  const v = $('tpl').value;
  return v.startsWith('b') ? BUILTIN_TEMPLATES[Number(v.slice(1))] : myTemplates()[Number(v.slice(1))];
}
$('tpl').addEventListener('change', () => { $('btn-tpl-del').disabled = !$('tpl').value.startsWith('u'); });
$('btn-tpl-load').addEventListener('click', guard(() => {
  const t = chosenTemplate();
  if (!validTemplate(t)) { message('この型は読めない'); return; }
  const r = call('set_board', { traps: t.traps });
  if (!r.ok) { message(`呼び出せない：${TRAP_NAMES[r.trap.no]}（${r.trap.x},${r.trap.y}）は${r.error}`); return; }
  if (call('state').power_left < 0) message(`「${t.name}」を呼び出した。電力の上限を超えている`, 'warn');
  else message(`「${t.name}」を呼び出した`, 'info');
}));
$('btn-tpl-save').addEventListener('click', guard(() => {
  if (!state.board.length) { message('盤に罠が無い', 'info'); return; }
  myTemplates();
  if (tplBroken) { message('保存した型を読めないので、上書きしないよう保存を止めている'); return; }
  const name = (prompt('型の名前', `${shortDate(state.year, state.day)} の配置`) || '').trim();
  if (!name) return;
  if (BUILTIN_TEMPLATES.some((t) => t.name === name)) { message('組み込みの型と同じ名前は使えない'); return; }
  const list = myTemplates();
  const at = list.findIndex((t) => t && t.name === name);
  if (at >= 0 && !confirm(`「${name}」はもうある。上書きしますか`)) return;
  const t = { name, traps: state.board.map(({ no, x, y, dir }) => ({ no, x, y, dir })) };
  if (at >= 0) list[at] = t; else list.push(t);
  setMyTemplates(list);
  drawTemplates(`u${at >= 0 ? at : list.length - 1}`);
  message(`「${name}」を保存した`, 'info');
}));
$('btn-tpl-del').addEventListener('click', guard(() => {
  const v = $('tpl').value;
  if (!v.startsWith('u')) return;
  const list = myTemplates();
  if (tplBroken) { message('保存した型を読めないので、消すのを止めている'); return; }
  const t = list[Number(v.slice(1))];
  if (!t || !confirm(`「${t.name}」を消しますか`)) return;
  list.splice(Number(v.slice(1)), 1);
  setMyTemplates(list);
  drawTemplates();
  message(`「${t.name}」を消した`, 'info');
}));

// 予定表（仕様 17）：日付ごとに型を切り替える。道具が持ち、ブラウザにも保存する。保存の形：{ v: 1, on, rows: [{ year, day, name, traps }] }
const SCHED_KEY = 'baboo-schedule', SCHED_VERSION = 1;
let schedBroken = false;
let schedDrawn = '';
function esc(t) { return String(t).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`); }
function validRow(r) {
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  return r && int(r.year, 0, 98) && int(r.day, 0, 167) && validTemplate({ name: r.name || '?', traps: r.traps });
}
// 保存した予定表を読んで道具に渡す。丸ごと読めないときは、上書きしないよう保存を止める
function loadSchedule() {
  schedBroken = false;
  const text = localStorage.getItem(SCHED_KEY);
  if (!text) return;
  try {
    const d = JSON.parse(text);
    if (d && d.v === SCHED_VERSION && Array.isArray(d.rows)) {
      call('set_schedule', { schedule: { on: !!d.on, rows: d.rows.filter(validRow) } });
      return;
    }
  } catch { /* 下で知らせる */ }
  schedBroken = true;
  message('保存した予定表を読めない。予定表の保存は止めている', 'warn');
}
// 道具の今の予定表を保存する
function saveSchedule() {
  if (schedBroken) return;
  const s = call('state').schedule;
  localStorage.setItem(SCHED_KEY, JSON.stringify({ v: SCHED_VERSION, on: s.on, rows: s.rows }));
}
// 予定表を道具に渡して保存する。今日の行があれば、すぐ切り替わる
function putSchedule(sc) {
  const r = call('set_schedule', { schedule: sc });
  saveSchedule();
  if (r.switched) message(r.switched.ok ? `予定表で「${r.switched.name}」に替えた` : `予定表の「${r.switched.name}」は置けない罠があり、替えていない`, r.switched.ok ? 'info' : 'warn');
}
function allTemplates() {
  return [...BUILTIN_TEMPLATES.map((t, i) => ({ v: `b${i}`, t, label: `${t.name}（組み込み）` })),
    ...myTemplates().map((t, i) => ({ v: `u${i}`, t, label: t && t.name })).filter((x) => validTemplate(x.t))];
}
// 予定表の欄。中身が変わったときだけ描き直す（打っている途中の欄を消さないため）
function drawSchedule() {
  const s = state.schedule;
  // 進めるボタンの横に、今どちらで進むかを出す
  const on = s.on && s.rows.length > 0;
  for (const el of document.querySelectorAll('.run-mode')) {
    el.textContent = on ? `罠：予定表どおり（${s.rows.length} 行）` : '罠：今の配置のまま';
    el.classList.toggle('on', on);
  }
  const key = JSON.stringify(s);
  if (key === schedDrawn) return;
  schedDrawn = key;
  $('opt-schedule').checked = s.on;
  document.querySelector('.schedule').classList.toggle('off', !s.on);
  const tpls = allTemplates();
  $('sched-rows').innerHTML = s.rows.map((r, i) => {
    const key = (traps) => JSON.stringify(traps.map((q) => [q.no, q.x, q.y, q.dir]));
    const same = tpls.find((x) => x.t.name === r.name && key(x.t.traps) === key(r.traps));
    const opts = (same ? '' : `<option value="keep" selected>${esc(r.name)}（予定表の写し）</option>`)
      + tpls.map((x) => `<option value="${x.v}"${same === x ? ' selected' : ''}>${esc(x.label)}</option>`).join('');
    return `<div class="sched-row" data-i="${i}">
      <input type="number" class="sy" min="1" max="99" value="${r.year + 1}"> 年
      <input type="number" class="sm" min="1" max="6" value="${Math.floor(r.day / 28) + 1}"> 月
      <input type="number" class="sd" min="1" max="28" value="${(r.day % 28) + 1}"> 日から
      <select class="st">${opts}</select>
      <button class="sx" title="この行を消す">消す</button></div>`;
  }).join('');
}
// 欄の中身から予定表を作り直す
function scheduleFromForm(skip = -1) {
  const tpls = allTemplates();
  const rows = [];
  for (const el of $('sched-rows').querySelectorAll('.sched-row')) {
    const i = Number(el.dataset.i);
    if (i === skip) continue;
    const old = state.schedule.rows[i];
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v)) || lo));
    const year = clamp(el.querySelector('.sy').value, 1, 99) - 1;
    const day = (clamp(el.querySelector('.sm').value, 1, 6) - 1) * 28 + clamp(el.querySelector('.sd').value, 1, 28) - 1;
    const v = el.querySelector('.st').value;
    const x = tpls.find((q) => q.v === v);
    rows.push(x ? { year, day, name: x.t.name, traps: x.t.traps } : { year, day, name: old.name, traps: old.traps });
  }
  return { on: $('opt-schedule').checked, rows };
}
$('opt-schedule').addEventListener('change', guard(() => putSchedule(scheduleFromForm())));
$('sched-rows').addEventListener('change', guard(() => putSchedule(scheduleFromForm())));
$('sched-rows').addEventListener('click', (e) => {
  if (!e.target.classList.contains('sx')) return;
  guard(() => putSchedule(scheduleFromForm(Number(e.target.closest('.sched-row').dataset.i))))();
});
$('btn-sched-add').addEventListener('click', guard(() => {
  const t = chosenTemplate();
  if (!validTemplate(t)) { message('罠の欄の「型」で、足す型を選んでください'); return; }
  // 日付は明日。今日より後の行があれば、最後の行の次の日（あとで欄で直す）。今日の分は「呼び出す」で替えればよいので、足したとたんに盤が替わらないようにする
  const sc = scheduleFromForm();
  let at = state.year * 168 + state.day + 1;
  for (const r of sc.rows) at = Math.max(at, r.year * 168 + r.day + 1);
  if (at >= 99 * 168) { message('これより後の日付には足せない'); return; }
  sc.rows.push({ year: Math.floor(at / 168), day: at % 168, name: t.name, traps: t.traps });
  putSchedule(sc);
}));

// ファイルへの書き出し・読み込み（仕様 17 の 7 節）：自分の型と予定表を 1 つの JSON にする。
// 形：{ app: 'astronoka-baboo', v: 1, templates: [型…], schedule: { on, rows } }
const FILE_APP = 'astronoka-baboo', FILE_VERSION = 1;
$('btn-export').addEventListener('click', guard(() => {
  const s = call('state').schedule;
  const data = { app: FILE_APP, v: FILE_VERSION, templates: myTemplates().filter(validTemplate), schedule: { on: s.on, rows: s.rows } };
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  a.href = URL.createObjectURL(blob);
  a.download = `baboo_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  message(`型 ${data.templates.length} 個と予定表 ${s.rows.length} 行を書き出した`, 'info');
}));
$('btn-import').addEventListener('click', () => { $('import-file').value = ''; $('import-file').click(); });
$('import-file').addEventListener('change', async () => {
  const f = $('import-file').files[0];
  if (!f) return;
  let d;
  try { d = JSON.parse(await f.text()); } catch { d = null; }
  guard(() => importData(d))();
});
function importData(d) {
  if (!d || d.app !== FILE_APP || typeof d.v !== 'number') { message('このツールで書き出したファイルではない'); return; }
  if (d.v > FILE_VERSION) { message('新しい版のツールで書き出したファイルなので読めない'); return; }
  const notes = [];
  let skipped = 0;
  // 型：名前ごとに足す。同じ名前で中身の違う型は、まとめて上書きしてよいか聞く。組み込みと同じ名前は飛ばす
  if (Array.isArray(d.templates) && d.templates.length) {
    const list = myTemplates();
    if (tplBroken) { notes.push('保存した型を読めないので、型は読み込まない'); }
    else {
      const key = (t) => JSON.stringify(t.traps.map((q) => [q.no, q.x, q.y, q.dir]));
      const incoming = d.templates.filter((t) => validTemplate(t) && !BUILTIN_TEMPLATES.some((b) => b.name === t.name));
      skipped += d.templates.length - incoming.length;
      const clash = incoming.filter((t) => list.some((u) => u && u.name === t.name && key(u) !== key(t)));
      const over = clash.length ? confirm(`同じ名前で中身の違う型が ${clash.length} 個ある（${clash.map((t) => t.name).join('、')}）。上書きしますか`) : false;
      let added = 0, replaced = 0;
      for (const t of incoming) {
        const c = { name: t.name, traps: t.traps.map(({ no, x, y, dir }) => ({ no, x, y, dir })) };
        const at = list.findIndex((u) => u && u.name === t.name);
        if (at < 0) { list.push(c); added++; } else if (key(list[at]) !== key(c) && over) { list[at] = c; replaced++; }
      }
      setMyTemplates(list);
      drawTemplates();
      notes.push(added || replaced ? `型を ${added} 個足した${replaced ? `（${replaced} 個は上書き）` : ''}` : '型は全部もうある');
    }
  }
  // 予定表：丸ごと替える。今の予定表に行があれば、替えてよいか聞く
  if (d.schedule && Array.isArray(d.schedule.rows)) {
    const rows = d.schedule.rows.filter(validRow).map(({ year, day, name, traps }) => ({ year, day, name: String(name || '?'), traps: traps.map(({ no, x, y, dir }) => ({ no, x, y, dir })) }));
    skipped += d.schedule.rows.length - rows.length;
    if (schedBroken) notes.push('保存した予定表を読めないので、予定表は読み込まない');
    else if (state.schedule.rows.length && !confirm(`今の予定表（${state.schedule.rows.length} 行）を、ファイルの予定表（${rows.length} 行）に替えますか`)) notes.push('予定表はそのまま');
    else { putSchedule({ on: !!d.schedule.on, rows }); notes.push(`予定表を ${rows.length} 行にした`); }
  }
  if (skipped) notes.push(`読めない型・行 ${skipped} 個は飛ばした`);
  message(notes.length ? `読み込んだ：${notes.join('。')}` : 'ファイルに型も予定表も無い', notes.length ? 'info' : 'warn');
}

$('opt-replace').addEventListener('change', guard(() => call('set_auto_replace', { on: $('opt-replace').checked })));

// 盤の操作
const board = $('board');
// 盤は狭い画面で縮めて出すので、出している大きさと描く大きさの比で読み替える
function cellOf(ev) {
  const r = board.getBoundingClientRect();
  const sx = board.width / r.width, sy = board.height / r.height;
  return [Math.floor(((ev.clientX - r.left) * sx) / CELL), Math.floor(((ev.clientY - r.top) * sy) / CELL)];
}
// マウス：左で置く、右で外す
function mouseDown(ev) {
  if (replay) { stopReplay(); drawBoard(); return; }
  const [x, y] = cellOf(ev);
  message('');
  try {
    if (ev.button === 2) {
      if (!call('remove', { x, y }).ok) message('そのマスに罠の中心が無い');
    } else {
      const r = call('place', { ...selectedTrap(), x, y });
      if (!r.ok) message(`置けない：${r.error}`);
      else if (r.warning) message(r.warning, 'warn');
    }
  } catch (e) { message(e.message); }
  refresh();
}

// タッチ（仕様 16 の 4 節）：触って離したときに 1 回の操作。動かしたら（スクロール）操作にしない
let touchStart = null;
let tapTrap = null; // 欄を出している罠
function closeTapMenu() {
  tapTrap = null;
  $('tap-menu').hidden = true;
  $('tap-menu').innerHTML = '';
}
function openTapMenu(t) {
  tapTrap = t;
  const el = $('tap-menu');
  el.innerHTML = `<span class="tap-name">${TRAP_NAMES[t.no]}（${t.x},${t.y}、向き ${DIR_NAMES[t.dir]}）</span>`
    + '<button id="tap-remove">外す</button><button id="tap-rotate">向きを回す</button><button id="tap-close">閉じる</button>';
  el.hidden = false;
  $('tap-remove').addEventListener('click', guard(() => { const p = tapTrap; closeTapMenu(); call('remove', { x: p.x, y: p.y }); }));
  $('tap-rotate').addEventListener('click', guard(() => {
    const p = tapTrap;
    call('remove', { x: p.x, y: p.y });
    const r = call('place', { no: p.no, x: p.x, y: p.y, dir: (p.dir + 1) % 4 });
    if (!r.ok) {
      call('place', p);
      message(`回せない：${r.error}`);
      return;
    }
    if (r.warning) message(r.warning, 'warn');
    const now = call('state').board.find((q) => q.x === p.x && q.y === p.y);
    if (now) openTapMenu(now); else closeTapMenu();
  }));
  $('tap-close').addEventListener('click', closeTapMenu);
}
function tap(ev) {
  if (replay) { stopReplay(); drawBoard(); return; }
  if (!state) return;
  const [x, y] = cellOf(ev);
  if (x < 0 || x >= W || y < 0 || y >= SHOW_H) return;
  message('');
  closeTapMenu();
  if (state.stopped) { message('成績付けのあとで止まっている間は、盤を替えられない'); return; }
  try {
    const on = state.board.find((t) => trapCells(t).some(([cx, cy]) => cx === x && cy === y));
    if (on) {
      openTapMenu(on);
    } else {
      const r = call('place', { ...selectedTrap(), x, y });
      if (!r.ok) message(`置けない：${r.error}`);
      else if (r.warning) message(r.warning, 'warn');
    }
  } catch (e) { message(e.message); }
  refresh();
}
board.addEventListener('pointerdown', (ev) => {
  if (ev.pointerType === 'mouse') { mouseDown(ev); return; }
  touchStart = [ev.clientX, ev.clientY, ev.pointerId];
});
board.addEventListener('pointerup', (ev) => {
  if (ev.pointerType === 'mouse' || !touchStart || touchStart[2] !== ev.pointerId) return;
  const moved = Math.hypot(ev.clientX - touchStart[0], ev.clientY - touchStart[1]);
  touchStart = null;
  if (moved < 10) tap(ev);
});
board.addEventListener('pointercancel', () => { touchStart = null; });
board.addEventListener('contextmenu', (ev) => ev.preventDefault());
// カーソルのマスに、選んでいる罠の形を出し、盤の右に置けるかと罠の名前を出す（マウスだけ）
board.addEventListener('pointermove', (ev) => {
  if (!state || ev.pointerType !== 'mouse') return;
  const [x, y] = cellOf(ev);
  if (hover && hover[0] === x && hover[1] === y) return;
  hover = (x >= 0 && x < W && y >= 0 && y < SHOW_H) ? [x, y] : null;
  if (!replay) drawBoard();
  showCursorInfo();
});
board.addEventListener('pointerleave', () => {
  if (!hover) return;
  hover = null;
  if (state && !replay) drawBoard();
  showCursorInfo();
});
// 盤の上のホイールで向きを回す（下へ回すと右回り、上へ回すと左回り）。ページはスクロールさせない
board.addEventListener('wheel', (ev) => {
  if (!state || replay || ev.deltaY === 0) return;
  ev.preventDefault();
  curDir = (curDir + (ev.deltaY > 0 ? 1 : 3)) % 4;
  trapChanged();
}, { passive: false });
function trapChanged() {
  showSelectedTrap();
  updatePlaceMap();
  if (state && !replay) drawBoard();
  showCursorInfo();
}
document.addEventListener('keydown', (ev) => {
  // 数や文字を打っている間は向きを回さない
  if (ev.target instanceof HTMLInputElement || ev.ctrlKey || ev.altKey || ev.metaKey) return;
  if (ev.key === 'r' || ev.key === 'R') {
    curDir = (curDir + (ev.shiftKey ? 3 : 1)) % 4;
    trapChanged();
  }
});

// ---------------------------------------------------------------- 千回試す（仕様 14）

// 行動の番号（仕様 07 の 10.1）を言葉の欄に：0 まっすぐ、1 跳び越す、2 まわり道、4 押す、5〜7 壊す
const ACT_COLS = ['まっすぐ', '跳び越す', 'まわり道', '押す', '壊す'];
function actCol(a) { return a <= 2 ? a : a === 4 ? 3 : 4; }
const absDay = (y, d) => y * 168 + d;
const dateOfAbs = (a) => shortDate(Math.floor(a / 168), a % 168);
const pct = (x, n) => (n ? `${Math.round((100 * x) / n)}%` : '―');

let trialJob = null;   // 回している千回 { workers, runs, n, ... }
let trialResult = null; // 出している結果

function targetDate() {
  return [Number($('to-year').value) - 1, (Number($('to-month').value) - 1) * 28 + Number($('to-day').value) - 1];
}

function startTrials() {
  if (trialJob) return;
  if (state.stopped) { message('成績付けのあとで止まっている間は試せない'); return; }
  const [ty, td] = targetDate();
  if (absDay(ty, td) <= absDay(state.year, state.day)) { message('突破率を計算するの日付が今日より前。日付を先にする'); return; }
  const n = Number($('trial-n').value);
  const scene = call('scene');
  // 並べる数：論理コアの数から 1 つ残し、4 まで
  const w = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
  const job = {
    scene, n, runs: [], doneWorkers: 0, workers: [], t0: performance.now(),
    from: [state.year, state.day], to: [ty, td],
    board: state.board.map(({ no, x, y, dir }) => ({ no, x, y, dir })), autoReplace: state.auto_replace,
    schedule: state.schedule.on ? state.schedule.rows.filter((q) => q.year * 168 + q.day > state.year * 168 + state.day).map((q) => ({ abs: q.year * 168 + q.day, name: q.name, empty: !q.traps.length })) : [],
    startEmpty: state.schedule.on && state.schedule.rows.some((q) => q.year * 168 + q.day === state.year * 168 + state.day && !q.traps.length),
  };
  trialJob = job;
  // i 回目の運は 種の元 base ＋ i。base は押すたびに取り直す
  job.base = Math.floor(Math.random() * 2 ** 40);
  const seeds = Array.from({ length: n }, (_, i) => job.base + i + 1);
  for (let k = 0; k < w; k++) {
    const part = seeds.filter((_, i) => i % w === k);
    const wk = new Worker('worker.js?v=65e9609497');
    wk.onmessage = (ev) => {
      if (trialJob !== job) return;
      const m = ev.data;
      if (m.error) { finishTrials(`試せなかった：${m.error}`); return; }
      if (m.runs) job.runs.push(...m.runs.map((r) => ({ ...r, i: r.seed - job.base })));
      if (m.done) job.doneWorkers++;
      $('trial-progress').textContent = `${job.runs.length} / ${n} 回`;
      if (job.doneWorkers === w) finishTrials();
    };
    wk.onerror = (e) => { if (trialJob === job) finishTrials(`試せなかった：${e.message}`); };
    wk.postMessage({ scene, seeds: part, year: ty, day: td });
    job.workers.push(wk);
  }
  $('btn-trials').disabled = true;
  $('btn-trials-stop').hidden = false;
  $('trial-progress').textContent = `0 / ${n} 回`;
}

function finishTrials(err) {
  const job = trialJob;
  if (!job) return;
  for (const wk of job.workers) wk.terminate();
  trialJob = null;
  $('btn-trials').disabled = false;
  $('btn-trials-stop').hidden = true;
  const sec = ((performance.now() - job.t0) / 1000).toFixed(1);
  if (err) { message(err); $('trial-progress').textContent = ''; return; }
  job.runs.sort((a, b) => a.i - b.i);
  const stopped = job.runs.length < job.n;
  $('trial-progress').textContent = `${job.runs.length} 回（${sec} 秒）${stopped ? '、途中で止めた' : ''}`;
  if (!job.runs.length) return;
  trialResult = job;
  drawTrials();
  showTab('trials');
}

// 1 本の初めて突破された日（無ければ null）。罠なしの晩（q[3]）は数えない
function firstBreach(r) {
  const x = r.nights.find((q) => q[2] > 0 && !q[3]);
  return x ? x[0] : null;
}

function drawTrials() {
  const job = trialResult;
  if (!job) return;
  const runs = job.runs, n = runs.length;
  const a0 = absDay(...job.from), a1 = absDay(...job.to);
  const firsts = runs.map(firstBreach);
  const broken = firsts.filter((x) => x !== null).sort((x, y) => x - y);
  const safe = n - broken.length;
  let html = `<div class="night-head">${shortDate(...job.from)} の朝から ${shortDate(...job.to)} の朝まで、${n} 回試行</div>`;
  if (job.schedule && job.schedule.length) html += `<div class="trial-note">予定表：${esc(job.schedule.map((q) => `${shortDate(Math.floor(q.abs / 168), q.abs % 168)} ${q.name}`).join('、'))}</div>`;

  // 1. 初めて突破されるまで
  html += '<h3>1. 初めて突破されるまで</h3>';
  if (broken.length) {
    const days = broken.map((x) => x - a0);
    const mean = days.reduce((s, x) => s + x, 0) / days.length;
    const med = broken[Math.floor((broken.length - 1) / 2)];
    html += `<div>突破された ${broken.length} 回（${pct(broken.length, n)}）。いちばん早い ${dateOfAbs(broken[0])}、真ん中 ${dateOfAbs(med)}、平均 ${mean.toFixed(1)} 日目</div>`;
  }
  html += `<div>最後まで無傷 <span class="${safe ? 'res-good' : ''}">${safe} 回（${pct(safe, n)}）</span></div>`;
  // 月の初めごとの突破率（その朝までに一度でも突破された回の割合）
  const marks = [];
  for (let a = Math.ceil(a0 / 28) * 28; a <= a1; a += 28) if (a > a0) marks.push(a);
  if (marks.length) {
    html += '<table class="trial-table"><tr><th>日付の朝</th>' + marks.map((a) => `<th>${dateOfAbs(a)}</th>`).join('') + '</tr>';
    html += '<tr><td>突破率</td>' + marks.map((a) => `<td>${pct(firsts.filter((x) => x !== null && x < a).length, n)}</td>`).join('') + '</tr></table>';
  }

  // 2. 突破率の図
  html += '<h3>2. 突破率</h3><canvas id="trial-chart" width="760" height="220"></canvas>';
  const bands = emptyBands(job, a0, a1);
  html += `<div class="trial-note">その日の朝までに一度でも突破された回の割合${job.schedule && job.schedule.length ? '。橙の点線は、予定表で型を替えた朝' : ''}${bands.length ? '。灰色の帯は罠なしの区切りで、その間の晩は突破に数えない' : ''}</div>`;

  // 3. 突破のされ方
  const byTrap = {};
  let noChoice = 0;
  for (const r of runs) {
    if (firstBreach(r) === null) continue;
    if (!r.acts.length) noChoice++;
    for (const [no, act, c] of r.acts) {
      const row = byTrap[no] || (byTrap[no] = [0, 0, 0, 0, 0]);
      row[actCol(act)] += c;
    }
  }
  html += '<h3>3. 突破のされ方</h3>';
  const rows = Object.entries(byTrap).sort((x, y) => Number(x[0]) - Number(y[0]));
  if (rows.length) {
    html += '<table class="trial-table"><tr><th>罠</th><th>選んだ回数</th>' + ACT_COLS.map((w) => `<th>${w}</th>`).join('') + '</tr>';
    for (const [no, row] of rows) {
      const tot = row.reduce((s, x) => s + x, 0);
      html += `<tr><td>${TRAP_NAMES[no]}</td><td>${tot}</td>` + row.map((x) => `<td>${x ? pct(x, tot) : ''}</td>`).join('') + '</tr>';
    }
    html += '</table>';
  }
  html += `<div class="trial-note">初めて突破された日の、畑に着いた本番の勝負で、罠の前で選んだ行動。${noChoice ? `罠の前で行動を選ばずに着いた回が ${noChoice}。` : ''}${broken.length ? '' : '突破された回が無い。'}</div>`;

  $('trials').innerHTML = html;
  drawTrialChart(job, firsts, a0, a1);
}

// 罠なしの区切り [始まり, 終わり) の並び。始まりの朝の置いた形と、予定表の行から決める
function emptyBands(job, a0, a1) {
  const out = [];
  let from = job.startEmpty ? a0 : null;
  for (const q of job.schedule || []) {
    if (q.abs <= a0 || q.abs > a1) continue;
    if (q.empty && from === null) from = q.abs;
    else if (!q.empty && from !== null) { out.push([from, q.abs]); from = null; }
  }
  if (from !== null) out.push([from, a1]);
  return out;
}

function drawTrialChart(job, firsts, a0, a1) {
  const cv = $('trial-chart');
  // 欄の幅に合わせる（760px まで）
  cv.width = Math.max(280, Math.min(760, $('trials').clientWidth - 4));
  const g = cv.getContext('2d');
  const L = 44, R = 12, T = 10, B = 26, Wd = cv.width - L - R, Ht = cv.height - T - B;
  const X = (a) => L + ((a - a0) / Math.max(1, a1 - a0)) * Wd, Y = (v) => T + (1 - v) * Ht;
  g.clearRect(0, 0, cv.width, cv.height);
  g.font = '11px sans-serif';
  g.strokeStyle = '#e2e6eb'; g.fillStyle = '#66727f'; g.lineWidth = 1;
  for (const v of [0, 0.25, 0.5, 0.75, 1]) {
    g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(L + Wd, Y(v)); g.stroke();
    g.textAlign = 'right'; g.fillText(`${v * 100}%`, L - 4, Y(v) + 4);
  }
  // 月の初めの目盛り。数が多いときは間引く
  const marks = [];
  for (let a = Math.ceil(a0 / 28) * 28; a <= a1; a += 28) marks.push(a);
  const step = Math.ceil(marks.length / 12);
  g.textAlign = 'center';
  marks.forEach((a, i) => {
    g.beginPath(); g.moveTo(X(a), T); g.lineTo(X(a), T + Ht); g.stroke();
    if (i % step === 0) g.fillText(a % 168 === 0 ? `${a / 168 + 1}年1/1` : `${Math.floor((a % 168) / 28) + 1}/1`, X(a), T + Ht + 16);
  });
  // 罠なしの区切り：灰色の帯
  g.fillStyle = 'rgba(120, 130, 140, 0.15)';
  for (const [s, e] of emptyBands(job, a0, a1)) g.fillRect(X(s), T, X(e) - X(s), Ht);
  // 予定表で型を替えた朝（仕様 17）：点線と型の名前
  g.save();
  g.strokeStyle = '#d9822b'; g.fillStyle = '#b8681c'; g.lineWidth = 1.5; g.setLineDash([4, 3]); g.textAlign = 'left';
  (job.schedule || []).filter((q) => q.abs > a0 && q.abs <= a1).forEach((q, i) => {
    g.beginPath(); g.moveTo(X(q.abs), T); g.lineTo(X(q.abs), T + Ht); g.stroke();
    g.fillText(q.name, X(q.abs) + 3, T + 12 + (i % 3) * 13);
  });
  g.restore();
  // 突破率：その日の朝までに一度でも突破された回
  g.strokeStyle = '#c0392b'; g.lineWidth = 2;
  g.beginPath();
  const n = job.runs.length;
  for (let a = a0; a <= a1; a++) {
    const v = firsts.filter((x) => x !== null && x < a).length / n;
    if (a === a0) g.moveTo(X(a), Y(v)); else g.lineTo(X(a), Y(v));
  }
  g.stroke();
}

$('btn-trials').addEventListener('click', guard(startTrials));
$('game-toggle').addEventListener('click', () => $('game-group').classList.toggle('open'));
$('btn-trials-stop').addEventListener('click', () => finishTrials());

// 狭い画面と広い画面を行き来したとき（仕様 16 の 1 節）
narrow.addEventListener('change', () => {
  applyDetail();
  renderNight();
  if (trialResult) drawTrials();
});

start();
