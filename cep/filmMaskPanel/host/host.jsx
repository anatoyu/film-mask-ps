// =====================================================================
//  胶片去色罩 · CEP 宿主脚本（ExtendScript / Photoshop 侧）
//  面板通过 evalScript 调用 $.global.FM 上的方法，返回值统一是
//  "k=v;k=v" 形式的字符串（ExtendScript 是 ES3，避开 JSON）
// =====================================================================
(function () {

    var PREFIX = "去色罩";
    var cTID = charIDToTypeID;

    // ---------------------------------------------------------- 小工具
    function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
    function r1(v) { return Math.round(v * 10) / 10; }
    function lum(c) { return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; }
    function pick(rows, idx) { var o = []; for (var i = 0; i < rows.length; i++) o.push(rows[i][idx]); return o; }
    function median(a) {
        a = a.slice().sort(function (p, q) { return p - q; });
        var n = a.length;
        return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
    }
    function stats(rows) {
        var n = rows.length, i, sr = 0, sg = 0, sb = 0;
        for (i = 0; i < n; i++) { sr += rows[i][0]; sg += rows[i][1]; sb += rows[i][2]; }
        var mr = sr / n, mg = sg / n, mb = sb / n, vr = 0, vg = 0, vb = 0;
        for (i = 0; i < n; i++) {
            vr += (rows[i][0] - mr) * (rows[i][0] - mr);
            vg += (rows[i][1] - mg) * (rows[i][1] - mg);
            vb += (rows[i][2] - mb) * (rows[i][2] - mb);
        }
        return { r: mr, g: mg, b: mb, std: Math.max(Math.sqrt(vr / n), Math.sqrt(vg / n), Math.sqrt(vb / n)) };
    }
    function pxW(D) { return D.width.as("px"); }
    function pxH(D) { return D.height.as("px"); }
    function hasSel(D) {
        try { var b = D.selection.bounds; return b && b.length === 4; } catch (e) { return false; }
    }
    function deselectAll(D) { try { D.selection.deselect(); } catch (e) { } }

    function parseKv(s) {
        var o = {}, parts = String(s).split(";");
        for (var i = 0; i < parts.length; i++) {
            var p = parts[i].split("=");
            if (p.length >= 2) o[p[0]] = p.slice(1).join("=");
        }
        return o;
    }
    function num(o, k, dflt) {
        var v = parseFloat(o[k]);
        return isNaN(v) ? dflt : v;
    }

    // ---------------------------------------------------------- 取样
    var sampleScale = 1, scaleChecked = false;

    function initScale(D) {
        var b = D.bitsPerChannel;
        if (b === BitsPerChannelType.THIRTYTWO) sampleScale = 255;
        else if (b === BitsPerChannelType.SIXTEEN) sampleScale = 255 / 32768;
        else sampleScale = 1;
        scaleChecked = false;
    }

    function sampleAt(D, x, y) {
        x = clamp(Math.round(x), 0, pxW(D) - 1);
        y = clamp(Math.round(y), 0, pxH(D) - 1);
        var cs = D.colorSamplers.add([x, y]);
        var v;
        try {
            var c = cs.color;
            if (!c.rgb) return null;
            v = [c.rgb.red, c.rgb.green, c.rgb.blue];
        } finally {
            try { cs.remove(); } catch (e) { }
        }
        if (!scaleChecked) {
            scaleChecked = true;
            var mx = Math.max(v[0], v[1], v[2]);
            var b2 = D.bitsPerChannel;
            if (b2 === BitsPerChannelType.SIXTEEN && mx <= 255.6) sampleScale = 1;
            if (b2 === BitsPerChannelType.THIRTYTWO && mx > 1.05) sampleScale = 1;
        }
        return [clamp(v[0] * sampleScale, 0, 255), clamp(v[1] * sampleScale, 0, 255), clamp(v[2] * sampleScale, 0, 255)];
    }

    function detectBorder(D) {
        var W = pxW(D), H = pxH(D);
        var ix = clamp(Math.round(W * 0.015), 2, 40);
        var iy = clamp(Math.round(H * 0.015), 2, 40);
        var fr = [0.10, 0.40, 0.70, 0.90];
        var pts = [], i, s = [];
        for (i = 0; i < fr.length; i++) {
            pts.push([fr[i] * W, iy]);
            pts.push([fr[i] * W, H - 1 - iy]);
            pts.push([ix, fr[i] * H]);
            pts.push([W - 1 - ix, fr[i] * H]);
        }
        for (i = 0; i < pts.length; i++) { var v = sampleAt(D, pts[i][0], pts[i][1]); if (v) s.push(v); }
        if (!s.length) return { r: 199, g: 133, b: 77, how: "默认值" };
        s.sort(function (p, q) { return lum(p) - lum(q); });
        var keep = s.slice(Math.floor(s.length * 0.4));
        var st = stats(keep);
        if (st.std < 14 && lum([st.r, st.g, st.b]) > 25) {
            return { r: median(pick(keep, 0)), g: median(pick(keep, 1)), b: median(pick(keep, 2)), how: "片基边框" };
        }
        var g = [], gx, gy;
        for (gy = 0; gy < 5; gy++) {
            for (gx = 0; gx < 5; gx++) {
                var vv = sampleAt(D, W * (0.1 + 0.2 * gx), H * (0.1 + 0.2 * gy));
                if (vv) g.push(vv);
            }
        }
        if (g.length < 3) return { r: 199, g: 133, b: 77, how: "默认值" };
        g.sort(function (p, q) { return lum(q) - lum(p); });
        var t = [g[0], g[1], g[2]];
        return {
            r: (t[0][0] + t[1][0] + t[2][0]) / 3,
            g: (t[0][1] + t[1][1] + t[2][1]) / 3,
            b: (t[0][2] + t[1][2] + t[2][2]) / 3,
            how: "最亮区域（无边框）"
        };
    }

    function detectFromSelection(D) {
        if (!hasSel(D)) return null;
        var b = D.selection.bounds;
        var x0 = b[0].as("px"), y0 = b[1].as("px");
        var x1 = b[2].as("px"), y1 = b[3].as("px");
        var cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
        var pts = [[cx, cy],
                   [x0 + (x1 - x0) * 0.25, cy], [x0 + (x1 - x0) * 0.75, cy],
                   [cx, y0 + (y1 - y0) * 0.25], [cx, y0 + (y1 - y0) * 0.75]];
        var s = [];
        for (var i = 0; i < pts.length; i++) { var v = sampleAt(D, pts[i][0], pts[i][1]); if (v) s.push(v); }
        if (!s.length) return null;
        return { r: median(pick(s, 0)), g: median(pick(s, 1)), b: median(pick(s, 2)), how: "选区" };
    }

    // ---------------------------------------------------------- 色阶
    function levelsOn(D, layer, ch, ib, iw, gamma, ob, ow) {
        try {
            if (ch >= 0) D.activeChannels = [D.channels[ch]];
            else D.activeChannels = D.componentChannels;
            layer.adjustLevels(ib, iw, gamma, ob, ow);
        } finally {
            try { D.activeChannels = D.componentChannels; } catch (e) { }
        }
    }

    function dropLayer(D, name) {
        for (var i = D.layers.length - 1; i >= 0; i--) {
            if (D.layers[i].name === name) { try { D.layers[i].remove(); } catch (e) { } }
        }
    }

    // 按名字设可见性（不持有图层引用，避免文档切换后引用失效/静默失败）
    function setLayerVisible(D, name, vis) {
        if (!D) return;
        try {
            for (var i = 0; i < D.layers.length; i++) {
                if (D.layers[i].name === name) {
                    try { D.layers[i].visible = vis; } catch (e) { }
                }
            }
        } catch (e) { }
    }

    // 去色罩 / 片基归零 + 影调 + 白平衡（全分辨率，作用在一个复制层上）
    function convert(D, p) {
        deselectAll(D);
        dropLayer(D, PREFIX);
        var b;
        if (D.layers.length === 1) {
            b = D.layers[0].duplicate();
        } else {
            var tmp = D.duplicate("fm_flat_tmp", true);
            try {
                b = tmp.layers[0].duplicate(D, ElementPlacement.PLACEATBEGINNING);
            } finally {
                tmp.close(SaveOptions.DONOTSAVECHANGES);
                app.activeDocument = D;
            }
        }
        D.activeLayer = b;

        var base = [p.r, p.g, p.b];
        var blk = [p.k0, p.k1, p.k2];
        if (p.mode === "pos") {
            // 反转片：**不反相**。逐通道色阶 inBlack=黑点, inWhite=白点 → out=(v-blk)/(base-blk)
            for (var i = 0; i < 3; i++) {
                var wv = clamp(base[i], 2, 255);
                var kv2 = clamp(blk[i], 0, 250);
                if (wv <= kv2 + 1) wv = kv2 + 1;
                levelsOn(D, b, i, kv2, wv, 1, 0, 255);
            }
        } else {
            executeAction(cTID("Invr"), undefined, DialogModes.NO);
            // 负片：反相后把 [255-base, 255] 拉到 [0,255] → out=(base-in)/base
            for (var i2 = 0; i2 < 3; i2++) {
                var bv = clamp(base[i2], 1, 254);
                levelsOn(D, b, i2, 255 - bv, 255, 1, 0, 255);
            }
        }
        // 影调（复合通道）
        if (p.black > 0 || p.high > 0 || Math.abs(p.gamma - 1) > 0.001) {
            levelsOn(D, b, -1, p.black, 255 - p.high, p.gamma, 0, 255);
        }
        // 白平衡（逐通道增益）
        var g = [p.g0, p.g1, p.g2];
        for (var k = 0; k < 3; k++) {
            var gg = clamp(g[k], 0.25, 4);
            if (gg > 0.996 && gg < 1.004) continue;
            if (gg >= 1) levelsOn(D, b, k, 0, clamp(255 / gg, 1, 254.5), 1, 0, 255);
            else levelsOn(D, b, k, 0, 255, 1, 0, clamp(255 * gg, 1, 255));
        }
        b.name = PREFIX;
        b.visible = true;
        return b;
    }

    // ================================================================ 对外
    $.global.FM = {

        // 当前文档信息
        info: function () {
            var D = app.activeDocument;
            if (!D) return "ok=0";
            return "ok=1;name=" + D.name + ";w=" + Math.round(pxW(D)) + ";h=" + Math.round(pxH(D)) +
                   ";bits=" + (D.bitsPerChannel === BitsPerChannelType.SIXTEEN ? 16 :
                               (D.bitsPerChannel === BitsPerChannelType.THIRTYTWO ? 32 : 8)) +
                   ";mode=" + D.mode + ";sel=" + (hasSel(D) ? 1 : 0) +
                   ";layers=" + D.layers.length;
        },

        // 自动检测片基：useSel=1 时优先用选区
        detect: function (useSel) {
            var D = app.activeDocument;
            if (!D) return "ok=0";
            initScale(D);
            var d = null;
            if (useSel) d = detectFromSelection(D);
            if (!d) d = detectBorder(D);
            return "ok=1;r=" + r1(d.r) + ";g=" + r1(d.g) + ";b=" + r1(d.b) + ";how=" + d.how;
        },

        // 生成预览用的小图（JPEG），返回路径 + 尺寸
        // 顺序很讲究：duplicate 之后副本才是 activeDocument，
        // resizeImage/saveAs 必须在副本**还活着**的时候做；
        // 而恢复图层可见性必须先把 activeDocument 切回原文档（否则静默失败）。
        makeThumb: function (targetW) {
            var D = app.activeDocument;
            if (!D) return "ok=0";
            var w = clamp(Math.round(targetW || 900), 160, 2000);
            var h = Math.max(1, Math.round(w * pxH(D) / pxW(D)));
            var tmp = null, path = "";

            // 预览必须基于「原始片」。点过「应用到图层」后文档顶层多了一个已经是正片的
            // 「去色罩」层，若直接缩略就会被面板再当一次负片算（二次去色罩，预览变脏）。
            setLayerVisible(D, PREFIX, false);
            try {
                tmp = D.duplicate("fm_thumb_tmp", true);
            } catch (e1) {
                setLayerVisible(D, PREFIX, true);
                return "ok=0;msg=复制文档失败：" + e1.message;
            }
            if (!tmp) { setLayerVisible(D, PREFIX, true); return "ok=0;msg=复制文档失败"; }

            try {
                // 不假设 duplicate 一定把副本设成活动文档，显式切一次更保险
                try { app.activeDocument = tmp; } catch (e0) { }
                tmp.resizeImage(w, h, 72, ResampleMethod.BICUBIC);
                var f = new File(Folder.temp.fsName + "/FilmMask_cep_thumb.jpg");
                var jp = new JPEGSaveOptions();
                jp.quality = 9;   // 预览图质量高一点，避免本身噪点
                jp.embedColorProfile = false;
                tmp.saveAs(f, jp, true, Extension.LOWERCASE);
                path = f.fsName;
            } catch (e2) {
                return "ok=0;msg=生成缩略图失败：" + e2.message;
            } finally {
                try { tmp.close(SaveOptions.DONOTSAVECHANGES); } catch (e3) { }
                // 切回原文档后再恢复可见性（对非活动文档改 visible 会静默失败）
                try { app.activeDocument = D; } catch (e4) { }
                setLayerVisible(D, PREFIX, true);
            }
            return "ok=1;path=" + path + ";w=" + w + ";h=" + h;
        },

        // 全分辨率转换 → 生成「去色罩」图层
        apply: function (paramsStr) {
            var D = app.activeDocument;
            if (!D) return "ok=0;msg=没有打开的文档";
            var o = parseKv(paramsStr);
            var p = {
                mode: (o.mode === "pos") ? "pos" : "neg",
                r: num(o, "r", 199), g: num(o, "g", 133), b: num(o, "b", 77),
                k0: num(o, "k0", 0), k1: num(o, "k1", 0), k2: num(o, "k2", 0),
                black: num(o, "black", 4), high: num(o, "high", 0), gamma: num(o, "gamma", 1),
                g0: num(o, "g0", 1), g1: num(o, "g1", 1), g2: num(o, "g2", 1)
            };
            try {
                convert(D, p);
                return "ok=1;layer=" + PREFIX;
            } catch (e) {
                return "ok=0;msg=" + e.message;
            }
        },

        // 取色期间临时藏掉「去色罩」层：否则吸管吸到的是转换后的合成结果，
        // 再喂回面板公式就等于二次处理。pickEnd 负责恢复（必须恢复！）。
        pickBegin: function () {
            var D = app.activeDocument;
            if (!D) return "ok=0";
            setLayerVisible(D, PREFIX, false);
            return "ok=1";
        },

        pickEnd: function () {
            try { app.activeDocument = app.activeDocument; } catch (e) { }
            setLayerVisible(app.activeDocument, PREFIX, true);
            return "ok=1";
        },

        // 当前选区（没有就 ok=0）
        selection: function () {
            var D = app.activeDocument;
            if (!D || !hasSel(D)) return "ok=0";
            var b = D.selection.bounds;
            return "ok=1;x0=" + Math.round(b[0].as("px")) + ";y0=" + Math.round(b[1].as("px")) +
                   ";x1=" + Math.round(b[2].as("px")) + ";y1=" + Math.round(b[3].as("px"));
        },

        setTool: function (name) {
            try { app.currentTool = name; return "ok=1;tool=" + app.currentTool; }
            catch (e) { return "ok=0;msg=" + e.message; }
        },

        // 前景色（吸管点一下就会变）
        fg: function () {
            try {
                var c = app.foregroundColor;
                if (!c || !c.rgb) return "ok=0";
                return "ok=1;r=" + r1(c.rgb.red) + ";g=" + r1(c.rgb.green) + ";b=" + r1(c.rgb.blue);
            } catch (e) { return "ok=0"; }
        },

        // 选区内的平均色（取 9 个点；正片模式用它定黑点/白点）
        selMean: function () {
            var D = app.activeDocument;
            if (!D || !hasSel(D)) return "ok=0";
            initScale(D);
            var bb = D.selection.bounds;
            var x0 = bb[0].as("px"), y0 = bb[1].as("px");
            var x1 = bb[2].as("px"), y1 = bb[3].as("px");
            if (x1 - x0 < 3 || y1 - y0 < 3) return "ok=0;msg=选区太小";
            var sr = 0, sg = 0, sb = 0, n = 0, i, j;
            for (j = 1; j <= 3; j++) {
                for (i = 1; i <= 3; i++) {
                    var v = sampleAt(D, x0 + (x1 - x0) * i / 4, y0 + (y1 - y0) * j / 4);
                    if (v) { sr += v[0]; sg += v[1]; sb += v[2]; n++; }
                }
            }
            if (!n) return "ok=0";
            return "ok=1;r=" + r1(sr / n) + ";g=" + r1(sg / n) + ";b=" + r1(sb / n);
        },

        // 在画布上按坐标取样（给面板点预览图用，坐标按文档像素）
        pickAt: function (x, y) {
            var D = app.activeDocument;
            if (!D) return "ok=0";
            initScale(D);
            var sc = pxW(D) / (parseFloat(arguments[2]) || pxW(D));
            var v = sampleAt(D, parseFloat(x) * sc, parseFloat(y) * sc);
            if (!v) return "ok=0";
            return "ok=1;r=" + r1(v[0]) + ";g=" + r1(v[1]) + ";b=" + r1(v[2]);
        },

        // 导出：fmt=tif|jpg，存到原图旁边
        exportFile: function (fmt) {
            var D = app.activeDocument;
            if (!D) return "ok=0;msg=没有打开的文档";
            var dir;
            try { dir = D.path ? D.path.fsName : Folder.desktop.fsName; } catch (e) { dir = Folder.desktop.fsName; }
            var baseName = D.name.replace(/\.[^\.]+$/, "");
            var ext = (fmt === "jpg") ? ".jpg" : ".tif";
            var out = new File(dir + "/" + baseName + "_pos" + ext);
            var n = 1;
            while (out.exists) { out = new File(dir + "/" + baseName + "_pos" + n + ext); n++; }
            try {
                if (fmt === "jpg") {
                    var jo = new JPEGSaveOptions();
                    jo.quality = 12;
                    jo.embedColorProfile = true;
                    D.saveAs(out, jo, true, Extension.LOWERCASE);
                } else {
                    var to = new TiffSaveOptions();
                    to.imageCompression = TIFFEncoding.NONE;
                    to.layers = false;
                    to.embedColorProfile = true;
                    try {
                        to.bitsPerChannel = (D.bitsPerChannel === BitsPerChannelType.SIXTEEN)
                            ? BitsPerChannelType.SIXTEEN : BitsPerChannelType.EIGHT;
                    } catch (e) { }
                    D.saveAs(out, to, true, Extension.LOWERCASE);
                }
                return "ok=1;path=" + out.fsName;
            } catch (e2) {
                return "ok=0;msg=" + e2.message;
            }
        },

        version: function () { return "1.0"; }
    };

    // 自检标记：CEP 载入宿主脚本时写一行，便于排查
    try {
        var mf = new File(Folder.temp.fsName + "/FilmMask_cep_host.txt");
        mf.encoding = "UTF-8";
        mf.open("w");
        mf.write("loaded " + (new Date()).toString());
        mf.close();
    } catch (e) { }

})();
