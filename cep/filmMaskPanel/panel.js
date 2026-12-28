/* 胶片去色罩 · CEP 面板逻辑
   预览在面板里用 canvas 实时算（查找表，毫秒级），
   最终结果由宿主脚本在 PS 里按同样公式全分辨率执行。 */
(function () {
  'use strict';

  var CS = window.__adobe_cep__;
  var $ = function (id) { return document.getElementById(id); };

  var docNameEl = $('docName'), hintEl = $('hintPv'), srcInfo = $('srcInfo'),
      wbInfo = $('wbInfo'), statusEl = $('status'), cv = $('cv');
  var ctx = cv.getContext('2d');
  var magEl = $('mag'), magCtx = magEl.getContext('2d'), pvtagEl = $('pvtag');
  var MAG_Z = 7;                 // 放大镜倍数（相对缩略图像素）
  var lastPick = null;           // 最近一次取色的位置（缩略图坐标），画个圈

  var S = {
    mode: 'neg',            // 'neg' 负片（有橙色色罩） / 'pos' 反转片（正片）
    base: [199, 133, 77],
    blk: [0, 0, 0],         // 逐通道黑点（只用于 pos 模式）
    black: 4, gamma: 1.0, high: 0,
    temp: 0, tint: 0,
    wb: [1, 1, 1]
  };
  var srcData = null, docW = 0, docH = 0, pollTimer = null;
  var noBorder = null;   // null=还没判过 / true=没有片基边框 / false=有

  // ------------------------------------------------------------ 通信
  function evalHost(code, cb) {
    if (!CS) { if (cb) cb('ok=0;msg=非CEP环境'); return; }
    try {
      CS.evalScript(code, function (res) {
        if (cb) cb(res === undefined || res === null ? '' : String(res));
      });
    } catch (e) { if (cb) cb('ok=0'); }
  }
  function kv(s) {
    var o = {}, parts = String(s || '').split(';');
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].indexOf('=');
      if (p > 0) o[parts[i].slice(0, p)] = parts[i].slice(p + 1);
    }
    return o;
  }
  function setStatus(t, err) {
    statusEl.textContent = t;
    statusEl.className = 'status' + (err ? ' err' : '');
  }

  // ------------------------------------------------------------ 数学
  function gains() {
    var t = S.temp / 100, u = S.tint / 100;
    return [
      S.wb[0] * Math.pow(2, 0.5 * t),
      S.wb[1] * Math.pow(2, -0.5 * u),
      S.wb[2] * Math.pow(2, -0.5 * t)
    ];
  }

  // 输入值(0..1) → 去色罩（或片基归零）+影调之前（0..1）
  //   负片：out = (base − in) / base          —— 反相，橙色片基变白场
  //   正片：out = (in − blk) / (base − blk)   —— 不反相，只把片基黑点归零、白点拉到 255
  function mapPreTone(c, v01) {
    var base = Math.max(1, Math.min(255, S.base[c])) / 255;
    if (S.mode === 'pos') {
      var blk = Math.max(0, Math.min(240, S.blk[c])) / 255;
      if (base <= blk + 0.004) base = blk + 0.004;
      return (v01 - blk) / (base - blk);
    }
    return (base - v01) / base;
  }

  // 原始像素 → 去色罩+影调之后、白平衡之前（0..255）
  function negToPreWb(px) {
    var inB = S.black / 255, inW = (255 - S.high) / 255, invG = 1 / S.gamma;
    var out = [];
    for (var c = 0; c < 3; c++) {
      var t = mapPreTone(c, px[c] / 255);
      t = t < 0 ? 0 : (t > 1 ? 1 : t);
      var s = (t - inB) / (inW - inB);
      s = s < 0 ? 0 : (s > 1 ? 1 : s);
      if (invG !== 1) s = Math.pow(s, invG);
      out.push(s * 255);
    }
    return out;
  }

  function buildLuts() {
    var g = gains();
    for (var c0 = 0; c0 < 3; c0++) g[c0] = Math.max(0.25, Math.min(4, g[c0]));
    var inB = S.black / 255, inW = (255 - S.high) / 255, invG = 1 / S.gamma;
    var luts = [];
    for (var c = 0; c < 3; c++) {
      var lut = new Uint8Array(256);
      for (var v = 0; v < 256; v++) {
        var t = mapPreTone(c, v / 255);
        t = t < 0 ? 0 : (t > 1 ? 1 : t);
        var s = (t - inB) / (inW - inB);
        s = s < 0 ? 0 : (s > 1 ? 1 : s);
        if (invG !== 1) s = Math.pow(s, invG);
        s *= g[c];
        if (s > 1) s = 1;
        lut[v] = Math.round(s * 255);
      }
      luts.push(lut);
    }
    return luts;
  }

  function render() {
    if (!srcData) return;
    var luts = buildLuts();
    var l0 = luts[0], l1 = luts[1], l2 = luts[2];
    var sw = srcData.width, sh = srcData.height;
    var s = srcData.data;
    var out = ctx.createImageData(sw, sh);
    var d = out.data;
    var n = sw * sh * 4;
    for (var i = 0; i < n; i += 4) {
      d[i] = l0[s[i]];
      d[i + 1] = l1[s[i + 1]];
      d[i + 2] = l2[s[i + 2]];
      d[i + 3] = 255;
    }
    ctx.putImageData(out, 0, 0);
    drawPickMark();
    if (hoverPos) drawMag(hoverPos.x, hoverPos.y, hoverPos.cx, hoverPos.cy);
  }

  // 在预览上标出最近一次取色的位置，方便确认"到底点没点对"
  function drawPickMark() {
    if (!lastPick || !srcData) return;
    var sx = srcData.width / cv.width, sy = srcData.height / cv.height;
    var x = lastPick.x * sx, y = lastPick.y * sy;
    var r = Math.max(6, Math.round(sx * 3));
    ctx.save();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(0,0,0,.75)';
    ctx.beginPath(); ctx.arc(x, y, r + 1, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = '#7fe08a';
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - r - 4, y); ctx.lineTo(x - r + 2, y);
    ctx.moveTo(x + r - 2, y); ctx.lineTo(x + r + 4, y);
    ctx.moveTo(x, y - r - 4); ctx.lineTo(x, y - r + 2);
    ctx.moveTo(x, y + r - 2); ctx.lineTo(x, y + r + 4);
    ctx.stroke();
    ctx.restore();
  }

  // 放大镜：放大**处理后的画面**（这样才看得出"现在这块是不是已经中性了"），
  // 并跟随鼠标。注意读的是 canvas（=渲染结果），不是 srcData（原始负片）。
  var hoverPos = null;

  function positionMag(cx, cy) {
    var M = magEl.width, pad = 18;
    var vw = window.innerWidth || 400, vh = window.innerHeight || 700;
    var x = cx + pad, y = cy + pad;
    if (x + M > vw - 4) x = cx - M - pad;
    if (y + M > vh - 4) y = cy - M - pad;
    if (x < 4) x = 4;
    if (y < 4) y = 4;
    magEl.style.left = Math.round(x) + 'px';
    magEl.style.top = Math.round(y) + 'px';
  }

  function drawMag(x, y, clientX, clientY) {
    if (!srcData || !cv.width || !cv.height) return;
    var M = magEl.width;
    var span = Math.max(6, Math.round(M / MAG_Z));
    if (span > cv.width) span = cv.width;
    if (span > cv.height) span = cv.height;
    var half = span >> 1;
    var sx0 = Math.round(x) - half, sy0 = Math.round(y) - half;
    sx0 = Math.max(0, Math.min(cv.width - span, sx0));
    sy0 = Math.max(0, Math.min(cv.height - span, sy0));

    var block;
    try { block = ctx.getImageData(sx0, sy0, span, span).data; }
    catch (e) { return; }

    var sxC = Math.max(0, Math.min(span - 1, Math.round(x) - sx0));
    var syC = Math.max(0, Math.min(span - 1, Math.round(y) - sy0));
    var bp = (syC * span + sxC) * 4;
    var rr = block[bp], gg = block[bp + 1], bb = block[bp + 2];

    var img = magCtx.createImageData(M, M);
    var o = img.data;
    for (var dy = 0; dy < M; dy++) {
      var sy2 = Math.min(span - 1, Math.floor(dy * span / M));
      for (var dx = 0; dx < M; dx++) {
        var sx2 = Math.min(span - 1, Math.floor(dx * span / M));
        var p = (sy2 * span + sx2) * 4, q = (dy * M + dx) * 4;
        o[q] = block[p]; o[q + 1] = block[p + 1]; o[q + 2] = block[p + 2]; o[q + 3] = 255;
      }
    }
    // 准星
    var cxp = Math.min(M - 1, Math.floor(sxC * M / span));
    var cyp = Math.min(M - 1, Math.floor(syC * M / span));
    for (var k = 0; k < M; k++) {
      if (k !== cxp) { var a = (cyp * M + k) * 4; o[a] = 255; o[a + 1] = 70; o[a + 2] = 70; }
      if (k !== cyp) { var b = (k * M + cxp) * 4; o[b] = 255; o[b + 1] = 70; o[b + 2] = 70; }
    }
    magCtx.putImageData(img, 0, 0);

    // 读数条：处理后 RGB；R≈G≈B 就说明这块已经中性
    var dif = Math.max(rr, Math.max(gg, bb)) - Math.min(rr, Math.min(gg, bb));
    magCtx.fillStyle = 'rgba(0,0,0,.78)';
    magCtx.fillRect(0, M - 18, M, 18);
    magCtx.font = '10px monospace';
    magCtx.textBaseline = 'middle';
    magCtx.fillStyle = dif <= 4 ? '#7fe08a' : '#f0d48a';
    magCtx.fillText(rr + ' ' + gg + ' ' + bb + (dif <= 4 ? '  中性' : '  Δ' + dif), 4, M - 9);

    magEl.style.display = 'block';
    positionMag(clientX, clientY);
    pvtagEl.textContent = '处理后 ' + rr + ',' + gg + ',' + bb +
      (dif <= 4 ? '（这块已经是中性）' : '（通道差 ' + dif + '）');
  }

  // ------------------------------------------------------------ 预览载入
  function toDataUrl(path) {
    try {
      var fs = require('fs');           // CEP 开了 --enable-nodejs
      var b64 = fs.readFileSync(path).toString('base64');
      return 'data:image/jpeg;base64,' + b64;
    } catch (e) {
      return 'file:///' + String(path).replace(/\\/g, '/');
    }
  }

  function loadProxy() {
    setStatus('读取文档…');
    evalHost('FM.info()', function (r) {
      var o = kv(r);
      if (o.ok !== '1') { setStatus('没有打开的文档，请先打开一张负片', true); return; }
      docW = +o.w; docH = +o.h;
      docNameEl.textContent = o.name + '  ' + docW + '×' + docH + '  ' + o.bits + 'bit';
      setStatus('生成预览…');
      evalHost('FM.makeThumb(900)', function (r2) {
        var p = kv(r2);
        if (p.ok !== '1') {
          // 空的 msg 基本＝宿主脚本抛异常，把原始返回也带上，别再显示一个空的冒号
          var why = p.msg || (String(r2 || '').trim() ? '宿主返回：' + String(r2).slice(0, 80) : '宿主脚本无返回（可能抛异常）');
          setStatus('预览生成失败：' + why, true);
          return;
        }
        var img = new Image();
        img.onload = function () {
          cv.width = img.width; cv.height = img.height;
          ctx = cv.getContext('2d');
          ctx.drawImage(img, 0, 0);
          try {
            srcData = ctx.getImageData(0, 0, cv.width, cv.height);
          } catch (e) {
            setStatus('预览像素读取被拒绝（需要 Node 模式）', true);
            return;
          }
          hintEl.style.display = 'none';
          render();
          setStatus('就绪');
          // 预览就绪后再判片基：makeThumb 要复制整张文档，大文件远慢于 600ms，
          // 早于预览判断会拿不到像素 → 无片基模式永远不自动跑（旧版的 bug）。
          if (S.mode === 'pos') runPositive();
          else { autoDetect(); tryNoBase(); }
        };
        img.onerror = function () { setStatus('预览图加载失败', true); };
        img.src = toDataUrl(p.path);
      });
    });
  }

  // ------------------------------------------------------------ UI 同步
  function syncBase() {
    $('inR').value = Math.round(S.base[0] * 10) / 10;
    $('inG').value = Math.round(S.base[1] * 10) / 10;
    $('inB').value = Math.round(S.base[2] * 10) / 10;
    $('iBR').value = Math.round(S.blk[0] * 10) / 10;
    $('iBG').value = Math.round(S.blk[1] * 10) / 10;
    $('iBB').value = Math.round(S.blk[2] * 10) / 10;
  }

  // 切换负片 / 反转片：改公式形状，不动已调好的影调
  function setMode(m) {
    if (m !== 'neg' && m !== 'pos') return;
    S.mode = m;
    var pos = (m === 'pos');
    $('btnNeg').className = 'grow' + (pos ? '' : ' on');
    $('btnPos').className = 'grow' + (pos ? ' on' : '');
    $('rowBlk').style.display = pos ? '' : 'none';
    $('secBaseTtl').textContent = pos ? '① 白点 / 片基黑点（正片）' : '① 片基色（橙色色罩）';
    $('modeInfo').textContent = pos
      ? '反转片：不反相，片基黑点归零 + 白点拉到 255'
      : '负片：反相 + 以橙色片基为白点';
    if (pos) {
      // 正片默认没有"橙色片基"，先用占位值，等自动检测覆盖
      S.base = [235, 235, 235];
      S.blk = [0, 0, 0];
      S.black = 0;
      srcInfo.textContent = '来源：—（点「自动检测」估白点/黑点）';
    } else {
      S.base = [199, 133, 77];
      S.blk = [0, 0, 0];
      S.black = 4;
    }
    syncBase(); syncTone(); touched();
    noBorder = null;              // 换模式要重新判片基
    if (pos) {
      if (srcData) runPositive();
      else setStatus('反转片模式：等预览生成后自动估算');
    } else {
      setStatus('负片模式');
      autoDetect();
      tryNoBase();
    }
  }
  function syncTone() {
    $('sBlack').value = S.black;
    $('vBlack').textContent = S.black;
    $('sGamma').value = Math.round(S.gamma * 100);
    $('vGamma').textContent = (Math.round(S.gamma * 100) / 100).toFixed(2);
    $('sHigh').value = S.high;
    $('vHigh').textContent = S.high;
    $('sTemp').value = S.temp;
    $('vTemp').textContent = S.temp;
    $('sTint').value = S.tint;
    $('vTint').textContent = S.tint;
  }
  function showGains() {
    var g = gains();
    wbInfo.textContent = '增益 ' + g[0].toFixed(2) + ' / ' + g[1].toFixed(2) + ' / ' + g[2].toFixed(2);
  }
  function touched() { render(); showGains(); }

  // ------------------------------------------------------------ 无片基模式
  // 思路：不改数学，只把参数算准
  //   1) 在「橙色族」里取最亮端当片基（橙色感知；避免把中性亮部误当片基）
  //   2) 因为画面里没有真正的"零密度"区域，估算必然偏低 →
  //      再用「归一化后 max(R,G,B) 的 99.9% 分位」算一个白场，把亮度补回来
  //      白场折算成「高光压缩」的值，用户看得见、也能继续调
  function lumAt(d, i) { return (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8; }

  // 橙色感知：彩色负片的片基必然「亮且橙」——橙罩让 B 明显低于 R，(R−B)/R 通常 ≥0.4。
  // 只按亮度挑「最亮 0.3%」会选中画面里的中性亮部（雾气 / 白裙 / 扫描炫光），
  // 那些像素 G、B 偏高，会把片基估高，成片整体偏蓝。
  // 做法：先按 (R−B)/R 筛出橙色候选族，再在族内取最亮端；族太小则退回纯亮度行为。
  var ORANGE_MIN = 0.25;    // (R−B)/R 下限（实测 0.20~0.30 结果一致）
  var ORANGE_FLOOR = 31;    // ≈0.12×255，太暗的像素不进候选

  function estimateBaseNoBorder() {
    if (!srcData) return null;
    var d = srcData.data, n = srcData.width * srcData.height, i, v, o;
    var orangeMode = true, cnt = 0, hist = new Uint32Array(256), pass;

    for (pass = 0; pass < 2; pass++) {
      hist = new Uint32Array(256);
      cnt = 0;
      for (i = 0; i < n; i++) {
        o = i * 4;
        if (orangeMode) {
          var r0 = d[o], b0 = d[o + 2];
          if (!(r0 > 0 && (r0 - b0) / r0 >= ORANGE_MIN && r0 >= ORANGE_FLOOR)) continue;
        }
        hist[lumAt(d, o)]++;
        cnt++;
      }
      if (pass === 0 && cnt < 256) { orangeMode = false; continue; }  // 退回纯亮度
      break;
    }
    if (!cnt) return null;

    var need = Math.max(20, cnt * (orangeMode ? 0.005 : 0.003)), acc = 0, thr = 255;
    for (v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= need) { thr = v; break; } }

    var sr = 0, sg = 0, sb = 0, m = 0;
    for (i = 0; i < n; i++) {
      o = i * 4;
      if (lumAt(d, o) < thr) continue;
      if (orangeMode && !(d[o] > 0 && (d[o] - d[o + 2]) / d[o] >= ORANGE_MIN)) continue;
      sr += d[o]; sg += d[o + 1]; sb += d[o + 2]; m++;
    }
    if (!m) return null;
    return [sr / m, sg / m, sb / m];
  }

  function whiteFromPixels(base, clipPct) {
    if (!srcData) return 1;
    var d = srcData.data, n = srcData.width * srcData.height, i;
    var b0 = Math.max(1, base[0]) / 255, b1 = Math.max(1, base[1]) / 255, b2 = Math.max(1, base[2]) / 255;
    var hist = new Uint32Array(1024);
    for (i = 0; i < n; i++) {
      var o = i * 4;
      var t0 = (b0 - d[o] / 255) / b0;
      var t1 = (b1 - d[o + 1] / 255) / b1;
      var t2 = (b2 - d[o + 2] / 255) / b2;
      t0 = t0 < 0 ? 0 : (t0 > 1 ? 1 : t0);
      t1 = t1 < 0 ? 0 : (t1 > 1 ? 1 : t1);
      t2 = t2 < 0 ? 0 : (t2 > 1 ? 1 : t2);
      var mx = Math.max(t0, Math.max(t1, t2));
      hist[Math.min(1023, Math.round(mx * 1023))]++;
    }
    var need = Math.max(10, n * (1 - clipPct / 100)), acc = 0, idx = 1023;
    for (var k = 1023; k >= 0; k--) { acc += hist[k]; if (acc >= need) { idx = k; break; } }
    return Math.max(0.3, (idx + 1) / 1024);
  }

  function runNoBase() {
    if (!srcData) { setStatus('先打开文档并等预览生成', true); return; }
    var est = estimateBaseNoBorder();
    if (!est) { setStatus('估算失败：画面信息不足', true); return; }
    S.base = [est[0], est[1], est[2]];
    syncBase();
    var white = whiteFromPixels(S.base, 99.9);
    var blk = S.black;
    var hi = Math.round(255 - blk - (255 - blk) * white);
    S.high = Math.max(0, Math.min(120, hi));
    $('sHigh').value = S.high;
    $('vHigh').textContent = S.high;
    touched();
    var bs = S.base.map(function (x) { return Math.round(x); }).join(' / ');
    srcInfo.textContent = '来源：无片基估算（' + bs + '）';
    setStatus('无片基模式：片基 ' + bs + '，白场补偿 +' + (Math.round((1 / white - 1) * 1000) / 10) + '%' +
              (white < 0.82 ? '（画面偏暗，估算可能偏低，可再用吸管微调）' : ''));
  }
  // ------------------------------------------------------------ 反转片（正片）估算
  // 反转片和负片的关键差别（实测 E-6 片条）：
  //   · 没有橙色色罩，不需要反相；
  //   · 未曝光的片基在反转冲洗中被显影成**最大密度 → 黑的**（负片正好相反，是亮橙）。
  //     所以"片基"在这里是**黑点**参考，不是白点。
  // 做法：① 排除纯白（扫描台背景 / 齿孔，实测占 13%），② 最暗 2% 当黑点，
  //       ③ 画面内容最亮 0.5% 当白点。逐通道取，顺带消掉扫描器的通道偏置。
  function estimatePositive() {
    if (!srcData) return null;
    var d = srcData.data, n = srcData.width * srcData.height, i, o, v;
    var lum = new Int32Array(n), cnt = 0;
    for (i = 0; i < n; i++) {
      o = i * 4;
      var r = d[o], g = d[o + 1], b = d[o + 2];
      if (r >= 250 && g >= 250 && b >= 250) { lum[i] = -1; continue; }  // 扫描台 / 齿孔
      lum[i] = (r * 77 + g * 150 + b * 29) >> 8;
      cnt++;
    }
    if (cnt < 1000) return null;

    var hist = new Uint32Array(256);
    for (i = 0; i < n; i++) if (lum[i] >= 0) hist[lum[i]]++;

    var needLo = Math.max(50, cnt * 0.02), acc = 0, thrLo = 0;
    for (v = 0; v < 256; v++) { acc += hist[v]; if (acc >= needLo) { thrLo = v; break; } }
    var needHi = Math.max(50, cnt * 0.005), acc2 = 0, thrHi = 255;
    for (v = 255; v >= 0; v--) { acc2 += hist[v]; if (acc2 >= needHi) { thrHi = v; break; } }
    if (thrHi - thrLo < 24) return null;      // 反差太小，估不准

    var br = 0, bg = 0, bb = 0, bm = 0, wr = 0, wg = 0, wb2 = 0, wm = 0;
    for (i = 0; i < n; i++) {
      var l = lum[i];
      if (l < 0) continue;
      o = i * 4;
      if (l <= thrLo) { br += d[o]; bg += d[o + 1]; bb += d[o + 2]; bm++; }
      else if (l >= thrHi) { wr += d[o]; wg += d[o + 1]; wb2 += d[o + 2]; wm++; }
    }
    if (!bm || !wm) return null;
    return {
      blk: [br / bm, bg / bm, bb / bm],
      base: [wr / wm, wg / wm, wb2 / wm]
    };
  }

  function runPositive() {
    if (!srcData) { setStatus('先打开文档并等预览生成', true); return; }
    var est = estimatePositive();
    if (!est) { setStatus('反转片估算失败：画面信息不足', true); return; }
    var blk = est.blk, base = est.base;
    for (var c = 0; c < 3; c++) {
      if (base[c] < 32) base[c] = 32;
      if (base[c] <= blk[c] + 8) base[c] = blk[c] + 8;   // 保证白点高于黑点
    }
    S.blk = blk; S.base = base;
    S.black = 0; S.high = 0;
    syncBase(); touched();
    var bs = function (a) { return a.map(function (x) { return Math.round(x); }).join(' / '); };
    srcInfo.textContent = '来源：反转片自动（白点 ' + bs(base) + '，黑点 ' + bs(blk) + '）';
    var warm = (base[0] - base[2]);
    setStatus('反转片：白点 ' + bs(base) + '，黑点 ' + bs(blk) +
              (Math.abs(warm) >= 8 ? '；高光偏' + (warm > 0 ? '暖' : '冷') +
                Math.round(Math.abs(warm)) + '，点预览图取中性色可再校' : ''));
  }

  // ------------------------------------------------------------ 取色
  function setNeutralFrom(pre) {
    var avg = (pre[0] + pre[1] + pre[2]) / 3;
    if (avg < 8) { setStatus('取到的位置太暗，换一块更亮的灰/白', true); return; }
    for (var i = 0; i < 3; i++) S.wb[i] = Math.max(0.4, Math.min(2.5, avg / Math.max(1, pre[i])));
    S.temp = 0; S.tint = 0;
    syncTone();
    touched();
    setStatus('白平衡已按取样点设定：' + pre.map(function (v) { return Math.round(v); }).join(','));
  }

  // 预览坐标换算（画布显示尺寸 vs 缩略图像素）
  function cvPos(ev) {
    var rect = cv.getBoundingClientRect();
    if (!rect.width) return null;
    return {
      x: Math.floor((ev.clientX - rect.left) / rect.width * cv.width),
      y: Math.floor((ev.clientY - rect.top) / rect.height * cv.height)
    };
  }

  // 在 (x,y) 附近取半径 r 的平均原始色
  function avgAround(x, y, r) {
    var sr = 0, sg = 0, sb = 0, cnt = 0;
    for (var dy = -r; dy <= r; dy++) {
      for (var dx = -r; dx <= r; dx++) {
        var xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= srcData.width || yy >= srcData.height) continue;
        var i = (yy * srcData.width + xx) * 4;
        sr += srcData.data[i]; sg += srcData.data[i + 1]; sb += srcData.data[i + 2]; cnt++;
      }
    }
    return cnt ? [sr / cnt, sg / cnt, sb / cnt] : null;
  }

  // 悬停 = 放大镜（看得出点的是哪、现在是不是已经中性）
  cv.addEventListener('mousemove', function (ev) {
    if (!srcData) return;
    var p = cvPos(ev);
    if (!p) return;
    hoverPos = { x: p.x, y: p.y, cx: ev.clientX, cy: ev.clientY };
    drawMag(p.x, p.y, ev.clientX, ev.clientY);
  });
  cv.addEventListener('mouseleave', function () {
    hoverPos = null;
    magEl.style.display = 'none';
    pvtagEl.textContent = '悬停=放大镜（放大的是处理后的画面） · 点击=取中性色';
  });

  // 点击预览图 = 取中性色（取 5x5 平均，降噪）
  cv.addEventListener('click', function (ev) {
    if (!srcData) return;
    var p = cvPos(ev);
    if (!p) return;
    var avg = avgAround(p.x, p.y, 2);
    if (!avg) return;
    lastPick = p;
    setNeutralFrom(negToPreWb(avg));
    drawMag(p.x, p.y, ev.clientX, ev.clientY);
  });

  // 画布吸管：切工具 + 轮询前景色
  // 结束取色：停轮询 + 恢复「去色罩」层可见性
  function endPick() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    evalHost('FM.pickEnd()', function () { });
  }

  // PS 画布取色：先临时藏掉「去色罩」层（否则吸到的是转换后的层），
  // 切到吸管，轮询前景色；吸到就应用并恢复。
  $('btnEye').onclick = function () {
    evalHost('FM.pickBegin()', function () {
      evalHost("FM.setTool('eyedropperTool')", function () {
        setStatus('已切到吸管（「去色罩」层已临时隐藏）：在画布上点一下中性灰/白…');
        var start = null, ticks = 0;
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = setInterval(function () {
          evalHost('FM.fg()', function (r) {
            var o = kv(r);
            if (o.ok !== '1') return;
            var c = [+o.r, +o.g, +o.b];
            if (!start) { start = c; return; }
            if (Math.abs(c[0] - start[0]) + Math.abs(c[1] - start[1]) + Math.abs(c[2] - start[2]) > 1.5) {
              endPick();
              setNeutralFrom(negToPreWb(c));
              setStatus('画布取色完成：' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) +
                        '（「去色罩」层已恢复显示）');
            } else if (++ticks > 100) {
              endPick();
              setStatus('已取消取色（「去色罩」层已恢复显示）');
            }
          });
        }, 300);
      });
    });
  };

  // 读前景色：先用 PS 吸管在画布上吸好，再点这里。不藏层，所以要自己注意吸的是原始片。
  $('btnFg').onclick = function () {
    evalHost('FM.fg()', function (r) {
      var o = kv(r);
      if (o.ok !== '1') { setStatus('读不到前景色', true); return; }
      var c = [+o.r, +o.g, +o.b];
      setNeutralFrom(negToPreWb(c));
      setStatus('已按当前前景色校正：' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) +
                '（应吸在原始片上，不是「去色罩」层）');
    });
  };

  // ------------------------------------------------------------- 事件

  $('btnNoBase').onclick = function () { if (S.mode === 'pos') runPositive(); else runNoBase(); };
  $('btnNeg').onclick = function () { setMode('neg'); };
  $('btnPos').onclick = function () { setMode('pos'); };
  $('inR').oninput = function () { S.base[0] = parseFloat(this.value) || 1; touched(); };
  $('inG').oninput = function () { S.base[1] = parseFloat(this.value) || 1; touched(); };
  $('inB').oninput = function () { S.base[2] = parseFloat(this.value) || 1; touched(); };
  $('iBR').oninput = function () { S.blk[0] = parseFloat(this.value) || 0; touched(); };
  $('iBG').oninput = function () { S.blk[1] = parseFloat(this.value) || 0; touched(); };
  $('iBB').oninput = function () { S.blk[2] = parseFloat(this.value) || 0; touched(); };

  $('sBlack').oninput = function () { S.black = +this.value; $('vBlack').textContent = this.value; touched(); };
  $('sGamma').oninput = function () {
    var v = +this.value; S.gamma = v / 100;
    $('vGamma').textContent = (v / 100).toFixed(2); touched();
  };
  $('sHigh').oninput = function () { S.high = +this.value; $('vHigh').textContent = this.value; touched(); };
  $('sTemp').oninput = function () { S.temp = +this.value; $('vTemp').textContent = this.value; touched(); };
  $('sTint').oninput = function () { S.tint = +this.value; $('vTint').textContent = this.value; touched(); };

  $('btnAuto').onclick = function () {
    if (S.mode === 'pos') { setStatus('估正片白点/黑点…'); runPositive(); return; }
    setStatus('检测片基…');
    evalHost('FM.detect(0)', function (r) {
      var o = kv(r);
      if (o.ok !== '1') { setStatus('检测失败', true); return; }
      S.base = [+o.r, +o.g, +o.b];
      syncBase(); srcInfo.textContent = '来源：' + o.how; touched();
      setStatus('片基 ' + S.base.join(' / '));
    });
  };

  $('btnSel').onclick = function () {
    evalHost('FM.selection()', function (r0) {
      var o0 = kv(r0);
      if (o0.ok !== '1') {
        evalHost("FM.setTool('marqueeRectTool')", function () {
          setStatus('已切到选框工具：在画布上框一段片基，再点「用选区取样」');
        });
        return;
      }
      if (S.mode === 'pos') {
        // 正片：框的是"片基黑框"还是"白色参考"？按亮度自动归到黑点/白点
        evalHost('FM.selMean()', function (rs) {
          var os = kv(rs);
          if (os.ok !== '1') { setStatus('选区取样失败', true); return; }
          var m = [+os.r, +os.g, +os.b];
          var lumv = (m[0] * 77 + m[1] * 150 + m[2] * 29) / 256;
          if (lumv < 64) {
            S.blk = m;
            srcInfo.textContent = '来源：选区（黑点 ' + m.map(function (x) { return Math.round(x); }).join(' / ') + '）';
            setStatus('已用选区设定片基黑点：' + m.map(function (x) { return Math.round(x); }).join(' / '));
          } else {
            if (m[0] <= S.blk[0] + 8) { setStatus('选到的位置太暗或和白点太近，换一块更亮的中性白', true); return; }
            S.base = m;
            srcInfo.textContent = '来源：选区（白点 ' + m.map(function (x) { return Math.round(x); }).join(' / ') + '）';
            setStatus('已用选区设定白点：' + m.map(function (x) { return Math.round(x); }).join(' / '));
          }
          syncBase(); touched();
        });
        return;
      }
      evalHost('FM.detect(1)', function (r) {
        var o = kv(r);
        if (o.ok !== '1') { setStatus('选区取样失败', true); return; }
        S.base = [+o.r, +o.g, +o.b];
        syncBase(); srcInfo.textContent = '来源：' + o.how; touched();
        setStatus('已用选区片基 ' + S.base.join(' / '));
      });
    });
  };

  $('btnWbZero').onclick = function () {
    S.wb = [1, 1, 1]; S.temp = 0; S.tint = 0;
    syncTone(); touched(); setStatus('白平衡已归零');
  };

  $('btnApply').onclick = function () {
    var g = gains();
    var params = 'mode=' + S.mode +
                 ';r=' + S.base[0] + ';g=' + S.base[1] + ';b=' + S.base[2] +
                 ';k0=' + S.blk[0] + ';k1=' + S.blk[1] + ';k2=' + S.blk[2] +
                 ';black=' + S.black + ';high=' + S.high + ';gamma=' + S.gamma +
                 ';g0=' + g[0] + ';g1=' + g[1] + ';g2=' + g[2];
    setStatus('处理中（全分辨率）…');
    evalHost('FM.apply("' + params + '")', function (r) {
      var o = kv(r);
      if (o.ok === '1') {
        setStatus('已生成「' + o.layer + '」图层');
        loadProxy();
      } else {
        setStatus('失败：' + (o.msg || ''), true);
      }
    });
  };

  function doExport(fmt) {
    setStatus('导出中…');
    evalHost('FM.exportFile("' + fmt + '")', function (r) {
      var o = kv(r);
      if (o.ok === '1') setStatus('已导出：' + o.path);
      else setStatus('导出失败：' + (o.msg || ''), true);
    });
  }
  $('btnTif').onclick = function () { doExport('tif'); };
  $('btnJpg').onclick = function () { doExport('jpg'); };

  $('btnRefresh').onclick = function () {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    loadProxy();
  };

  // ------------------------------------------------------------ 启动判定
  // 判一次片基：有边框就填好；没边框就标下 noBorder，等预览像素到位再估。
  function autoDetect() {
    if (noBorder !== null) return;
    evalHost('FM.detect(0)', function (r) {
      var o = kv(r);
      if (o.ok !== '1') return;
      if (String(o.how).indexOf('无边框') >= 0) {
        noBorder = true;
        srcInfo.textContent = '来源：' + o.how;
        tryNoBase();
      } else {
        noBorder = false;
        S.base = [+o.r, +o.g, +o.b];
        syncBase(); srcInfo.textContent = '来源：' + o.how; touched();
      }
    });
  }

  // 无片基：预览像素有了就自动估一次（等价于点按钮）
  function tryNoBase() {
    if (noBorder !== true) return;
    if (srcData) runNoBase();
    else srcInfo.textContent = '来源：无边框（等预览生成后自动估算）';
  }

  // ------------------------------------------------------------ 启动
  // 面板被关掉时如果还停在取色流程，「去色罩」层可能停在隐藏状态，这里兜一层。
  window.onbeforeunload = function () {
    try { evalHost('FM.pickEnd()', null); } catch (e) { }
  };

  syncTone(); showGains();
  loadProxy();
  setTimeout(function () {
    if (S.mode === 'pos') { if (srcData) runPositive(); }
    else { autoDetect(); tryNoBase(); }
  }, 600);
})();
