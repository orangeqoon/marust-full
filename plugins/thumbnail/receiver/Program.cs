using System.Diagnostics;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using Microsoft.Windows.AppLifecycle;
using Windows.ApplicationModel.Activation;
using Windows.ApplicationModel.DataTransfer;
using Windows.Storage;
using Windows.Management.Deployment;
using System.Text.Json;

internal static class Program
{
    private const int WmClipboardUpdate = 0x031D;

    [STAThread]
    private static async Task<int> Main(string[] args)
    {
        ReceiverSupport.Log("startup", args.Length > 0 ? args[0] : "share");
        try
        {
            Environment.SetEnvironmentVariable("MICROSOFT_WINDOWSAPPRUNTIME_BASE_DIRECTORY", AppContext.BaseDirectory);
            if (args.Length > 0 && args[0].Equals("--clipboard", StringComparison.OrdinalIgnoreCase))
            {
                await DrainQueueAsync();
                ApplicationConfiguration.Initialize();
                Application.Run(new ClipboardWindow());
                return 0;
            }
            if (args.Length > 0 && args[0].Equals("--register", StringComparison.OrdinalIgnoreCase) && args.Length >= 3)
                return await RegisterPackageAsync(args[1], args[2]);
            return await ReceiveShareAsync();
        }
        catch (Exception ex)
        {
            ReceiverSupport.Log("failed", ex is InvalidOperationException ? ex.Message : ex.GetType().Name + "-" + ex.HResult.ToString("X8"));
            Console.Error.WriteLine("Receiver failed: " + ex.GetType().Name + " (0x" + ex.HResult.ToString("X8") + ")");
            return 1;
        }
    }

    private static async Task<int> RegisterPackageAsync(string packagePath, string externalPath)
    {
        ReceiverSupport.Log("register", "started");
        var manager = new PackageManager();
        var options = new AddPackageOptions { ExternalLocationUri = new Uri(Path.GetFullPath(externalPath)) };
        var result = await manager.AddPackageByUriAsync(new Uri(Path.GetFullPath(packagePath)), options);
        ReceiverSupport.Log("register", result.IsRegistered ? "registered" : "failed-" + (result.ExtendedErrorCode?.HResult.ToString("X8") ?? "unknown"));
        if (!result.IsRegistered)
        {
            var error = result.ExtendedErrorCode;
            Console.Error.WriteLine(result.ErrorText + (error is null ? "" : " (0x" + error.HResult.ToString("X8") + ")"));
            return 1;
        }
        Console.WriteLine("Registered package identity.");
        return 0;
    }

    private static async Task<int> ReceiveShareAsync()
    {
        var activated = AppInstance.GetCurrent().GetActivatedEventArgs();
        if (activated.Kind != ExtendedActivationKind.ShareTarget || activated.Data is not ShareTargetActivatedEventArgs shareArgs) return 2;
        var operation = shareArgs.ShareOperation;
        operation.ReportStarted();
        try
        {
            if (!operation.Data.Contains(StandardDataFormats.StorageItems) && operation.Data.Contains(StandardDataFormats.Bitmap))
            {
                var bitmap = await operation.Data.GetBitmapAsync();
                using var input = await bitmap.OpenReadAsync();
                if (input.Size > 32UL * 1024 * 1024) throw new InvalidOperationException("file-too-large");
                using var stream = input.AsStreamForRead();
                using var image = System.Drawing.Image.FromStream(stream);
                if ((long)image.Width * image.Height > 40000000) throw new InvalidOperationException("image-too-large");
                var bitmapDir = Path.Combine(Path.GetTempPath(), "marust-thumbnail-share");
                Directory.CreateDirectory(bitmapDir);
                var bitmapFile = ReceiverSupport.NewCapturePath(bitmapDir, ".png");
                image.Save(bitmapFile, ImageFormat.Png);
                var bitmapQueued = MoveToQueue(bitmapFile);
                operation.ReportDataRetrieved(); operation.ReportCompleted();
                await DrainQueueAsync(bitmapQueued);
                return 0;
            }
            if (!operation.Data.Contains(StandardDataFormats.StorageItems)) throw new InvalidOperationException("no-image");
            var items = await operation.Data.GetStorageItemsAsync();
            var file = items.OfType<StorageFile>().FirstOrDefault();
            if (file is null) throw new InvalidOperationException("no-image");
            if ((await file.GetBasicPropertiesAsync()).Size > 32UL * 1024 * 1024) throw new InvalidOperationException("file-too-large");
            var ext = Path.GetExtension(file.Name).ToLowerInvariant();
            if (ext is not ".png" and not ".jpg" and not ".jpeg") throw new InvalidOperationException("unsupported-image");
            var dir = Path.Combine(Path.GetTempPath(), "marust-thumbnail-share");
            Directory.CreateDirectory(dir);
            var target = ReceiverSupport.NewCapturePath(dir, ext);
            var folder = await StorageFolder.GetFolderFromPathAsync(dir);
            await file.CopyAsync(folder, Path.GetFileName(target), NameCollisionOption.FailIfExists);
            var fileQueued = MoveToQueue(target);
            operation.ReportDataRetrieved();
            operation.ReportCompleted();
            await DrainQueueAsync(fileQueued);
            return 0;
        }
        catch (Exception ex)
        {
            var code = ex is InvalidOperationException ? ex.Message : "share-receive-failed";
            ReceiverSupport.Log("share-failed", code);
            operation.ReportError(code);
            return 1;
        }
    }

    private static string MoveToQueue(string file)
    {
        var queue = ReceiverSupport.QueueDirectory();
        var queued = Path.Combine(queue, Path.GetFileName(file));
        File.Move(file, queued, true);
        ReceiverSupport.Log("queued", Path.GetExtension(queued));
        return queued;
    }

    private static async Task DrainQueueAsync(string? preferred = null)
    {
        try
        {
            var queue = ReceiverSupport.QueueDirectory();
            var files = Directory.EnumerateFiles(queue)
                .Where(file => string.Equals(Path.GetExtension(file), ".png", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(Path.GetExtension(file), ".jpg", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(Path.GetExtension(file), ".jpeg", StringComparison.OrdinalIgnoreCase))
                .OrderBy(file => string.Equals(file, preferred, StringComparison.OrdinalIgnoreCase) ? 0 : 1)
                .ThenBy(file => File.GetCreationTimeUtc(file))
                .ToArray();
            foreach (var file in files)
            {
                try
                {
                    if (await ForwardToMarustAsync(file)) File.Delete(file);
                }
                catch (Exception ex)
                {
                    ReceiverSupport.Log("forward-failed", ex is InvalidOperationException ? ex.Message : "forward-error");
                }
            }
        }
        catch (Exception ex) { ReceiverSupport.Log("queue-failed", ex is InvalidOperationException ? ex.Message : "queue-error"); }
    }

    private static async Task<bool> ForwardToMarustAsync(string file)
    {
        var root = ReceiverSupport.ResolveRoot(Environment.ProcessPath!, Environment.GetEnvironmentVariable("MARUST_ROOT"));
        var cli = Path.Combine(root, "cli", "marust.js");
        var node = ReceiverSupport.ResolveNodePath(Environment.ProcessPath!);
        var psi = new ProcessStartInfo(node)
        {
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        psi.ArgumentList.Add(cli); psi.ArgumentList.Add("call"); psi.ArgumentList.Add("thumbnail.captureReady"); psi.ArgumentList.Add("file=" + file);
        var jobId = await ReceiverSupport.RunCliAsync(psi);
        ReceiverSupport.Log("accepted", jobId);
        return true;
    }

    private sealed class ClipboardWindow : Form
    {
        public ClipboardWindow()
        {
            ShowInTaskbar = false; WindowState = FormWindowState.Minimized; FormBorderStyle = FormBorderStyle.FixedToolWindow;
            Load += (_, _) => { if (!AddClipboardFormatListener(Handle)) { ReceiverSupport.Log("clipboard-failed", "listener-registration-failed"); Close(); } };
            FormClosed += (_, _) => RemoveClipboardFormatListener(Handle);
        }
        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WmClipboardUpdate)
            {
                try
                {
                    if (!System.Windows.Forms.Clipboard.ContainsImage()) { base.WndProc(ref m); return; }
                    var dir = Path.Combine(Path.GetTempPath(), "marust-thumbnail-share"); Directory.CreateDirectory(dir);
                    var file = ReceiverSupport.NewCapturePath(dir, ".png");
                    using var image = System.Windows.Forms.Clipboard.GetImage();
                    if (image is null) return;
                    if ((long)image.Width * image.Height > 40000000) throw new InvalidOperationException("image-too-large");
                    image.Save(file, ImageFormat.Png);
                    var queued = MoveToQueue(file);
                    _ = Task.Run(() => DrainQueueAsync(queued));
                }
                catch { ReceiverSupport.Log("clipboard-failed", "clipboard-read-failed"); }
            }
            base.WndProc(ref m);
        }
        [DllImport("user32.dll", SetLastError = true)] private static extern bool AddClipboardFormatListener(IntPtr hwnd);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool RemoveClipboardFormatListener(IntPtr hwnd);
    }
}
