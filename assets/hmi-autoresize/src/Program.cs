// WinCC flexible SMART (.hmismart) 控件“按文字自动调整大小”开关批量处理。
// 用法: wincc-autoresize <in.tsv|in.jsonl> <out.jsonl> [winccRoot]
// 输入行: id<TAB>subtype<TAB>name<TAB>blobBase64；输出 JSONL 含 changed/fitChanged/autoChanged/state/error/blob。
using System;
using System.IO;
using System.Reflection;
using System.Collections;
using System.Collections.Generic;
using System.Text.Json;

public class TypeInfoProxy : DispatchProxy
{
    public static Func<string, int> HashFn;
    public static Dictionary<int, string> HashToName = new();
    public static Dictionary<string, Type> NameToType = new(StringComparer.Ordinal);
    protected override object Invoke(MethodInfo targetMethod, object[] args)
    {
        switch (targetMethod.Name)
        {
            case "GetHashCodeForType": return HashFn((string)args[0]);
            case "GetTypeNameFromHashCode":
                return HashToName.TryGetValue((int)args[0], out var n) ? n : null;
            case "GetTypeFromHashCode":
                if (HashToName.TryGetValue((int)args[0], out var n2) && NameToType.TryGetValue(n2, out var t)) return t;
                return null;
        }
        return null;
    }
}

class Program
{
    static string root;
    static Dictionary<string, string> map = new(StringComparer.OrdinalIgnoreCase);
    static MethodInfo hashMethod;
    static object hashInst;
    static object handler, proxy;
    static MethodInfo dsMethod, scMethod;
    static int HashOf(string typeName) => (int)hashMethod.Invoke(hashInst, new object[] { typeName });
    static Type[] TypesOf(Assembly a)
    {
        try { return a.GetTypes(); }
        catch (ReflectionTypeLoadException ex) { return ex.Types; }
        catch { return Array.Empty<Type>(); }
    }
    static Assembly Resolve(object s, ResolveEventArgs e)
    {
        string name = new AssemblyName(e.Name).Name + ".dll";
        if (map.TryGetValue(name, out var p)) { try { return Assembly.LoadFrom(p); } catch { } }
        return null;
    }
    static string FindWinCcRoot(string explicitRoot)
    {
        var cands = new List<string>();
        if (!string.IsNullOrWhiteSpace(explicitRoot)) cands.Add(explicitRoot.Trim());
        var env = Environment.GetEnvironmentVariable("WINCC_FLEX_SMART_ROOT");
        if (!string.IsNullOrWhiteSpace(env)) cands.Add(env.Trim());
        foreach (var root in new[] {
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
        })
        {
            if (!string.IsNullOrWhiteSpace(root))
                cands.Add(Path.Combine(root, @"Siemens\SIMATIC WinCC flexible\WinCC flexible SMART V5"));
        }
        foreach (var c in cands)
            if (File.Exists(Path.Combine(c, "Common.Utils.Serialization.dll"))) return c;
        return null;
    }
    static void InitWinCC(string winccRoot)
    {
        root = winccRoot;
        foreach (var f in Directory.GetFiles(root, "*.dll", SearchOption.AllDirectories))
        {
            string n = Path.GetFileName(f);
            if (!map.ContainsKey(n)) map[n] = f;
        }
        AppDomain.CurrentDomain.AssemblyResolve += Resolve;
        // 提供序列化器启动时要解析的 VersionStore.ObjectModified；不要载入 net48 的 Common.Utils.Serialization.Framework（会与 Common.Base 的 SimpleColor 冲突）。
        try { Assembly.LoadFrom(Path.Combine(root, "Managers", "VersionStore.LogFileManager.dll")); } catch { }
        var dbServices = Assembly.LoadFrom(Path.Combine(root, "Services", "Database.Services.dll"));
        var dtm = dbServices.GetType("Siemens.Simatic.Hmi.Utah.Database.DatabaseTypesManager");
        hashMethod = dtm.GetMethod("Get11HashCode", BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);
        hashInst = System.Runtime.CompilerServices.RuntimeHelpers.GetUninitializedObject(dtm);
        TypeInfoProxy.HashFn = HashOf;
        var asmNames = new[] { "GraphX.GraphXTypes.dll", "GraphX.GraphXScreen.dll", "Common.Base.dll", "Text.Interfaces.dll", "Database.Interfaces.dll", "GraphX.Interfaces.dll", "Common.Utils.Serialization.dll", "Common.Interfaces.dll", "Managers\\GraphX.GraphXManager.dll", "GraphX.InterfacesUI.dll" };
        foreach (var an in asmNames)
        {
            try
            {
                var a = Assembly.LoadFrom(Path.Combine(root, an));
                foreach (var t in TypesOf(a))
                {
                    if (t == null || t.FullName == null) continue;
                    if (!TypeInfoProxy.NameToType.ContainsKey(t.FullName)) TypeInfoProxy.NameToType[t.FullName] = t;
                }
            }
            catch { }
        }
        foreach (var t in TypesOf(typeof(object).Assembly))
            if (t != null && t.FullName != null && !TypeInfoProxy.NameToType.ContainsKey(t.FullName)) TypeInfoProxy.NameToType[t.FullName] = t;
        foreach (var kv in TypeInfoProxy.NameToType)
        {
            try { TypeInfoProxy.HashToName[HashOf(kv.Key)] = kv.Key; } catch { }
        }
        var ifType = Assembly.LoadFrom(Path.Combine(root, "Database.Interfaces.dll")).GetType("Siemens.Simatic.Hmi.Utah.Database.IHmiTypeInfoBase");
        proxy = DispatchProxy.Create(ifType, typeof(TypeInfoProxy));
        var transformerAsm = Assembly.LoadFrom(Path.Combine(root, "Transformers", "HmiBasicTransformer.dll"));
        var tb = transformerAsm.GetType("Siemens.Simatic.Hmi.Utah.Database.Transformer.TransformerBlobHandling");
        handler = Activator.CreateInstance(tb);
        foreach (var m in tb.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static))
        {
            if (m.Name == "DeScrambleBlob" && m.GetParameters().Length == 3) dsMethod = m;
            if (m.Name == "ScrambleBlob" && m.GetParameters().Length == 4) scMethod = m;
        }
    }
    static bool IsOldFormat(byte[] b)
    {
        if (b.Length < 40) return false;
        return b[16] == 0x05 && b[17] == (byte)'S' && b[18] == (byte)'t' && b[19] == (byte)'a' && b[20] == (byte)'r' && b[21] == (byte)'t' && b[22] == 0x05;
    }
    static bool Matches(byte[] b, int off, byte[] key)
    {
        if (off + key.Length > b.Length) return false;
        for (int i = 0; i < key.Length; i++) if (b[off + i] != key[i]) return false;
        return true;
    }
    static byte[] EditOld(byte[] b, string subtype, out bool fitChanged, out bool autoChanged, out string state)
    {
        fitChanged = false; autoChanged = false; state = "";
        int tip = b[0] | (b[1] << 8);
        if (tip <= 27 || tip + 9 > b.Length || b[tip] != 0x08 || System.Text.Encoding.ASCII.GetString(b, tip + 1, 8) != "TypeInfo")
            throw new Exception("bad TypeInfo offset");
        int count = BitConverter.ToInt32(b, 23);
        state = "props=" + count + " tip=" + tip;
        byte[] keyFit = System.Text.Encoding.ASCII.GetBytes("FitToLargest");
        int fitPos = -1;
        for (int i = 27; i + 2 + 12 + 1 < tip; i++)
            if (b[i] == 0x0e && b[i + 1] == 12 && Matches(b, i + 2, keyFit) && b[i + 2 + 12] == 0x0c) { fitPos = i; break; }
        bool defaultTrue = subtype == "TextField" || subtype == "DateTimeField";
        if (fitPos >= 0)
        {
            int v = fitPos + 2 + 12 + 1;
            if (b[v] != 0) { b[v] = 0; fitChanged = true; state += " fit=1->0"; } else state += " fit=0";
        }
        else if (defaultTrue)
        {
            byte[] entry = new byte[] { 0x0e, 12, (byte)'F', (byte)'i', (byte)'t', (byte)'T', (byte)'o', (byte)'L', (byte)'a', (byte)'r', (byte)'g', (byte)'e', (byte)'s', (byte)'t', 0x0c, 0x00 };
            int newLen = b.Length + entry.Length;
            int target = (newLen + 255) / 256 * 256;
            byte[] nb = new byte[target];
            Array.Copy(b, 0, nb, 0, tip);
            Array.Copy(entry, 0, nb, tip, entry.Length);
            Array.Copy(b, tip, nb, tip + entry.Length, b.Length - tip);
            nb[0] = (byte)((tip + entry.Length) & 0xff);
            nb[1] = (byte)(((tip + entry.Length) >> 8) & 0xff);
            BitConverter.GetBytes(count + 1).CopyTo(nb, 23);
            fitChanged = true; state += " fit=absent->0(added)";
            b = nb;
        }
        byte[] keyAuto = System.Text.Encoding.ASCII.GetBytes("AutoSizing");
        int aPos = -1;
        int tipNow = b[0] | (b[1] << 8);
        for (int i = 27; i + 2 + 10 + 1 < tipNow; i++)
            if (b[i] == 0x0e && b[i + 1] == 10 && Matches(b, i + 2, keyAuto) && b[i + 2 + 10] == 0xff) { aPos = i; break; }
        if (aPos >= 0)
        {
            int vpos = aPos + 2 + 10 + 2;
            int val = BitConverter.ToInt32(b, vpos);
            state += " auto=" + val;
            if (val == 1) { BitConverter.GetBytes(0).CopyTo(b, vpos); autoChanged = true; state += "->0"; }
        }
        return b;
    }
    static void Main(string[] args)
    {
        if (args.Length < 2) { Console.Error.WriteLine("usage: wincc-autoresize <in.tsv|in.jsonl> <out.jsonl> [winccRoot]"); Environment.Exit(2); }
        string winccRoot = FindWinCcRoot(args.Length > 2 ? args[2] : null);
        if (winccRoot == null) { Console.Error.WriteLine("WinCC flexible SMART root not found; pass it as 3rd arg or set WINCC_FLEX_SMART_ROOT"); Environment.Exit(3); }
        InitWinCC(winccRoot);
        using var ins = new StreamReader(args[0]);
        using var outs = new StreamWriter(args[1], false, new System.Text.UTF8Encoding(false));
        int total = 0, changed = 0, errs = 0;
        string line;
        while ((line = ins.ReadLine()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            total++;
            string id, subtype, name = "";
            byte[] blob;
            if (line.StartsWith("{"))
            {
                using var doc = JsonDocument.Parse(line);
                var e = doc.RootElement;
                id = e.GetProperty("id").GetString();
                subtype = e.TryGetProperty("subtype", out var st) ? (st.GetString() ?? "") : "";
                name = e.TryGetProperty("name", out var nm) ? (nm.GetString() ?? "") : "";
                blob = Convert.FromBase64String(e.GetProperty("blob").GetString());
            }
            else
            {
                var parts = line.Split('\t');
                id = parts[0]; subtype = parts.Length > 1 ? parts[1] : ""; name = parts.Length > 2 ? parts[2] : "";
                blob = Convert.FromBase64String(parts.Length > 3 ? parts[3] : "");
            }
            byte[] nb = blob;
            string fmt = "", state = "", err = null, stage = "";
            bool changedItem = false, fitChanged = false, autoChanged = false;
            try
            {
                if (blob.Length >= 4 && blob[0] == 'D' && blob[1] == 'B' && blob[2] == 'T' && blob[3] == 'M')
                {
                    fmt = "DBTM";
                    var ht = new Hashtable();
                    stage = "descramble";
                    dsMethod.Invoke(handler, new object[] { ht, blob, proxy });
                    bool hadFit = ht.ContainsKey("FitToLargest");
                    object oldFit = hadFit ? ht["FitToLargest"] : null;
                    bool defaultTrue = subtype == "TextField" || subtype == "DateTimeField";
                    if (hadFit)
                    {
                        if (oldFit is bool bv && bv) { ht["FitToLargest"] = false; fitChanged = true; }
                        state += " fit=" + (oldFit is bool b2 ? (b2 ? "1" : "0") : Convert.ToString(oldFit));
                    }
                    else if (defaultTrue) { ht["FitToLargest"] = false; fitChanged = true; state += " fit=absent->0(added)"; }
                    if (ht.ContainsKey("AutoSizing"))
                    {
                        object av = ht["AutoSizing"];
                        string avs = av == null ? "" : av.ToString();
                        state += " auto=" + avs;
                        if (avs == "AdaptBorder") { ht["AutoSizing"] = Enum.Parse(av.GetType(), "None"); autoChanged = true; }
                    }
                    if (fitChanged || autoChanged)
                    {
                        stage = "scramble";
                        nb = (byte[])scMethod.Invoke(handler, new object[] { null, ht, false, proxy });
                        stage = "recheck";
                        var check = new Hashtable();
                        dsMethod.Invoke(handler, new object[] { check, nb, proxy });
                        bool ok = check.Count == ht.Count;
                        if (ok) foreach (DictionaryEntry de in ht)
                        {
                            if (!check.ContainsKey(de.Key) || Convert.ToString(check[de.Key]) != Convert.ToString(de.Value)) { ok = false; break; }
                        }
                        if (!ok) throw new Exception("reserialize verify failed");
                        changedItem = true;
                    }
                }
                else if (IsOldFormat(blob))
                {
                    fmt = "OLD";
                    nb = EditOld(blob, subtype, out fitChanged, out autoChanged, out state);
                    changedItem = fitChanged || autoChanged;
                }
                else { fmt = "UNKNOWN:" + BitConverter.ToString(blob, 0, Math.Min(8, blob.Length)); err = "unknown blob format"; }
            }
            catch (Exception ex)
            {
                var ie = ex.InnerException ?? ex;
                err = stage + " " + ie.GetType().Name + ": " + ie.Message;
                errs++;
            }
            if (changedItem) changed++;
            outs.WriteLine(JsonSerializer.Serialize(new Dictionary<string, object>
            {
                ["id"] = id, ["subtype"] = subtype, ["name"] = name, ["format"] = fmt,
                ["changed"] = changedItem, ["fitChanged"] = fitChanged, ["autoChanged"] = autoChanged,
                ["state"] = state, ["error"] = err, ["blob"] = Convert.ToBase64String(nb)
            }));
        }
        Console.WriteLine($"total={total} changed={changed} errors={errs}");
    }
}
