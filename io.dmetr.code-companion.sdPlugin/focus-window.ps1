# Bring an existing top-level window to the front (Windows press-to-focus).
#
#   focus-window.ps1 -Process Code -Titles "my-project|src"
#
# Looks at every visible window owned by the named process(es) and picks the first
# whose title contains " - <title> - " / starts with "<title> - " (VS Code's
# "[file - ]<workspace> - Visual Studio Code" format), trying -Titles in order.
# With no -Titles (or -AnyWindow), the first window of the process wins.
# Exit 0 = focused, 2 = no matching window.
param(
	[string]$Process = "Code",
	[string]$Titles = "",   # "|"-separated, in priority order
	[switch]$AnyWindow
)
$procNames = @($Process -split '\|' | Where-Object { $_ })
$titleList = @($Titles -split '\|' | Where-Object { $_ })

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class SdFocus {
	public delegate bool EnumProc(IntPtr h, IntPtr l);
	[DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
	[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
	[DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
	[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
	[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
	[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
	[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
	[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
	public static List<KeyValuePair<IntPtr,string>> Windows(HashSet<uint> pids) {
		var list = new List<KeyValuePair<IntPtr,string>>();
		EnumWindows((h, l) => {
			if (!IsWindowVisible(h)) return true;
			uint pid; GetWindowThreadProcessId(h, out pid);
			if (!pids.Contains(pid)) return true;
			var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
			if (sb.Length > 0) list.Add(new KeyValuePair<IntPtr,string>(h, sb.ToString()));
			return true;
		}, IntPtr.Zero);
		return list;
	}
	public static void Focus(IntPtr h) {
		if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
		// A background process may not take the foreground; a synthetic Alt tap
		// lifts Windows' foreground lock for this call.
		keybd_event(0x12, 0, 0, UIntPtr.Zero);
		keybd_event(0x12, 0, 2, UIntPtr.Zero);
		SetForegroundWindow(h);
	}
}
"@

$pids = New-Object 'System.Collections.Generic.HashSet[uint32]'
foreach ($p in $procNames) { Get-Process -Name $p -ErrorAction SilentlyContinue | ForEach-Object { [void]$pids.Add([uint32]$_.Id) } }
$wins = [SdFocus]::Windows($pids)
if (-not $wins.Count) { exit 2 }

if ($env:SD_FOCUS_LIST) { $wins | ForEach-Object { "window: " + $_.Value }; exit 0 }

foreach ($t in $titleList) {
	if (-not $t) { continue }
	foreach ($w in $wins) {
		$title = $w.Value
		if ($title -like "* - $t - *" -or $title -like "$t - *" -or $title -eq $t) {
			[SdFocus]::Focus($w.Key); Write-Output "focused: $title"; exit 0
		}
	}
}
if ($AnyWindow -or -not $titleList.Count) {
	[SdFocus]::Focus($wins[0].Key); Write-Output "focused: $($wins[0].Value)"; exit 0
}
exit 2
