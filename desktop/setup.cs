using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;

internal static class Setup
{
    private const string AppId = "local.xunyan.desktop";
    private const string ExecutableName = "\u5bfb\u96c1.exe";
    private const string Product = "\u5bfb\u96c1";

    [STAThread]
    private static int Main(string[] args)
    {
        bool verifyUpgrade = args.Length == 2 && args[0] == "--verify-upgrade";
        bool verify = args.Length == 2 && (args[0] == "--verify-extract" || verifyUpgrade);
        bool unattended = args.Length == 1 && args[0] == "--upgrade-current";
        if (args.Length != 0 && !verify && !unattended) return 2;
        var programs = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs");
        var destination = verify ? Path.GetFullPath(args[1]) : Path.Combine(programs, "Xunyan");
        if (!verify && !unattended && MessageBox.Show(
            "\u5b89\u88c5\u5bfb\u96c1\u5230\u672c\u673a\uff1f\r\n\r\n" + destination,
            Product, MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return 0;
        bool upgrade = Directory.Exists(destination);
        if (File.Exists(destination) || (verify && upgrade != verifyUpgrade) || (unattended && !upgrade)) return 2;
        string parent = Path.GetDirectoryName(destination);
        Directory.CreateDirectory(parent);
        string stage = Path.Combine(parent, ".xunyan-stage-" + Guid.NewGuid().ToString("N"));
        string zip = stage + ".zip";
        string previous = stage + "-previous";
        try
        {
            if (upgrade)
            {
                ConfirmApplicationDirectory(destination);
                EnsureClosed(destination);
            }
            ExtractPayload(zip);
            ZipFile.ExtractToDirectory(zip, stage);
            ConfirmApplicationDirectory(stage);
            if (upgrade) Directory.Move(destination, previous);
            try { Directory.Move(stage, destination); }
            catch
            {
                if (upgrade && !Directory.Exists(destination)) Directory.Move(previous, destination);
                throw;
            }
            if (upgrade) DeleteStaging(previous, parent);
            if (!verify)
            {
                string target = Path.Combine(destination, ExecutableName);
                CreateShortcut(Environment.SpecialFolder.Programs, target, destination);
                CreateShortcut(Environment.SpecialFolder.DesktopDirectory, target, destination);
                if (!unattended && MessageBox.Show("\u5df2\u5b89\u88c5\u5bfb\u96c1\u3002\u73b0\u5728\u6253\u5f00\uff1f", Product,
                    MessageBoxButtons.YesNo, MessageBoxIcon.Information) == DialogResult.Yes) Process.Start(target);
            }
            return 0;
        }
        catch (Exception error)
        {
            if (!verify && !unattended) MessageBox.Show("\u5b89\u88c5\u5931\u8d25\uff1a" + error.Message, Product, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Console.Error.WriteLine(error.Message);
            return 1;
        }
        finally
        {
            if (File.Exists(zip)) File.Delete(zip);
            if (Directory.Exists(stage)) DeleteStaging(stage, parent);
        }
    }

    private static void ConfirmApplicationDirectory(string path)
    {
        if (!File.Exists(Path.Combine(path, ExecutableName)) ||
            !File.Exists(Path.Combine(path, "resources", "app", "dist", "index.html")))
            throw new InvalidDataException("The selected directory is not a Xunyan installation.");
        ConfirmPlainTree(path);
    }

    private static void EnsureClosed(string path)
    {
        string exe = Path.Combine(path, ExecutableName);
        foreach (var process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(ExecutableName)))
        using (process)
        {
            try
            {
                if (string.Equals(process.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase))
                    throw new IOException("\u8bf7\u4ece\u6258\u76d8\u5b8c\u5168\u9000\u51fa\u5bfb\u96c1\u540e\u518d\u5347\u7ea7\u3002");
            }
            catch (InvalidOperationException) { }
        }
    }

    private static void ConfirmPlainTree(string path)
    {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Unexpected junction or symbolic link: " + path);
        if (!Directory.Exists(path)) return;
        foreach (string child in Directory.EnumerateFileSystemEntries(path)) ConfirmPlainTree(child);
    }

    private static void DeleteStaging(string path, string parent)
    {
        if (!string.Equals(Path.GetDirectoryName(Path.GetFullPath(path)), Path.GetFullPath(parent), StringComparison.OrdinalIgnoreCase) ||
            !Path.GetFileName(path).StartsWith(".xunyan-stage-", StringComparison.Ordinal))
            throw new IOException("Invalid installer staging directory.");
        ConfirmPlainTree(path);
        Directory.Delete(path, true);
    }

    private static void ExtractPayload(string zip)
    {
        using (var input = File.OpenRead(Assembly.GetExecutingAssembly().Location))
        using (var output = new FileStream(zip, FileMode.CreateNew, FileAccess.Write))
        {
            input.Seek(-8, SeekOrigin.End);
            long length = new BinaryReader(input).ReadInt64();
            if (length <= 0 || length > input.Length - 8) throw new InvalidDataException("Invalid setup payload");
            input.Seek(-8 - length, SeekOrigin.End);
            var buffer = new byte[131072];
            while (length > 0) {
                int count = input.Read(buffer, 0, (int)Math.Min(length, buffer.Length));
                if (count == 0) throw new EndOfStreamException();
                output.Write(buffer, 0, count);
                length -= count;
            }
        }
    }

    private static void CreateShortcut(Environment.SpecialFolder folder, string target, string workingDirectory)
    {
        var path = Path.Combine(Environment.GetFolderPath(folder), Product + ".lnk");
        if (File.Exists(path)) return;
        var shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        dynamic dispatcher = shell;
        dynamic link = dispatcher.CreateShortcut(path);
        link.TargetPath = target;
        link.WorkingDirectory = workingDirectory;
        link.IconLocation = Path.Combine(workingDirectory, "resources", "app", "desktop", "xunyan.png").Replace(".png", ".ico");
        link.Save();
        IPropertyStore store;
        var iid = typeof(IPropertyStore).GUID;
        if (SHGetPropertyStoreFromParsingName(path, IntPtr.Zero, 2, ref iid, out store) != 0) return;
        var key = new PropertyKey { Format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), Id = 5 };
        var value = new PropertyValue { Type = 31, Text = Marshal.StringToCoTaskMemUni(AppId) };
        try { store.SetValue(ref key, ref value); store.Commit(); }
        finally { Marshal.FreeCoTaskMem(value.Text); Marshal.ReleaseComObject(store); }
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    private struct PropertyKey { internal Guid Format; internal uint Id; }

    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct PropertyValue {
        [FieldOffset(0)] internal ushort Type;
        [FieldOffset(8)] internal IntPtr Text;
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore {
        void GetCount(out uint count);
        void GetAt(uint index, out PropertyKey key);
        void GetValue(ref PropertyKey key, out PropertyValue value);
        void SetValue(ref PropertyKey key, ref PropertyValue value);
        void Commit();
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHGetPropertyStoreFromParsingName(string path, IntPtr context, uint flags, ref Guid iid, out IPropertyStore store);
}
