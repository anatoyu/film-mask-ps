// 用面板里真实的 estimateBaseNoBorder 代码，对同一张缩略图求片基。
const fs = require('fs');

const panelPath = process.argv[2];
const binPath = process.argv[3];
const w = parseInt(process.argv[4], 10);
const h = parseInt(process.argv[5], 10);

const src = fs.readFileSync(panelPath, 'utf8');
const start = src.indexOf('var ORANGE_MIN');
const endMark = 'return [sr / m, sg / m, sb / m];';
const end = src.indexOf(endMark, start);
if (start < 0 || end < 0) throw new Error('未能在 panel.js 中定位估算函数');
const code = src.slice(start, end + endMark.length + 4);

const buf = fs.readFileSync(binPath);
const srcData = { data: new Uint8ClampedArray(buf), width: w, height: h };
const lumAt = (d, i) => (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;

const fn = new Function('srcData', 'lumAt', code + '\nreturn estimateBaseNoBorder();');
const base = fn(srcData, lumAt);
const truth = [160, 121, 92];
console.log('image      :', w + 'x' + h);
console.log('panel base :', base.map(v => Math.round(v)).join(' / '));
console.log('truth      :', truth.join(' / '));
console.log('abs err    :', base.map((v, i) => Math.abs(v - truth[i]).toFixed(1)).join(' / '));
