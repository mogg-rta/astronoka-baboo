// 千回試す（仕様 14）の裏の計算。画面が固まらないよう、Web Worker で WASM を別に読んで回す。
// 受け取るもの：{ scene, seeds, year, day }。少しずつ回して { runs } を送り、終わったら { done: true } を送る
const enc = new TextEncoder(), dec = new TextDecoder();
let wasm = null;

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

async function ready() {
  if (wasm) return;
  const bin = await fetch('baboo_web.wasm?v=781a8cfbfc').then((r) => r.arrayBuffer());
  wasm = (await WebAssembly.instantiate(bin, {})).instance;
  const text = await fetch('gamedata.json?v=781a8cfbfc').then((r) => r.text());
  const r = send('init', text, 1);
  if (!r.ok) throw new Error(r.error);
}

// 一度に回す本数。少ないほど進み具合がこまめに出る
const CHUNK = 5;

self.onmessage = async (ev) => {
  const { scene, seeds, year, day } = ev.data;
  try {
    await ready();
    call('scene_base', { scene });
    for (let k = 0; k < seeds.length; k += CHUNK) {
      const r = call('trials', { seeds: seeds.slice(k, k + CHUNK), year, day });
      self.postMessage({ runs: r.runs });
    }
    self.postMessage({ done: true });
  } catch (e) {
    self.postMessage({ error: e.message });
  }
};
