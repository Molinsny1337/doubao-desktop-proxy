using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Automation;
using System.Xml.Linq;

internal static partial class Bridge
{
    sealed class ModelAccessDenied : Exception { public ModelAccessDenied(string message) : base(message) { } }
    static readonly string[] ModelLabels = {
        "自动", "豆包 2.1 Lite", "豆包 2.1 Pro", "DeepSeek V4.1 Flash", "GLM 5.4", "Qwen 4 Max",
        "Kimi K3.1 Pro", "Kimi K3.1 Pro 高速", "Kimi K3", "GLM 5.3", "GLM 5.3 Flash", "DeepSeek V4 Pro",
        "Qwen 3.8 Max", "Qwen 3.8 Flash", "Step 5", "MiMo V2.6 Pro", "MiMo V2.6 Flash"
    };

    static string Label(string caption)
    {
        string text = (caption ?? "").Trim();
        return ModelLabels.OrderByDescending(name => name.Length)
            .FirstOrDefault(name => text == name || text.StartsWith(name + " ", StringComparison.Ordinal));
    }

    static List<AutomationElement> OfType(AutomationElement root, ControlType type)
    {
        return root.FindAll(TreeScope.Descendants, new PropertyCondition(
            AutomationElement.ControlTypeProperty, type)).Cast<AutomationElement>().ToList();
    }

    static bool InComposerToolbar(AutomationElement element)
    {
        var raw = TreeWalker.RawViewWalker;
        for (var e = raw.GetParent(element); e != null; e = raw.GetParent(e)) {
            if ((e.Current.ClassName ?? "").Split(' ').Contains("guidance-input-actions")) return true;
            if (e.Current.ControlType == ControlType.Document) break;
        }
        return false;
    }

    static AutomationElement Selector(IntPtr hwnd)
    {
        var buttons = OfType(AutomationElement.FromHandle(hwnd), ControlType.Button)
            .Where(e => !e.Current.IsOffscreen && Label(e.Current.Name) != null && InComposerToolbar(e)).ToList();
        if (buttons.Count != 1) throw new Exception("无法在豆包工作版输入框工具栏定位唯一模型选择器。");
        return buttons[0];
    }

    static string CurrentModel(IntPtr hwnd) { return Label(Selector(hwnd).Current.Name); }

    static AutomationElement OpenList(IntPtr hwnd)
    {
        foreach (var menu in OfType(AutomationElement.FromHandle(hwnd), ControlType.Menu)) {
            if (menu.Current.IsOffscreen) continue;
            var list = menu.FindAll(TreeScope.Children, Condition.TrueCondition).Cast<AutomationElement>()
                .FirstOrDefault(e => (e.Current.ClassName ?? "").Contains("modelListScrollbar"));
            if (list != null) return list;
        }
        return null;
    }

    static IEnumerable<string> ListedModels(IntPtr hwnd)
    {
        var list = OpenList(hwnd);
        if (list == null) throw new Exception("先展开工作版模型菜单，再读取实际可选模型。");
        return OfType(list, ControlType.MenuItem).Where(e => e.Current.IsEnabled)
            .Select(e => Label(e.Current.Name)).Where(name => name != null).Distinct().ToArray();
    }

    static bool Until(Func<bool> predicate)
    {
        for (int i = 0; i < 10; i++) {
            try { if (predicate()) return true; } catch (ElementNotAvailableException) { }
            Thread.Sleep(80);
        }
        return false;
    }

    static void InvokeMenuControl(AutomationElement control)
    {
        object p;
        if (control.TryGetCurrentPattern(InvokePattern.Pattern, out p)) ((InvokePattern)p).Invoke();
    }

    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);

    static void ClickMenuControl(XElement binding, IntPtr hwnd, AutomationElement control)
    {
        CheckWindow(binding, hwnd);
        if (GetForegroundWindow() != hwnd) throw new Exception("豆包窗口不在前台，已停止选择模型。");
        var bounds = control.Current.BoundingRectangle;
        if (bounds.IsEmpty || control.Current.IsOffscreen) throw new Exception("目标模型未进入菜单可见区域。");
        var point = new Point { X = (int)(bounds.Left + bounds.Width/2), Y = (int)(bounds.Top + bounds.Height/2) };
        if (GetAncestor(WindowFromPoint(point), 2) != hwnd) throw new Exception("工作版模型菜单被遮挡。");
        bool hit = false;
        for (var e = At(point); e != null; e = TreeWalker.RawViewWalker.GetParent(e)) {
            if (Automation.Compare(e, control)) { hit = true; break; }
            if (e.Current.ControlType == ControlType.Document) break;
        }
        if (!hit) throw new Exception("模型控件位置已变化，已停止选择。");
        Point old;
        GetCursorPos(out old);
        if (!SetCursorPos(point.X, point.Y)) throw new Exception("无法定位模型控件。");
        try {
            var events = new [] {
                new Input { Body = new InputUnion { Mouse = new MouseInput { Flags = 2 } } },
                new Input { Body = new InputUnion { Mouse = new MouseInput { Flags = 4 } } },
            };
            if (SendInput(2, events, Marshal.SizeOf(typeof(Input))) != 2) throw new Exception("系统未接受模型选择。");
            Thread.Sleep(150);
        } finally {
            Point now;
            if (GetCursorPos(out now) && now.X == point.X && now.Y == point.Y) SetCursorPos(old.X, old.Y);
        }
    }

    static void SetMenuOpen(XElement binding, IntPtr hwnd, bool open)
    {
        Func<bool> done = () => (OpenList(hwnd) != null) == open;
        if (done()) return;
        InvokeMenuControl(Selector(hwnd));
        if (Until(done)) return;
        ClickMenuControl(binding, hwnd, Selector(hwnd));
        if (!Until(done)) throw new Exception("无法切换模型菜单的展开状态。");
    }

    static AutomationElement FindOption(IntPtr hwnd, string name)
    {
        var list = OpenList(hwnd);
        if (list == null) throw new Exception("工作版模型菜单已关闭。");
        var options = OfType(list, ControlType.MenuItem).Where(e => Label(e.Current.Name) == name).ToList();
        if (options.Count != 1 || !options[0].Current.IsEnabled) throw new Exception("该会话没有可用的模型选项：" + name);
        return options[0];
    }

    static bool FocusMatches(AutomationElement option)
    {
        for (var focus = AutomationElement.FocusedElement; focus != null; focus = TreeWalker.RawViewWalker.GetParent(focus)) {
            if (Automation.Compare(focus, option)) return true;
            if (focus.Current.ControlType == ControlType.Menu || focus.Current.ControlType == ControlType.Document) return false;
        }
        return false;
    }

    static void ReportSelectionFailure(IntPtr hwnd, string name)
    {
        var root = AutomationElement.FromHandle(hwnd);
        var notice = root.FindFirst(TreeScope.Descendants, new AndCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem),
            new PropertyCondition(AutomationElement.NameProperty, "使用高级模型需升级豆包订阅")));
        if (notice != null && !notice.Current.IsOffscreen)
            throw new ModelAccessDenied(name + " 无法使用：使用高级模型需升级豆包订阅。");
        throw new Exception("模型选择未生效：" + name);
    }

    static void SelectModel(XElement binding, IntPtr hwnd, string name)
    {
        CheckWindow(binding, hwnd);
        CheckIdle(AutomationElement.FromHandle(hwnd));
        if (CurrentModel(hwnd) != name) {
            SetMenuOpen(binding, hwnd, true);
            var option = FindOption(hwnd, name);
            object scroll;
            if (option.TryGetCurrentPattern(ScrollItemPattern.Pattern, out scroll))
                ((ScrollItemPattern)scroll).ScrollIntoView();
            Thread.Sleep(250);
            CheckWindow(binding, hwnd);
            option = FindOption(hwnd, name);
            try { option.SetFocus(); } catch (InvalidOperationException) { }
            if (Until(() => FocusMatches(option)) && GetForegroundWindow() == hwnd) {
                CheckWindow(binding, hwnd);
                if (!FocusMatches(option)) throw new Exception("模型菜单的键盘焦点已改变。");
                System.Windows.Forms.SendKeys.SendWait(" ");
            } else {
                ClickMenuControl(binding, hwnd, FindOption(hwnd, name));
            }
            if (!Until(() => CurrentModel(hwnd) == name)) ReportSelectionFailure(hwnd, name);
        }
        SetMenuOpen(binding, hwnd, false);
        CheckWindow(binding, hwnd);
        if (CurrentModel(hwnd) != name) throw new Exception("所选模型与请求不一致。");
    }
}
