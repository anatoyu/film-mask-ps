// 反向验证：把 makeThumb 还原成 round6 的错误顺序（复制后立刻切回原文档），
// 看 host_smoke.js 能不能抓到"在非活动文档上 resize"。
const fs = require('fs');
const src = fs.readFileSync(process.argv[2], 'utf8');

let out = src
  // 1) 去掉显式切回副本的那一行
  .replace(/\s*try \{ app\.activeDocument = tmp; \} catch \(e0\) \{ \}\n/, '\n')
  // 2) 在 duplicate 之后立刻切回原文档（错误顺序）
  .replace(
    /(if \(!tmp\) \{ setLayerVisible\(D, PREFIX, true\); return "ok=0;msg=复制文档失败"; \})/,
    '$1\n            app.activeDocument = D;'
  );

if (out === src) { console.log('替换失败'); process.exit(2); }
fs.writeFileSync(process.argv[3], out);
console.log('已生成错误顺序版本:', process.argv[3]);
