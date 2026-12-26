using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

// WASAPI application loopback. This worker has no default-device or microphone capture path.
internal static class ChatLoopback
{
    [StructLayout(LayoutKind.Sequential)]
    private struct ActivationParameters
    {
        public uint Type;
        public uint Pid;
        public uint Mode;
    }

    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct BlobVariant
    {
        [FieldOffset(0)] public ushort Type;
        [FieldOffset(8)] public uint Size;
        [FieldOffset(16)] public IntPtr Value;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    private struct WaveFormat
    {
        public ushort Format, Channels;
        public uint Rate, BytesPerSecond;
        public ushort Alignment, SampleBits, Extra;
    }

    [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ActivationOperation
    {
        [PreserveSig] int GetActivateResult(out int result, [MarshalAs(UnmanagedType.IUnknown)] out object instance);
    }

    [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ActivationHandler
    {
        [PreserveSig] int ActivateCompleted(ActivationOperation operation);
    }

    [ComImport, Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface AgileObject {}

    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    private sealed class Completion : ActivationHandler, AgileObject
    {
        public readonly ManualResetEvent Event = new ManualResetEvent(false);
        public object Instance;
        public int Code;
        public int ActivateCompleted(ActivationOperation operation)
        {
            int result;
            Code = operation.GetActivateResult(out result, out Instance);
            if (Code == 0) Code = result;
            Event.Set();
            return 0;
        }
    }

    [ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface AudioClient
    {
        [PreserveSig] int Initialize(int shareMode, uint flags, long duration, long periodicity, ref WaveFormat format, IntPtr session);
        [PreserveSig] int GetBufferSize(out uint frames);
        [PreserveSig] int GetStreamLatency(out long duration);
        [PreserveSig] int GetCurrentPadding(out uint frames);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, IntPtr closest);
        [PreserveSig] int GetMixFormat(out IntPtr format);
        [PreserveSig] int GetDevicePeriod(out long permitted, out long minimum);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr handle);
        [PreserveSig] int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface CaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong device, out ulong clock);
        [PreserveSig] int ReleaseBuffer(uint frames);
        [PreserveSig] int GetNextPacketSize(out uint frames);
    }

    [DllImport("Mmdevapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int ActivateAudioInterfaceAsync(string device, ref Guid iid, ref BlobVariant options,
        ActivationHandler handler, out ActivationOperation operation);

    private static void Check(int result)
    {
        if (result < 0) Marshal.ThrowExceptionForHR(result);
    }

    [MTAThread]
    private static int Main(string[] args)
    {
        uint pid;
        int seconds;
        if (args.Length != 3 || !uint.TryParse(args[0], out pid) || pid == 0 || !int.TryParse(args[1], out seconds) || seconds < 1 || seconds > 128) return 2;
        var parameters = new ActivationParameters { Type = 1, Pid = pid, Mode = 0 };
        IntPtr memory = Marshal.AllocHGlobal(Marshal.SizeOf(parameters));
        try
        {
            using (Process target = Process.GetProcessById((int)pid))
            {
                if (target.HasExited) return 3;
                Marshal.StructureToPtr(parameters, memory, false);
                var options = new BlobVariant { Type = 65, Size = (uint)Marshal.SizeOf(parameters), Value = memory };
                var completion = new Completion();
                ActivationOperation operation;
                Guid iid = typeof(AudioClient).GUID;
                Check(ActivateAudioInterfaceAsync("VAD\\Process_Loopback", ref iid, ref options, completion, out operation));
                if (!completion.Event.WaitOne(4500)) return 3;
                Check(completion.Code);
                return Read((AudioClient)completion.Instance, target, seconds, args[2]);
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.GetType().Name + " " + error.HResult.ToString("X8"));
            return 3;
        }
        finally { Marshal.FreeHGlobal(memory); }
    }

    private static int Read(AudioClient audio, Process target, int seconds, string path)
    {
        var format = new WaveFormat { Format = 1, Channels = 2, Rate = 44100, BytesPerSecond = 176400, Alignment = 4, SampleBits = 16 };
        using (var available = new AutoResetEvent(false))
        using (var stop = new ManualResetEvent(false))
        using (var writer = new BinaryWriter(new FileStream(path, FileMode.CreateNew, FileAccess.Write)))
        {
            // LOOPBACK | EVENTCALLBACK | AUTOCONVERTPCM.
            Check(audio.Initialize(0, 0x80060000, 0, 0, ref format, IntPtr.Zero));
            Check(audio.SetEventHandle(available.SafeWaitHandle.DangerousGetHandle()));
            Guid iid = typeof(CaptureClient).GUID;
            object service;
            Check(audio.GetService(ref iid, out service));
            CaptureClient capture = (CaptureClient)service;
            writer.Write(new byte[44]);
            var stdin = new Thread(new ThreadStart(delegate { Console.ReadLine(); stop.Set(); })) { IsBackground = true };
            stdin.Start();
            Check(audio.Start());
            Console.WriteLine("READY");
            var clock = Stopwatch.StartNew();
            var handles = new WaitHandle[] { available, stop };
            int energeticFrames = 0;
            try
            {
                while (clock.Elapsed.TotalSeconds < seconds && !target.HasExited && WaitHandle.WaitAny(handles, 75) != 1)
                {
                    uint count;
                    Check(capture.GetNextPacketSize(out count));
                    while (count != 0)
                    {
                        IntPtr data;
                        uint flags;
                        ulong device, time;
                        Check(capture.GetBuffer(out data, out count, out flags, out device, out time));
                        try
                        {
                            byte[] bytes = new byte[checked((int)count * format.Alignment)];
                            if ((flags & 2) == 0 && data != IntPtr.Zero) Marshal.Copy(data, bytes, 0, bytes.Length);
                            for (int offset = 0; offset < bytes.Length; offset += 4)
                                if (Math.Abs((int)BitConverter.ToInt16(bytes, offset)) > 96 ||
                                    Math.Abs((int)BitConverter.ToInt16(bytes, offset + 2)) > 96) energeticFrames++;
                            writer.Write(bytes);
                        }
                        finally { Check(capture.ReleaseBuffer(count)); }
                        Check(capture.GetNextPacketSize(out count));
                    }
                }
            }
            finally { audio.Stop(); }
            uint size = checked((uint)writer.BaseStream.Position - 44);
            writer.BaseStream.Position = 0;
            writer.Write(System.Text.Encoding.ASCII.GetBytes("RIFF"));
            writer.Write(size + 36);
            writer.Write(System.Text.Encoding.ASCII.GetBytes("WAVEfmt "));
            writer.Write(16);
            writer.Write(format.Format);
            writer.Write(format.Channels);
            writer.Write(format.Rate);
            writer.Write(format.BytesPerSecond);
            writer.Write(format.Alignment);
            writer.Write(format.SampleBits);
            writer.Write(System.Text.Encoding.ASCII.GetBytes("data"));
            writer.Write(size);
            return !target.HasExited && energeticFrames >= 2000 ? 0 : 4;
        }
    }
}
