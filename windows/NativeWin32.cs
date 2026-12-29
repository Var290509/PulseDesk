using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace PulseDesk
{
    public class MonitorInfoItem
    {
        public int index;
        public string name;
        public int x;
        public int y;
        public int w;
        public int h;
        public bool primary;
    }

    public static class NativeWin32
    {
        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool LockWorkStation();

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        private static extern bool GetCursorInfo(ref CURSORINFO pci);

        [DllImport("user32.dll")]
        private static extern bool DrawIconEx(IntPtr hdc, int xLeft, int yTop, IntPtr hIcon, int cxWidth, int cyWidth, uint istepIfAniCur, IntPtr hbrFlickerFreeDraw, uint diFlags);

        [DllImport("user32.dll")]
        private static extern IntPtr GetDC(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

        [DllImport("gdi32.dll")]
        private static extern bool BitBlt(IntPtr hdcDest, int nXDest, int nYDest, int nWidth, int nHeight, IntPtr hdcSrc, int nXSrc, int nYSrc, int dwRop);

        [DllImport("user32.dll")]
        private static extern short VkKeyScanW(char ch);

        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;
        private const int SRCCOPY = 0x00CC0020;
        private const int CAPTUREBLT = 0x40000000;
        private const uint CURSOR_SHOWING = 0x00000001;
        private const uint DI_NORMAL = 0x0003;

        private const uint INPUT_MOUSE = 0;
        private const uint INPUT_KEYBOARD = 1;

        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x01000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

        private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT { public int x; public int y; }

        [StructLayout(LayoutKind.Sequential)]
        private struct CURSORINFO
        {
            public int cbSize;
            public uint flags;
            public IntPtr hCursor;
            public POINT ptScreenPos;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public uint type;
            public InputUnion U;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public int mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        private static readonly ImageCodecInfo JpegCodec = FindJpegCodec();

        private static ImageCodecInfo FindJpegCodec()
        {
            ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
            for (int i = 0; i < codecs.Length; i++)
            {
                if (codecs[i].FormatID == ImageFormat.Jpeg.Guid) return codecs[i];
            }
            return null;
        }

        public static List<MonitorInfoItem> GetMonitors()
        {
            List<MonitorInfoItem> list = new List<MonitorInfoItem>();
            Screen[] screens = Screen.AllScreens;
            int idx = 0;
            // Put primary monitor first
            for (int pass = 0; pass < 2; pass++)
            {
                for (int i = 0; i < screens.Length; i++)
                {
                    Screen s = screens[i];
                    if ((pass == 0 && !s.Primary) || (pass == 1 && s.Primary)) continue;
                    MonitorInfoItem item = new MonitorInfoItem();
                    item.index = idx++;
                    item.name = s.Primary ? "Display " + idx + " (Primary)" : "Display " + idx;
                    item.x = s.Bounds.X;
                    item.y = s.Bounds.Y;
                    item.w = s.Bounds.Width;
                    item.h = s.Bounds.Height;
                    item.primary = s.Primary;
                    list.Add(item);
                }
            }
            if (list.Count == 0)
            {
                MonitorInfoItem fallback = new MonitorInfoItem();
                fallback.index = 0;
                fallback.name = "Display 1";
                fallback.x = 0; fallback.y = 0;
                fallback.w = 1920; fallback.h = 1080;
                fallback.primary = true;
                list.Add(fallback);
            }
            return list;
        }

        public static byte[] CaptureMonitorJpeg(int monitorIndex, double scale, int quality, ref long lastHash, bool force, out int srcW, out int srcH, out int encW, out int encH)
        {
            List<MonitorInfoItem> mons = GetMonitors();
            if (monitorIndex < 0 || monitorIndex >= mons.Count) monitorIndex = 0;
            MonitorInfoItem mon = mons[monitorIndex];

            srcW = mon.w;
            srcH = mon.h;
            double clScale = Math.Max(0.35, Math.Min(1.0, scale));
            encW = Math.Max(320, (int)Math.Round(srcW * clScale));
            encH = Math.Max(200, (int)Math.Round(srcH * clScale));
            if (encW % 2 == 1) encW++;
            if (encH % 2 == 1) encH++;

            using (Bitmap raw = new Bitmap(srcW, srcH, PixelFormat.Format32bppRgb))
            {
                using (Graphics g = Graphics.FromImage(raw))
                {
                    IntPtr hdcDest = g.GetHdc();
                    IntPtr hdcSrc = GetDC(IntPtr.Zero);
                    try
                    {
                        if (!BitBlt(hdcDest, 0, 0, srcW, srcH, hdcSrc, mon.x, mon.y, SRCCOPY | CAPTUREBLT)) return null;
                        // Draw real hardware cursor so remote user sees arrow/I-beam/hand!
                        CURSORINFO ci = new CURSORINFO();
                        ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
                        if (GetCursorInfo(ref ci) && (ci.flags & CURSOR_SHOWING) != 0)
                        {
                            int cx = ci.ptScreenPos.x - mon.x;
                            int cy = ci.ptScreenPos.y - mon.y;
                            if (cx >= -32 && cy >= -32 && cx <= srcW + 32 && cy <= srcH + 32)
                            {
                                DrawIconEx(hdcDest, cx, cy, ci.hCursor, 0, 0, 0, IntPtr.Zero, DI_NORMAL);
                            }
                        }
                    }
                    finally
                    {
                        ReleaseDC(IntPtr.Zero, hdcSrc);
                        g.ReleaseHdc(hdcDest);
                    }
                }

                // Fast sampled fingerprint for zero-bandwidth idle skip
                long hash = ComputeFrameHash(raw);
                if (!force && hash == lastHash)
                {
                    return null;
                }
                lastHash = hash;

                Bitmap target = raw;
                Bitmap scaled = null;
                try
                {
                    if (encW != srcW || encH != srcH)
                    {
                        scaled = new Bitmap(encW, encH, PixelFormat.Format24bppRgb);
                        using (Graphics sg = Graphics.FromImage(scaled))
                        {
                            sg.InterpolationMode = InterpolationMode.Bilinear;
                            sg.CompositingQuality = CompositingQuality.HighSpeed;
                            sg.SmoothingMode = SmoothingMode.HighSpeed;
                            sg.DrawImage(raw, 0, 0, encW, encH);
                        }
                        target = scaled;
                    }

                    using (MemoryStream ms = new MemoryStream(128 * 1024))
                    {
                        if (JpegCodec != null)
                        {
                            using (EncoderParameters eps = new EncoderParameters(1))
                            {
                                long qVal = (long)Math.Max(20, Math.Min(95, quality));
                                eps.Param[0] = new EncoderParameter(Encoder.Quality, qVal);
                                target.Save(ms, JpegCodec, eps);
                            }
                        }
                        else
                        {
                            target.Save(ms, ImageFormat.Jpeg);
                        }
                        return ms.ToArray();
                    }
                }
                finally
                {
                    if (scaled != null) scaled.Dispose();
                }
            }
        }

        private static long ComputeFrameHash(Bitmap bmp)
        {
            BitmapData bd = bmp.LockBits(new Rectangle(0, 0, bmp.Width, bmp.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
            try
            {
                long h = 1469598103934665603L;
                // Dense samples catch small text and cursor changes. The stream also
                // refreshes after input and periodically for edits between samples.
                for (int y = 0; y < bmp.Height; y += 6)
                {
                    IntPtr row = IntPtr.Add(bd.Scan0, y * bd.Stride);
                    for (int x = (y / 6) % 6; x < bmp.Width; x += 6)
                    {
                        h ^= Marshal.ReadInt32(row, x * 4) & 0xffffff;
                        h *= 1099511628211L;
                    }
                }
                return h;
            }
            finally
            {
                bmp.UnlockBits(bd);
            }
        }

        private static void MoveMouseToNorm(int monitorIndex, double nx, double ny, uint extraFlags, int mouseData)
        {
            List<MonitorInfoItem> mons = GetMonitors();
            if (monitorIndex < 0 || monitorIndex >= mons.Count) monitorIndex = 0;
            MonitorInfoItem mon = mons[monitorIndex];

            double cx = Math.Max(0.0, Math.Min(1.0, nx));
            double cy = Math.Max(0.0, Math.Min(1.0, ny));
            int px = mon.x + (int)Math.Round(cx * Math.Max(1, mon.w - 1));
            int py = mon.y + (int)Math.Round(cy * Math.Max(1, mon.h - 1));

            int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1);
            int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1);

            int absX = (int)Math.Round(((px - vx) * 65535.0) / vw);
            int absY = (int)Math.Round(((py - vy) * 65535.0) / vh);

            INPUT[] inp = new INPUT[1];
            inp[0].type = INPUT_MOUSE;
            inp[0].U.mi.dx = absX;
            inp[0].U.mi.dy = absY;
            inp[0].U.mi.mouseData = mouseData;
            inp[0].U.mi.dwFlags = MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE | extraFlags;
            SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
        }

        public static void InjectMouse(int monitorIndex, string ev, double nx, double ny, int button, int dx, int dy)
        {
            uint downFlag = button == 2 ? MOUSEEVENTF_RIGHTDOWN : (button == 1 ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN);
            uint upFlag = button == 2 ? MOUSEEVENTF_RIGHTUP : (button == 1 ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP);

            if (ev == "move")
            {
                MoveMouseToNorm(monitorIndex, nx, ny, 0, 0);
            }
            else if (ev == "down")
            {
                MoveMouseToNorm(monitorIndex, nx, ny, downFlag, 0);
            }
            else if (ev == "up")
            {
                MoveMouseToNorm(monitorIndex, nx, ny, upFlag, 0);
            }
            else if (ev == "dbl")
            {
                MoveMouseToNorm(monitorIndex, nx, ny, downFlag, 0);
                MoveMouseToNorm(monitorIndex, nx, ny, upFlag, 0);
                Thread.Sleep(20);
                MoveMouseToNorm(monitorIndex, nx, ny, downFlag, 0);
                MoveMouseToNorm(monitorIndex, nx, ny, upFlag, 0);
            }
            else if (ev == "wheel")
            {
                if (dy != 0) MoveMouseToNorm(monitorIndex, nx, ny, MOUSEEVENTF_WHEEL, dy);
                if (dx != 0) MoveMouseToNorm(monitorIndex, nx, ny, MOUSEEVENTF_HWHEEL, dx);
            }
        }

        public static void ReleaseMouseButton(int button)
        {
            INPUT[] input = new INPUT[1];
            input[0].type = INPUT_MOUSE;
            input[0].U.mi.dwFlags = button == 2 ? MOUSEEVENTF_RIGHTUP : button == 1 ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP;
            SendInput(1, input, Marshal.SizeOf(typeof(INPUT)));
        }

        private static bool IsExtendedKey(ushort vk)
        {
            return vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24 ||
                   vk == 0x25 || vk == 0x26 || vk == 0x27 || vk == 0x28 ||
                   vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C ||
                   vk == 0xA3 || vk == 0xA5 || vk == 0x6F;
        }

        public static ushort MapJsKeyToVk(string code, string key, int fallbackVk)
        {
            if (!string.IsNullOrEmpty(code))
            {
                if (code.StartsWith("Key") && code.Length == 4) return (ushort)char.ToUpperInvariant(code[3]);
                if (code.StartsWith("Digit") && code.Length == 6) return (ushort)code[5];
                if (code.StartsWith("F") && code.Length <= 3)
                {
                    int fn;
                    if (int.TryParse(code.Substring(1), out fn) && fn >= 1 && fn <= 12) return (ushort)(0x70 + fn - 1);
                }
                switch (code)
                {
                    case "Enter": case "NumpadEnter": return 0x0D;
                    case "Backspace": return 0x08;
                    case "Tab": return 0x09;
                    case "Space": return 0x20;
                    case "Escape": return 0x1B;
                    case "ShiftLeft": return 0xA0;
                    case "ShiftRight": return 0xA1;
                    case "ControlLeft": return 0xA2;
                    case "ControlRight": return 0xA3;
                    case "AltLeft": return 0xA4;
                    case "AltRight": return 0xA5;
                    case "MetaLeft": return 0x5B;
                    case "MetaRight": return 0x5C;
                    case "CapsLock": return 0x14;
                    case "ArrowLeft": return 0x25;
                    case "ArrowUp": return 0x26;
                    case "ArrowRight": return 0x27;
                    case "ArrowDown": return 0x28;
                    case "Insert": return 0x2D;
                    case "Delete": return 0x2E;
                    case "Home": return 0x24;
                    case "End": return 0x23;
                    case "PageUp": return 0x21;
                    case "PageDown": return 0x22;
                    case "PrintScreen": return 0x2C;
                    case "Minus": return 0xBD;
                    case "Equal": return 0xBB;
                    case "BracketLeft": return 0xDB;
                    case "BracketRight": return 0xDD;
                    case "Backslash": return 0xDC;
                    case "Semicolon": return 0xBA;
                    case "Quote": return 0xDE;
                    case "Comma": return 0xBC;
                    case "Period": return 0xBE;
                    case "Slash": return 0xBF;
                    case "Backquote": return 0xC0;
                }
            }
            if (fallbackVk > 0 && fallbackVk < 256) return (ushort)fallbackVk;
            if (!string.IsNullOrEmpty(key) && key.Length == 1)
            {
                short mapped = VkKeyScanW(key[0]);
                if (mapped != -1) return (ushort)(mapped & 0xFF);
            }
            return 0;
        }

        public static void SendVk(ushort vk, bool down)
        {
            if (vk == 0) return;
            INPUT[] inp = new INPUT[1];
            inp[0].type = INPUT_KEYBOARD;
            inp[0].U.ki.wVk = vk;
            uint flags = down ? 0u : KEYEVENTF_KEYUP;
            if (IsExtendedKey(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
            inp[0].U.ki.dwFlags = flags;
            SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
        }

        public static void SendUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            List<INPUT> inputs = new List<INPUT>(text.Length * 2);
            for (int i = 0; i < text.Length; i++)
            {
                char ch = text[i];
                if (ch == '\r') continue;
                if (ch == '\n')
                {
                    INPUT kd = new INPUT(); kd.type = INPUT_KEYBOARD; kd.U.ki.wVk = 0x0D; inputs.Add(kd);
                    INPUT ku = new INPUT(); ku.type = INPUT_KEYBOARD; ku.U.ki.wVk = 0x0D; ku.U.ki.dwFlags = KEYEVENTF_KEYUP; inputs.Add(ku);
                    continue;
                }
                INPUT d = new INPUT();
                d.type = INPUT_KEYBOARD;
                d.U.ki.wScan = ch;
                d.U.ki.dwFlags = KEYEVENTF_UNICODE;
                inputs.Add(d);

                INPUT u = new INPUT();
                u.type = INPUT_KEYBOARD;
                u.U.ki.wScan = ch;
                u.U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                inputs.Add(u);
            }
            if (inputs.Count > 0)
            {
                SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
            }
        }

        public static void SendCombo(params ushort[] vks)
        {
            for (int i = 0; i < vks.Length; i++) SendVk(vks[i], true);
            Thread.Sleep(25);
            for (int i = vks.Length - 1; i >= 0; i--) SendVk(vks[i], false);
        }

        public static void ExecuteHotkey(string name)
        {
            switch (name)
            {
                case "esc": SendCombo(0x1B); break;
                case "enter": SendCombo(0x0D); break;
                case "alt_tab": SendCombo(0xA4, 0x09); break;
                case "win_d": SendCombo(0x5B, 0x44); break;
                case "win_r": SendCombo(0x5B, 0x52); break;
                case "win_l": LockWorkStation(); break;
                case "task_mgr": SendCombo(0xA2, 0xA0, 0x1B); break;
                case "copy": SendCombo(0xA2, 0x43); break;
                case "paste": SendCombo(0xA2, 0x56); break;
                case "cut": SendCombo(0xA2, 0x58); break;
                case "undo": SendCombo(0xA2, 0x5A); break;
                case "select_all": SendCombo(0xA2, 0x41); break;
                case "print_screen": SendCombo(0x2C); break;
                case "vol_up": SendCombo(0xAF); break;
                case "vol_down": SendCombo(0xAE); break;
                case "back": SendCombo(0xA6); break;
                case "home": SendCombo(0x5B, 0x44); break;
            }
        }

        public static void ReleaseAllModifiers()
        {
            ushort[] mods = new ushort[] { 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0x5B, 0x5C, 0x10, 0x11, 0x12 };
            for (int i = 0; i < mods.Length; i++) SendVk(mods[i], false);
        }

        public static string GetClipboardTextSafe()
        {
            string res = "";
            Thread t = new Thread(delegate ()
            {
                try { if (Clipboard.ContainsText()) res = Clipboard.GetText(); } catch { }
            });
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            t.Join(1000);
            return res ?? "";
        }

        public static void SetClipboardTextSafe(string text)
        {
            if (text == null) return;
            Thread t = new Thread(delegate ()
            {
                try { Clipboard.SetText(text); } catch { }
            });
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            t.Join(1000);
        }

        public static void SetStartWithWindows(bool enabled)
        {
            try
            {
                using (RegistryKey rk = Registry.CurrentUser.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Run", true))
                {
                    if (rk == null) return;
                    if (enabled) rk.SetValue("PulseDesk", "\"" + Application.ExecutablePath + "\"");
                    else rk.DeleteValue("PulseDesk", false);
                }
            }
            catch { }
        }

        public static Icon CreateBrandIcon()
        {
            using (Bitmap bmp = new Bitmap(64, 64))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                using (GraphicsPath path = RoundedRect(new Rectangle(4, 4, 56, 56), 16))
                using (LinearGradientBrush br = new LinearGradientBrush(new Point(0, 0), new Point(64, 64), Color.FromArgb(239, 68, 68), Color.FromArgb(244, 63, 94)))
                {
                    g.FillPath(br, path);
                }
                Point[] bolt = new Point[]
                {
                    new Point(35, 11), new Point(16, 36), new Point(30, 36),
                    new Point(27, 53), new Point(48, 28), new Point(34, 28)
                };
                g.FillPolygon(Brushes.White, bolt);
                return Icon.FromHandle(bmp.GetHicon());
            }
        }

        private static GraphicsPath RoundedRect(Rectangle b, int r)
        {
            int d = r * 2;
            GraphicsPath p = new GraphicsPath();
            p.AddArc(b.X, b.Y, d, d, 180, 90);
            p.AddArc(b.Right - d, b.Y, d, d, 270, 90);
            p.AddArc(b.Right - d, b.Bottom - d, d, d, 0, 90);
            p.AddArc(b.X, b.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }
    }
}
