using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;
using System.Xml.Linq;

internal static partial class Bridge
{
    [StructLayout(LayoutKind.Sequential)] struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
    delegate bool EnumProc(IntPtr hwnd, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flag);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point p);
    [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr hwnd, ref Point p);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref Point p);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr hwnd, bool altTab);
    [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [StructLayout(LayoutKind.Sequential)] struct KeyboardInput {
        public ushort Key, Scan; public uint Flags, Time; public UIntPtr Extra;
    }
    [StructLayout(LayoutKind.Sequential)] struct MouseInput {
        public int X, Y; public uint Data, Flags, Time; public UIntPtr Extra;
    }
    [StructLayout(LayoutKind.Explicit)] struct InputUnion {
        [FieldOffset(0)] public KeyboardInput Keyboard;
        [FieldOffset(0)] public MouseInput Mouse;
    }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint Type; public InputUnion Body; }
    [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint count, Input[] events, int size);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);

    static readonly string Config = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DoubaoLocalProxy", "window.xml");
    static readonly string Pending = Path.Combine(Path.GetDirectoryName(Config), "pending.xml");
    static readonly string LastTurn = Path.Combine(Path.GetDirectoryName(Config), "last-turn.xml");
    static readonly TreeWalker Walker = TreeWalker.ControlViewWalker;

    static string Title(IntPtr hwnd)
    {
        var title = new StringBuilder(2048);
        GetWindowText(hwnd, title, title.Capacity);
        return title.ToString();
    }

    static Process Owner(IntPtr hwnd)
    {
        int pid;
        GetWindowThreadProcessId(hwnd, out pid);
        return Process.GetProcessById(pid);
    }

    static bool IsDoubao(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return false;
        try {
            using (var owner = Owner(hwnd))
                return owner.ProcessName.Equals("Doubao", StringComparison.OrdinalIgnoreCase);
        } catch (ArgumentException) { return false; }
    }

    static List<IntPtr> Windows()
    {
        var matches = new List<IntPtr>();
        EnumWindows(delegate(IntPtr hwnd, IntPtr data) {
            if (IsWindowVisible(hwnd) && !IsIconic(hwnd) && Title(hwnd).Length > 0 && IsDoubao(hwnd))
                matches.Add(hwnd);
            return true;
        }, IntPtr.Zero);
        return matches;
    }

    static string EditorText(AutomationElement e)
    {
        object pattern;
        if (!IsEditor(e) || !e.Current.IsEnabled || e.Current.IsPassword)
            return null;
        if (e.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) {
            var value = ((ValuePattern)pattern).Current;
            if (value.IsReadOnly) return null;
            return value.Value;
        }
        if (e.TryGetCurrentPattern(TextPattern.Pattern, out pattern))
            return ((TextPattern)pattern).DocumentRange.GetText(-1);
        return null;
    }

    static bool IsEditor(AutomationElement e)
    {
        return e != null && (e.Current.ControlType == ControlType.Edit ||
            (e.Current.ControlType == ControlType.Group && (e.Current.ClassName ?? "").Split(' ').Contains("ProseMirror")));
    }

    static AutomationElement AncestorEditor(AutomationElement e)
    {
        for (int n = 0; e != null && n < 24; n++, e = Walker.GetParent(e))
            if (IsEditor(e)) return e;
        return null;
    }

    static string Normal(string s) { return (s ?? "").Replace("\r\n", "\n").Replace('\r', '\n').Trim(); }

    static string NonceOf(string draft)
    {
        var m = Regex.Match(draft ?? "", @"BEGIN_([a-f0-9]{32})");
        if (!m.Success || !draft.Contains("END_" + m.Groups[1].Value)) return null;
        return m.Groups[1].Value;
    }

    static string BuildPrompt(string input, string nonce)
    {
        return input + "\r\n\r\n回复格式：第一行单独输出 BEGIN_" + nonce +
            " ，然后换行给出完整答复。最后一行单独输出 END_" + nonce + " 。请勿省略标记或用代码块包裹标记。";
    }

    static string Formatted(string s)
    {
        return Regex.Replace(Normal(s), @"[\r\n\u200b\u2028\u2029]", "");
    }

    static bool SameDraft(string actual, string expected)
    {
        return actual != null && (Normal(actual) == Normal(expected) || Formatted(actual) == Formatted(expected));
    }

    static string Digest(string text)
    {
        using (var sha = SHA256.Create()) return Convert.ToBase64String(sha.ComputeHash(Encoding.UTF8.GetBytes(text)));
    }

    static void Remember(string input, string nonce, XElement binding)
    {
        string tmp = Pending + "." + Guid.NewGuid().ToString("N");
        new XElement("prepared", new XAttribute("nonce", nonce), new XAttribute("inputHash", Digest(input)),
            new XAttribute("bindingHash", Digest(binding.ToString())), new XAttribute("expires", DateTime.UtcNow.AddMinutes(20).Ticks)).Save(tmp);
        if (File.Exists(Pending)) File.Replace(tmp, Pending, null); else File.Move(tmp, Pending);
    }

    static string PreparedNonce(string actual, string input, XElement binding)
    {
        string nonce = NonceOf(actual);
        if (nonce == null || !File.Exists(Pending) || !SameDraft(actual, BuildPrompt(input, nonce))) return null;
        var saved = XElement.Load(Pending);
        return (string)saved.Attribute("nonce") == nonce && (string)saved.Attribute("inputHash") == Digest(input) &&
            (string)saved.Attribute("bindingHash") == Digest(binding.ToString()) && (long)saved.Attribute("expires") >= DateTime.UtcNow.Ticks ? nonce : null;
    }

    static bool IsEmpty(AutomationElement editor)
    {
        string text = EditorText(editor);
        if (text == null) return false;
        string normalized = Normal(text).Trim('\u200b', '\ufeff').Trim();
        if (normalized.Length == 0) return true;
        bool knownPlaceholder = normalized == "发消息或按住空格说话..." ||
            normalized == "发消息或创建任务... / 使用技能 @ 添加资料";
        return knownPlaceholder &&
            (editor.Current.ClassName ?? "").Split(' ').Contains("ProseMirror") &&
            editor.FindFirst(TreeScope.Descendants, new PropertyCondition(
                AutomationElement.ClassNameProperty, "ProseMirror-trailingBreak")) != null;
    }

    static AutomationElement Ancestor(AutomationElement e, ControlType type)
    {
        for (int n = 0; e != null && n < 24; n++, e = Walker.GetParent(e))
            if (e.Current.ControlType == type) return e;
        return null;
    }

    static string Fingerprint(AutomationElement e)
    {
        var css = (e.Current.ClassName ?? "").Split(' ');
        string className = css.Contains("ProseMirror") ? "ProseMirror" : e.Current.ClassName;
        return e.Current.ControlType.Id + "|" + e.Current.AutomationId + "|" + className;
    }

    static bool Down(int key) { return (GetAsyncKeyState(key) & 0x8000) != 0; }

    static void Diagnose()
    {
        foreach (var hwnd in Windows()) {
            var root = AutomationElement.FromHandle(hwnd);
            var elements = root.FindAll(TreeScope.Descendants, Condition.TrueCondition).Cast<AutomationElement>().ToList();
            foreach (var group in elements.GroupBy(e => e.Current.ControlType.ProgrammaticName))
                Console.WriteLine(group.Key + " " + group.Count());
            foreach (var e in elements) {
                var roleProperty = AutomationProperty.LookupById(30101);
                string role = roleProperty == null ? "" : e.GetCurrentPropertyValue(roleProperty) as string;
                bool edit = e.Current.ControlType == ControlType.Edit || role == "textbox";
                if (!edit && e.Current.ControlType != ControlType.Document && !e.Current.IsKeyboardFocusable) continue;
                if (e.Current.ControlType == ControlType.Button || e.Current.ControlType == ControlType.Hyperlink ||
                    e.Current.ControlType == ControlType.TabItem || e.Current.ControlType == ControlType.ListItem) continue;
                object pattern;
                bool value = e.TryGetCurrentPattern(ValuePattern.Pattern, out pattern);
                string v = value ? ((((ValuePattern)pattern).Current.IsReadOnly ? "ro" : "rw") + ":" + ((ValuePattern)pattern).Current.Value.Length) : "-";
                bool text = e.TryGetCurrentPattern(TextPattern.Pattern, out pattern);
                string editable = text ? Convert.ToString(((TextPattern)pattern).DocumentRange.GetAttributeValue(TextPattern.IsReadOnlyAttribute)) : "-";
                Console.WriteLine("control={0} class={1} role={2} id={3} value={4} textReadOnly={5} offscreen={6} bounds={7} labelHints={8}",
                    e.Current.ControlType.ProgrammaticName, e.Current.ClassName, role, e.Current.AutomationId, v, editable,
                    e.Current.IsOffscreen, e.Current.BoundingRectangle, EditorHint(e.Current.Name));
                if (IsEditor(e)) {
                    string body = EditorText(e);
                    Console.WriteLine("enabled={0} password={1} bodyLength={2} bodyHints={3} docAncestor={4} empty={5}",
                        e.Current.IsEnabled, e.Current.IsPassword, body == null ? -1 : body.Length, EditorHint(body),
                        Ancestor(e, ControlType.Document) != null, IsEmpty(e));
                    string nonce = NonceOf(body);
                    if (nonce != null) Console.WriteLine("markersPresent=true newlines={0}", body.Count(ch => ch == '\n'));
                    if (body != null && body.Length < 200)
                        Console.WriteLine("formatCodes=" + String.Join(",", body.Where(ch => Char.IsWhiteSpace(ch) || Char.GetUnicodeCategory(ch) == UnicodeCategory.Format || ch == '\ufffc').Distinct().Select(ch => ((int)ch).ToString("x4"))));
                    foreach (AutomationElement child in e.FindAll(TreeScope.Descendants, Condition.TrueCondition))
                        Console.WriteLine("editorChild type={0} class={1} hints={2}", child.Current.ControlType.ProgrammaticName, child.Current.ClassName, EditorHint(child.Current.Name));
                }
            }
        }
    }

    static string EditorHint(string s)
    {
        return String.Join(",", new [] {"输入", "发送", "豆包", "消息", "提问", "搜索", "地址", "message", "search", "ask"}
            .Where(x => s != null && s.IndexOf(x, StringComparison.OrdinalIgnoreCase) >= 0));
    }

    static bool Capture(string instruction)
    {
        Console.Error.WriteLine(instruction);
        while (Down(0x77) || Down(0x78)) Thread.Sleep(40);
        while (!Down(0x77) && !Down(0x78)) Thread.Sleep(40);
        return Down(0x77);
    }

    static AutomationElement At(Point p)
    {
        return AutomationElement.FromPoint(new System.Windows.Point(p.X, p.Y));
    }

    static bool MatchesInput(AutomationElement e, string input)
    {
        if (input == null) return IsEmpty(e);
        string text = EditorText(e);
        string nonce = NonceOf(text);
        return nonce != null && SameDraft(text, BuildPrompt(input, nonce));
    }

    static void Bind(bool automatic, string matchingDraft = null, string requiredTitle = null)
    {
        IntPtr hwnd;
        Point p;
        AutomationElement editor;
        string copyName = null;
        if (automatic) {
            var windows = Windows();
            if (windows.Count != 1) throw new Exception("没有唯一的可见豆包对话窗口，请运行 calibrate。");
            hwnd = windows[0];
            if (requiredTitle != null && Title(hwnd) != requiredTitle) throw new Exception("请先切回原豆包对话。");
            var edits = AutomationElement.FromHandle(hwnd).FindAll(TreeScope.Descendants, new OrCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Group))).Cast<AutomationElement>()
                .Where(e => IsEditor(e) && !e.Current.IsOffscreen && MatchesInput(e, matchingDraft) && Ancestor(e, ControlType.Document) != null &&
                    ((e.Current.ClassName ?? "").Split(' ').Contains("ProseMirror") ||
                    (EditorHint(e.Current.Name).Length > 0 && !EditorHint(e.Current.Name).Contains("搜索") &&
                     !EditorHint(e.Current.Name).Contains("search") && !EditorHint(e.Current.Name).Contains("地址")))).ToList();
            if (edits.Count != 1) throw new Exception(matchingDraft != null ? "未找到与请求完全匹配的待发草稿。" : "无法自动识别唯一空白输入框，请运行 calibrate。");
            editor = edits[0];
            var bounds = editor.Current.BoundingRectangle;
            if (bounds.IsEmpty) throw new Exception("输入框不可见。");
            p = new Point { X = (int)(bounds.Left + bounds.Width/2), Y = (int)(bounds.Top + bounds.Height/2) };
        } else {
            if (!Capture("切到指定豆包对话，鼠标指向空白消息输入框，按 F8（F9 取消）。")) return;
            GetCursorPos(out p);
            hwnd = GetAncestor(WindowFromPoint(p), 2);
            if (!IsDoubao(hwnd) || GetForegroundWindow() != hwnd)
                throw new Exception("选中的前台窗口不是豆包。");
            editor = AncestorEditor(At(p));
            if (editor == null || !IsEmpty(editor))
                throw new Exception("该位置未提供可读的空白消息输入框，请清空草稿并重新定位。");
            if (Capture("可选：指向最近一条豆包回答的「复制」按钮按 F8，或按 F9 跳过。")) {
                Point copyPoint;
                GetCursorPos(out copyPoint);
                if (GetAncestor(WindowFromPoint(copyPoint), 2) != hwnd) throw new Exception("复制按钮不在绑定的窗口。");
                var button = Ancestor(At(copyPoint), ControlType.Button);
                if (button == null || !IsCopyName(button.Current.Name)) throw new Exception("未识别到复制回答按钮。可按 F9 跳过此步。");
                copyName = button.Current.Name;
            }
        }
        if (!ScreenToClient(hwnd, ref p)) throw new Exception("无法定位输入框。");
        Rect rect;
        if (!GetClientRect(hwnd, out rect)) throw new Exception("无法读取窗口大小。");
        using (var owner = Owner(hwnd)) {
            var config = new XElement("window", new XAttribute("handle", hwnd.ToInt64()), new XAttribute("pid", owner.Id),
                new XAttribute("started", owner.StartTime.ToUniversalTime().Ticks), new XAttribute("title", Title(hwnd)),
                new XAttribute("x", p.X), new XAttribute("y", p.Y), new XAttribute("width", rect.Right),
                new XAttribute("height", rect.Bottom), new XAttribute("editor", Fingerprint(editor)),
                new XAttribute("copyName", copyName ?? ""));
            string route = ChatRouteDigest(hwnd);
            if (route != null) config.SetAttributeValue("routeHash", route);
            Directory.CreateDirectory(Path.GetDirectoryName(Config));
            string temp = Config + "." + Guid.NewGuid().ToString("N");
            config.Save(temp);
            if (File.Exists(Config)) File.Replace(temp, Config, null); else File.Move(temp, Config);
        }
        Console.WriteLine("豆包对话窗口已绑定。");
    }

    static bool IsCopyName(string name)
    {
        string n = (name ?? "").Trim().ToLowerInvariant();
        return n == "复制" || n == "复制回答" || n == "复制回复" || n == "复制内容" ||
               n == "copy" || n == "copy response" || n == "copy message";
    }

    static string ChatRouteDigest(IntPtr hwnd)
    {
        var doc = AutomationElement.FromHandle(hwnd).FindFirst(TreeScope.Descendants,
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document));
        object value;
        Uri uri;
        if (doc == null || !doc.TryGetCurrentPattern(ValuePattern.Pattern, out value) ||
            !Uri.TryCreate(((ValuePattern)value).Current.Value, UriKind.Absolute, out uri)) return null;
        if (uri.Scheme == "chrome" && uri.Host == "doubao-chat" && Regex.IsMatch(uri.AbsolutePath, @"^/chat/[a-zA-Z0-9_-]+/?$"))
            return Digest(uri.GetLeftPart(UriPartial.Path).TrimEnd('/'));
        return null;
    }

    static void CheckWindow(XElement c, IntPtr hwnd)
    {
        if (!IsDoubao(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd)) throw new Exception("请恢复绑定的豆包窗口，客户端重启后需重新绑定。");
        string route = (string)c.Attribute("routeHash");
        bool sameChat = route == null ? Title(hwnd) == (string)c.Attribute("title") : route == ChatRouteDigest(hwnd);
        using (var owner = Owner(hwnd))
            if (owner.Id != (int)c.Attribute("pid") || owner.StartTime.ToUniversalTime().Ticks != (long)c.Attribute("started") ||
                !sameChat) throw new Exception("豆包对话已经切换，请切回原对话或重新绑定。");
        Rect rect;
        if (!GetClientRect(hwnd, out rect) || rect.Right != (int)c.Attribute("width") || rect.Bottom != (int)c.Attribute("height"))
            throw new Exception("窗口尺寸已改变，请重新绑定。");
    }

    static AutomationElement BackgroundEditor(XElement c, IntPtr hwnd)
    {
        CheckWindow(c, hwnd);
        var root = AutomationElement.FromHandle(hwnd);
        var doc = root.FindFirst(TreeScope.Descendants, new PropertyCondition(
            AutomationElement.ControlTypeProperty, ControlType.Document));
        if (doc == null) throw new Exception("未找到原豆包对话文档。");
        var editors = doc.FindAll(TreeScope.Descendants, new OrCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Group))).Cast<AutomationElement>()
            .Where(e => IsEditor(e) && e.Current.IsEnabled && !e.Current.IsOffscreen && !e.Current.IsPassword &&
                Fingerprint(e) == (string)c.Attribute("editor") && Automation.Compare(Ancestor(e, ControlType.Document), doc)).ToList();
        // An authenticated chat's composer may shift as the latest answer or toolbar changes height.
        if (editors.Count == 1 && (editors[0].Current.ClassName ?? "").Split(' ').Contains("ProseMirror")) return editors[0];
        var point = new Point { X = (int)c.Attribute("x"), Y = (int)c.Attribute("y") };
        if (ClientToScreen(hwnd, ref point)) {
            var samePoint = editors.Where(e => e.Current.BoundingRectangle.Contains(point.X, point.Y)).ToList();
            if (samePoint.Count == 1) return samePoint[0];
        }
        throw new Exception("无法在原豆包对话中唯一定位已绑定的消息输入框。");
    }

    static void RaiseBoundWindow(XElement c, IntPtr hwnd, string input)
    {
        if (GetForegroundWindow() == hwnd) return;
        SetForegroundWindow(hwnd);
        Thread.Sleep(150);
        if (GetForegroundWindow() == hwnd) return;
        var editor = BackgroundEditor(c, hwnd);
        if (!IsEmpty(editor) && PreparedNonce(EditorText(editor), input, c) == null) throw new Exception("输入框中已有草稿，已保留。");
        try { editor.SetFocus(); } catch (InvalidOperationException) { }
        if (GetForegroundWindow() != hwnd) SwitchToThisWindow(hwnd, true);
        for (int i = 0; i < 10 && GetForegroundWindow() != hwnd; i++) Thread.Sleep(100);
        CheckWindow(c, hwnd);
        if (GetForegroundWindow() != hwnd) throw new Exception("请将已绑定的豆包对话切到前台，然后重试。");
    }

    static void CheckFocus(IntPtr hwnd, AutomationElement e)
    {
        var focused = AncestorEditor(AutomationElement.FocusedElement);
        if (GetForegroundWindow() != hwnd || focused == null || !Automation.Compare(e, focused))
            throw new Exception("输入焦点发生变化，已停止提交。");
    }

    static void RestoreClipboard(IDataObject original, uint sequence)
    {
        if (GetClipboardSequenceNumber() != sequence) return;
        if (original == null) Clipboard.Clear(); else Clipboard.SetDataObject(original, true, 5, 40);
    }

    static void Fill(IntPtr hwnd, AutomationElement editor, string prompt)
    {
        object p;
        CheckFocus(hwnd, editor);
        if (!IsEmpty(editor)) throw new Exception("输入框中已有草稿。");
        if (editor.TryGetCurrentPattern(ValuePattern.Pattern, out p)) {
            ((ValuePattern)p).SetValue(prompt);
            if (SameDraft(EditorText(editor), prompt)) return;
            if (!IsEmpty(editor)) throw new Exception("填写结果与请求不同，请检查草稿。");
        }
        IDataObject original = Clipboard.GetDataObject();
        Clipboard.SetText(prompt, TextDataFormat.UnicodeText);
        uint seq = GetClipboardSequenceNumber();
        try {
            CheckFocus(hwnd, editor);
            if (!IsEmpty(editor)) throw new Exception("输入框中已有草稿。");
            SendKeys.SendWait("^v");
            for (int i = 0; i < 30 && !SameDraft(EditorText(editor), prompt); i++) Thread.Sleep(100);
        } finally { RestoreClipboard(original, seq); }
        if (!IsEmpty(editor)) return;
        // Some Work versions consume Ctrl+V themselves. Unicode input is a text
        // event, including U+2028 for line breaks. It never synthesizes Enter.
        string literal = prompt.Replace("\r\n", "\n").Replace('\r', '\n').Replace('\n', '\u2028');
        for (int offset = 0; offset < literal.Length; offset += 64) {
            CheckFocus(hwnd, editor);
            int count = Math.Min(64, literal.Length - offset);
            var events = new Input[2 * count];
            for (int i = 0; i < count; i++) {
                var codeUnit = literal[offset + i];
                events[2*i] = new Input { Type = 1, Body = new InputUnion { Keyboard = new KeyboardInput { Scan = codeUnit, Flags = 4 } } };
                events[2*i+1] = new Input { Type = 1, Body = new InputUnion { Keyboard = new KeyboardInput { Scan = codeUnit, Flags = 6 } } };
            }
            if (SendInput((uint)events.Length, events, Marshal.SizeOf(typeof(Input))) != events.Length)
                throw new Exception("系统未接受文本输入，请检查豆包输入框。");
        }
        for (int i = 0; i < 30 && !SameDraft(EditorText(editor), prompt); i++) Thread.Sleep(100);
    }

    static string Extract(string text, string start, string end)
    {
        var lines = Normal(text).Split('\n');
        for (int i = lines.Length - 1; i >= 0; i--) {
            if (lines[i].Trim() != end) continue;
            for (int j = i - 1; j >= 0; j--) {
                if (lines[j].Trim() != start) continue;
                var answer = String.Join("\n", lines, j + 1, i - j - 1).Trim();
                if (IsAnswer(answer)) return answer;
                break;
            }
        }
        // Some Chromium builds flatten the line breaks in rendered Markdown.
        // The request itself contains both markers separated by these instructions.
        int last = text.LastIndexOf(end, StringComparison.Ordinal);
        if (last > 0) {
            int first = text.LastIndexOf(start, last, StringComparison.Ordinal);
            if (first >= 0) {
                string value = text.Substring(first + start.Length, last - first - start.Length).Trim();
                if (IsAnswer(value)) return value;
            }
        }
        return null;
    }

    static bool IsAnswer(string s)
    {
        return s.Length > 0 && !s.Contains("然后换行给出完整答复") && !s.Contains("最后一行单独输出");
    }

    static string ReadReply(AutomationElement doc, string start, string end)
    {
        object p;
        if (doc.TryGetCurrentPattern(TextPattern.Pattern, out p)) {
            string answer = Extract(((TextPattern)p).DocumentRange.GetText(-1), start, end);
            if (answer != null) return answer;
        }
        // Chromium may expose message paragraphs only as distinct UIA text controls.
        var parts = doc.FindAll(TreeScope.Descendants, new PropertyCondition(
            AutomationElement.ControlTypeProperty, ControlType.Text)).Cast<AutomationElement>();
        return Extract(String.Join("\n", parts.Select(e => e.Current.Name)), start, end);
    }

    static void Collect(XElement binding, IntPtr hwnd, bool countsOnly)
    {
        CheckWindow(binding, hwnd);
        var path = new [] { Pending, LastTurn }.Where(File.Exists).OrderByDescending(File.GetLastWriteTimeUtc).FirstOrDefault();
        if (path == null) throw new Exception("没有近期的请求记录。");
        var turn = XElement.Load(path);
        if ((string)turn.Attribute("bindingHash") != Digest(binding.ToString()) ||
            (long)turn.Attribute("expires") < DateTime.UtcNow.Ticks) throw new Exception("绑定已更改或记录已过期。");
        string nonce = (string)turn.Attribute("nonce");
        var editor = BackgroundEditor(binding, hwnd);
        var doc = Ancestor(editor, ControlType.Document) ?? AutomationElement.FromHandle(hwnd);
        string begin = "BEGIN_" + nonce, end = "END_" + nonce;
        if (countsOnly) {
            object p;
            string text = doc.TryGetCurrentPattern(TextPattern.Pattern, out p) ? ((TextPattern)p).DocumentRange.GetText(-1) : "";
            var flat = String.Join("\n", doc.FindAll(TreeScope.Descendants, new PropertyCondition(
                AutomationElement.ControlTypeProperty, ControlType.Text)).Cast<AutomationElement>().Select(e => e.Current.Name));
            Console.WriteLine("editorEmpty={0} editorHasEnvelope={1} documentMarkerCounts={2}/{3} textControlMarkerCounts={4}/{5}",
                IsEmpty(editor), NonceOf(EditorText(editor)) == nonce, Regex.Matches(text, begin).Count, Regex.Matches(text, end).Count,
                Regex.Matches(flat, begin).Count, Regex.Matches(flat, end).Count);
            return;
        }
        string reply = ReadReply(doc, begin, end);
        if (reply == null) throw new Exception("当前窗口未显示此次请求的完整回答。");
        Console.Write(reply);
    }

    static List<AutomationElement> CopyButtons(AutomationElement root, string copyName)
    {
        return root.FindAll(TreeScope.Descendants, new AndCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
            new PropertyCondition(AutomationElement.NameProperty, copyName))).Cast<AutomationElement>().ToList();
    }

    static string RuntimeKey(AutomationElement e)
    {
        return String.Join(".", e.GetRuntimeId());
    }

    static string CopyReply(AutomationElement root, string copyName, HashSet<string> oldButtons, string start, string end)
    {
        var button = CopyButtons(root, copyName).LastOrDefault(e => !oldButtons.Contains(RuntimeKey(e)) &&
            !e.Current.IsOffscreen && e.Current.IsEnabled);
        object p;
        if (button == null || !button.TryGetCurrentPattern(InvokePattern.Pattern, out p)) return null;
        IDataObject original = Clipboard.GetDataObject();
        uint before = GetClipboardSequenceNumber();
        ((InvokePattern)p).Invoke();
        for (int i = 0; i < 12 && before == GetClipboardSequenceNumber(); i++) Thread.Sleep(50);
        uint after = GetClipboardSequenceNumber();
        if (before == after) return null;
        string copied = Clipboard.GetText(TextDataFormat.UnicodeText);
        string answer = Extract(copied, start, end);
        if (copied.Contains(start) || IsDoubao(GetClipboardOwner())) RestoreClipboard(original, after);
        return answer;
    }

    static void CheckIdle(AutomationElement root)
    {
        var buttons = root.FindAll(TreeScope.Descendants, new PropertyCondition(
            AutomationElement.ControlTypeProperty, ControlType.Button)).Cast<AutomationElement>();
        string[] stopLabels = { "停止生成", "停止回答", "停止输出", "停止回复", "停止响应", "Stop generating", "Stop response" };
        if (buttons.Any(e => !e.Current.IsOffscreen && e.Current.IsEnabled &&
            stopLabels.Contains((e.Current.Name ?? "").Trim(), StringComparer.OrdinalIgnoreCase)))
            throw new Exception("豆包正在生成上一条回复，请稍后重试。");
    }

    static string Ask(XElement c, IntPtr hwnd, string input, bool prepareOnly, string model)
    {
        CheckWindow(c, hwnd);
        RaiseBoundWindow(c, hwnd, input);
        if (model != null) {
            var before = BackgroundEditor(c, hwnd);
            if (!IsEmpty(before) && PreparedNonce(EditorText(before), input, c) == null)
                throw new Exception("输入框中已有草稿，已保留。");
            SelectModel(c, hwnd, model);
            RaiseBoundWindow(c, hwnd, input);
        }
        var editor = BackgroundEditor(c, hwnd);
        bool resume = !IsEmpty(editor);
        string nonce = resume ? PreparedNonce(EditorText(editor), input, c) : Guid.NewGuid().ToString("N");
        if (nonce == null) throw new Exception("输入框中已有草稿，已保留。");
        var root = AutomationElement.FromHandle(hwnd);
        var doc = Ancestor(editor, ControlType.Document) ?? root;
        CheckIdle(doc);
        string copyName = (string)c.Attribute("copyName");
        var oldButtons = copyName.Length == 0 ? null : new HashSet<string>(CopyButtons(doc, copyName).Select(RuntimeKey));
        string start = "BEGIN_" + nonce, end = "END_" + nonce;
        string prompt = BuildPrompt(input, nonce);
        editor.SetFocus();
        if (!resume) { Remember(input, nonce, c); Fill(hwnd, editor, prompt); }
        CheckWindow(c, hwnd);
        CheckFocus(hwnd, editor);
        if (!SameDraft(EditorText(editor), prompt)) throw new Exception("输入框中的文本未通过核对，已保留草稿。");
        if (prepareOnly) return "草稿已核对，尚未发送。";
        if (model != null && CurrentModel(hwnd) != model) throw new Exception("发送前模型已改变，已保留草稿。");
        CheckFocus(hwnd, editor);
        // Invalidate the retry record before sending, even if Windows later reports an ambiguous input result.
        if (File.Exists(LastTurn)) File.Replace(Pending, LastTurn, null);
        else File.Move(Pending, LastTurn);
        SendKeys.SendWait("{ENTER}");
        var timer = Stopwatch.StartNew();
        int copyAttempts = 0;
        while (timer.Elapsed < TimeSpan.FromSeconds(120)) {
            Thread.Sleep(800);
            CheckWindow(c, hwnd);
            try {
                var answer = ReadReply(doc, start, end);
                if (answer != null) return answer;
                // If a version exposes formatted answers only through Copy, opt in during calibration.
                if (copyName.Length > 0 && timer.Elapsed.TotalSeconds >= 18 * (copyAttempts + 1) && GetForegroundWindow() == hwnd) {
                    copyAttempts++;
                    answer = CopyReply(doc, copyName, oldButtons, start, end);
                    if (answer != null) return answer;
                }
            } catch (ElementNotAvailableException) {
                doc = AutomationElement.FromHandle(hwnd);
            }
        }
        throw new Exception("120 秒内未识别到本次完整答复。请检查对话、确认回车可发送，并视需要校准「复制」按钮。");
    }

    [STAThread]
    static int Main(string[] args)
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        SetProcessDPIAware();
        try {
            if (args.Length < 1 || args.Length > 2) throw new Exception("用法：bridge.exe current | models | select <模型名称> | ask [模型名称]");
            string action = args[0];
            string model = args.Length == 2 ? args[1] : null;
            if (model != null && (action != "ask" && action != "prepare" && action != "select" || !ModelLabels.Contains(model)))
                throw new Exception("不支持该命令或模型名称。");
            if (action == "select" && model == null) throw new Exception("缺少模型名称。");
            if (action == "collect" || action == "turnstatus") {
                var bound = XElement.Load(Config);
                Collect(bound, new IntPtr((long)bound.Attribute("handle")), action == "turnstatus");
                return 0;
            }
            if (action == "diagnose") { Diagnose(); return 0; }
            if (action == "status" && !File.Exists(Config))
                throw new Exception("尚未绑定。可见豆包窗口数：" + Windows().Count + "。请运行 autobind 或 calibrate。");
            if (action == "status") {
                var binding = XElement.Load(Config);
                CheckWindow(binding, new IntPtr((long)binding.Attribute("handle")));
                Console.WriteLine("已绑定且窗口匹配。"); return 0;
            }
            using (var gate = new Mutex(false, @"Local\DoubaoLocalProxyDesktop")) {
                try { if (!gate.WaitOne(0)) throw new Exception("豆包对话正在处理另一项请求。"); }
                catch (AbandonedMutexException) { /* Prior adapter process exited. */ }
                try {
                    if (action == "calibrate" || action == "autobind") Bind(action == "autobind");
                    else if (action == "current" || action == "models" || action == "select") {
                        var c = XElement.Load(Config);
                        var hwnd = new IntPtr((long)c.Attribute("handle"));
                        CheckWindow(c, hwnd);
                        if (action == "models") Console.WriteLine(String.Join("\n", ListedModels(hwnd)));
                        else {
                            if (action == "select") {
                                if (!IsEmpty(BackgroundEditor(c, hwnd))) throw new Exception("输入框中已有草稿，已保留。");
                                RaiseBoundWindow(c, hwnd, "");
                                SelectModel(c, hwnd, model);
                            }
                            Console.WriteLine(CurrentModel(hwnd));
                        }
                    }
                    else if (action == "ask" || action == "prepare" || action == "adopt") {
                        if (!File.Exists(Config)) throw new Exception("尚未绑定豆包对话。请先运行 autobind 或 calibrate。");
                        string input = Console.In.ReadToEnd();
                        if (String.IsNullOrWhiteSpace(input)) throw new Exception("请求文本为空。");
                        var c = XElement.Load(Config);
                        var hwnd = new IntPtr((long)c.Attribute("handle"));
                        if (action == "adopt") {
                            if (!Windows().Contains(hwnd)) {
                                Bind(true, input, (string)c.Attribute("title"));
                                c = XElement.Load(Config);
                                hwnd = new IntPtr((long)c.Attribute("handle"));
                            }
                            CheckWindow(c, hwnd);
                            string text = EditorText(BackgroundEditor(c, hwnd));
                            string nonce = NonceOf(text);
                            if (nonce == null || !SameDraft(text, BuildPrompt(input, nonce))) throw new Exception("草稿与请求不符。");
                            Remember(input, nonce, c);
                            Console.WriteLine("已核对并登记相同请求的待发送草稿。");
                        } else Console.Write(Ask(c, hwnd, input, action == "prepare", model));
                    } else throw new Exception("未知命令：" + action);
                } finally { gate.ReleaseMutex(); }
            }
            return 0;
        } catch (ModelAccessDenied ex) { Console.Error.WriteLine(ex.Message); return 3; }
        catch (Exception ex) { Console.Error.WriteLine(ex.Message); return 1; }
    }
}
