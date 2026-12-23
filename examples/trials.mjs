// Astronoka Baboo Simulator の計算を Node から回す見本（docs/AIで計算する.md）
// 使い方：リポジトリの一番上で node examples/trials.mjs [本数]
//
// 1. 予定表：1/1 ピートの初期配置、1/10 カカシ 3 体
// 2. 突破率：1/1 の朝から、乱数の種を替えて 2/21 の朝まで何本も回し、
//    初めて畑に着かれた日と、そのとき罠の前で選ばれた行動を数える
// 3. 1 本だけ 1 日ずつ進め、来たバブーごとの結果（終わったわけ）を数える
import { readFileSync } from 'node:fs';

// ---------------------------------------------------------------- 計算の口
const root = new URL('../', import.meta.url);
const { instance } = await WebAssembly.instantiate(readFileSync(new URL('baboo_web.wasm', root)), {});
const x = instance.exports;
const enc = new TextEncoder(), dec = new TextDecoder();

// 文字列を wasm に渡し、答えの JSON を受け取る
function send(fn, text, ...rest) {
  const b = enc.encode(text);
  const p = x.alloc(b.length);
  new Uint8Array(x.memory.buffer, p, b.length).set(b);
  const r = x[fn](p, b.length, ...rest);
  x.dealloc(p, b.length);
  const ptr = Number(r >> 32n), len = Number(r & 0xffffffffn);
  return JSON.parse(dec.decode(new Uint8Array(x.memory.buffer, ptr, len).slice()));
}
// 命令を 1 つ送る。失敗したら止める
function call(cmd, args = {}) {
  const r = send('call', JSON.stringify({ cmd, ...args }));
  if (!r.ok) throw new Error(`${cmd}: ${r.error}`);
  return r.result;
}
const init = send('init', readFileSync(new URL('gamedata.json', root), 'utf8'), 1);
if (!init.ok) throw new Error(init.error);

// ---------------------------------------------------------------- 名前と日付
const TRAP = { 18: 'ジャンプ台', 24: 'ぐるぐる台Ｒ', 25: 'ぐるぐる台Ｌ', 38: 'ピートのカカシ' };
// 行動の番号：0 まっすぐ、1 跳び越す、2 まわり道、4 押す、5〜7 壊す（壊し方の違い）
const ACTION = { 0: 'まっすぐ', 1: '跳び越す', 2: 'まわり道', 4: '押す', 5: '壊す', 6: '壊す', 7: '壊す' };
const REASON = { 4: 'あきらめ', 5: '食べ終わり', 7: 'スタミナが尽きた', 8: '罠から出られなかった', 9: '川流れ', 10: '時間切れ', 11: '体重が尽きた' };
// 1 年は 168 日、1 か月は 28 日。day は 0 から数える
const day = (m, d) => (m - 1) * 28 + (d - 1);
const date = (abs) => `${Math.floor(abs / 168) + 1} 年 ${Math.floor((abs % 168) / 28) + 1}/${(abs % 28) + 1}`;

// ---------------------------------------------------------------- 1. 予定表
const PETE = [{ no: 38, x: 5, y: 3, dir: 1 }, { no: 18, x: 5, y: 5, dir: 3 }, { no: 24, x: 5, y: 7, dir: 2 }, { no: 25, x: 7, y: 7, dir: 2 }];
const KAKASHI3 = [{ no: 38, x: 3, y: 2, dir: 2 }, { no: 38, x: 7, y: 2, dir: 2 }, { no: 38, x: 5, y: 3, dir: 2 }];
const schedule = {
  on: true,
  rows: [
    { year: 0, day: day(1, 1), name: 'ピートの初期配置', traps: PETE },
    { year: 0, day: day(1, 10), name: 'カカシ 3 体', traps: KAKASHI3 },
  ],
};
call('new_game', { seed: 1 });
call('set_auto_replace', { on: true }); // 消えた罠を毎朝置き直す
call('set_schedule', { schedule }); // 今日（1/1）の行は、すぐ盤に置かれる

// ---------------------------------------------------------------- 2. 突破率
const N = Number(process.argv[2] ?? 1200);
const END = day(2, 21);
call('scene_base'); // 今の朝（1/1）を始まりにする
const firstBreach = new Map(); // 日 → 本数
const acts = new Map(); // 「罠：行動」→ 回数
let breached = 0;
const t0 = Date.now();
for (let s = 1; s <= N; s += 50) {
  const seeds = Array.from({ length: Math.min(50, N - s + 1) }, (_, k) => s + k);
  for (const run of call('trials', { seeds, year: 0, day: END }).runs) {
    // nights：来た日ごとに [年 × 168 ＋ 日, 来た数, 畑に着いた数, 罠なしの日なら 1]
    const hit = run.nights.find(([, , ate, empty]) => ate > 0 && !empty);
    if (!hit) continue;
    breached++;
    firstBreach.set(hit[0], (firstBreach.get(hit[0]) ?? 0) + 1);
    // acts：初めて突破された日に、畑に着いたバブーが罠の前で選んだ行動 [罠の番号, 行動, 回数]
    for (const [no, a, n] of run.acts) {
      const k = `${TRAP[no] ?? no}：${ACTION[a]}`;
      acts.set(k, (acts.get(k) ?? 0) + n);
    }
  }
}
console.log(`突破率（2/21 の朝まで、${N} 本）：${((breached / N) * 100).toFixed(1)}%（${Date.now() - t0} ms）`);
console.log('初めて突破された日（多い順に 5 つ）：');
for (const [d, n] of [...firstBreach].sort((a, b) => b[1] - a[1]).slice(0, 5)) console.log(`  ${date(d)}：${n} 本`);
console.log('そのとき罠の前で選ばれた行動：');
for (const [k, n] of [...acts].sort((a, b) => b[1] - a[1])) console.log(`  ${k}：${n} 回`);

// ---------------------------------------------------------------- 3. 1 本を 1 日ずつ
call('new_game', { seed: 7 });
call('set_auto_replace', { on: true });
call('set_schedule', { schedule });
call('set_record', { on: true }); // 勝負の記録を残す（battle で経路と出来事が読める）
const reasons = new Map();
for (;;) {
  const st = call('state');
  if (st.year * 168 + st.day >= END) break;
  const e = call('evening'); // 1 日を終える。来なかった日は night が false
  if (!e.night) continue;
  // honban：本番の勝負。fit は成績の区画（reason が終わったわけ、art が芸術点）
  for (const h of e.summary.honban) {
    // 畑で食べたバブーは state が 6
    const r = h.fit.state === 6 ? '畑に着いた' : (REASON[h.fit.reason] ?? h.fit.reason);
    reasons.set(r, (reasons.get(r) ?? 0) + 1);
  }
}
console.log('1 本（seed 7）を 2/21 の朝まで進めたときの、本番の終わったわけ：');
for (const [k, n] of [...reasons].sort((a, b) => b[1] - a[1])) console.log(`  ${k}：${n} 匹`);
