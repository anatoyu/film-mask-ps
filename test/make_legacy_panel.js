// 从当前 panel.js 反向生成「旧版启动时序」的副本，用来确认 sim_panel.js 能抓到那个 bug。
const fs = require('fs');
const src = fs.readFileSync(process.argv[2], 'utf8');

// 1) 去掉 onload 里的 autoDetect/tryNoBase
let old = src.replace(
  /\s*\/\/ 预览就绪后再判片基[\s\S]*?tryNoBase\(\);\n/,
  '\n'
);
// 2) 恢复 600ms 定时器版本
old = old.replace(
  /  setTimeout\(function \(\) \{ autoDetect\(\); tryNoBase\(\); \}, 600\);/,
  [
    '  setTimeout(function () {',
    '    if (!srcData) return;',
    "    evalHost('FM.detect(0)', function (r) {",
    '      var o = kv(r);',
    "      if (o.ok !== '1') return;",
    "      if (String(o.how).indexOf('无边框') >= 0) {",
    '        if (srcData) runNoBase();',
    "        else srcInfo.textContent = '来源：' + o.how + '（点「无片基模式」）';",
    '      } else {',
    '        S.base = [+o.r, +o.g, +o.b];',
    "        syncBase(); srcInfo.textContent = '来源：' + o.how; touched();",
    '      }',
    '    });',
    '  }, 600);'
  ].join('\n')
);

if (old === src) throw new Error('替换失败：没有生成旧版');
fs.writeFileSync(process.argv[3], old);
console.log('已生成旧版副本:', process.argv[3]);
