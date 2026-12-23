# AI やプログラムから計算を回す

このリポジトリをクローンすれば、画面を使わずに、Node から同じ計算を回せます。何百本も回して条件に合う回を拾うような、画面にない調べに使ってください。AI に任せるときは、このページを読ませれば使い方が分かるように書いてあります。

- 計算の本体は baboo_web.wasm です。計算のソースコードは公開していません。
- 入れ物は JSON です。命令を 1 つ送ると、答えの JSON が返ります。
- 画面と同じ wasm なので、同じ置き方・同じ乱数の種なら、画面と同じ結果になります。

## 見本を動かす

Node 18 以降で、リポジトリの一番上から次を実行します。

```
node examples/trials.mjs 1200
```

見本の [examples/trials.mjs](../examples/trials.mjs) は、次の 3 つをします。

1. 予定表を決める：1/1 ピートの初期配置、1/10 カカシ 3 体。
2. 突破率：1/1 の朝から、乱数の種を 1200 通りに替えて 2/21 の朝まで回し、初めて畑に着かれた日と、そのとき罠の前で選ばれた行動を数える。1200 本で 20 秒ほどです。
3. 1 本だけを 1 日ずつ進め、来たバブーごとの終わったわけを数える。

新しい調べは、この見本を写して書き換えるのが早道です。

## 読み込み方

```js
const { instance } = await WebAssembly.instantiate(readFileSync('baboo_web.wasm'), {});
const x = instance.exports;
// 文字列を書き込み、関数を呼び、返り値（上 32 ビットが場所、下 32 ビットが長さ）から JSON を読む
function send(fn, text, ...rest) { /* 見本の send と同じ */ }
send('init', readFileSync('gamedata.json', 'utf8'), 1);   // 表を読み、乱数の種 1 で新しいゲームを始める
const r = send('call', JSON.stringify({ cmd: 'state' }));  // { ok: true, result: … } か { ok: false, error: … }
```

- init は最初に 1 回だけ呼びます。
- そのあとは call に命令を送ります。命令は `{ "cmd": "命令の名前", …引数 }` の形です。
- 1 つの wasm の中にゲームは 1 つです。並べて回したいときは、wasm を別に読み込みます（Worker など）。

## 盤と日付と罠の決まり

- 盤は 11 列 × 15 行。マスは (x, y) で、x は左から 0〜10、y は上から 0〜14 です。
  - バブーは下の入口 (5, 11) から入り、上の出口 (5, 0) を目指します。
  - 罠の中心を置けるのは、x 1〜9・y 1〜9 です。入口・出口の前には置けません。
- 罠は `{ no, x, y, dir }` で表します。
  - no は罠の番号 1〜46（[データ：罠](データ/罠.md) の番号）。
  - dir は向き 0〜3。形は traps 命令で読めます。
  - 罠は 15 個までです。電力の上限は 1000 です（残りは state の power_left）。
- 日付は year（0 が 1 年目）と day（0〜167）です。
  - 1 年は 168 日、1 か月は 28 日です。m 月 d 日は day ＝ (m − 1) × 28 ＋ (d − 1)。1/10 は 9、2/21 は 48 です。
  - 日をまたいで数えるときは、year × 168 ＋ day を使います。
- 新しいゲームの盤は空です。ピートの初期配置は `[{no:38,x:5,y:3,dir:1},{no:18,x:5,y:5,dir:3},{no:24,x:5,y:7,dir:2},{no:25,x:7,y:7,dir:2}]` です。

## 命令

### ゲームと盤

| 命令 | 引数 | すること・返すもの |
|---|---|---|
| new_game | seed | 乱数の種 seed で新しいゲーム。予定表は残る |
| state | | 今の朝の様子（下の「state の中身」） |
| traps | | 46 種の罠の電力・種類と、向きごとの形（中心からのずれ） |
| genes | | 66 個の属性の名前と幅 |
| terrain | | 165 マスの地形 |
| place | no, x, y, dir | 罠を 1 つ置く。`{ ok, error }` |
| remove | x, y | そのマスの罠を外す |
| set_board | traps | 盤を丸ごとこの罠にする。置けないと `{ ok: false, error, trap }` |
| set_auto_replace | on | 消えた罠を毎朝置き直すか |
| set_schedule | schedule | 予定表を決める。今日の行があれば、すぐ盤に置く |

予定表は `{ on: true, rows: [{ year, day, name, traps }] }` です。その日の朝に、盤をその行の罠に替えます。traps が空の行は「罠なし」の区切りで、突破率ではその日を突破に数えません。

### 進める

| 命令 | 引数 | すること・返すもの |
|---|---|---|
| evening | stop | 1 日を終える。来なかった日は `{ night: false }`、来た日は `{ night: true, summary }`（下の「来た日の中身」） |
| run_until | year, day, stop_on_ate | その日の朝まで続けて進める。来た日ごとの `{ year, day, count, ate }` の並び。速いが勝負の記録は残らない |
| back | reroll | 1 つ前の来る日の朝に戻る。reroll に数を渡すと運を振り直す |
| reroll | seed | 今の朝から先の運を、seed で替える |
| set_record | on | 勝負の記録（経路と出来事）を残すか。battle で読むのに要る |
| night | | 最後に来た日の中身をもう一度返す |
| battle | kind, i | 最後に来た日の i 番目の勝負。kind は honban（本番）か trial（成績付けと子の勝負） |

evening に `stop: true` を渡すと、成績付けのあとで止まります。そこで gene_choices・set_gene_bits で親の属性を書き換え、resume で続けられます（画面の「次の親の書き換え」と同じ）。

### 何本も回す（突破率）

| 命令 | 引数 | すること・返すもの |
|---|---|---|
| scene_base | scene（省けば今の朝） | 回し始める場面を決める |
| trials | seeds, year, day | 場面から、seeds の運でそれぞれ year・day の朝まで進める。1 本ごとの結果の並び |
| scene | | 今の朝を場面（JSON）にして返す。画面の「場面の保存」と同じ形 |
| load_scene | scene | 場面を読み込む |

trials の 1 本の結果は次の形です。

- seed：使った運
- nights：来た日ごとの `[year × 168 ＋ day, 来た数, 畑に着いた数, 罠なしの日なら 1]`
- acts：初めて突破された日に、畑に着いたバブーが罠の前で選んだ行動 `[罠の番号, 行動, 回数]`
- founders：終わりの朝の群れ 18 体が、初めの 18 体の何番の子孫か（0〜17）

## 返ってくる値

### 行動の番号

| 番号 | 行動 |
|---|---|
| 0 | まっすぐ |
| 1 | 跳び越す |
| 2 | まわり道 |
| 4 | 押す |
| 5〜7 | 壊す（壊し方は性Ｃで決まる） |

### 来た日の中身（evening・night の summary）

- year, day, count（来た数）, ate（畑に着いた数）
- honban：本番の勝負ごとに `{ i, fit, ate_scene, events }`。ate_scene は畑に着いたか
- trials・children：成績付けと子の勝負ごとに `{ i, slot, id, fitness, parents }`
- removed：その日に消えた罠

### fit（成績の区画）

| 名前 | 中身 |
|---|---|
| fitness | 成績 |
| reach | 畑の点（着けば 150、手前で帰れば帰ったマスの点） |
| damage | 罠への余力 |
| meet | かかった罠の数 × 10 |
| drawn | 近寄った罠の数 × 10（成績には半分が入る） |
| like | 好み |
| stay | 滞在の点（滞在 − 30） |
| motivation | 終わりに残ったスタミナの割合（%）。上限なし |
| motivation0 | 初めのスタミナ（属性のＨＰ） |
| stay_gene | 滞在（属性） |
| state | 終わりの状態。6 が畑で食べた、7 が帰る、8 が罠の中であきらめた |
| reason | 終わったわけ。4 あきらめ、5 食べ終わり、7 スタミナが尽きた、8 罠から出られなかった、9 川流れ、10 時間切れ、11 体重が尽きた。畑で食べたときは 0 |
| art | 芸術点 `{ total, stay, meet, motivation, end }` |

式は [解説の付録](解説/付録.md) にあります。

### battle の中身

- frames：コマごとの `[x, y, 高さ, 向き, 状態, 動き, 時]`
- events：出来事の `[番号, 値]` の並び（番号の意味は公開していません）
- layout：その勝負の罠の配置
- fit：上と同じ

### state の中身

- year, day, mornings（戻れる朝の数）, tonight（今晩来る数）, stopped
- board（盤の罠）, shadows（消えた罠）, power_left（残りの電力）, schedule
- pop：群れ 18 体の `{ slot, id, fitness, founder, values, genebits }`。values は 66 個の属性の値で、並びは genes の順
- parents：次の親の 2 体

## できないこと

- 勝負の途中の内部の値（1 歩ごとの判断、よけた罠の覚え方など）は返しません。返すのは上に書いた値だけです。
- 畑の被害と羽は計算していません。
- 実機では画面の演出も乱数を進めるので、実機の 1 回とツールの 1 回は一致しません。比べるときは、何本も回して率で見てください。
