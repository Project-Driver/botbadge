import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// Node's net.Server does not expose a Windows pipe security descriptor.
// Windows PowerShell supplies the current-user-only ACL and forwards JSON lines.
export async function serveWindowsPipe(socket: string, handle: (line: string) => Promise<string>): Promise<void> {
  const name = socket.slice('\\\\.\\pipe\\'.length).replace(/'/g, "''");
  const script = `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object System.IO.Pipes.PipeSecurity
$acl.SetAccessRuleProtection($true, $false)
$rule = New-Object System.IO.Pipes.PipeAccessRule($sid, 'FullControl', 'Allow')
$acl.AddAccessRule($rule)
$pipe = New-Object System.IO.Pipes.NamedPipeServerStream('${name}', 'InOut', 1, 'Byte', 'Asynchronous', 4096, 4096, $acl)
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
[Console]::WriteLine('ready')
try {
  while ($true) {
    $pending = $pipe.BeginWaitForConnection($null, $null)
    while (-not $pending.AsyncWaitHandle.WaitOne(1000)) {
      if (-not (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue)) { return }
    }
    $pipe.EndWaitForConnection($pending)
    try {
      $reader = New-Object System.IO.StreamReader($pipe, $utf8, $false, 4096, $true)
      $writer = New-Object System.IO.StreamWriter($pipe, $utf8, 4096, $true)
      $line = $reader.ReadLine()
      if ($null -ne $line) {
        [Console]::WriteLine($line)
        $response = [Console]::ReadLine()
        if ($null -eq $response) { return }
        $writer.WriteLine($response)
        $writer.Flush()
      }
    } finally { $pipe.Disconnect() }
  }
} finally { $pipe.Dispose() }
`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Windows signer pipe could not be opened')));
    lines.once('line', line => {
      if (line !== 'ready') { child.kill(); reject(new Error('Windows signer pipe failed')); return; }
      lines.on('line', async request => child.stdin.write(await handle(request) + '\n'));
      resolve();
    });
  });
}
