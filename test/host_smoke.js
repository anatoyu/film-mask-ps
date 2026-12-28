// 用假 PS 环境直接执行 host.jsx。
// 关键：这里刻意模拟 PS 的真实约束——
//   · resizeImage / saveAs 只能在**活动文档**上调用，否则抛异常
//   · 对**非活动文档**的图层改 visible 会静默失败（不报错、也不生效）
// 这两条正是本轮两个 bug 的根源，用测试把它们钉住。
const fs = require('fs');
const vm = require('vm');

const hostPath = process.argv[2];
const src = fs.readFileSync(hostPath, 'utf8');

const log = [];
let active = null;

function mkLayer(name, visible) {
  return { name, visible, remove() { log.push('remove ' + name); } };
}

function mkDoc(name, layers) {
  const d = {
    name,
    width: { as: () => 8000 },
    height: { as: () => 28500 },
    bitsPerChannel: 16,
    mode: 'RGB',
    layers: layers || [mkLayer('Background', true)],
    activeLayer: null,
    activeChannels: null,
    componentChannels: ['R', 'G', 'B'],
    selection: { bounds: null, deselect() {} },
    colorSamplers: { add() { throw new Error('no samplers in sandbox'); } },
    path: { fsName: 'C:\\x' },
    resizeImage() {
      if (d !== active) throw new Error('resizeImage 只能在活动文档上调用（' + d.name + ' 当前不是活动文档）');
      log.push('resizeImage(' + d.name + ')');
    },
    saveAs() {
      if (d !== active) throw new Error('saveAs 只能在活动文档上调用（' + d.name + ' 当前不是活动文档）');
      log.push('saveAs(' + d.name + ')');
    },
    close() { log.push('close(' + d.name + ')'); },
    duplicate(n, merge) {
      log.push('duplicate(' + (n || '') + ',' + merge + ')');
      const c = mkDoc(n || 'copy', d.layers.map(L => mkLayer(L.name, L.visible)));
      active = c;
      return c;
    }
  };
  return d;
}

const orig = mkDoc('004.tif', [mkLayer('Background', true), mkLayer('去色罩', true)]);
active = orig;

const app = {
  get activeDocument() { return active; },
  set activeDocument(v) { log.push('setActive(' + (v && v.name) + ')'); active = v; },
  documents: [orig],
  currentTool: 'moveTool',
  foregroundColor: { rgb: { red: 128, green: 128, blue: 128 } }
};

class FileStub { constructor(p) { this.fsName = p; this.exists = false; } open() {} write() {} close() {} }
function JPEGSaveOptions() { this.quality = 12; this.embedColorProfile = true; }
function TiffSaveOptions() { this.imageCompression = 1; this.layers = true; }

const sandbox = {
  app,
  $: { global: {}, evalFile() {} },
  charIDToTypeID: (s) => s,
  stringIDToTypeID: (s) => s,
  executeAction: () => log.push('executeAction'),
  DialogModes: { NO: 3 },
  BitsPerChannelType: { EIGHT: 8, SIXTEEN: 16, THIRTYTWO: 32 },
  SaveOptions: { DONOTSAVECHANGES: 2 },
  Extension: { LOWERCASE: 2 },
  ResampleMethod: { BICUBIC: 3 },
  ElementPlacement: { PLACEATBEGINNING: 1 },
  TIFFEncoding: { NONE: 1 },
  File: FileStub,
  Folder: { temp: { fsName: 'C:\\Temp' }, desktop: { fsName: 'C:\\Desk' } },
  JPEGSaveOptions,
  TiffSaveOptions,
  Math, JSON
};
sandbox.window = sandbox;
vm.createContext(sandbox);

try { vm.runInContext(src, sandbox, { filename: hostPath }); }
catch (e) { console.log('!! host.jsx 加载抛异常:', e.message); process.exit(1); }

const FM = sandbox.$.global.FM;
if (!FM) { console.log('!! $.global.FM 没挂上'); process.exit(1); }

let fail = 0;
function check(name, cond, extra) {
  console.log((cond ? '  PASS  ' : '  FAIL  ') + name + (extra ? '  ' + extra : ''));
  if (!cond) fail++;
}

console.log('--- makeThumb(900) ---');
let r = null;
try { r = FM.makeThumb(900); } catch (e) { console.log('  抛异常:', e.message); }
console.log('  返回:', r);
check('返回 ok=1', /^ok=1;/.test(String(r)));
check('resizeImage 在活动文档上执行', log.indexOf('resizeImage(fm_thumb_tmp)') >= 0);
check('「去色罩」层恢复可见',
  orig.layers.find(L => L.name === '去色罩').visible === true);
check('活动文档切回原文档', active === orig, '当前 ' + (active && active.name));

console.log('\n--- pickBegin / pickEnd ---');
try { FM.pickBegin(); } catch (e) { console.log('  pickBegin 抛:', e.message); }
check('pickBegin 后「去色罩」隐藏', orig.layers.find(L => L.name === '去色罩').visible === false);
try { FM.pickEnd(); } catch (e) { console.log('  pickEnd 抛:', e.message); }
check('pickEnd 后「去色罩」恢复可见', orig.layers.find(L => L.name === '去色罩').visible === true);

console.log('\n调用日志:', JSON.stringify(log));
console.log('\n结果:', fail === 0 ? 'PASS' : 'FAIL (' + fail + ')');
process.exit(fail === 0 ? 0 : 1);
