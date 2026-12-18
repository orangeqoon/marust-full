using System.Diagnostics;
using System.Text.Json;

internal static class ReceiverSupport
{
    internal static string NewCapturePath(string directory, string extension) => Path.Combine(directory, Guid.NewGuid().ToString("N") + extension);
    internal static string QueueDirectory()
    {
        var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Marust", "thumbnail", "share-queue");
        Directory.CreateDirectory(dir);
        return dir;
    }

    internal static string ResolveNodePath(string executable, string? environmentNode = null)
    {
        var configured = environmentNode;
        if (string.IsNullOrWhiteSpace(configured)) configured = Environment.GetEnvironmentVariable("MARUST_NODE");
        if (string.IsNullOrWhiteSpace(configured))
        {
            var config = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(executable))!, "receiver-node.txt");
            if (File.Exists(config)) configured = File.ReadAllText(config).Trim().TrimStart('\ufeff');
        }
        if (!string.IsNullOrWhiteSpace(configured) && File.Exists(configured)) return Path.GetFullPath(configured);
        return "node.exe";
    }

    internal static string ResolveRoot(string executable, string? environmentRoot)
    {
        var config = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(executable))!, "receiver-root.txt");
        var root = File.Exists(config) ? File.ReadAllText(config).Trim().TrimStart('\ufeff') : environmentRoot;
        if (string.IsNullOrWhiteSpace(root)) throw new InvalidOperationException("marust-root-not-configured");
        root = Path.GetFullPath(root);
        if (!File.Exists(Path.Combine(root, "cli", "marust.js"))) throw new InvalidOperationException("marust-cli-not-found");
        return root;
    }

    internal static string ValidateReply(int exitCode, string output)
    {
        if (exitCode != 0) throw new InvalidOperationException("marust-cli-failed");
        try
        {
            using var response = JsonDocument.Parse(output);
            var root = response.RootElement;
            if (!root.TryGetProperty("ok", out var ok) || ok.ValueKind != JsonValueKind.True ||
                !root.TryGetProperty("jobId", out var id) || id.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(id.GetString()))
                throw new InvalidOperationException("marust-image-not-accepted");
            return id.GetString()!;
        }
        catch (JsonException) { throw new InvalidOperationException("marust-invalid-reply"); }
    }

    internal static async Task<string> RunCliAsync(ProcessStartInfo info, int timeoutMs = 15000)
    {
        info.UseShellExecute = false; info.CreateNoWindow = true;
        info.RedirectStandardOutput = true; info.RedirectStandardError = true;
        using var process = Process.Start(info) ?? throw new InvalidOperationException("cli-start-failed");
        var output = ReadBoundedAsync(process.StandardOutput);
        var errors = ReadBoundedAsync(process.StandardError);
        using var timeout = new CancellationTokenSource(timeoutMs);
        try
        {
            await process.WaitForExitAsync(timeout.Token);
            await Task.WhenAll(output, errors).WaitAsync(timeout.Token);
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(true); } catch { }
            throw new InvalidOperationException("marust-accept-timeout");
        }
        return ValidateReply(process.ExitCode, await output);
    }

    private static async Task<string> ReadBoundedAsync(StreamReader reader)
    {
        var buffer = new char[4096]; var text = new System.Text.StringBuilder();
        int count;
        while ((count = await reader.ReadAsync(buffer)) > 0)
            if (text.Length < 65536) text.Append(buffer, 0, Math.Min(count, 65536 - text.Length));
        return text.ToString();
    }

    internal static void Log(string stage, string code)
    {
        try
        {
            var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Marust", "thumbnail", "diagnostics");
            Directory.CreateDirectory(dir);
            var file = Path.Combine(dir, "receiver.log");
            if (File.Exists(file) && new FileInfo(file).Length > 1024 * 1024) File.Move(file, file + ".previous", true);
            var safe = new string(code.Where(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_').Take(120).ToArray());
            File.AppendAllText(file, DateTimeOffset.UtcNow.ToString("O") + " " + stage + " " + safe + Environment.NewLine);
        }
        catch { /* logging must not suppress the original failure */ }
    }
}
