<#
  FilmMaskEngine.ps1  —  胶片负片去色罩转换引擎 (Windows PowerShell 5.1+)
  ================================================================
  原理：彩色负片的未曝光片基带有一层橙色色罩（mask）。扫描后每个通道都
        叠加了一层 "片基密度 + 色罩" 的偏置。去色罩的本质是逐通道做

            out_c = (base_c - in_c) / base_c

        也就是：以片基色为白场（最亮值）反相并归一化。片基色越亮，
        反相后越黑；这与真实的印片/密度关系一致。

  用法：
    # 单张
    powershell -ExecutionPolicy Bypass -File FilmMaskEngine.ps1 `
        -InputPath  neg.tif -OutputPath pos.tif

    # 手动指定片基（0-255）、加一点对比、16bit 输出
    ... -InputPath neg.tif -OutputPath pos.tif -BaseR 199 -BaseG 143 -BaseB 86 -Black 0.02 -Gamma 1.08 -BitDepth 16

    # 整个文件夹
    ... -FolderPath D:\scans -OutFolderPath D:\scans_out -Recurse

    # 只检测、不改文件
    ... -InputPath neg.tif -AnalyzeOnly
#>
[CmdletBinding()]
param(
    [string]$JobFile,
    [string]$DoneFile,
    [string]$InputPath,
    [string]$OutputPath,
    [string]$FolderPath,
    [string]$OutFolderPath,
    [switch]$Recurse,

    [double]$BaseR = -1,
    [double]$BaseG = -1,
    [double]$BaseB = -1,

    [double]$Black = 0.0,          # 输出黑场 0..0.3（抬高黑位的反向：越大越黑 / 越有反差）
    [double]$Gamma = 1.0,          # 中间调 0.4..2.5（>1 提亮）
    [double]$Exposure = 0.0,       # 曝光补偿 EV -3..+3
    [double]$White = 0.0,          # 手动白场 0..1（0 = 自动）
    [switch]$NoAutoLevels,         # 关闭自动白场（输出会偏灰，适合再去 LR/PS 里调）
    [double]$AutoClip = 0.004,     # 自动白场裁切比例（0.004 = 0.4% 最亮像素被裁到白）

    [ValidateSet('auto', 'border', 'brightness')]
    [string]$Detect = 'auto',

    [ValidateSet('auto', '8', '16')]
    [string]$BitDepth = 'auto',

    [int]$JpegQuality = 95,

    [string]$LogPath,
    [switch]$AnalyzeOnly,
    [switch]$Quiet
)

$ErrorActionPreference = 'Stop'

# 失败时写回执，供调用方（PS 脚本）快速判断
trap {
    if ($DoneFile) {
        [System.IO.File]::WriteAllText($DoneFile, "ERR: " + $_.Exception.Message, (New-Object System.Text.UTF8Encoding $false))
    }
    exit 1
}

# ----------------------------------------------------------------------
# 从 job 文件读取参数（UTF-8，一条 key=value 一行）。
# Lightroom 插件用它来传中文路径，避开命令行编码问题。
# ----------------------------------------------------------------------
if ($JobFile) {
    if (-not (Test-Path $JobFile)) { throw "找不到 job 文件: $JobFile" }
    $kv = @{}
    foreach ($line in [System.IO.File]::ReadAllLines($JobFile, [System.Text.Encoding]::UTF8)) {
        if ($line -match '^\s*([A-Za-z]+)\s*=\s*(.*)$') { $kv[$matches[1].ToLower()] = $matches[2].Trim() }
    }
    if ($kv['in']) { $InputPath = $kv['in'] }
    if ($kv['out']) { $OutputPath = $kv['out'] }
    if ($kv['base']) {
        $pp = $kv['base'].Split(',')
        if ($pp.Length -ge 3) { $BaseR = [double]$pp[0]; $BaseG = [double]$pp[1]; $BaseB = [double]$pp[2] }
    }
    if ($kv['black']) { $Black = [double]$kv['black'] }
    if ($kv['gamma']) { $Gamma = [double]$kv['gamma'] }
    if ($kv['exposure']) { $Exposure = [double]$kv['exposure'] }
    if ($kv['white']) { $White = [double]$kv['white'] }
    if ($kv['autoclip']) { $AutoClip = [double]$kv['autoclip'] }
    if ($kv['autolevels']) { $NoAutoLevels = ($kv['autolevels'] -eq '0') }
    if ($kv['detect']) { $Detect = $kv['detect'] }
    if ($kv['bitdepth']) { $BitDepth = $kv['bitdepth'] }
    if ($kv['jpegquality']) { $JpegQuality = [int]$kv['jpegquality'] }
    if ($kv['log']) { $LogPath = $kv['log'] }
    if ($kv['quiet'] -eq '1') { $Quiet = $true }
    if ($kv['done']) { $DoneFile = $kv['done'] }
}

# ----------------------------------------------------------------------
# 内嵌 C#：像素运算 + TIFF 写入（PowerShell 循环处理 2000 万像素太慢，
# 所以把核心放到编译过的 C# 里）
# ----------------------------------------------------------------------
$cs = @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace FilmMaskNs
{
    public static class Fm
    {
        public const string Version = "1.0";

        public class Opt
        {
            public double BaseR = -1;
            public double BaseG = -1;
            public double BaseB = -1;
            public double Black = 0.0;
            public double Gamma = 1.0;
            public double Exposure = 0.0;
            public double WhitePoint = 0.0;
            public bool AutoLevels = true;
            public double AutoClip = 0.004;
            public string Detect = "auto";
            public int BitDepth = 0;
            public int JpegQuality = 95;
            public bool AnalyzeOnly = false;
        }

        public class Res
        {
            public double BaseR;
            public double BaseG;
            public double BaseB;
            public double White = 1.0;
            public string DetectUsed = "";
            public bool UniformBorder;
            public double BorderStd;
            public int Width;
            public int Height;
            public int SrcDepth;
            public int OutDepth;
            public string OutPath = "";
            public string Warning = "";
        }

        private delegate double Gt(byte[] d, int o);

        // 8bit / 3ch (BGR)
        private static double R8_3(byte[] d, int o) { return d[o] * (1.0 / 255.0); }
        private static double G8_3(byte[] d, int o) { return d[o + 1] * (1.0 / 255.0); }
        private static double B8_3(byte[] d, int o) { return d[o + 2] * (1.0 / 255.0); }
        // 8bit / 4ch (BGRA)
        private static double R8_4(byte[] d, int o) { return d[o + 2] * (1.0 / 255.0); }
        private static double G8_4(byte[] d, int o) { return d[o + 1] * (1.0 / 255.0); }
        private static double B8_4(byte[] d, int o) { return d[o] * (1.0 / 255.0); }
        // 16bit / 3ch (uint16 BGR, little endian)
        private static double R16_3(byte[] d, int o) { return (double)(d[o] | (d[o + 1] << 8)) * (1.0 / 65535.0); }
        private static double G16_3(byte[] d, int o) { return (double)(d[o + 2] | (d[o + 3] << 8)) * (1.0 / 65535.0); }
        private static double B16_3(byte[] d, int o) { return (double)(d[o + 4] | (d[o + 5] << 8)) * (1.0 / 65535.0); }
        // 16bit / 4ch (BGRA)
        private static double R16_4(byte[] d, int o) { return (double)(d[o + 4] | (d[o + 5] << 8)) * (1.0 / 65535.0); }
        private static double G16_4(byte[] d, int o) { return (double)(d[o + 2] | (d[o + 3] << 8)) * (1.0 / 65535.0); }
        private static double B16_4(byte[] d, int o) { return (double)(d[o] | (d[o + 1] << 8)) * (1.0 / 65535.0); }

        // ---- WIC 解码：统一转成紧凑的 BGR24 / BGR48 缓冲 ----
        public class Frame : IDisposable
        {
            public int W, H, Depth, Bpp, Stride;
            public byte[] Data;
            private MemoryStream _ms;

            public static Frame Load(string path)
            {
                Frame f = new Frame();
                byte[] raw = File.ReadAllBytes(path);
                f._ms = new MemoryStream(raw, 0, raw.Length, false);
                System.Windows.Media.Imaging.BitmapDecoder dec =
                    System.Windows.Media.Imaging.BitmapDecoder.Create(
                        f._ms,
                        System.Windows.Media.Imaging.BitmapCreateOptions.PreservePixelFormat,
                        System.Windows.Media.Imaging.BitmapCacheOption.OnLoad);
                System.Windows.Media.Imaging.BitmapFrame bf = dec.Frames[0];

                int bits = bf.Format.BitsPerPixel;
                f.Depth = (bits >= 48 || bits == 16) ? 16 : 8;
                f.W = bf.PixelWidth;
                f.H = bf.PixelHeight;
                f.Bpp = 3 * (f.Depth / 8);
                f.Stride = f.W * f.Bpp;

                long total = (long)f.Stride * (long)f.H;
                if (total > 2000000000L) throw new Exception("图像过大，解码缓冲超过 2GB。");
                f.Data = new byte[(int)total];

                System.Windows.Media.Imaging.FormatConvertedBitmap conv =
                    new System.Windows.Media.Imaging.FormatConvertedBitmap();
                conv.BeginInit();
                conv.Source = bf;
                conv.DestinationFormat = (f.Depth == 16)
                    ? System.Windows.Media.PixelFormats.Rgb48
                    : System.Windows.Media.PixelFormats.Rgb24;
                conv.EndInit();
                try
                {
                    conv.CopyPixels(f.Data, f.Stride, 0);
                }
                catch (Exception ex)
                {
                    throw new Exception("无法把图像转成 RGB（可能是 CMYK 或特殊 ICC 的 TIFF）：" + ex.Message);
                }
                return f;
            }

            public void Dispose()
            {
                Data = null;
                if (_ms != null) { _ms.Dispose(); _ms = null; }
            }
        }

        public static Res Run(string inPath, string outPath, Opt o, string logPath)
        {
            Res r = new Res();
            byte[] buf = null;
            int stride = 0, w = 0, h = 0, bpp = 0;
            Gt gr = null, gg = null, gb = null;
            int srcDepth = 8;
            double baseR = 0.8, baseG = 0.55, baseB = 0.35;

            // 用 WIC 解码（GDI+ 的 16bit TIFF 解码是坏的，会给出错误像素值）
            Frame fr = null;
            try
            {
                fr = Frame.Load(inPath);
                w = fr.W; h = fr.H; stride = fr.Stride; bpp = fr.Bpp; buf = fr.Data;
                srcDepth = fr.Depth;
                if (srcDepth == 16) { gr = R16_3; gg = G16_3; gb = B16_3; }
                else { gr = R8_3; gg = G8_3; gb = B8_3; }

                // ---------- 1. 取片基色 ----------
                if (o.BaseR >= 0 && o.BaseG >= 0 && o.BaseB >= 0)
                {
                    baseR = o.BaseR / 255.0;
                    baseG = o.BaseG / 255.0;
                    baseB = o.BaseB / 255.0;
                    r.DetectUsed = "manual";
                }
                else
                {
                    double std = 0;
                    bool uniform = false;
                    DetectBase(buf, stride, w, h, bpp, gr, gg, gb, o.Detect,
                               out baseR, out baseG, out baseB, out uniform, out std, out r.DetectUsed);
                    r.UniformBorder = uniform;
                    r.BorderStd = std;
                }

                baseR = ClampD(baseR, 0.02, 1.0);
                baseG = ClampD(baseG, 0.02, 1.0);
                baseB = ClampD(baseB, 0.02, 1.0);

                // ---------- 2. 自动白场 ----------
                double white = 1.0;
                if (o.AutoLevels && o.WhitePoint <= 0)
                {
                    white = AutoWhite(buf, stride, w, h, bpp, gr, gg, gb, baseR, baseG, baseB, o.AutoClip);
                }
                else if (o.WhitePoint > 0)
                {
                    white = o.WhitePoint;
                }
                white = ClampD(white, 0.15, 1.0);

                // ---------- 3. 色调 LUT ----------
                int LUTN = 65536;
                double[] lut = new double[LUTN];
                for (int i = 0; i < LUTN; i++)
                {
                    double t = (double)i / (double)(LUTN - 1);
                    lut[i] = Tone(t / white, o);
                }

                // ---------- 4. 渲染 ----------
                string ext = Path.GetExtension(outPath);
                if (ext == null) ext = "";
                ext = ext.ToLowerInvariant();
                bool isJpeg = (ext == ".jpg" || ext == ".jpeg");
                bool isPng = (ext == ".png");
                int outDepth;
                if (isJpeg || isPng) outDepth = 8;
                else if (o.BitDepth == 8) outDepth = 8;
                else if (o.BitDepth == 16) outDepth = 16;
                else outDepth = (srcDepth == 16) ? 16 : 8;

                bool sixteen = (outDepth == 16);
                long total = (long)w * (long)h * 3L * (sixteen ? 2L : 1L);
                if (total > 1900000000L) throw new Exception("图像过大，输出缓冲超过 1.9GB，请改用 8bit 输出。");
                byte[] outBuf = new byte[(int)total];

                int oi = 0;
                for (int y = 0; y < h; y++)
                {
                    int row = y * stride;
                    for (int x = 0; x < w; x++)
                    {
                        int p = row + x * bpp;
                        double rv = gr(buf, p), gv = gg(buf, p), bv = gb(buf, p);

                        double tr = (baseR - rv) / baseR; if (tr < 0) tr = 0;
                        double tg = (baseG - gv) / baseG; if (tg < 0) tg = 0;
                        double tb = (baseB - bv) / baseB; if (tb < 0) tb = 0;

                        int ir = (int)(tr * (LUTN - 1)); if (ir < 0) ir = 0; if (ir > LUTN - 1) ir = LUTN - 1;
                        int ig = (int)(tg * (LUTN - 1)); if (ig < 0) ig = 0; if (ig > LUTN - 1) ig = LUTN - 1;
                        int ib = (int)(tb * (LUTN - 1)); if (ib < 0) ib = 0; if (ib > LUTN - 1) ib = LUTN - 1;

                        double orr = lut[ir], ogg = lut[ig], obb = lut[ib];

                        if (sixteen)
                        {
                            int vr = (int)(orr * 65535.0 + 0.5); if (vr > 65535) vr = 65535;
                            int vg = (int)(ogg * 65535.0 + 0.5); if (vg > 65535) vg = 65535;
                            int vb = (int)(obb * 65535.0 + 0.5); if (vb > 65535) vb = 65535;
                            outBuf[oi] = (byte)(vr & 0xFF); outBuf[oi + 1] = (byte)(vr >> 8);
                            outBuf[oi + 2] = (byte)(vg & 0xFF); outBuf[oi + 3] = (byte)(vg >> 8);
                            outBuf[oi + 4] = (byte)(vb & 0xFF); outBuf[oi + 5] = (byte)(vb >> 8);
                            oi += 6;
                        }
                        else
                        {
                            int vr = (int)(orr * 255.0 + 0.5); if (vr > 255) vr = 255;
                            int vg = (int)(ogg * 255.0 + 0.5); if (vg > 255) vg = 255;
                            int vb = (int)(obb * 255.0 + 0.5); if (vb > 255) vb = 255;
                            outBuf[oi] = (byte)vr;
                            outBuf[oi + 1] = (byte)vg;
                            outBuf[oi + 2] = (byte)vb;
                            oi += 3;
                        }
                    }
                }

                r.BaseR = baseR; r.BaseG = baseG; r.BaseB = baseB;
                r.White = white;
                r.Width = w; r.Height = h;
                r.SrcDepth = srcDepth;
                r.OutDepth = outDepth;

                // ---------- 5. 写文件 ----------
                if (!o.AnalyzeOnly)
                {
                    if (isJpeg || isPng) SaveBitmap(outBuf, w, h, outPath, isJpeg, o.JpegQuality);
                    else WriteTiff(outPath, outBuf, w, h, outDepth);
                    r.OutPath = outPath;
                }
            }
            finally
            {
                if (fr != null) fr.Dispose();
            }

            // ---------- 提示 ----------
            StringBuilder warn = new StringBuilder();
            if (r.DetectUsed == "brightness")
                warn.Append("未检测到统一的片基边框，改用“最亮像素簇”估计片基。");
            if (r.BaseR < r.BaseB + 0.02)
                warn.Append(" 片基不是橙色（R<=B），可能不是彩色负片或已被裁切。");
            if (r.BaseR < 0.15 || r.BaseG < 0.15)
                warn.Append(" 片基很暗，扫描可能曝光不足，去色罩后噪声会明显。");
            r.Warning = warn.ToString().Trim();

            if (!String.IsNullOrEmpty(logPath))
            {
                StringBuilder sb = new StringBuilder();
                sb.Append("{\n");
                sb.Append("  \"engine\": \"FilmMask ").Append(Version).Append("\",\n");
                sb.Append("  \"input\": \"").Append(Esc(inPath)).Append("\",\n");
                sb.Append("  \"output\": \"").Append(Esc(outPath)).Append("\",\n");
                sb.Append("  \"base\": [").Append(R255(r.BaseR)).Append(", ").Append(R255(r.BaseG)).Append(", ").Append(R255(r.BaseB)).Append("],\n");
                sb.Append("  \"white\": ").Append(r.White.ToString("0.####", System.Globalization.CultureInfo.InvariantCulture)).Append(",\n");
                sb.Append("  \"detect\": \"").Append(r.DetectUsed).Append("\",\n");
                sb.Append("  \"size\": [").Append(r.Width).Append(", ").Append(r.Height).Append("],\n");
                sb.Append("  \"depth\": [").Append(r.SrcDepth).Append(", ").Append(r.OutDepth).Append("],\n");
                sb.Append("  \"warning\": \"").Append(Esc(r.Warning)).Append("\"\n");
                sb.Append("}\n");
                File.WriteAllText(logPath, sb.ToString(), new UTF8Encoding(false));
            }
            return r;
        }

        private static string R255(double v)
        {
            return Math.Round(v * 255.0, 1).ToString("0.#", System.Globalization.CultureInfo.InvariantCulture);
        }

        private static string Esc(string s)
        {
            if (s == null) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        private static double ClampD(double v, double lo, double hi)
        {
            if (v < lo) return lo;
            if (v > hi) return hi;
            return v;
        }

        private static double Tone(double t, Opt o)
        {
            if (t < 0) t = 0;
            if (t > 1) t = 1;
            if (o.Black > 0)
            {
                t = (t - o.Black) / (1.0 - o.Black);
                if (t < 0) t = 0;
                if (t > 1) t = 1;
            }
            if (o.Exposure != 0)
            {
                t = t * Math.Pow(2.0, o.Exposure);
                if (t > 1) t = 1;
            }
            if (o.Gamma != 1.0)
            {
                t = Math.Pow(t, 1.0 / o.Gamma);
            }
            return t;
        }

        // ---- 片基检测 ----
        private static void DetectBase(byte[] d, int stride, int w, int h, int bpp,
            Gt gr, Gt gg, Gt gb, string mode,
            out double br, out double bg, out double bb, out bool uniform, out double stdv, out string used)
        {
            br = 0.8; bg = 0.55; bb = 0.35;
            uniform = false; stdv = 0; used = "brightness";

            // ---- 边框法 ----
            double bmR = 0, bmG = 0, bmB = 0;
            long bmN = 0;
            if (mode != "brightness")
            {
                int bw = (int)Math.Round(w * 0.03);
                int bh = (int)Math.Round(h * 0.03);
                if (bw < 2) bw = 2; if (bw > 64) bw = 64;
                if (bh < 2) bh = 2; if (bh > 64) bh = 64;
                int step = (int)Math.Round(Math.Sqrt((double)w * (double)h) / 300.0);
                if (step < 1) step = 1;

                double sr = 0, sg = 0, sb = 0, s2r = 0, s2g = 0, s2b = 0;
                long n = 0;

                int y0 = 0, y1 = h;
                for (int y = y0; y < y1; y += step)
                {
                    bool inBand = (y < bh) || (y >= h - bh);
                    for (int x = 0; x < w; x += step)
                    {
                        if (!inBand && x >= bw && x < w - bw) continue;
                        int p = y * stride + x * bpp;
                        double r = gr(d, p), g = gg(d, p), b = gb(d, p);
                        sr += r; sg += g; sb += b;
                        s2r += r * r; s2g += g * g; s2b += b * b;
                        n++;
                    }
                }
                if (n > 16)
                {
                    double mr = sr / n, mg = sg / n, mb = sb / n;
                    bmR = mr; bmG = mg; bmB = mb; bmN = n;
                    double vr = s2r / n - mr * mr; if (vr < 0) vr = 0;
                    double vg = s2g / n - mg * mg; if (vg < 0) vg = 0;
                    double vb = s2b / n - mb * mb; if (vb < 0) vb = 0;
                    double sdr = Math.Sqrt(vr), sdg = Math.Sqrt(vg), sdb = Math.Sqrt(vb);
                    double mx = Math.Max(sdr, Math.Max(sdg, sdb));
                    stdv = mx;
                    double lum = 0.2126 * mr + 0.7152 * mg + 0.0722 * mb;
                    if (mx < 0.05 && lum > 0.10)
                    {
                        br = mr; bg = mg; bb = mb;
                        uniform = true;
                        used = "border";
                        return;
                    }
                }
            }

            if (mode == "border")
            {
                // 强制用边框，即便不均匀
                used = "border";
                if (bmN > 0) { br = bmR; bg = bmG; bb = bmB; }
                return;
            }

            // ---- 最亮像素簇法（橙色感知）----
            // 彩色负片的片基必然是「亮且橙」：橙罩使 B 显著低于 R，(R-B)/R 通常在 0.4 以上。
            // 只按亮度挑候选，会被画面里的中性亮部（雾气、白裙、扫描炫光/截断像素）带偏——
            // 那些像素 G/B 偏高，会把片基估高，成片整体偏蓝。
            // 做法：先按 (R-B)/R 筛出橙色候选族，再在该族内取最亮端。
            // 橙色族太小（非彩色负片 / 全图偏冷）时自动退回原来的纯亮度行为。
            const double OrangeMin = 0.25;    // (R-B)/R 下限（实测 0.20~0.30 结果一致）
            const double OrangeFloor = 0.12;  // 太暗的像素不进候选（避噪声）
            int step2 = (int)Math.Round(Math.Sqrt((double)w * (double)h) / 450.0);
            if (step2 < 1) step2 = 1;
            const int NB = 4096;
            int[] hist = new int[NB];
            long total = 0;
            bool orangeMode = true;
            for (int pass = 0; pass < 2; pass++)
            {
                total = 0;
                Array.Clear(hist, 0, NB);
                for (int y = 0; y < h; y += step2)
                {
                    int row = y * stride;
                    for (int x = 0; x < w; x += step2)
                    {
                        int p = row + x * bpp;
                        double r = gr(d, p), g = gg(d, p), b = gb(d, p);
                        double mx = r; if (g > mx) mx = g; if (b > mx) mx = b;
                        if (orangeMode && !(r > 1e-6 && (r - b) / r >= OrangeMin && mx >= OrangeFloor))
                            continue;
                        int bi = (int)(mx * (NB - 1));
                        hist[bi]++;
                        total++;
                    }
                }
                if (pass == 0 && total < 256) { orangeMode = false; continue; }  // 退回纯亮度
                break;
            }
            if (total == 0) { used = "brightness"; return; }

            double clip = orangeMode ? 0.005 : 0.0025;   // 橙色族取最亮 0.5%，纯亮度仍 0.25%
            long need = (long)Math.Max(64.0, total * clip);
            long acc = 0;
            int thrBin = NB - 1;
            for (int i = NB - 1; i >= 0; i--)
            {
                acc += hist[i];
                if (acc >= need) { thrBin = i; break; }
            }
            double thr = (double)thrBin / (double)(NB - 1);

            // 收集候选并取每通道中位数
            int cap = 20000;
            double[] cr = new double[cap];
            double[] cg = new double[cap];
            double[] cb = new double[cap];
            int m = 0;
            for (int y = 0; y < h && m < cap; y += step2)
            {
                int row = y * stride;
                for (int x = 0; x < w && m < cap; x += step2)
                {
                    int p = row + x * bpp;
                    double r = gr(d, p), g = gg(d, p), b = gb(d, p);
                    double mx = r; if (g > mx) mx = g; if (b > mx) mx = b;
                    if (mx >= thr && (!orangeMode || (r > 1e-6 && (r - b) / r >= OrangeMin)))
                    {
                        cr[m] = r; cg[m] = g; cb[m] = b;
                        m++;
                    }
                }
            }
            if (m < 8)
            {
                // 极端兜底：整图均值
                double sr = 0, sg = 0, sb = 0; long n = 0;
                for (int y = 0; y < h; y += step2)
                {
                    int row = y * stride;
                    for (int x = 0; x < w; x += step2)
                    {
                        int p = row + x * bpp;
                        sr += gr(d, p); sg += gg(d, p); sb += gb(d, p); n++;
                    }
                }
                if (n > 0) { br = sr / n; bg = sg / n; bb = sb / n; }
                used = "brightness";
                return;
            }
            Array.Sort(cr, 0, m);
            Array.Sort(cg, 0, m);
            Array.Sort(cb, 0, m);
            br = cr[m / 2]; bg = cg[m / 2]; bb = cb[m / 2];
            used = "brightness";
        }

        // ---- 自动白场：以 max(R,G,B) 的高分位数作为白场 ----
        private static double AutoWhite(byte[] d, int stride, int w, int h, int bpp,
            Gt gr, Gt gg, Gt gb, double br, double bg, double bb, double clip)
        {
            const int NB = 4096;
            int[] hist = new int[NB];
            long total = 0;
            int step = (int)Math.Round(Math.Sqrt((double)w * (double)h) / 600.0);
            if (step < 1) step = 1;

            for (int y = 0; y < h; y += step)
            {
                int row = y * stride;
                for (int x = 0; x < w; x += step)
                {
                    int p = row + x * bpp;
                    double tr = (br - gr(d, p)) / br;
                    double tg = (bg - gg(d, p)) / bg;
                    double tb = (bb - gb(d, p)) / bb;
                    if (tr < 0) tr = 0; if (tg < 0) tg = 0; if (tb < 0) tb = 0;
                    if (tr > 1) tr = 1; if (tg > 1) tg = 1; if (tb > 1) tb = 1;
                    double mx = tr; if (tg > mx) mx = tg; if (tb > mx) mx = tb;
                    int bi = (int)(mx * (NB - 1));
                    hist[bi]++;
                    total++;
                }
            }
            if (total < 100) return 1.0;

            if (clip < 0.0) clip = 0.0;
            if (clip > 0.2) clip = 0.2;
            long need = (long)(total * clip);
            if (need < 32) need = 32;
            long acc = 0;
            for (int i = NB - 1; i >= 0; i--)
            {
                acc += hist[i];
                if (acc >= need)
                {
                    double v = (double)(i + 1) / (double)NB;
                    if (v < 0.3) v = 0.3;
                    return v;
                }
            }
            return 1.0;
        }

        // ---- 8bit RGB 交织 → Bitmap → JPG/PNG ----
        private static void SaveBitmap(byte[] rgb, int w, int h, string path, bool jpeg, int quality)
        {
            using (Bitmap bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb))
            {
                BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format24bppRgb);
                try
                {
                    int stride = bd.Stride;
                    byte[] row = new byte[stride];
                    for (int y = 0; y < h; y++)
                    {
                        int s = y * w * 3;
                        for (int x = 0; x < w; x++)
                        {
                            row[x * 3] = rgb[s + x * 3 + 2];
                            row[x * 3 + 1] = rgb[s + x * 3 + 1];
                            row[x * 3 + 2] = rgb[s + x * 3];
                        }
                        Marshal.Copy(row, 0, new IntPtr(bd.Scan0.ToInt64() + (long)y * stride), stride);
                    }
                }
                finally
                {
                    bmp.UnlockBits(bd);
                }

                if (jpeg)
                {
                    ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
                    ImageCodecInfo enc = null;
                    for (int i = 0; i < codecs.Length; i++)
                        if (codecs[i].FormatDescription.IndexOf("JPEG") >= 0) { enc = codecs[i]; break; }
                    if (enc != null)
                    {
                        EncoderParameters ps = new EncoderParameters(1);
                        ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                        bmp.Save(path, enc, ps);
                    }
                    else bmp.Save(path, ImageFormat.Jpeg);
                }
                else bmp.Save(path, ImageFormat.Png);
            }
        }

        // ---- 基线 TIFF 写入（不压缩，支持 8/16bit RGB） ----
        private class TEntry
        {
            public ushort Tag;
            public ushort Type;   // 1=BYTE 2=ASCII 3=SHORT 4=LONG 5=RATIONAL
            public uint Count;
            public byte[] Val;
            public TEntry(ushort t, ushort ty, uint c, byte[] v) { Tag = t; Type = ty; Count = c; Val = v; }
        }

        private static byte[] U16(params ushort[] v)
        {
            byte[] b = new byte[v.Length * 2];
            for (int i = 0; i < v.Length; i++) { b[i * 2] = (byte)(v[i] & 0xFF); b[i * 2 + 1] = (byte)(v[i] >> 8); }
            return b;
        }
        private static byte[] U32(params uint[] v)
        {
            byte[] b = new byte[v.Length * 4];
            for (int i = 0; i < v.Length; i++)
            {
                b[i * 4] = (byte)(v[i] & 0xFF);
                b[i * 4 + 1] = (byte)((v[i] >> 8) & 0xFF);
                b[i * 4 + 2] = (byte)((v[i] >> 16) & 0xFF);
                b[i * 4 + 3] = (byte)((v[i] >> 24) & 0xFF);
            }
            return b;
        }
        private static byte[] Rat(uint n, uint d) { return U32(n, d); }

        private static void WriteTiff(string path, byte[] pix, int w, int h, int bps)
        {
            int bytesPerSample = bps / 8;
            int rowBytes = w * 3 * bytesPerSample;
            int rowsPerStrip = 32;
            if (rowsPerStrip > h) rowsPerStrip = h;
            if (h > 1 && rowsPerStrip >= h) rowsPerStrip = Math.Max(1, (h + 1) / 2);
            int nStrips = (h + rowsPerStrip - 1) / rowsPerStrip;

            uint[] stripOffsets = new uint[nStrips];
            uint[] stripCounts = new uint[nStrips];
            for (int k = 0; k < nStrips; k++)
            {
                int r0 = k * rowsPerStrip;
                int rows = Math.Min(rowsPerStrip, h - r0);
                stripCounts[k] = (uint)(rows * rowBytes);
            }

            byte[] sw = Encoding.ASCII.GetBytes("FilmMask 1.0");

            TEntry[] e = new TEntry[15];
            e[0] = new TEntry(256, 4, 1, U32((uint)w));
            e[1] = new TEntry(257, 4, 1, U32((uint)h));
            e[2] = new TEntry(258, 3, 3, U16((ushort)bps, (ushort)bps, (ushort)bps));
            e[3] = new TEntry(259, 3, 1, U16(1));
            e[4] = new TEntry(262, 3, 1, U16(2));
            e[5] = new TEntry(273, 4, (uint)nStrips, U32(stripOffsets));
            e[6] = new TEntry(277, 3, 1, U16(3));
            e[7] = new TEntry(278, 4, 1, U32((uint)rowsPerStrip));
            e[8] = new TEntry(279, 4, (uint)nStrips, U32(stripCounts));
            e[9] = new TEntry(282, 5, 1, Rat(300, 1));
            e[10] = new TEntry(283, 5, 1, Rat(300, 1));
            e[11] = new TEntry(284, 3, 1, U16(1));
            e[12] = new TEntry(296, 3, 1, U16(2));
            e[13] = new TEntry(305, 2, (uint)(sw.Length + 1), Cat(sw, new byte[] { 0 }));
            e[14] = new TEntry(339, 3, 3, U16(1, 1, 1));

            const uint IFD_OFFSET = 8;
            uint ifdSize = (uint)(2 + e.Length * 12 + 4);
            uint pos = IFD_OFFSET + ifdSize;
            uint[] valOff = new uint[e.Length];
            for (int i = 0; i < e.Length; i++)
            {
                if (e[i].Val.Length > 4)
                {
                    valOff[i] = pos;
                    pos += (uint)e[i].Val.Length;
                    if ((pos & 1) == 1) pos++;
                }
            }
            uint pixelStart = pos;

            // 计算各条带偏移
            uint cur = pixelStart;
            for (int k = 0; k < nStrips; k++)
            {
                stripOffsets[k] = cur;
                cur += stripCounts[k];
            }
            e[5].Val = U32(stripOffsets);
            e[8].Val = U32(stripCounts);

            using (FileStream fs = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 16))
            {
                BinaryWriter bw = new BinaryWriter(fs);
                bw.Write((byte)0x49); bw.Write((byte)0x49);   // II
                bw.Write((ushort)42);
                bw.Write(IFD_OFFSET);

                bw.Write((ushort)e.Length);
                for (int i = 0; i < e.Length; i++)
                {
                    bw.Write(e[i].Tag);
                    bw.Write(e[i].Type);
                    bw.Write(e[i].Count);
                    if (e[i].Val.Length > 4)
                    {
                        bw.Write(valOff[i]);
                    }
                    else
                    {
                        byte[] v4 = new byte[4];
                        Array.Copy(e[i].Val, v4, e[i].Val.Length);
                        bw.Write(v4);
                    }
                }
                bw.Write((uint)0);   // next IFD

                for (int i = 0; i < e.Length; i++)
                {
                    if (e[i].Val.Length > 4)
                    {
                        bw.Write(e[i].Val);
                        if ((bw.BaseStream.Position & 1) == 1) bw.Write((byte)0);
                    }
                }

                for (int k = 0; k < nStrips; k++)
                {
                    int start = k * rowsPerStrip * rowBytes;
                    bw.Write(pix, start, (int)stripCounts[k]);
                }
                bw.Flush();
            }
        }

        private static byte[] Cat(byte[] a, byte[] b)
        {
            byte[] r = new byte[a.Length + b.Length];
            Array.Copy(a, 0, r, 0, a.Length);
            Array.Copy(b, 0, r, a.Length, b.Length);
            return r;
        }
    }
}
'@

if (-not ('FilmMaskNs.Fm' -as [type])) {
    try { Add-Type -AssemblyName PresentationCore -ErrorAction Stop }
    catch { throw "需要 .NET WPF（PresentationCore）来解码 16bit 图像，请用 Windows PowerShell (powershell.exe) 运行本脚本。" }
    Add-Type -TypeDefinition $cs -ReferencedAssemblies 'PresentationCore', 'WindowsBase', 'System.Xaml', 'System.Drawing', 'System' -Language CSharp
}

# ----------------------------------------------------------------------
# 参数整理
# ----------------------------------------------------------------------
$opt = [FilmMaskNs.Fm+Opt]::new()
$opt.Black = $Black
$opt.Gamma = $Gamma
$opt.Exposure = $Exposure
$opt.WhitePoint = $White
$opt.AutoLevels = (-not $NoAutoLevels)
$opt.AutoClip = $AutoClip
$opt.Detect = $Detect
switch ($BitDepth) {
    '8'  { $opt.BitDepth = 8 }
    '16' { $opt.BitDepth = 16 }
    default { $opt.BitDepth = 0 }
}
$opt.JpegQuality = $JpegQuality
$opt.BaseR = $BaseR
$opt.BaseG = $BaseG
$opt.BaseB = $BaseB
$opt.AnalyzeOnly = [bool]$AnalyzeOnly

function Show-Result($res, $inPath) {
    if ($Quiet) { return }
    $base = "$([math]::Round($res.BaseR*255,1)), $([math]::Round($res.BaseG*255,1)), $([math]::Round($res.BaseB*255,1))"
    Write-Host ""
    Write-Host "  文件     : $(Split-Path $inPath -Leaf)  ($($res.Width)x$($res.Height), $($res.SrcDepth)->$($res.OutDepth) bit)"
    Write-Host "  片基 RGB : $base   (来源: $($res.DetectUsed))" -ForegroundColor Cyan
    Write-Host "  白场     : $([math]::Round($res.White,3))"
    if ($res.Warning) { Write-Host "  ! $($res.Warning)" -ForegroundColor Yellow }
    if ($res.OutPath) { Write-Host "  -> $($res.OutPath)" -ForegroundColor Green }
}

if ($FolderPath) {
    if (-not $OutFolderPath) { throw "批量模式需要 -OutFolderPath" }
    if (-not (Test-Path $OutFolderPath)) { New-Item -ItemType Directory -Path $OutFolderPath -Force | Out-Null }
    $gciArgs = @{ Path = $FolderPath; File = $true }
    if ($Recurse) { $gciArgs.Recurse = $true }
    $files = Get-ChildItem @gciArgs | Where-Object { $_.Extension -match '^\.(tif|tiff|jpg|jpeg|png|bmp)$' }
    Write-Host "共 $($files.Count) 个文件" -ForegroundColor Cyan
    $i = 0
    foreach ($f in $files) {
        $i++
        $rel = $f.DirectoryName.Substring((Resolve-Path $FolderPath).Path.Length).TrimStart('\')
        $dstDir = if ($rel) { Join-Path $OutFolderPath $rel } else { $OutFolderPath }
        if (-not (Test-Path $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
        $dst = Join-Path $dstDir ($f.BaseName + $f.Extension)
        Write-Host "[$i/$($files.Count)] $($f.Name)" -NoNewline
        try {
            $res = [FilmMaskNs.Fm]::Run($f.FullName, $dst, $opt, $null)
            Write-Host "  ok  base=$([math]::Round($res.BaseR*255,0)),$([math]::Round($res.BaseG*255,0)),$([math]::Round($res.BaseB*255,0))  ($($res.DetectUsed))" -ForegroundColor Green
        }
        catch {
            Write-Host "  失败: $($_.Exception.Message)" -ForegroundColor Red
        }
    }
    return
}

if (-not $InputPath) { throw "需要 -InputPath（或 -FolderPath）" }
if (-not (Test-Path $InputPath)) { throw "找不到文件: $InputPath" }

if ($AnalyzeOnly) {
    # 只检测片基色，不写文件
    $res = [FilmMaskNs.Fm]::Run($InputPath, "nul.tif", $opt, $LogPath)
    Show-Result $res $InputPath
    return
}

if (-not $OutputPath) {
    $dir = Split-Path $InputPath -Parent
    $name = [System.IO.Path]::GetFileNameWithoutExtension($InputPath)
    $OutputPath = Join-Path $dir ($name + "_pos.tif")
}

$res = [FilmMaskNs.Fm]::Run($InputPath, $OutputPath, $opt, $LogPath)
Show-Result $res $InputPath
if ($DoneFile) {
    [System.IO.File]::WriteAllText($DoneFile, "OK|" + [math]::Round($res.BaseR*255,1) + "," + [math]::Round($res.BaseG*255,1) + "," + [math]::Round($res.BaseB*255,1) + "|" + $res.DetectUsed, (New-Object System.Text.UTF8Encoding $false))
}
