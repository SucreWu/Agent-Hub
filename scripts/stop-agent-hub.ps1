param([ValidateSet('Start', 'Stop')][string]$Mode = 'Stop')

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# 从同一个内核句柄读取身份、命令行并执行终止，避免核验与停止之间的 PID 重用。
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class AgentHubWindows {
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(SafeProcessHandle process, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageName(SafeProcessHandle process, uint flags, StringBuilder path, ref int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(SafeProcessHandle process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeProcessHandle handle, uint milliseconds);
    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(SafeProcessHandle process, int kind, IntPtr buffer, int length, out int required);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CommandLineToArgvW(string command, out int count);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(SafeFileHandle handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string image, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo result);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public short Show, ReservedBytes;
        public IntPtr ReservedData, Input, Output, Error, Attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo {
        public IntPtr Process, Thread;
        public int Pid, Tid;
    }

    // 仅允许继承空输入和两个日志文件，调用方捕获批处理输出时也能及时收到 EOF。
    public static System.Diagnostics.Process Launch(string node, string entry, string directory, string output, string error) {
        const uint read = 0x80000000, append = 4, shareReadWrite = 3, existing = 3, openAlways = 4;
        const uint noWindow = 0x08000000, extendedStartup = 0x00080000;
        using (var input = CreateFile("NUL", read, shareReadWrite, IntPtr.Zero, existing, 0, IntPtr.Zero))
        using (var stdout = CreateFile(output, append, shareReadWrite, IntPtr.Zero, openAlways, 0, IntPtr.Zero))
        using (var stderr = CreateFile(error, append, shareReadWrite, IntPtr.Zero, openAlways, 0, IntPtr.Zero)) {
            foreach (var handle in new[] { input, stdout, stderr }) {
                if (handle.IsInvalid || !SetHandleInformation(handle, 1, 1)) throw new Win32Exception();
            }
            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            if (size == IntPtr.Zero) throw new Win32Exception();
            var attributes = Marshal.AllocHGlobal(size);
            var values = Marshal.AllocHGlobal(3 * IntPtr.Size);
            try {
                if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref size)) throw new Win32Exception();
                try {
                    var startup = new StartupInfo {
                        Size = Marshal.SizeOf(typeof(StartupInfo)), Flags = 0x100, Attributes = attributes,
                        Input = input.DangerousGetHandle(), Output = stdout.DangerousGetHandle(), Error = stderr.DangerousGetHandle()
                    };
                    Marshal.Copy(new[] { startup.Input, startup.Output, startup.Error }, 0, values, 3);
                    // PROC_THREAD_ATTRIBUTE_HANDLE_LIST，句柄清单在 CreateProcess 返回前须保持有效。
                    if (!UpdateProcThreadAttribute(attributes, 0, (IntPtr)0x20002, values, (IntPtr)(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();
                    var command = new StringBuilder("\"" + node + "\" \"" + entry + "\"");
                    ProcessInfo child;
                    if (!CreateProcess(node, command, IntPtr.Zero, IntPtr.Zero, true, noWindow | extendedStartup, IntPtr.Zero, directory, ref startup, out child)) throw new Win32Exception();
                    try {
                        var process = System.Diagnostics.Process.GetProcessById(child.Pid);
                        var pinned = process.Handle;
                        return process;
                    } finally { CloseHandle(child.Thread); CloseHandle(child.Process); }
                } finally { DeleteProcThreadAttributeList(attributes); }
            } finally { Marshal.FreeHGlobal(values); Marshal.FreeHGlobal(attributes); }
        }
    }

    public static string FinalPath(string path) {
        using (var file = CreateFile(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
            var result = new StringBuilder(32768);
            if (file.IsInvalid) throw new Win32Exception();
            uint length = GetFinalPathNameByHandle(file, result, (uint)result.Capacity, 0);
            if (length == 0 || length >= result.Capacity) throw new Win32Exception();
            string value = result.ToString();
            if (value.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) return @"\\" + value.Substring(8);
            return value.StartsWith(@"\\?\") ? value.Substring(4) : value;
        }
    }

    public static SafeProcessHandle Open(int pid, bool stopping) {
        const uint queryAndWait = 0x1000 | 0x100000;
        var handle = OpenProcess(queryAndWait | (stopping ? 1u : 0u), false, pid);
        if (handle.IsInvalid) throw new Win32Exception();
        return handle;
    }

    public static string CreationId(SafeProcessHandle handle) {
        long created, exited, kernel, user;
        if (!GetProcessTimes(handle, out created, out exited, out kernel, out user)) throw new Win32Exception();
        return created.ToString(System.Globalization.CultureInfo.InvariantCulture);
    }

    public static string Image(SafeProcessHandle handle) {
        var path = new StringBuilder(32768);
        int length = path.Capacity;
        if (!QueryFullProcessImageName(handle, 0, path, ref length)) throw new Win32Exception();
        return path.ToString();
    }

    public static string[] Arguments(SafeProcessHandle handle) {
        const int commandLineInformation = 60;
        int size;
        NtQueryInformationProcess(handle, commandLineInformation, IntPtr.Zero, 0, out size);
        if (size <= 0 || size > 131072) throw new InvalidOperationException("无法读取进程命令行长度");
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try {
            int used;
            int status = NtQueryInformationProcess(handle, commandLineInformation, buffer, size, out used);
            if (status != 0) throw new InvalidOperationException("无法读取进程命令行，系统状态 " + status);
            // UNICODE_STRING 在 32 位和 64 位系统的指针偏移分别为 4、8。
            var command = Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, IntPtr.Size), (ushort)Marshal.ReadInt16(buffer) / 2);
            int count;
            IntPtr vector = CommandLineToArgvW(command, out count);
            if (vector == IntPtr.Zero) throw new Win32Exception();
            try {
                var args = new string[count];
                for (int i = 0; i < count; i++) args[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(vector, i * IntPtr.Size));
                return args;
            } finally { LocalFree(vector); }
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    public static void Stop(SafeProcessHandle handle) {
        if (!TerminateProcess(handle, 0)) throw new Win32Exception();
        if (WaitForSingleObject(handle, 10000) != 0) throw new InvalidOperationException("未能确认服务进程退出");
    }
}
'@

function Get-NodeEntry([string[]]$Arguments) {
    for ($i = 1; $i -lt $Arguments.Length; $i++) {
        $arg = $Arguments[$i]
        if ($arg -cin @('--import', '--require', '-r')) { $i++; continue }
        if ($arg -cmatch '^--(import|require)=.' -or $arg -ceq '--no-warnings') { continue }
        if ($arg -ceq '--') { $i++; break }
        break
    }
    if ($i -ge $Arguments.Length -or $Arguments[$i] -notmatch '^(?:[A-Za-z]:[\\/]|\\\\)') {
        throw '进程命令行中未找到可核实的绝对服务入口'
    }
    return [AgentHubWindows]::FinalPath($Arguments[$i])
}

function Get-ListenerOwners([int]$Port) {
    $lines = @(& "$env:SystemRoot\System32\netstat.exe" -ano)
    if ($LASTEXITCODE -ne 0) { throw '无法核查 TCP 监听进程' }
    foreach ($line in $lines) {
        if ($line -match "^\s*TCP\s+\S+:${Port}\s+\S+\s+LISTENING\s+(\d+)\s*$") {
            [int]$Matches[1]
        }
    }
}

function Read-Record {
    if (![IO.File]::Exists($recordFile)) { throw "没有实例记录：$recordFile" }
    return ([IO.File]::ReadAllText($recordFile, [Text.Encoding]::UTF8) | ConvertFrom-Json)
}

function Open-VerifiedInstance($Record, [bool]$Stopping) {
    if (($Record.pid -isnot [int] -and $Record.pid -isnot [long]) -or $Record.pid -le 0 -or
        ($Record.port -isnot [int] -and $Record.port -isnot [long]) -or
        $Record.processCreationId -isnot [string] -or $Record.processCreationId -notmatch '^\d+$') {
        throw '实例记录缺少有效的进程或端口标识'
    }
    $pathComparer = [StringComparer]::OrdinalIgnoreCase
    if (!$pathComparer.Equals($Record.installDir, $installDir) -or !$pathComparer.Equals($Record.dataDir, $dataDir)) {
        throw '记录中的安装位置或数据目录不匹配'
    }
    if (!$pathComparer.Equals($Record.entryPath, (Join-Path $installDir 'server\dist\index.js')) -and
        !$pathComparer.Equals($Record.entryPath, (Join-Path $installDir 'server\src\index.ts'))) {
        throw '记录中的入口不属于当前安装'
    }
    $port = [int]$Record.port
    if ($port -lt 1 -or $port -gt 65535 -or ($Stopping -and $expectedPort -gt 0 -and $port -ne $expectedPort)) {
        throw '实例记录的端口无效或与指定端口不同'
    }
    try { $handle = [AgentHubWindows]::Open([int]$Record.pid, $Stopping) } catch {
        throw "无法打开记录中的进程 PID $($Record.pid)：$($_.Exception.GetBaseException().Message)"
    }
    try {
        if ([AgentHubWindows]::CreationId($handle) -cne $Record.processCreationId) { throw '进程创建标识不匹配，实例记录已陈旧' }
        if ([IO.Path]::GetFileName([AgentHubWindows]::Image($handle)) -ine 'node.exe') { throw '进程并非 Node.js' }
        $actualEntry = Get-NodeEntry ([AgentHubWindows]::Arguments($handle))
        if (!$pathComparer.Equals($actualEntry, $Record.entryPath)) { throw '活进程的实际入口与记录不匹配' }
        $owners = @(Get-ListenerOwners $port | Sort-Object -Unique)
        if ($owners.Count -ne 1 -or $owners[0] -ne $Record.pid) { throw "端口 $port 的监听 PID 与记录不匹配" }
        return $handle
    } catch {
        $handle.Dispose()
        throw
    }
}

function Show-Ready($Record) {
    $url = "http://127.0.0.1:$($Record.port)"
    Write-Host "[Agent Hub] 服务已就绪，PID $($Record.pid)，$url"
    if ($env:AGENT_HUB_NONINTERACTIVE -ne '1') { Start-Process $url }
}

try {
    $installDir = [AgentHubWindows]::FinalPath((Split-Path -Parent $PSScriptRoot))
    Set-Location -LiteralPath $installDir
    $dataPath = if ($env:AGENT_HUB_DATA_DIR) { $env:AGENT_HUB_DATA_DIR } else { 'data' }
    $dataPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($dataPath)
    if ($Mode -eq 'Start') { [void][IO.Directory]::CreateDirectory($dataPath) }
    if (![IO.Directory]::Exists($dataPath)) { throw '数据目录不存在，没有实例记录' }
    $dataDir = [AgentHubWindows]::FinalPath($dataPath)
    $recordFile = Join-Path $dataDir 'instance.json'
    $expectedPort = if ($env:PORT) { [int]$env:PORT } elseif ($Mode -eq 'Start') { 3890 } else { 0 }
    if ($expectedPort -lt 0 -or $expectedPort -gt 65535) { throw '指定端口超出有效范围' }

    if ($Mode -eq 'Stop') {
        $record = Read-Record
        $handle = Open-VerifiedInstance $record $true
        try { [AgentHubWindows]::Stop($handle) } finally { $handle.Dispose() }
        Write-Host "[Agent Hub] 已确认服务退出，PID $($record.pid)，端口 $($record.port)"
        exit 0
    }

    if ([IO.File]::Exists($recordFile)) {
        $existing = $false
        try {
            $record = Read-Record
            $handle = Open-VerifiedInstance $record $false
            $handle.Dispose()
            $existing = $true
        } catch {
            Write-Host "[Agent Hub] 原实例记录未通过核验：$($_.Exception.Message)"
        }
        if ($existing) {
            if ($expectedPort -gt 0 -and $record.port -ne $expectedPort) {
                throw "数据目录已由端口 $($record.port) 的服务占用"
            }
            Show-Ready $record
            exit 0
        }
    }
    if ($expectedPort -gt 0 -and @(Get-ListenerOwners $expectedPort).Count -gt 0) {
        throw "端口 $expectedPort 已被占用"
    }
    Write-Host '[Agent Hub] 正在构建网页和服务端'
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw '构建失败，请检查上方输出' }

    $entry = [AgentHubWindows]::FinalPath((Join-Path $installDir 'server\dist\index.js'))
    if ($env:AGENT_HUB_DATA_DIR) { $env:AGENT_HUB_DATA_DIR = $dataDir }
    $env:PORT = [string]$expectedPort
    $outLog = Join-Path $dataDir 'server.log'
    $errLog = Join-Path $dataDir 'server.err.log'
    $child = [AgentHubWindows]::Launch((Get-Command node.exe).Source, $entry, $installDir, $outLog, $errLog)
    try {
        $deadline = [DateTime]::UtcNow.AddSeconds(30)
        $lastIssue = '尚未收到新进程的实例记录'
        do {
            if ($child.HasExited) { throw "服务已退出，请查看 $errLog" }
            if ([IO.File]::Exists($recordFile)) {
                # 新进程持锁后会先清理旧记录，只有完整核实新记录才能结束等待。
                try {
                    $record = Read-Record
                    if ($record.pid -eq $child.Id) {
                        $handle = Open-VerifiedInstance $record $false
                        $handle.Dispose()
                        Show-Ready $record
                        Write-Host "[Agent Hub] 日志位于 $outLog 和 $errLog"
                        exit 0
                    }
                } catch {
                    $lastIssue = $_.Exception.GetBaseException().Message
                }
            }
            Start-Sleep -Milliseconds 150
        } while ([DateTime]::UtcNow -lt $deadline)
        throw "等待服务就绪超时：$lastIssue。请查看 $errLog"
    } finally { $child.Dispose() }
} catch {
    [Console]::Error.WriteLine("[Agent Hub] 操作失败：$($_.Exception.GetBaseException().Message)")
    exit 1
}
