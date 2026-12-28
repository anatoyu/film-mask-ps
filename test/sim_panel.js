// 在 node 里跑真实 panel.js（假 DOM + 假 CEP），验证启动时序与三种模式。
// 用法: node sim_panel.js <panel.js> <noBorder|border|pos> [makeThumb延迟ms]
const fs = require('fs');

const panelPath = process.argv[2];
const mode = process.argv[3] || 'noBorder';
const thumbDelay = parseInt(process.argv[4] || '1500', 10);

// ---------------- 合成缩略图 ----------------
const W = 400, H = 200;
const rgba = new Uint8ClampedArray(W * H * 4);
const BED_X0 = 350;          // 右边缘 50px = 扫描台纯白
const REBATE_H = 20;         // 顶部 20 行 = 片基黑框

if (mode === 'pos') {
  // 反转片合成：黑片基(11.8/11.3/11.8) + 画面渐变(到 215/205/200) + 纯白扫描台
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      let r, g, b;
      if (x >= BED_X0) { r = g = b = 255; }
      else if (y < REBATE_H) { r = 11.8; g = 11.3; b = 11.8; }
      else {
        const t = (x / (BED_X0 - 1)) * 0.9 + ((y - REBATE_H) / (H - REBATE_H)) * 0.1;
        r = 40 + 175 * t; g = 40 + 165 * t; b = 40 + 160 * t;
      }
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255;
    }
  }
} else {
  // 负片合成：橙色片基 (200,140,95) → 密度高处压暗，右下角一块中性纯白（004.tif 的元凶）
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const t = x / (W - 1);
      rgba[o] = 200 - t * 165;
      rgba[o + 1] = 140 - t * 125;
      rgba[o + 2] = 95 - t * 88;
      rgba[o + 3] = 255;
      if (x > W * 0.85 && y > H * 0.85) { rgba[o] = 219; rgba[o + 1] = 219; rgba[o + 2] = 219; }
    }
  }
}

// ---------------- 假 DOM ----------------
const els = {};
function el(id) {
  if (els[id]) return els[id];
  const e = {
    id, textContent: '', className: '', value: '', style: {},
    onclick: null, oninput: null, addEventListener() {},
    width: 0, height: 0, _ctx: null,
    getContext() {
      if (!this._ctx) {
        this._ctx = {
          drawImage() {},
          putImageData(img) { this.lastImage = img; },
          createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
          getImageData() { return { width: W, height: H, data: rgba }; }
        };
      }
      return this._ctx;
    },
    getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 200 }; }
  };
  els[id] = e;
  return e;
}
global.document = { getElementById: el };

const calls = [];
let detectCalls = 0, fgCalls = 0;

global.window = {
  __adobe_cep__: {
    evalScript(code, cb) {
      calls.push(code);
      const reply = (s) => setTimeout(() => cb(s), 5);
      if (code.indexOf('FM.info') === 0)
        return reply('ok=1;name=3501_004.tif;w=7992;h=28710;bits=16;mode=RGB;sel=0;layers=1');
      if (code.indexOf('FM.makeThumb') === 0)
        return setTimeout(() => cb('ok=1;path=C:\\fake\\thumb.jpg;w=' + W + ';h=' + H), thumbDelay);
      if (code.indexOf('FM.detect') === 0) {
        detectCalls++;
        return reply(mode === 'border'
          ? 'ok=1;r=160;g=121;b=92;how=片基边框'
          : 'ok=1;r=199;g=133;b=77;how=最亮区域（无边框）');
      }
      if (code.indexOf('FM.pickBegin') === 0) return reply('ok=1;n=0');
      if (code.indexOf('FM.pickEnd') === 0) return reply('ok=1;n=0');
      if (code.indexOf('FM.setTool') === 0) return reply('ok=1');
      if (code.indexOf('FM.fg') === 0) {
        // 第 1 次读=起点，第 2 次读模拟"用户吸到了新颜色"
        fgCalls++;
        return reply(fgCalls <= 1 ? 'ok=1;r=120;g=118;b=126' : 'ok=1;r=150;g=150;b=151');
      }
      if (code.indexOf('FM.apply') === 0) { global.__lastApply = code; return reply('ok=1;layer=去色罩'); }
      return reply('ok=0');
    }
  }
};

global.Image = function () {
  const self = this;
  this.width = W; this.height = H;
  Object.defineProperty(this, 'src', {
    set(_v) { setTimeout(() => self.onload && self.onload(), 50); },
    get() { return ''; }
  });
};

// ---------------- 跑真实 panel.js ----------------
let src = fs.readFileSync(panelPath, 'utf8');
const probe = 'global.__peek=function(){return{hasSrc:!!srcData,nb:noBorder,mode:S.mode,' +
  'base:S.base.slice(),blk:S.blk.slice(),black:S.black,' +
  'est:estimateBaseNoBorder(),pos:estimatePositive(),map:function(c,v){return mapPreTone(c,v);}};};\n';
const tail = /\}\)\(\);\s*$/;
if (!tail.test(src)) throw new Error('未能定位 panel.js 结尾');
src = src.replace(tail, probe + '})();');
const t0 = Date.now();
require('vm').runInThisContext(src, { filename: panelPath });

// ---------------- 断言 ----------------
function report(ok, why) {
  if (!ok) console.log('失败原因        :', why.join(' | '));
  console.log('\n结果:', ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}

function done() {
  if (mode === 'pos') el('btnPos').onclick();
  if (mode === 'pick') {
    // 预览就绪后点「PS 画布取色」，模拟用户吸到一个新颜色
    el('btnEye').onclick();
    setTimeout(function () {
      const joined = calls.join('|');
      const gains = el('wbInfo').textContent;
      const st = el('status').textContent;
      console.log('模式            :', mode);
      console.log('pickBegin 调用  :', joined.indexOf('FM.pickBegin') >= 0 ? 'YES' : 'NO');
      console.log('pickEnd 调用    :', joined.indexOf('FM.pickEnd') >= 0 ? 'YES' : 'NO');
      console.log('吸管工具切换    :', joined.indexOf('FM.setTool') >= 0 ? 'YES' : 'NO');
      console.log('白平衡增益      :', gains);
      console.log('状态栏          :', st);
      const why = [];
      if (joined.indexOf('FM.pickBegin') < 0) why.push('没调用 pickBegin（结果层不会被藏起来）');
      if (joined.indexOf('FM.pickEnd') < 0) why.push('没调用 pickEnd（结果层会一直隐藏）');
      if (joined.indexOf('FM.setTool') < 0) why.push('没切吸管工具');
      if (/增益 1\.00 \/ 1\.00 \/ 1\.00/.test(gains)) why.push('取色后白平衡增益没变');
      report(why.length === 0, why);
    }, 1500);
    return;
  }
  setTimeout(function () {
    const p = global.__peek ? global.__peek() : {};
    const estR = parseFloat(el('inR').value), estG = parseFloat(el('inG').value), estB = parseFloat(el('inB').value);
    const kR = parseFloat(el('iBR').value), kG = parseFloat(el('iBG').value), kB = parseFloat(el('iBB').value);
    console.log('模式            :', mode, '| makeThumb 延迟', thumbDelay + 'ms |', (Date.now() - t0) + 'ms');
    console.log('detect 调用次数 :', detectCalls);
    console.log('片基/白点 R/G/B :', estR, '/', estG, '/', estB);
    console.log('黑点 R/G/B      :', kR, '/', kG, '/', kB);
    console.log('影调 black      :', p.black);
    console.log('状态栏          :', el('status').textContent);
    console.log('来源            :', el('srcInfo').textContent);

    let ok = true; const why = [];
    const near = (a, b, tol) => Math.abs(a - b) <= tol;

    if (mode === 'pos') {
      if (!near(estR, 215, 8)) { ok = false; why.push('白点R 期望≈215 实际 ' + estR); }
      if (!near(estG, 205, 8)) { ok = false; why.push('白点G 期望≈205 实际 ' + estG); }
      if (!near(estB, 200, 8)) { ok = false; why.push('白点B 期望≈200 实际 ' + estB); }
      if (!near(kR, 11.8, 3)) { ok = false; why.push('黑点R 期望≈11.8 实际 ' + kR); }
      if (!near(kB, 11.8, 3)) { ok = false; why.push('黑点B 期望≈11.8 实际 ' + kB); }

      // LUT 必须等于独立参考式 (v-blk)/(base-blk)
      for (const v of [0, 12, 64, 128, 200, 255]) {
        const got = p.map(0, v / 255);
        const exp = (v - kR) / (estR - kR);
        if (Math.abs(got - exp) > 0.01) { ok = false; why.push(`LUT v=${v} 得到 ${got.toFixed(3)} 期望 ${exp.toFixed(3)}`); }
      }
      // 绝不能反相
      if (p.map(0, 0.7) <= 0.5) { ok = false; why.push('中间调被反相了'); }
      if (p.mode !== 'pos') { ok = false; why.push('S.mode 不是 pos'); }

      el('btnApply').onclick();
      setTimeout(function () {
        const a = String(global.__lastApply || '');
        if (a.indexOf('mode=pos') < 0) { ok = false; why.push('apply 参数没带 mode=pos'); }
        if (a.indexOf('k0=') < 0) { ok = false; why.push('apply 参数没带黑点'); }
        report(ok, why);
      }, 60);
      return;
    }

    if (mode === 'noBorder') {
      const ranNoBase = !isNaN(estR) && Math.abs(estR - 199) > 0.6;
      console.log('无片基自动跑    :', ranNoBase ? 'YES' : 'NO');
      if (!ranNoBase) { ok = false; why.push('无片基模式没自动跑'); }
      if (estR >= 210) { ok = false; why.push('估基没避开纯白区'); }
      if (detectCalls !== 1) { ok = false; why.push('detect 调用 ' + detectCalls + ' 次（期望 1）'); }
      if (p.mode !== 'neg') { ok = false; why.push('默认模式不是 neg'); }
    } else {
      if (!(near(estR, 160, 0.6) && near(estG, 121, 0.6))) { ok = false; why.push('有边框时没按边框填片基'); }
    }
    report(ok, why);
  }, 300);
}

setTimeout(done, thumbDelay + 900);
