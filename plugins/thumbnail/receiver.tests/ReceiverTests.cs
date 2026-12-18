using System.Diagnostics;
static void ExpectFailure(Action action, string code)
{
    try { action(); throw new Exception("expected " + code); }
    catch (InvalidOperationException ex) when (ex.Message == code) { }
}
var dir = Path.Combine(Path.GetTempPath(), "marust-helper-tests-" + Guid.NewGuid());
Directory.CreateDirectory(dir);
try
{
    var root = Path.Combine(dir, "日本語 space"); Directory.CreateDirectory(Path.Combine(root, "cli"));
    var captureNames = new System.Collections.Concurrent.ConcurrentBag<string>();
    Parallel.For(0, 100, _ => { var file = ReceiverSupport.NewCapturePath(dir, ".png"); using var output = new FileStream(file, FileMode.CreateNew); captureNames.Add(file); });
    if (captureNames.Distinct().Count() != 100) throw new Exception("capture collision");
    File.WriteAllText(Path.Combine(root, "cli", "marust.js"), "");
    var exe = Path.Combine(dir, "receiver.exe");
    ExpectFailure(() => ReceiverSupport.ResolveRoot(exe, null), "marust-root-not-configured");
    File.WriteAllText(Path.Combine(dir, "receiver-root.txt"), root);
    if (ReceiverSupport.ResolveRoot(exe, null) != root) throw new Exception("wrong root");
    var nodePath = Path.Combine(dir, "node.exe"); File.WriteAllText(nodePath, "");
    File.WriteAllText(Path.Combine(dir, "receiver-node.txt"), nodePath);
    if (ReceiverSupport.ResolveNodePath(exe, null) != nodePath) throw new Exception("wrong node");
    if (ReceiverSupport.ValidateReply(0, "{\"ok\":true,\"jobId\":\"job-1\"}") != "job-1") throw new Exception("wrong job");
    ExpectFailure(() => ReceiverSupport.ValidateReply(1, "{}"), "marust-cli-failed");
    ExpectFailure(() => ReceiverSupport.ValidateReply(0, "{\"ok\":false}"), "marust-image-not-accepted");
    ExpectFailure(() => ReceiverSupport.ValidateReply(0, "{\"ok\":true}"), "marust-image-not-accepted");
    ExpectFailure(() => ReceiverSupport.ValidateReply(0, "garbage"), "marust-invalid-reply");
    var accepted = new ProcessStartInfo("node.exe");
    accepted.ArgumentList.Add("-e");
    accepted.ArgumentList.Add("process.stderr.write('x'.repeat(200000)); console.log(JSON.stringify({ok:true,jobId:'job-2'}))");
    if (await ReceiverSupport.RunCliAsync(accepted) != "job-2") throw new Exception("forward failed");
    var rejected = new ProcessStartInfo("node.exe");
    rejected.ArgumentList.Add("-e"); rejected.ArgumentList.Add("console.log(JSON.stringify({ok:false}))");
    try { await ReceiverSupport.RunCliAsync(rejected); throw new Exception("expected rejection"); }
    catch (InvalidOperationException ex) when (ex.Message == "marust-image-not-accepted") { }
    var psi = new ProcessStartInfo("node.exe"); psi.ArgumentList.Add("-e"); psi.ArgumentList.Add("setTimeout(()=>{},10000)");
    try { await ReceiverSupport.RunCliAsync(psi, 200); throw new Exception("expected timeout"); }
    catch (InvalidOperationException ex) when (ex.Message == "marust-accept-timeout") { }
    Console.WriteLine("Receiver support tests passed");
}
finally { Directory.Delete(dir, true); }
