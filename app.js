// バブー戦の道具の画面。計算は WASM（crates/web）に JSON の命令を送って行う（仕様 11）
import { TRAP_NAMES, TRAP_SHORT, TRAP_ROWS, GROUPS, ACTIONS, GENE_SECTIONS, GENE_UNUSED, GENE_HELP, REASONS } from './names.js?v=b570bba17b';

const $ = (id) => document.getElementById(id);
const enc = new TextEncoder(), dec = new TextDecoder();
let wasm = null;
let TERRAIN = [], TRAPS = [], GENES = [];
let state = null;
let selected = 0;          // 集団の欄で選んだ席
let replay = null;         // 再生中の勝負 { frames, layout, i, timer }
let placeMap = [];         // 選んでいる罠と向きで、マスごとに中心に置けるか（"ok"・"over"・わけ）
let hover = null;          // カーソルのあるマス [x, y]
let curNo = 1, curDir = 2;  // 選んでいる罠と向き
let paths = null;          // 来た晩の経路 { visits: [{ frames, fit }], others: [{ frames, fit, slot }] }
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
  const bin = await fetch('baboo_web.wasm?v=b570bba17b').then((r) => r.arrayBuffer());
  wasm = (await WebAssembly.instantiate(bin, {})).instance;
  let text;
  try {
    const r = await fetch('gamedata.json?v=b570bba17b');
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
  message(skipQuiet());
  drawTemplates();
  drawScenes();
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
  $('date').textContent = `${dateText(state.year, state.day)} の朝`;
  if (state.switched) {
    const w = state.switched;
    $('date').insertAdjacentHTML('beforeend', `<span class="switched${w.ok ? '' : ' bad'}">予定表：${esc(w.name)}${w.ok ? '' : '（置けない罠があり、替えていない）'}</span>`);
  }
  drawSchedule();
  // 進めるボタンに今晩来る数を添える（朝に双眼鏡で覗くのと同じ）
  $('btn-night').textContent = state.tonight ? `次の日（${state.tonight} 匹来る）` : '次の日';
  $('btn-back').disabled = !state.mornings;
  showParents();
  const used = 1000 - state.power_left;
  $('power').innerHTML = `電力 ${used} / 1000` + (state.power_left < 0 ? ' <span class="over">上限を超えている</span>' : '');
  $('field-level').value = state.field_level;
  $('opt-replace').checked = state.auto_replace;
  updatePlaceMap();
  drawBoard();
  drawTonight();
  drawPop();
  drawDetail();
  showCursorInfo();
}

// ---------------------------------------------------------------- ふだんの表示と詳しい表示

// 狭い画面（仕様 16）。詳しく出す（遺伝子の書き換え）は出さず、外したものとして扱う。印の保存はそのまま
const narrow = window.matchMedia('(max-width: 760px)');
// 指で触る機器（案内の文を替える）
const touchy = window.matchMedia('(hover: none)');
let detailPref = localStorage.getItem('baboo-detail') === '1';
let detail = detailPref && !narrow.matches;
function applyDetail() {
  detail = detailPref && !narrow.matches;
  document.body.classList.toggle('detail', detail);
  $('opt-detail').checked = detailPref;
  if (!detail && (currentTab === 'pop' || currentTab === 'parents')) showTab('night');
}

// 行動の言い方。ふだんの表示は言葉で出す
const ACT_WORDS = { 直進: 'まっすぐ', 跳越: '跳び越す', 迂回: 'まわり道', 破壊: '壊す', 押し: '押す' };
// 因子群の呼び名（GROUPS と同じ並び）
const GROUP_WORDS = ['落とし穴', 'ジャンプ台', 'ぐるぐる台', '捕まえる罠', '怪光線', 'パンチング', 'ビリビリ', 'その他'];

// 今日来るバブー：来る個体だけを並べ、因子群ごとに選ぶ行動を出す
function drawTonight() {
  const n = state.tonight || 0;
  if (!n) { $('tonight-list').innerHTML = '<p class="empty">今日は来ない</p>'; return; }
  let html = `<table class="tonight-table"><tr><th></th>${GROUPS.map(([, full], i) => `<th title="${full}">${GROUP_WORDS[i]}</th>`).join('')}</tr>`;
  for (const p of state.pop.slice(0, n)) {
    const acts = GROUPS.map(([, , m]) => {
      const a = actionPick(p.values, m);
      return a.length === 1 ? `<td class="a-${a[0]}">${ACT_WORDS[a[0]]}</td>` : `<td title="同じ値。乱数で決まる">${a.map((x) => ACT_WORDS[x]).join('か')}</td>`;
    }).join('');
    html += `<tr><th>${p.slot + 1} 匹目</th>${acts}</tr>`;
  }
  html += '</table>';
  if (state.parents.some((s) => s < n)) html += '<p class="empty">書き換えたいときは「詳しく出す」の次の親のタブで</p>';
  $('tonight-list').innerHTML = html;
}

// 1 匹の終わり方を言葉で
function endWords(f) {
  if (f.state === 6) return ['突破', '畑に着いた', 'res-bad'];
  if (f.reason === 9) return ['撃退', '川流れ', 'res-good'];
  return ['撃退', REASONS[f.reason] || '', 'res-good'];
}
function nightWords(s) {
  if (!s.ate) return ['撃退した', 'res-good'];
  return [s.ate === s.count ? '突破された' : `${s.count} 匹中 ${s.ate} 匹に突破された`, 'res-bad'];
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
  if (state.shadows.some((t) => t.x === x && t.y === y)) return;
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
    el.innerHTML = touchy.matches ? '<span class="hint">マスをタップすると、選んだ罠を置く。罠をタップすると、外す・回す</span>'
      : '<span class="hint">盤のマスにカーソルを乗せると、選んだ罠を置けるかと、そこにある罠が出る</span>';
    return;
  }
  const [x, y] = hover;
  const parts = [`(${x},${y})`];
  if (editing()) {
    if (state.shadows.some((t) => t.x === x && t.y === y)) parts.push('<span class="ok">消えた罠：クリックで置き直す</span>');
    else {
      const r = placeMap[y * W + x];
      const { no, dir } = selectedTrap();
      const what = `${no} ${TRAP_NAMES[no]}・向き ${dir} ${DIR_NAMES[dir]}`;
      if (r === 'ok') parts.push(`<span class="ok">${what} を置ける</span>`);
      else if (r === 'over') parts.push(`<span class="warn">${what} を置けるが、電力の上限を超える</span>`);
      else if (r) parts.push(`<span class="ng">${what} は置けない：${r}</span>`);
    }
  }
  const traps = replay ? replay.layout : state.board.concat(state.shadows);
  const on = traps.find((t) => trapCells(t).some(([cx, cy]) => cx === x && cy === y));
  if (on) parts.push(`ここの罠：${on.no} ${TRAP_NAMES[on.no]}（中心 ${on.x},${on.y}、向き ${on.dir} ${DIR_NAMES[on.dir]}）`);
  el.innerHTML = parts.join('　');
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
    const f = replay.frames[replay.i];
    if (f) {
      const [x, y, z, head, st] = f;
      g.fillStyle = '#d33';
      g.beginPath();
      g.arc(x * CELL + CELL / 2, y * CELL + CELL / 2 - Math.min(z, 60) / 4, 11, 0, 7);
      g.fill();
      g.fillStyle = '#fff';
      g.font = '10px sans-serif';
      g.textAlign = 'center';
      g.fillText(`${st}`, x * CELL + CELL / 2, y * CELL + CELL / 2 + 4);
      // 通った道
      g.strokeStyle = 'rgba(200,0,0,0.4)';
      g.beginPath();
      replay.frames.slice(0, replay.i + 1).forEach(([px, py], k) => {
        const X = px * CELL + CELL / 2, Y = py * CELL + CELL / 2;
        if (k === 0) g.moveTo(X, Y); else g.lineTo(X, Y);
      });
      g.stroke();
    }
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
  let html = `<tr><th>席</th><th>番号</th><th title="ビットが多い初めの個体と、その割合（2 番目まで）">血筋</th><th>成績</th>${groups}</tr>`;
  for (const p of state.pop) {
    // 血筋：ビットがいちばん多い初めの個体と、2 番目（いれば）
    const order = p.shares.map((c, k) => [c, k]).filter(([c]) => c > 0).sort((x, y) => y[0] - x[0] || x[1] - y[1]);
    const line = order.slice(0, 2).map(([c, k]) => `${k}（${Math.round((c / 528) * 100)}%）`).join('・');
    const acts = GROUPS.map(([, , m]) => {
      const a = actionPick(p.values, m);
      return a.length === 1 ? `<td class="a-${a[0]}">${ACT_WORDS[a[0]]}</td>` : `<td title="同じ値。乱数で決まる">${a.map((x) => ACT_WORDS[x]).join('か')}</td>`;
    }).join('');
    const cls = [p.slot === selected ? 'sel' : '', state.parents.includes(p.slot) ? 'parent' : ''].join(' ');
    const come = p.slot < (state.tonight || 0) ? `<span class="come" title="今日 ${p.slot + 1} 匹目に来る">来る</span>` : '';
    html += `<tr class="${cls}" data-slot="${p.slot}"><td>${p.slot + 1}${come}</td><td>${p.id}</td><td>${line}</td><td>${p.fitness}</td>${acts}</tr>`;
  }
  t.innerHTML = html;
  t.querySelectorAll('tr[data-slot]').forEach((tr) => tr.addEventListener('click', () => { selected = Number(tr.dataset.slot); drawPop(); drawDetail(); }));
}

// 遺伝子の欄：意味の塊に分ける（仕様 11 の 9 節）
function drawDetail() {
  const p = state.pop[selected];
  if (!p) return;
  const val = (k) => Math.floor(p.values[k]);
  const cell = ([k, label]) => `<span title="${GENE_HELP[k] || ''}（表の名前 ${GENES[k].name.trim()}、${GENES[k].min}〜${GENES[k].max}）"><b>${label || GENES[k].name.trim()}</b>${val(k)}</span>`;
  // 罠の前の行動
  let act = `<table class="act-table"><tr><th>因子群</th>${ACTIONS.map((a) => `<th class="a-${a}">${ACT_WORDS[a]}</th>`).join('')}</tr>`;
  for (const [gi, [, full, m]] of GROUPS.entries()) {
    const pick = actionPick(p.values, m);
    act += `<tr><td title="${full}">${GROUP_WORDS[gi]}</td>`;
    for (const a of ACTIONS) {
      const e = m.find(([, b]) => b === a);
      if (!e) { act += '<td class="none">―</td>'; continue; }
      const cls = pick.includes(a) ? (pick.length > 1 ? 'tie' : 'pick') : '';
      act += `<td class="${cls}" title="${pick.includes(a) ? (pick.length > 1 ? '同じ値。乱数で決まる' : 'これを選ぶ') : ''}（表の名前 ${GENES[e[0]].name}）">${val(e[0])}</td>`;
    }
    act += '</tr>';
  }
  act += '</table>';
  let html = `<h2>席 ${selected + 1}（番号 ${p.id}）の遺伝子</h2>`;
  html += `<h3>罠の前の行動（色の欄を選ぶ。名前に乗せると説明）</h3>${act}`;
  for (const [title, list] of GENE_SECTIONS) html += `<h3>${title}</h3><div class="genes">${list.map(cell).join('')}</div>`;
  html += `<details class="unused"><summary>効かない遺伝子（${GENE_UNUSED.length} 本）</summary><div class="genes">${GENE_UNUSED.map((k) => cell([k])).join('')}</div></details>`;
  $('detail').innerHTML = html;
}

// ---------------------------------------------------------------- 切り替え（タブ）

let currentTab = 'night';
function showTab(name) {
  currentTab = name;
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  for (const n of ['night', 'tonight', 'pop', 'history', 'parents', 'trials']) $(`pane-${n}`).hidden = n !== name;
}
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

// ---------------------------------------------------------------- 経路

// 来た晩の経路を集める：来たバブーは本番の勝負、来なかったバブー（来た個体でない席）は試しの勝負（仕様 11 の 9 節）
function loadPaths(s) {
  const came = new Set(s.picks.map((q) => q.slot));
  const visits = s.honban.map((h) => { const b = call('battle', { kind: 'honban', i: h.i }); return { frames: b.frames, fit: b.fit }; });
  const others = s.trials.filter((b) => !came.has(b.slot))
    .map((b) => { const r = call('battle', { kind: 'trial', i: b.i }); return { frames: r.frames, fit: r.fit, slot: b.slot }; });
  return { visits, others };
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

function drawPaths(g) {
  g.save();
  // 来なかったバブー：薄い細い線。重なりを少しずらす
  for (const p of paths.others) {
    const off = ((p.slot % 7) - 3) * 1.5;
    drawPath(g, p.frames, `hsla(${(p.slot * 67) % 360},55%,45%,0.5)`, 2, off);
    drawEnd(g, p.frames, p.fit, 3.5, off);
  }
  // 来たバブー：濃い太い線
  const cols = ['rgba(90,40,140,0.85)', 'rgba(10,110,80,0.85)', 'rgba(140,90,0,0.85)'];
  paths.visits.forEach((p, k) => {
    drawPath(g, p.frames, cols[k % 3], 4, 0);
    drawEnd(g, p.frames, p.fit, 6.5, 0);
  });
  g.restore();
}

// ---------------------------------------------------------------- 晩

const history = [];

let lastSummary = null;
function showSummary(s) {
  lastSummary = s;
  if (!s) { paths = null; $('night').innerHTML = '<p class="empty">まだ 1 日を終えていない。盤の上の「次の日」で進める</p>'; return; }
  try { paths = loadPaths(s); } catch (e) { paths = null; message(`経路を読めない：${e.message}`); }
  showTab('night');
  const [head, headCls] = nightWords(s);
  // ふだんの表示：来た 1 匹ごとに 1 行。押すと再生
  let simple = `<div class="night-head">${dateText(s.year, s.day)}：<span class="${headCls}">${head}</span></div>`;
  for (const h of s.honban) {
    const [w, why, cls] = endWords(h.fit);
    simple += `<div class="list-item" data-kind="honban" data-i="${h.i}">${h.i + 1} 匹目：<span class="${cls}">${w}</span>（${why}）</div>`;
  }
  if (!detail) {
    $('night').innerHTML = simple + '<p class="empty">行を押すと盤で再生する</p>';
    $('night').querySelectorAll('.list-item').forEach((el) => el.addEventListener('click', () => startReplay(el.dataset.kind, Number(el.dataset.i), s)));
    return;
  }
  const pick = (q) => `席${q.slot + 1}・種類${q.variant}・形${q.shape}・大きさ${q.size}`;
  let html = `<div class="night-head">${dateText(s.year, s.day)}：来た ${s.count} 匹、<span class="${s.ate ? 'ate' : ''}">畑に着いた ${s.ate} 匹</span></div>`;
  html += `<div>来た個体：${s.picks.map(pick).join('、')}</div>`;
  if (s.removed.length) html += `<div>片付けで消えた罠：${s.removed.map((t) => `${t.no} ${TRAP_NAMES[t.no]}（${t.x},${t.y}）`).join('、')}</div>`;
  html += '<h2>本番</h2>';
  for (const h of s.honban) {
    const f = h.fit;
    const ate = f.state === 6;
    html += `<div class="list-item" data-kind="honban" data-i="${h.i}"><span class="${ate ? 'ate' : ''}">${h.i + 1} 匹目（番号 ${h.id ?? '?'}）：成績 ${f.fitness}${ate ? '、畑に着いた' : ''}</span>　届いた点 ${f.reach}・受けた値 ${f.damage}・${REASONS[f.reason] || ''}</div>`;
  }
  html += '<h2>成績付け</h2>';
  html += s.trials.map((b) => `<div class="list-item" data-kind="trial" data-i="${b.i}">席 ${b.slot + 1}（番号 ${b.id}）：${b.fitness}</div>`).join('');
  html += '<h2>子</h2>';
  html += s.children.map((b) => `<div class="list-item" data-kind="child" data-i="${b.i}">番号 ${b.id}（親 ${b.parents ? b.parents.join('・') : '?'}）：${b.fitness}</div>`).join('') || '<div>なし（親と同じ子は捨てる）</div>';
  $('night').innerHTML = html;
  $('night').querySelectorAll('.list-item').forEach((el) => el.addEventListener('click', () => startReplay(el.dataset.kind, Number(el.dataset.i), s)));
}

function addHistory(s) {
  history.unshift(s);
  drawHistory();
}
function drawHistory() {
  const broke = history.filter((h) => h.ate).length;
  const head = history.length ? `<div class="night-head">来た日 ${history.length}、うち突破された日 <span class="${broke ? 'res-bad' : 'res-good'}">${broke}</span></div>` : '';
  $('history').innerHTML = head + history.slice(0, 300).map((h) => {
    const [w, cls] = nightWords(h);
    return `<div class="list-item">${dateText(h.year, h.day)}：<span class="${cls}">${w}</span>${detail ? `（来た ${h.count}、着いた ${h.ate}）` : ''}</div>`;
  }).join('');
}

function startReplay(kind, i, s) {
  stopReplay();
  let b;
  try { b = call('battle', { kind, i }); } catch (e) { message(e.message); return; }
  // 狭い画面では結果の欄が盤より下にあるので、盤が見えるところまで動かす（仕様 16）
  if (narrow.matches) $('board').scrollIntoView({ block: 'center', behavior: 'smooth' });
  // 試し・子の勝負は晩の初めの配置で戦う。本番の 1 匹目の前の配置がそれにあたる
  let layout = b.layout;
  if (!layout) { try { layout = call('battle', { kind: 'honban', i: 0 }).layout; } catch { layout = state.board; } }
  replay = { frames: b.frames, layout, i: 0 };
  const f = b.fit;
  $('replay-info').textContent = `再生中：${kind === 'honban' ? '本番' : kind === 'trial' ? '成績付け' : '子'}（番号 ${b.id}）　成績 ${f.fitness}、届いた点 ${f.reach}、受けた値 ${f.damage}、${REASONS[f.reason] || ''}、${b.frames.length} コマ（盤をクリックで止める）`;
  replay.timer = setInterval(() => {
    replay.i += 1;
    if (replay.i >= replay.frames.length) { clearInterval(replay.timer); replay.i = replay.frames.length - 1; }
    drawBoard();
  }, 30);
  drawBoard();
}

function stopReplay() {
  if (replay) clearInterval(replay.timer);
  replay = null;
  $('replay-info').textContent = '';
}

// 書き換える遺伝子の選び（席ごと）。描き直しても残す
const parentPick = {};

// 次の親：子を作るときの 1 世代目の親（席 0・1）を朝に書き換える
function showParents() {
  const box = $('parents');
  const opts = GENES.map((g) => `<option value="${g.k}">${g.k} ${g.name}</option>`).join('');
  const row = (slot) => `<div>席 ${slot + 1}（番号 ${state.pop[slot].id}、成績 ${state.pop[slot].fitness}）
    <select class="pg" data-slot="${slot}">${opts}</select> <select class="pv" data-slot="${slot}"></select>
    <button class="pa" data-slot="${slot}">書き換える</button></div>`;
  box.innerHTML = `<div class="parents-box"><h2>次の親</h2>
    <div>次に来た日に子を作るときの 1 世代目の親は、席 1・2（前に来た日に並べた 1 位・2 位）。2 世代目からは、子を入れて並べ替えたあとの上位 2 体が親になる</div>
    <div>席 1・2 は今日の本番で先に来る個体でもある。書き換えると、本番・成績付け・子のすべてにその中身で出る</div>
    ${row(state.parents[0])}${row(state.parents[1])}</div>`;
  box.querySelectorAll('.pg').forEach((s) => { if (parentPick[s.dataset.slot] !== undefined) s.value = parentPick[s.dataset.slot]; });
  const fill = (slot) => {
    const k = Number(box.querySelector(`.pg[data-slot="${slot}"]`).value);
    const cur = state.pop[slot].values[k];
    const ch = call('gene_choices', { k });
    ch.sort((a, b) => a[1] - b[1]);
    const sel = box.querySelector(`.pv[data-slot="${slot}"]`);
    let near = ch[0];
    for (const c of ch) if (Math.abs(c[1] - cur) < Math.abs(near[1] - cur)) near = c;
    sel.innerHTML = ch.map(([bits, v]) => `<option value="${bits}" ${bits === near[0] ? 'selected' : ''}>${v.toFixed(2)}</option>`).join('');
  };
  box.querySelectorAll('.pg').forEach((s) => { s.addEventListener('change', () => { parentPick[s.dataset.slot] = s.value; fill(Number(s.dataset.slot)); }); fill(Number(s.dataset.slot)); });
  box.querySelectorAll('.pa').forEach((b) => b.addEventListener('click', () => {
    const slot = Number(b.dataset.slot);
    const k = Number(box.querySelector(`.pg[data-slot="${slot}"]`).value);
    const bits = Number(box.querySelector(`.pv[data-slot="${slot}"]`).value);
    call('set_gene_bits', { slot, k, bits });
    refresh();
    message(`席 ${slot + 1} の ${GENES[k].name} を書き換えた`, 'info');
  }));
}

// 来ない日は止まらない：今日が来ない日なら、来ない日を飛ばして次に来る日の朝まで進める。
// 飛ばした日は知らせない。400 日進めても来ないときだけ、その文を返す
function skipQuiet() {
  for (let k = 0; k < 400; k++) {
    if (call('state').tonight) return '';
    call('evening', { stop: false });
  }
  return call('state').tonight ? '' : '400 日進めても来なかった';
}

// 進めるボタン：今晩を進め、来ない日を飛ばして次に来る日の朝で止まる。日付まで進めたあとの来ない日の朝なら、飛ばすだけ
function advance() {
  paths = null;
  if (!state.tonight) { message(skipQuiet()); return; }
  const r = call('evening', { stop: false });
  const n = r.summary;
  showSummary(n);
  addHistory(n);
  // 晩の結果は、撃退したか突破されたかだけを出す
  if (!n.ate) message('撃退した', 'good');
  else message(n.ate === n.count ? '突破された' : `${n.count} 匹中 ${n.ate} 匹に突破された`, 'bad');
  const err = skipQuiet();
  if (err) message(err);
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
  const tab = currentTab;
  applyDetail();
  if (lastSummary) showSummary(lastSummary);
  drawHistory();
  showTab(detail || (tab !== 'pop' && tab !== 'parents') ? tab : 'night');
});
$('btn-until').addEventListener('click', guard(() => {
  const y = Number($('to-year').value) - 1, d = (Number($('to-month').value) - 1) * 28 + Number($('to-day').value) - 1;
  const r = call('run_until', { year: y, day: d, stop_on_ate: $('opt-ate').checked });
  if (!r.nights.length) { message('進める日が無い（もうその日の朝を過ぎている）', 'info'); return; }
  paths = null;
  for (const n of r.nights) addHistory({ ...n });
  const last = r.nights[r.nights.length - 1];
  const broke = r.nights.filter((n) => n.ate).length;
  if ($('opt-ate').checked && last && last.ate) message(`来た日を ${r.nights.length} 回進めた。${shortDate(last.year, last.day)} に突破されて止めた`, 'bad');
  else message(`来た日を ${r.nights.length} 回進めた（突破された日 ${broke}）`, broke ? 'bad' : 'info');
  // 日付まで進めた間は勝負の記録を残さないので、晩の結果は出せない。来た晩の一覧を見せる
  $('night').innerHTML = '<p class="empty">日付まで進めた間の来た日は、来た日の一覧に出している（勝負の記録は残さない）</p>';
  showTab('history');
}));
$('btn-new').addEventListener('click', () => {
  stopReplay();
  message('');
  call('new_game', { seed: gameSeed() });
  call('set_record', { on: true });
  history.length = 0;
  $('history').innerHTML = '';
  showSummary(null);
  message(skipQuiet());
  refresh();
});
// 戻る（仕様 13）：1 つ前の来る日の朝へ。来た晩の一覧も、その朝より後を消す
$('btn-back').addEventListener('click', guard(() => {
  const reroll = $('opt-reroll').checked ? 1 + Math.floor(Math.random() * 2 ** 52) : null;
  const r = call('back', reroll === null ? {} : { reroll });
  if (!r.ok) { message('これより前の朝には戻れない', 'info'); return; }
  history.splice(0, Math.max(0, history.length - r.mornings));
  drawHistory();
  showSummary(null);
  let text = `${shortDate(r.year, r.day)} の朝に戻った`;
  if (reroll !== null) text += call('state').tonight ? '（運を振り直した）' : '（運を振り直した。今日は来ない）';
  message(text, 'info');
}));

// 型（仕様 12）：罠の置き方に名前を付けて残し、呼び出す。自分の型はブラウザに保存する
const BUILTIN_TEMPLATES = [
  { name: 'ピートの初期配置', traps: [
    { no: 38, x: 5, y: 3, dir: 1 }, { no: 18, x: 5, y: 5, dir: 3 },
    { no: 24, x: 5, y: 7, dir: 2 }, { no: 25, x: 7, y: 7, dir: 2 },
  ] },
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
  }).join('') || '<span class="sched-note">行が無い。「行を足す」で、下の「型」で選んでいる型の行を足す（日付は明日か、最後の行の次の日）</span>';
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

$('btn-restore').addEventListener('click', guard(() => { const r = call('restore_all'); message(`${r.restored} 個置き直した`, 'info'); }));
$('field-level').addEventListener('change', guard(() => call('set_field_level', { n: Number($('field-level').value) })));
$('opt-replace').addEventListener('change', guard(() => call('set_auto_replace', { on: $('opt-replace').checked })));

// 盤の操作
const board = $('board');
// 盤は狭い画面で縮めて出すので、出している大きさと描く大きさの比で読み替える
function cellOf(ev) {
  const r = board.getBoundingClientRect();
  const sx = board.width / r.width, sy = board.height / r.height;
  return [Math.floor(((ev.clientX - r.left) * sx) / CELL), Math.floor(((ev.clientY - r.top) * sy) / CELL)];
}
// マウス：左で置く（影なら置き直す）、右で外す
function mouseDown(ev) {
  if (replay) { stopReplay(); drawBoard(); return; }
  const [x, y] = cellOf(ev);
  message('');
  try {
    if (ev.button === 2) {
      if (!call('remove', { x, y }).ok) message('そのマスに罠の中心が無い');
    } else {
      const sh = state.shadows.find((t) => t.x === x && t.y === y);
      if (sh) {
        const r = call('restore_shadow', sh);
        if (!r.ok) message(`置き直せない：${r.error}`);
      } else {
        const r = call('place', { ...selectedTrap(), x, y });
        if (!r.ok) message(`置けない：${r.error}`);
        else if (r.warning) message(r.warning, 'warn');
      }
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
    const sh = state.shadows.find((t) => t.x === x && t.y === y);
    const on = state.board.find((t) => trapCells(t).some(([cx, cy]) => cx === x && cy === y));
    if (sh) {
      const r = call('restore_shadow', sh);
      if (!r.ok) message(`置き直せない：${r.error}`);
    } else if (on) {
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
  if (absDay(ty, td) <= absDay(state.year, state.day)) { message('上の日付が今日より前。「まとめて進める」の日付を先にする'); return; }
  const n = Number($('trial-n').value);
  const scene = call('scene');
  // 並べる数：論理コアの数から 1 つ残し、4 まで
  const w = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
  const job = {
    scene, n, runs: [], doneWorkers: 0, workers: [], t0: performance.now(),
    from: [state.year, state.day], to: [ty, td],
    board: state.board.map(({ no, x, y, dir }) => ({ no, x, y, dir })), autoReplace: state.auto_replace,
    schedule: state.schedule.on ? state.schedule.rows.filter((q) => q.year * 168 + q.day > state.year * 168 + state.day).map((q) => ({ abs: q.year * 168 + q.day, name: q.name })) : [],
  };
  trialJob = job;
  // i 回目の運は 種の元 base ＋ i。運を固定するときは base 0（i 回目はいつも種 i）、外すと押すたびに取り直す
  job.base = $('opt-trial-fixed').checked ? 0 : Math.floor(Math.random() * 2 ** 40);
  const seeds = Array.from({ length: n }, (_, i) => job.base + i + 1);
  for (let k = 0; k < w; k++) {
    const part = seeds.filter((_, i) => i % w === k);
    const wk = new Worker('worker.js?v=b570bba17b');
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

// 1 本の初めて突破された日（無ければ null）
function firstBreach(r) {
  const x = r.nights.find((q) => q[2] > 0);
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
  const boardText = job.board.length ? job.board.map((t) => `${TRAP_NAMES[t.no]}（${t.x},${t.y}）`).join('、') : '罠なし';
  let html = `<div class="night-head">${shortDate(...job.from)} の朝から ${shortDate(...job.to)} の朝まで、運だけを替えて ${n} 回</div>`;
  html += `<div class="trial-note">盤：${boardText}。毎朝置き直す：${job.autoReplace ? 'あり' : 'なし'}</div>`;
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
  // 月の初めごとの無傷の率
  const marks = [];
  for (let a = Math.ceil(a0 / 28) * 28; a <= a1; a += 28) if (a > a0) marks.push(a);
  if (marks.length) {
    html += '<table class="trial-table"><tr><th>日付の朝</th>' + marks.map((a) => `<th>${dateOfAbs(a)}</th>`).join('') + '</tr>';
    html += '<tr><td>無傷の率</td>' + marks.map((a) => `<td>${pct(firsts.filter((x) => x === null || x >= a).length, n)}</td>`).join('') + '</tr></table>';
  }

  // 2. 無傷の率の図
  html += '<h3>2. 無傷の率</h3><canvas id="trial-chart" width="760" height="220"></canvas>';
  html += `<div class="trial-note">その日の朝までに一度も突破されていない回の割合${job.schedule && job.schedule.length ? '。橙の点線は、予定表で型を替えた朝' : ''}</div>`;

  // 3. 残った血筋
  const lines = {};
  for (const r of runs) {
    const set = [...new Set(r.founders)];
    const k = set.length === 1 ? `${set[0]} 番` : 'まざり';
    lines[k] = (lines[k] || 0) + 1;
  }
  html += `<h3>3. ${shortDate(...job.to)} の朝に群れに残った血筋</h3>`;
  html += '<div class="trial-bars">' + Object.entries(lines).sort((x, y) => y[1] - x[1]).map(([k, c]) =>
    `<div class="bar-row"><span class="bar-name">${k}</span><span class="bar" style="width:${(300 * c) / n}px"></span><span>${c} 回（${pct(c, n)}）</span></div>`).join('') + '</div>';
  html += '<div class="trial-note">18 体がみな同じ初めの個体の血筋なら、その番号。2 つ以上がいれば、まざり</div>';

  // 4. 突破の仕方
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
  html += '<h3>4. 突破の仕方</h3>';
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

  // 5. 1 回分を開く
  const pick = [];
  if (broken.length) {
    const at = (x) => runs[firsts.indexOf(x)];
    pick.push(['いちばん早く突破された回', at(broken[0])]);
    pick.push(['真ん中の日に突破された回', at(broken[Math.floor((broken.length - 1) / 2)])]);
    pick.push(['いちばん遅く突破された回', at(broken[broken.length - 1])]);
  }
  if (safe) pick.push(['最後まで無傷だった回', runs[firsts.indexOf(null)]]);
  html += '<h3>5. 1 回分を開く</h3><div class="trial-note">その回の運で、試した朝に戻る。「次の日」や「まとめて進める」で同じ道をたどる。戻るは使えなくなる</div>';
  html += pick.map(([w, r]) => {
    const f = firstBreach(r);
    return `<div class="list-item trial-open" data-i="${r.i}">${w}：${r.i} 回目（${f === null ? '無傷' : `${dateOfAbs(f)} に突破`}）</div>`;
  }).join('');
  html += `<div class="row small">回目を選んで開く <input type="number" id="trial-seed" min="1" max="${job.n}" value="1" style="width:6em"> <button id="btn-trial-open">開く</button></div>`;
  $('trials').innerHTML = html;
  drawTrialChart(job, firsts, a0, a1);
  $('trials').querySelectorAll('.trial-open').forEach((el) => el.addEventListener('click', guard(() => openTrial(Number(el.dataset.i)))));
  $('btn-trial-open').addEventListener('click', guard(() => openTrial(Number($('trial-seed').value))));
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
  // 予定表で型を替えた朝（仕様 17）：点線と型の名前
  g.save();
  g.strokeStyle = '#d9822b'; g.fillStyle = '#b8681c'; g.lineWidth = 1.5; g.setLineDash([4, 3]); g.textAlign = 'left';
  (job.schedule || []).filter((q) => q.abs > a0 && q.abs <= a1).forEach((q, i) => {
    g.beginPath(); g.moveTo(X(q.abs), T); g.lineTo(X(q.abs), T + Ht); g.stroke();
    g.fillText(q.name, X(q.abs) + 3, T + 12 + (i % 3) * 13);
  });
  g.restore();
  // 無傷の率：その日の朝までに突破されていない回
  g.strokeStyle = '#1f8a4c'; g.lineWidth = 2;
  g.beginPath();
  const n = job.runs.length;
  for (let a = a0; a <= a1; a++) {
    const v = firsts.filter((x) => x === null || x >= a).length / n;
    if (a === a0) g.moveTo(X(a), Y(v)); else g.lineTo(X(a), Y(v));
  }
  g.stroke();
}

// 1 回分を開く：試した朝の場面を呼び出し、その回の運にする
function openTrial(i) {
  const job = trialResult;
  if (!job || !(i >= 1 && i <= job.n)) { message('その回目は無い'); return; }
  if (state.stopped) { message('成績付けのあとで止まっている間は開けない'); return; }
  call('load_scene', { scene: job.scene });
  call('reroll', { seed: job.base + i });
  call('set_record', { on: true });
  history.length = 0;
  drawHistory();
  showSummary(null);
  const err = skipQuiet();
  const r = job.runs.find((q) => q.i === i);
  const f = r ? firstBreach(r) : null;
  message(err || `${i} 回目の運で ${shortDate(...job.from)} の朝に戻した${r ? `（${f === null ? '最後まで無傷' : `${dateOfAbs(f)} に突破される`}）` : ''}`, 'info');
}

$('btn-trials').addEventListener('click', guard(startTrials));
$('game-toggle').addEventListener('click', () => $('game-group').classList.toggle('open'));
$('btn-trials-stop').addEventListener('click', () => finishTrials());

// ---------------------------------------------------------------- 場面の保存（仕様 15）

// 保存の形：{ v: 1, list: [{ name, year, day, saved, scene }] }。scene は WASM の場面の JSON（中に自分の版を持つ）。
// 中身が丸ごと読めないときは、上書きして消さないよう保存を止める（型と同じ）
const SCENE_KEY = 'baboo-scenes', SCENE_LIST_VERSION = 1;
let sceneBroken = false;
function myScenes() {
  sceneBroken = false;
  const text = localStorage.getItem(SCENE_KEY);
  if (!text) return [];
  try {
    const d = JSON.parse(text);
    if (d && d.v === SCENE_LIST_VERSION && Array.isArray(d.list)) return d.list;
  } catch { /* 下で知らせる */ }
  sceneBroken = true;
  return [];
}
function setMyScenes(list) { localStorage.setItem(SCENE_KEY, JSON.stringify({ v: SCENE_LIST_VERSION, list })); }
function drawScenes(select) {
  const esc = (t) => t.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const list = myScenes();
  $('scene').innerHTML = list.length
    ? list.map((s, i) => `<option value="${i}">${esc(String(s.name))}（${shortDate(s.year, s.day)}）</option>`).join('')
    : '<option value="">（保存した場面は無い）</option>';
  if (select !== undefined) $('scene').value = String(select);
  const has = list.length > 0;
  $('btn-scene-load').disabled = !has;
  $('btn-scene-del').disabled = !has;
  if (sceneBroken) message('保存した場面を読めない。場面の保存と消すは止めている', 'warn');
}
$('btn-scene-save').addEventListener('click', guard(() => {
  if (state.stopped) { message('成績付けのあとで止まっている間は保存できない'); return; }
  const list = myScenes();
  if (sceneBroken) { message('保存した場面を読めないので、上書きしないよう保存を止めている'); return; }
  const name = (prompt('場面の名前', `${shortDate(state.year, state.day)} の場面`) || '').trim();
  if (!name) return;
  const at = list.findIndex((s) => s && s.name === name);
  if (at >= 0 && !confirm(`「${name}」はもうある。上書きしますか`)) return;
  const s = { name, year: state.year, day: state.day, saved: new Date().toISOString(), scene: call('scene') };
  if (at >= 0) list[at] = s; else list.push(s);
  try { setMyScenes(list); } catch { message('ブラウザの保存の場所が足りない。古い場面を消してください'); return; }
  drawScenes(at >= 0 ? at : list.length - 1);
  message(`「${name}」を保存した`, 'info');
}));
$('btn-scene-load').addEventListener('click', guard(() => {
  const s = myScenes()[Number($('scene').value)];
  if (!s) return;
  if (state.stopped) { message('成績付けのあとで止まっている間は呼び出せない'); return; }
  call('load_scene', { scene: s.scene });
  call('set_record', { on: true });
  saveSchedule();
  history.length = 0;
  drawHistory();
  showSummary(null);
  message(`「${s.name}」を呼び出した（${shortDate(s.year, s.day)} の朝。これより前には戻れない）`, 'info');
}));
$('btn-scene-del').addEventListener('click', guard(() => {
  const list = myScenes();
  if (sceneBroken) { message('保存した場面を読めないので、消すのを止めている'); return; }
  const i = Number($('scene').value);
  const s = list[i];
  if (!s || !confirm(`「${s.name}」を消しますか`)) return;
  list.splice(i, 1);
  setMyScenes(list);
  drawScenes();
  message(`「${s.name}」を消した`, 'info');
}));

// 狭い画面と広い画面を行き来したとき（仕様 16 の 1 節）
narrow.addEventListener('change', () => {
  const tab = currentTab;
  applyDetail();
  if (lastSummary) showSummary(lastSummary);
  drawHistory();
  showTab(detail || (tab !== 'pop' && tab !== 'parents') ? tab : 'night');
  if (trialResult) drawTrials();
});

start();
