/**
 * Драйвер окон Windows для `WinDriver`: скрипт Windows PowerShell 5.1 с классом C# (`Somasync.BetsyDriver`).
 * Всё нужное есть в Windows без установки: UI Automation, WinAPI (окна, мышь, клавиатура — `SendInput`, снимок экрана).
 *
 * UI Automation — COM-интерфейс `IUIAutomation` из UIAutomationCore.dll, тот же, что у pywinauto (`run.py`): дерево
 * элементов, их типы, имена и свойства LegacyIAccessible (значения ячеек Betsy) — как у него. Обёртка .NET
 * (`System.Windows.Automation`) видит дерево по-своему и на больших таблицах Betsy работает в разы медленнее — она
 * не используется. Сборка COM-интерфейсов строится из библиотеки типов UIAutomationCore.dll при первом запуске
 * (`TypeLibConverter`, как tlbimp), рядом — откомпилированный драйвер; дальше обе загружаются готовыми (`-Cache`).
 *
 * Обмен — строками JSON через именованный канал (`-Pipe`, его открывает `WinDriver`): запрос
 * `{"id":1,"op":"windows","pid":42}`, ответ `{"id":1,"ok":true,"result":…}` или `{"id":1,"ok":false,"error":"…"}`.
 * stdin / stdout процесса для обмена не годятся: Windows PowerShell сам читает перенаправленный stdin, и запросы
 * до драйвера не доходят. В stdout — только ход запуска (импорт, компиляция, загрузка), в stderr — ошибки.
 * Элементы живут в драйвере, окну скрипта отдаются их номера; `reset` забывает найденные элементы (корневые
 * элементы окон — `root` — остаются). Запросы обслуживает поток MTA (так советует UI Automation).
 * `hold` блокирует мышь оператора на время записи (низкоуровневые хуки ввода в своём потоке): его движения и клики
 * отбрасываются, ввод программы проходит; Esc оператора приходит событием с ближайшим ответом (`"events"`).
 *
 * C# — версии 5 (компилятор Windows PowerShell 5.1): без `$"…"`, `?.`, `=>` у членов класса.
 *
 * РИСК: координаты — физические пиксели (процесс помечается DPI-aware); при разном масштабе мониторов окно Betsy
 * должно быть на одном мониторе — иначе клики и снимок экрана могут промахнуться.
 * РИСК: Betsy, запущенный от администратора, не принимает мышь и клавиатуру от обычного процесса (UIPI): клавиши —
 * ошибка «SendInput», клики теряются.
 */

/** Импорт библиотеки типов UI Automation в сборку .NET (как tlbimp): компилируется в памяти, только при первом запуске. */
const IMPORT_CS = String.raw`
using System;
using System.IO;
using System.Reflection;
using System.Reflection.Emit;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

namespace Somasync
{
    /// <summary>Сборка COM-интерфейсов из библиотеки типов; ссылки на другие библиотеки — Accessibility или такие же сборки рядом.</summary>
    public class UiaImport : ITypeLibImporterNotifySink
    {
        [DllImport("oleaut32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
        static extern void LoadTypeLibEx(string file, int regKind, out ITypeLib lib);

        const int REGKIND_NONE = 2;
        readonly string dir;

        UiaImport(string dir) { this.dir = dir; }

        public static void Run(string typeLibFile, string assemblyFile, string ns)
        {
            ITypeLib lib;
            LoadTypeLibEx(typeLibFile, REGKIND_NONE, out lib);
            new UiaImport(Path.GetDirectoryName(assemblyFile)).Save(lib, assemblyFile, ns);
        }

        Assembly Save(object lib, string assemblyFile, string ns)
        {
            string before = Environment.CurrentDirectory;
            Environment.CurrentDirectory = dir;
            try
            {
                AssemblyBuilder asm = new TypeLibConverter().ConvertTypeLibToAssembly(lib, assemblyFile, TypeLibImporterFlags.None, this, null, null, ns, null);
                asm.Save(Path.GetFileName(assemblyFile));
                return asm;
            }
            finally { Environment.CurrentDirectory = before; }
        }

        public void ReportEvent(ImporterEventKind kind, int code, string text) { }

        public Assembly ResolveRef(object typeLib)
        {
            string name = Marshal.GetTypeLibName((ITypeLib)typeLib);
            if (name == "Accessibility") return typeof(Accessibility.IAccessible).Assembly;
            return Save(typeLib, Path.Combine(dir, "Somasync." + name + ".dll"), name);
        }
    }
}
`

/** C#-класс драйвера. */
const DRIVER_CS = String.raw`
using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;
using UIAutomationClient;

namespace Somasync
{
    /// <summary>Драйвер окон для Somasync: запросы JSON построчно из именованного канала, ответы — туда же.</summary>
    public static class BetsyDriver
    {
        delegate bool EnumProc(IntPtr h, IntPtr l);
        delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);

        [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
        /// <summary>Объединение INPUT: размер — по наибольшему (MOUSEINPUT), иначе SendInput отвергает массив.</summary>
        [StructLayout(LayoutKind.Explicit)] struct INPUTDATA { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
        [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTDATA data; }
        [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public POINT pt; }
        [StructLayout(LayoutKind.Sequential)] struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData, flags, time; public IntPtr extra; }
        [StructLayout(LayoutKind.Sequential)] struct KBDLLHOOKSTRUCT { public uint vkCode, scanCode, flags, time; public IntPtr extra; }

        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr param);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int InternalGetWindowText(IntPtr h, StringBuilder text, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder text, int max);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT rect);
        [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
        [DllImport("user32.dll")] static extern void mouse_event(uint flags, int dx, int dy, uint data, UIntPtr extra);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] static extern bool AttachThreadInput(uint thread, uint to, bool attach);
        [DllImport("user32.dll")] static extern bool IsGUIThread(bool convert);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr module, uint thread);
        [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
        [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr h, uint min, uint max);
        [DllImport("user32.dll")] static extern bool PostThreadMessage(uint thread, uint msg, IntPtr w, IntPtr l);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
        [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
        [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);
        [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
        [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
        [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool WaitNamedPipe(string name, uint timeoutMs);

        const uint MOUSE_MOVE = 0x0001, MOUSE_LEFTDOWN = 0x0002, MOUSE_LEFTUP = 0x0004, GA_ROOT = 2;
        const uint INPUT_KEYBOARD = 1, KEY_EXTENDED = 0x0001, KEY_UP = 0x0002, KEY_UNICODE = 0x0004;
        const int SW_RESTORE = 9;
        const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_SHOWWINDOW = 0x0040;
        static readonly IntPtr HWND_TOPMOST = new IntPtr(-1), HWND_NOTOPMOST = new IntPtr(-2);
        const int WH_KEYBOARD_LL = 13, WH_MOUSE_LL = 14, WM_KEYDOWN = 0x0100;
        const uint WM_QUIT = 0x0012, LLMHF_INJECTED = 0x01, LLKHF_INJECTED = 0x10, VK_ESCAPE = 0x1B;
        const uint GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, OPEN_EXISTING = 3;
        const int ERROR_FILE_NOT_FOUND = 2, ERROR_PIPE_BUSY = 231;

        /// <summary>Свойства и шаблоны UI Automation (UIA_*PropertyId, UIA_*PatternId).</summary>
        const int P_RECT = 30001, P_TYPE = 30003, P_NAME = 30005, P_AID = 30011, P_CLASS = 30012, P_VALUE = 30045, P_LNAME = 30092, P_LVALUE = 30093, P_LDESC = 30094, VALUE_PATTERN = 10002;
        const int SCOPE_CHILDREN = 2, SCOPE_DESCENDANTS = 4;
        /// <summary>Поиск вширь (<c>prune</c>) обходит не больше стольких элементов.</summary>
        const int SEEK_LIMIT = 5000;
        /// <summary>CLSID_CUIAutomation.</summary>
        static readonly Guid CLSID_CUIAutomation = new Guid("ff48dba4-60ef-4201-aa87-54103eef594e");

        /// <summary>Типы элементов (UIA_*ControlTypeId).</summary>
        static readonly Dictionary<string, int> Types = new Dictionary<string, int>
        {
            { "Button", 50000 }, { "ComboBox", 50003 }, { "Edit", 50004 }, { "ListItem", 50007 }, { "List", 50008 },
            { "Menu", 50009 }, { "MenuItem", 50011 }, { "StatusBar", 50017 }, { "Text", 50020 }, { "DataGrid", 50028 },
            { "DataItem", 50029 }, { "Window", 50032 }, { "Pane", 50033 }, { "Header", 50034 }, { "HeaderItem", 50035 },
            { "Table", 50036 }, { "Tree", 50023 }
        };

        static IUIAutomation uia;
        /// <summary>Свойства, которые <c>find</c> читает одним запросом с поиском (тип, имя, AutomationId, место).</summary>
        static IUIAutomationCacheRequest infoCache;
        /// <summary>То же для поиска вширь и ещё класс окна — своё ли у элемента окно Windows (для <c>windowed</c>).</summary>
        static IUIAutomationCacheRequest seekCache;

        /// <summary>Найденные элементы: номер → элемент; корневые элементы окон: окно → номер.</summary>
        static readonly Dictionary<int, IUIAutomationElement> Elements = new Dictionary<int, IUIAutomationElement>();
        static readonly Dictionary<long, int> Roots = new Dictionary<long, int>();
        static int nextId = 1;

        /// <summary>Блокировка мыши оператора (<c>hold</c>): поток с хуками ввода и его номер; хуки живут, пока жив поток.</summary>
        static Thread holdThread;
        static uint holdThreadId;
        /// <summary>Хуки — в полях: делегат, переданный в Windows, не должен достаться сборщику мусора.</summary>
        static readonly HookProc MouseProc = new HookProc(MouseHook), KeyProc = new HookProc(KeyHook);
        /// <summary>Оператор нажал Esc во время блокировки: уходит событием <c>escape</c> с ближайшим ответом.</summary>
        static volatile bool escaped;

        /// <summary>Обслуживает запросы из канала <paramref name="pipe"/> (\\.\pipe\имя), пока его не закроют.</summary>
        public static void Run(string pipe)
        {
            Exception failure = null;
            Thread worker = new Thread((ThreadStart)delegate
            {
                try { Serve(pipe); }
                catch (Exception e) { failure = e; }
            });
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            worker.Join();
            if (failure != null) throw failure;
        }

        /// <summary>
        /// Подключается к каналу (CreateFile — без System.Core). Буфер FileStream выключен: чтение и запись идут через
        /// один дескриптор, буферизует StreamReader.
        /// </summary>
        static FileStream Connect(string pipe)
        {
            for (int attempt = 0; ; attempt++)
            {
                SafeFileHandle h = CreateFile(pipe, GENERIC_READ | GENERIC_WRITE, 0, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
                if (!h.IsInvalid) return new FileStream(h, FileAccess.ReadWrite, 1);
                int error = Marshal.GetLastWin32Error();
                if (attempt >= 30 || (error != ERROR_PIPE_BUSY && error != ERROR_FILE_NOT_FOUND)) throw new IOException("pipe " + pipe + ": error " + error);
                if (!WaitNamedPipe(pipe, 500)) Thread.Sleep(100);
            }
        }

        static void Serve(string pipe)
        {
            try { SetProcessDPIAware(); } catch { }
            // очередь сообщений потока: без неё AttachThreadInput (Foreground) не работает
            IsGUIThread(true);
            uia = (IUIAutomation)Activator.CreateInstance(Type.GetTypeFromCLSID(CLSID_CUIAutomation));
            infoCache = uia.CreateCacheRequest();
            infoCache.AddProperty(P_TYPE);
            infoCache.AddProperty(P_NAME);
            infoCache.AddProperty(P_AID);
            infoCache.AddProperty(P_RECT);
            seekCache = uia.CreateCacheRequest();
            foreach (int property in new int[] { P_TYPE, P_NAME, P_AID, P_RECT, P_CLASS }) seekCache.AddProperty(property);
            using (FileStream stream = Connect(pipe))
            {
                StreamReader input = new StreamReader(stream, new UTF8Encoding(false));
                StreamWriter output = new StreamWriter(stream, new UTF8Encoding(false));
                output.AutoFlush = true;
                JavaScriptSerializer json = new JavaScriptSerializer();
                json.MaxJsonLength = int.MaxValue;
                string line;
                while ((line = input.ReadLine()) != null)
                {
                    if (line.Trim().Length == 0) continue;
                    object id = null;
                    Dictionary<string, object> reply = new Dictionary<string, object>();
                    try
                    {
                        Dictionary<string, object> request = json.Deserialize<Dictionary<string, object>>(line);
                        id = request.ContainsKey("id") ? request["id"] : null;
                        reply["result"] = Dispatch(request);
                        reply["ok"] = true;
                    }
                    catch (Exception e)
                    {
                        reply["ok"] = false;
                        reply["error"] = e.GetType().Name + ": " + e.Message;
                    }
                    // события — с ответом: поток хуков в канал не пишет (запись ждала бы чтения в этом потоке)
                    if (escaped)
                    {
                        escaped = false;
                        reply["events"] = new string[] { "escape" };
                    }
                    reply["id"] = id;
                    output.WriteLine(json.Serialize(reply));
                }
            }
        }

        static object Dispatch(Dictionary<string, object> q)
        {
            string op = Str(q, "op");
            switch (op)
            {
                case "ping": return true;
                case "windows": return WindowsOf((uint)Long(q, "pid"), null);
                case "findWindows": return WindowsOf(0, new Regex(Str(q, "pattern")));
                case "root": return Root(Long(q, "h"));
                case "find": return Find(q);
                case "cells": return Cells(Element(q, "el"), Str(q, "type"));
                case "texts": return Texts(Element(q, "el"));
                case "rect": return RectOf(Element(q, "el").GetCurrentPropertyValue(P_RECT));
                case "setValue": ((IUIAutomationValuePattern)Element(q, "el").GetCurrentPattern(VALUE_PATTERN)).SetValue(Str(q, "text")); return true;
                case "move": Move((int)Long(q, "x"), (int)Long(q, "y")); return true;
                case "click": Click((int)Long(q, "x"), (int)Long(q, "y")); return true;
                case "cursor": { POINT p; GetCursorPos(out p); return new int[] { p.X, p.Y }; }
                case "screen": return new int[] { GetSystemMetrics(0), GetSystemMetrics(1) };
                case "keys": Press(Ints(q["vk"])); return true;
                case "type": TypeText(Str(q, "text") ?? ""); return true;
                case "foreground": return Foreground(new IntPtr(Long(q, "h")));
                case "post": return PostMessage(new IntPtr(Long(q, "h")), (uint)Long(q, "msg"), new IntPtr(Long(q, "w")), new IntPtr(Long(q, "l")));
                case "topAt": return TopAt((int)Long(q, "x"), (int)Long(q, "y"));
                case "colors": return Colors(q);
                case "reset": return Reset();
                case "hold": return Hold(Bool(q, "on"));
                default: throw new ArgumentException("unknown op " + op);
            }
        }

        // ---------- окна ----------

        /// <summary>Видимые окна верхнего уровня процесса <paramref name="pid"/> (0 — любого) или с заголовком под <paramref name="title"/>.</summary>
        static ArrayList WindowsOf(uint pid, Regex title)
        {
            ArrayList list = new ArrayList();
            EnumWindows(delegate (IntPtr h, IntPtr l)
            {
                try
                {
                    if (!IsWindowVisible(h)) return true;
                    uint owner;
                    GetWindowThreadProcessId(h, out owner);
                    if (pid != 0 && owner != pid) return true;
                    StringBuilder text = new StringBuilder(512);
                    InternalGetWindowText(h, text, 512);
                    if (title != null && !title.IsMatch(text.ToString())) return true;
                    StringBuilder cls = new StringBuilder(256);
                    GetClassName(h, cls, 256);
                    RECT r;
                    GetWindowRect(h, out r);
                    Dictionary<string, object> w = new Dictionary<string, object>();
                    w["h"] = h.ToInt64();
                    w["pid"] = owner;
                    w["title"] = text.ToString();
                    w["cls"] = cls.ToString();
                    w["rect"] = new int[] { r.Left, r.Top, r.Right, r.Bottom };
                    list.Add(w);
                }
                catch { }
                return true;
            }, IntPtr.Zero);
            return list;
        }

        /// <summary>Корневой элемент окна: один номер на окно (переживает <c>reset</c>).</summary>
        static object Root(long h)
        {
            int id;
            if (Roots.TryGetValue(h, out id) && Elements.ContainsKey(id)) return id;
            IUIAutomationElement e = uia.ElementFromHandle(new IntPtr(h));
            if (e == null) return null;
            id = Register(e);
            Roots[h] = id;
            return id;
        }

        static object Reset()
        {
            Dictionary<int, IUIAutomationElement> keep = new Dictionary<int, IUIAutomationElement>();
            foreach (KeyValuePair<long, int> r in Roots)
            {
                IUIAutomationElement e;
                if (Elements.TryGetValue(r.Value, out e)) keep[r.Value] = e;
            }
            Elements.Clear();
            foreach (KeyValuePair<int, IUIAutomationElement> k in keep) Elements[k.Key] = k.Value;
            return true;
        }

        static int Register(IUIAutomationElement e)
        {
            int id = nextId++;
            Elements[id] = e;
            return id;
        }

        static IUIAutomationElement Element(Dictionary<string, object> q, string key)
        {
            IUIAutomationElement e;
            if (!Elements.TryGetValue((int)Long(q, key), out e)) throw new ArgumentException("element gone");
            return e;
        }

        // ---------- поиск элементов ----------

        /// <summary>
        /// Элементы под корнями <c>roots</c>: по типу, имени, AutomationId (условия UI Automation), началу имени,
        /// видимости; <c>first</c> — только первый, <c>values</c> — с значением (Value или LegacyIAccessible).
        /// Тип, имя, AutomationId и место читаются вместе с поиском (кэш UI Automation).
        /// </summary>
        static ArrayList Find(Dictionary<string, object> q)
        {
            if (q.ContainsKey("prune") && q["prune"] != null) return Seek(q);
            IUIAutomationCondition condition = BuildCondition(q);
            TreeScope scope = (TreeScope)(Str(q, "scope") == "children" ? SCOPE_CHILDREN : SCOPE_DESCENDANTS);
            bool first = Bool(q, "first"), visible = Bool(q, "visible"), values = Bool(q, "values");
            string prefix = Str(q, "prefix");
            ArrayList list = new ArrayList();
            foreach (object root in (IList)q["roots"])
            {
                IUIAutomationElement parent;
                if (!Elements.TryGetValue(Convert.ToInt32(root), out parent)) continue;
                try
                {
                    if (first && !visible && prefix == null)
                    {
                        IUIAutomationElement one = parent.FindFirstBuildCache(scope, condition, infoCache);
                        if (one == null) continue;
                        list.Add(Info(one, values));
                        return list;
                    }
                    IUIAutomationElementArray found = parent.FindAllBuildCache(scope, condition, infoCache);
                    int count = found == null ? 0 : found.Length;
                    for (int i = 0; i < count; i++)
                    {
                        try
                        {
                            IUIAutomationElement e = found.GetElement(i);
                            if (prefix != null && !(Cached(e, P_NAME) ?? "").StartsWith(prefix)) continue;
                            if (visible && !Visible(RectOf(e.GetCachedPropertyValue(P_RECT)))) continue;
                            list.Add(Info(e, values));
                            if (first) return list;
                        }
                        catch (COMException) { }
                    }
                }
                catch (COMException) { }
            }
            return list;
        }

        /// <summary>
        /// Поиск вширь по детям (одним запросом на узел, со свойствами из кэша), не заходя внутрь элементов типов
        /// <c>prune</c> (таблицы, списки): строка состояния, кнопка Print и доска находятся, не обходя тысячи ячеек
        /// доски, как обходит поиск по всем потомкам. Ближние к корню — первыми.
        /// <c>windowed</c> — заходить только в элементы со своим окном Windows (панели, полосы инструментов, полосы
        /// прокрутки): кнопки и пункты меню видны как дети, но сами не опрашиваются — у Betsy каждый запрос детей
        /// стоит 10–15 мс, а таких «листьев» в главном окне втрое больше, чем окон.
        /// </summary>
        static ArrayList Seek(Dictionary<string, object> q)
        {
            string type = Str(q, "type"), name = Str(q, "name"), aid = Str(q, "aid"), prefix = Str(q, "prefix");
            int want = type == null ? 0 : Types[type];
            List<int> prune = new List<int>();
            foreach (object p in (IList)q["prune"]) prune.Add(Types[p.ToString()]);
            bool first = Bool(q, "first"), visible = Bool(q, "visible"), values = Bool(q, "values"), windowed = Bool(q, "windowed");
            IUIAutomationCondition all = uia.CreateTrueCondition();
            ArrayList list = new ArrayList();
            Queue<IUIAutomationElement> queue = new Queue<IUIAutomationElement>();
            foreach (object root in (IList)q["roots"])
            {
                IUIAutomationElement e;
                if (Elements.TryGetValue(Convert.ToInt32(root), out e)) queue.Enqueue(e);
            }
            int visited = 0;
            while (queue.Count > 0 && visited < SEEK_LIMIT)
            {
                IUIAutomationElementArray children;
                try { children = queue.Dequeue().FindAllBuildCache((TreeScope)SCOPE_CHILDREN, all, seekCache); }
                catch (COMException) { continue; }
                int count = children == null ? 0 : children.Length;
                for (int i = 0; i < count; i++)
                {
                    visited++;
                    try
                    {
                        IUIAutomationElement e = children.GetElement(i);
                        object t = e.GetCachedPropertyValue(P_TYPE);
                        int kind = t is int ? (int)t : 0;
                        string n = Cached(e, P_NAME) ?? "";
                        bool match = (want == 0 || kind == want) && (name == null || n == name) && (prefix == null || n.StartsWith(prefix))
                            && (aid == null || (Cached(e, P_AID) ?? "") == aid) && (!visible || Visible(RectOf(e.GetCachedPropertyValue(P_RECT))));
                        if (match)
                        {
                            list.Add(Info(e, values));
                            if (first) return list;
                        }
                        if (!prune.Contains(kind) && (!windowed || Windowed(e))) queue.Enqueue(e);
                    }
                    catch (COMException) { }
                }
            }
            return list;
        }

        /// <summary>
        /// Своё ли у элемента окно Windows (по кэшу поиска): у окна есть класс окна, у кнопки или пункта меню,
        /// нарисованных внутри чужого окна, его нет.
        /// </summary>
        static bool Windowed(IUIAutomationElement e)
        {
            try { return !string.IsNullOrEmpty(e.GetCachedPropertyValue(P_CLASS) as string); }
            catch (Exception) { return false; }
        }

        static IUIAutomationCondition BuildCondition(Dictionary<string, object> q)
        {
            List<IUIAutomationCondition> all = new List<IUIAutomationCondition>();
            string type = Str(q, "type"), name = Str(q, "name"), aid = Str(q, "aid");
            if (type != null) all.Add(uia.CreatePropertyCondition(P_TYPE, Types[type]));
            if (name != null) all.Add(uia.CreatePropertyCondition(P_NAME, name));
            if (aid != null) all.Add(uia.CreatePropertyCondition(P_AID, aid));
            if (all.Count == 0) return uia.CreateTrueCondition();
            IUIAutomationCondition c = all[0];
            for (int i = 1; i < all.Count; i++) c = uia.CreateAndCondition(c, all[i]);
            return c;
        }

        /// <summary>Найденный элемент: номер, тип, имя, AutomationId, место — из кэша поиска; значение — текущее.</summary>
        static Dictionary<string, object> Info(IUIAutomationElement e, bool values)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["id"] = Register(e);
            d["type"] = TypeName(e.GetCachedPropertyValue(P_TYPE));
            d["name"] = Cached(e, P_NAME) ?? "";
            d["aid"] = Cached(e, P_AID) ?? "";
            d["rect"] = RectOf(e.GetCachedPropertyValue(P_RECT));
            if (values) d["value"] = ValueOf(e);
            return d;
        }

        static string TypeName(object id)
        {
            if (!(id is int)) return "";
            foreach (KeyValuePair<string, int> t in Types) if (t.Value == (int)id) return t.Key;
            return id.ToString();
        }

        /// <summary>Место элемента: BoundingRectangle (слева, сверху, ширина, высота) → слева, сверху, справа, снизу.</summary>
        static int[] RectOf(object value)
        {
            double[] r = value as double[];
            if (r == null || r.Length < 4 || double.IsNaN(r[0]) || double.IsInfinity(r[0]) || double.IsInfinity(r[2])) return new int[] { 0, 0, 0, 0 };
            return new int[] { (int)r[0], (int)r[1], (int)(r[0] + r[2]), (int)(r[1] + r[3]) };
        }

        static bool Visible(int[] r)
        {
            return r[2] - r[0] > 2 && r[3] - r[1] > 2;
        }

        /// <summary>Строковое свойство из кэша поиска (не поддерживается — null).</summary>
        static string Cached(IUIAutomationElement e, int property)
        {
            try { return e.GetCachedPropertyValue(property) as string; }
            catch (COMException) { return null; }
        }

        /// <summary>Строковое свойство сейчас (не поддерживается — null).</summary>
        static string Current(IUIAutomationElement e, int property)
        {
            try { return e.GetCurrentPropertyValue(property) as string; }
            catch (COMException) { return null; }
        }

        /// <summary>Все элементы типа под <paramref name="parent"/> одним запросом: имя и место (кэш UI Automation).</summary>
        static ArrayList Cells(IUIAutomationElement parent, string type)
        {
            IUIAutomationCacheRequest cache = uia.CreateCacheRequest();
            cache.AddProperty(P_NAME);
            cache.AddProperty(P_RECT);
            IUIAutomationElementArray found = parent.FindAllBuildCache((TreeScope)SCOPE_DESCENDANTS, uia.CreatePropertyCondition(P_TYPE, Types[type]), cache);
            ArrayList list = new ArrayList();
            int count = found == null ? 0 : found.Length;
            for (int i = 0; i < count; i++)
            {
                IUIAutomationElement e = found.GetElement(i);
                int[] r = RectOf(e.GetCachedPropertyValue(P_RECT));
                list.Add(new object[] { Cached(e, P_NAME) ?? "", r[0], r[1], r[2], r[3] });
            }
            return list;
        }

        /// <summary>Значение элемента: Value, иначе LegacyIAccessible.Value (как <c>val</c> в run.py); нет — null.</summary>
        static string ValueOf(IUIAutomationElement e)
        {
            foreach (int property in new int[] { P_VALUE, P_LVALUE })
            {
                string v = Current(e, property);
                if (!string.IsNullOrEmpty(v) && v.Trim().Length > 0) return v.Trim();
            }
            return null;
        }

        /// <summary>Тексты элемента: имя, Value и LegacyIAccessible (имя, значение, описание).</summary>
        static Dictionary<string, object> Texts(IUIAutomationElement e)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["name"] = Current(e, P_NAME) ?? "";
            d["value"] = Current(e, P_VALUE);
            d["legacyName"] = Current(e, P_LNAME);
            d["legacyValue"] = Current(e, P_LVALUE);
            d["legacyDescription"] = Current(e, P_LDESC);
            d["rect"] = RectOf(e.GetCurrentPropertyValue(P_RECT));
            return d;
        }

        // ---------- мышь, клавиатура, экран ----------

        static void Move(int x, int y)
        {
            SetCursorPos(x, y);
            mouse_event(MOUSE_MOVE, 0, 0, 0, UIntPtr.Zero);
        }

        static void Click(int x, int y)
        {
            Move(x, y);
            Thread.Sleep(30);
            mouse_event(MOUSE_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(30);
            mouse_event(MOUSE_LEFTUP, 0, 0, 0, UIntPtr.Zero);
        }

        /// <summary>
        /// Окно — на передний план. Фоновому процессу Windows передний план не отдаёт (окно только мигает на панели
        /// задач): на время ввод потока объединяется с вводом окна, которое сейчас впереди, — так переключает и pywinauto.
        /// </summary>
        static bool Foreground(IntPtr h)
        {
            if (IsIconic(h)) ShowWindow(h, SW_RESTORE);
            else if (GetForegroundWindow() == h) return true;
            // поверх всех окон: на миг «поверх всех», затем обычное — окно остаётся первым, но не мешает своим окнам
            SetWindowPos(h, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            SetWindowPos(h, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            if (GetForegroundWindow() == h) return true;
            if (SetForegroundWindow(h) && GetForegroundWindow() == h) return true;
            uint pid;
            uint front = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
            uint me = GetCurrentThreadId();
            bool attached = front != 0 && front != me && AttachThreadInput(me, front, true);
            try
            {
                BringWindowToTop(h);
                SetForegroundWindow(h);
            }
            finally
            {
                if (attached) AttachThreadInput(me, front, false);
            }
            for (int k = 0; k < 10 && GetForegroundWindow() != h; k++) Thread.Sleep(30);
            return GetForegroundWindow() == h;
        }

        // ---------- блокировка мыши оператора ----------

        /// <summary>
        /// Мышь оператора — не до окон, пока идёт запись: низкоуровневый хук отбрасывает её ввод, ввод программы
        /// (SendInput, mouse_event — помечен Windows) проходит. Esc на клавиатуре оператора — событие <c>escape</c>.
        /// Хуки — в своём потоке с очередью сообщений; процесс завершился — Windows снимает их сам.
        /// </summary>
        static object Hold(bool on)
        {
            if (on == (holdThread != null)) return true;
            if (!on)
            {
                PostThreadMessage(holdThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
                holdThread.Join(2000);
                holdThread = null;
                return true;
            }
            escaped = false;
            Exception failure = null;
            ManualResetEvent ready = new ManualResetEvent(false);
            holdThread = new Thread((ThreadStart)delegate
            {
                holdThreadId = GetCurrentThreadId();
                IntPtr module = GetModuleHandle(null);
                IntPtr mouse = SetWindowsHookEx(WH_MOUSE_LL, MouseProc, module, 0);
                IntPtr keys = SetWindowsHookEx(WH_KEYBOARD_LL, KeyProc, module, 0);
                if (mouse == IntPtr.Zero || keys == IntPtr.Zero) failure = new InvalidOperationException("SetWindowsHookEx: " + Marshal.GetLastWin32Error());
                ready.Set();
                MSG msg;
                if (failure == null) while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { }
                if (mouse != IntPtr.Zero) UnhookWindowsHookEx(mouse);
                if (keys != IntPtr.Zero) UnhookWindowsHookEx(keys);
            });
            holdThread.IsBackground = true;
            holdThread.Start();
            ready.WaitOne(3000);
            if (failure != null)
            {
                holdThread.Join(1000);
                holdThread = null;
                throw failure;
            }
            return true;
        }

        static IntPtr MouseHook(int code, IntPtr w, IntPtr l)
        {
            if (code >= 0)
            {
                MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(l, typeof(MSLLHOOKSTRUCT));
                if ((info.flags & LLMHF_INJECTED) == 0) return new IntPtr(1);
            }
            return CallNextHookEx(IntPtr.Zero, code, w, l);
        }

        static IntPtr KeyHook(int code, IntPtr w, IntPtr l)
        {
            if (code >= 0 && w.ToInt64() == WM_KEYDOWN)
            {
                KBDLLHOOKSTRUCT info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(l, typeof(KBDLLHOOKSTRUCT));
                if ((info.flags & LLKHF_INJECTED) == 0 && info.vkCode == VK_ESCAPE) escaped = true;
            }
            return CallNextHookEx(IntPtr.Zero, code, w, l);
        }

        static INPUT KeyInput(int vk, int scan, uint flags)
        {
            INPUT i = new INPUT();
            i.type = INPUT_KEYBOARD;
            i.data.ki.wVk = (ushort)vk;
            i.data.ki.wScan = (ushort)scan;
            i.data.ki.dwFlags = flags;
            return i;
        }

        /// <summary>Стрелки, Page Up/Down, Home/End, Insert/Delete — расширенные клавиши.</summary>
        static uint Extended(int vk)
        {
            return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E ? KEY_EXTENDED : 0;
        }

        /// <summary>Сочетание клавиш (виртуальные коды): нажимаются по порядку, отпускаются в обратном.</summary>
        static void Press(int[] chord)
        {
            List<INPUT> list = new List<INPUT>();
            foreach (int vk in chord) list.Add(KeyInput(vk, (int)MapVirtualKey((uint)vk, 0), Extended(vk)));
            for (int k = chord.Length - 1; k >= 0; k--) list.Add(KeyInput(chord[k], (int)MapVirtualKey((uint)chord[k], 0), KEY_UP | Extended(chord[k])));
            Send(list);
        }

        /// <summary>Текст знаками Юникода: раскладка клавиатуры не важна.</summary>
        static void TypeText(string text)
        {
            List<INPUT> list = new List<INPUT>();
            foreach (char c in text)
            {
                list.Add(KeyInput(0, c, KEY_UNICODE));
                list.Add(KeyInput(0, c, KEY_UNICODE | KEY_UP));
            }
            Send(list);
        }

        static void Send(List<INPUT> list)
        {
            if (list.Count == 0) return;
            INPUT[] inputs = list.ToArray();
            uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent != inputs.Length) throw new InvalidOperationException("SendInput: ввод не принят (ошибка " + Marshal.GetLastWin32Error() + ")");
        }

        static long TopAt(int x, int y)
        {
            POINT p;
            p.X = x;
            p.Y = y;
            return GetAncestor(WindowFromPoint(p), GA_ROOT).ToInt64();
        }

        /// <summary>
        /// Основной цвет каждой ячейки на снимке области <c>area</c> (точки через <c>step</c>), окно верхнего уровня
        /// в её середине (перекрыта ли ячейка другим окном) и сумма всех её точек (<c>sum</c>): та же ли в ячейке
        /// картинка — текст другой, а основной цвет тот же.
        /// </summary>
        static ArrayList Colors(Dictionary<string, object> q)
        {
            int[] area = Ints(q["area"]), step = Ints(q["step"]);
            int width = area[2] - area[0], height = area[3] - area[1];
            ArrayList list = new ArrayList();
            if (width <= 0 || height <= 0) return list;
            using (Bitmap bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(bmp)) g.CopyFromScreen(area[0], area[1], 0, 0, new Size(width, height));
                BitmapData data = bmp.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                int stride = data.Stride;
                byte[] pixels = new byte[stride * height];
                Marshal.Copy(data.Scan0, pixels, 0, pixels.Length);
                bmp.UnlockBits(data);
                foreach (object cell in (IList)q["cells"])
                {
                    int[] c = Ints(cell);
                    Dictionary<int, int> counts = new Dictionary<int, int>();
                    int best = 0, bestCount = -1, sum = 17;
                    for (int x = c[0]; x < c[2]; x += step[0])
                        for (int y = c[1]; y < c[3]; y += step[1])
                        {
                            int px = x - area[0], py = y - area[1];
                            if (px < 0 || py < 0 || px >= width || py >= height) continue;
                            int i = py * stride + px * 4;
                            int rgb = (pixels[i + 2] << 16) | (pixels[i + 1] << 8) | pixels[i];
                            sum = unchecked(sum * 31 + rgb);
                            int n;
                            counts.TryGetValue(rgb, out n);
                            counts[rgb] = ++n;
                            if (n > bestCount) { best = rgb; bestCount = n; }
                        }
                    Dictionary<string, object> d = new Dictionary<string, object>();
                    d["rgb"] = new int[] { (best >> 16) & 255, (best >> 8) & 255, best & 255 };
                    d["sum"] = sum;
                    d["top"] = TopAt((c[0] + c[2]) / 2, (c[1] + c[3]) / 2);
                    list.Add(d);
                }
            }
            return list;
        }

        // ---------- разбор запроса ----------

        static string Str(Dictionary<string, object> q, string key)
        {
            object v;
            return q.TryGetValue(key, out v) && v != null ? v.ToString() : null;
        }

        static long Long(Dictionary<string, object> q, string key)
        {
            object v;
            if (!q.TryGetValue(key, out v) || v == null) throw new ArgumentException("missing " + key);
            return Convert.ToInt64(v);
        }

        static bool Bool(Dictionary<string, object> q, string key)
        {
            object v;
            return q.TryGetValue(key, out v) && v is bool && (bool)v;
        }

        static int[] Ints(object list)
        {
            IList items = (IList)list;
            int[] result = new int[items.Count];
            for (int i = 0; i < items.Count; i++) result[i] = Convert.ToInt32(items[i]);
            return result;
        }
    }
}
`

/**
 * Скрипт Windows PowerShell: при первом запуске строит в папке `-Cache` сборку COM-интерфейсов UI Automation и
 * компилирует драйвер (во временную папку рядом, затем она становится `-Cache`), затем загружает обе и запускает
 * драйвер с каналом `-Pipe`. Ход запуска — строками в stdout.
 */
export const DRIVER_SCRIPT = `param([string]$Cache, [string]$Pipe)
$ErrorActionPreference = 'Stop'
$names = 'System.Drawing', 'System.Web.Extensions', 'Accessibility'
Add-Type -AssemblyName $names
$uia = 'Somasync.UIAutomation.dll'
$driver = 'Somasync.BetsyDriver.dll'
if (-not (Test-Path -LiteralPath (Join-Path $Cache $driver))) {
  $build = "$Cache.$PID"
  New-Item -ItemType Directory -Force -Path $build | Out-Null
  $refs = foreach ($n in $names) { ([AppDomain]::CurrentDomain.GetAssemblies() | Where-Object { $_.GetName().Name -eq $n } | Select-Object -First 1).Location }
  [Console]::Out.WriteLine('importing UIAutomationCore')
  Add-Type -ReferencedAssemblies $refs -IgnoreWarnings -TypeDefinition @'
${IMPORT_CS}
'@
  [Somasync.UiaImport]::Run((Join-Path $env:SystemRoot 'System32\\UIAutomationCore.dll'), (Join-Path $build $uia), 'UIAutomationClient')
  [Console]::Out.WriteLine('compiling')
  Add-Type -ReferencedAssemblies ($refs + (Join-Path $build $uia)) -OutputAssembly (Join-Path $build $driver) -OutputType Library -IgnoreWarnings -TypeDefinition @'
${DRIVER_CS}
'@
  if (Test-Path -LiteralPath $Cache) { $Cache = $build }
  else { try { Move-Item -LiteralPath $build -Destination $Cache -ErrorAction Stop } catch { $Cache = $build } }
}
Add-Type -Path (Join-Path $Cache $uia)
Add-Type -Path (Join-Path $Cache $driver)
[Console]::Out.WriteLine('loaded')
[Somasync.BetsyDriver]::Run($Pipe)
`
