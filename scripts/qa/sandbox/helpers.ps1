param([string]$Do,[string]$A,[string]$B)
$ErrorActionPreference='Stop'
# Presses keys and opens files in whatever MDviewer is running. This account cannot sign in outside Windows Sandbox.
if([Environment]::UserName -ne 'WDAGUtilityAccount'){ 'WINDOWS_SANDBOX_ONLY'; exit 5 }
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing @'
using System; using System.Runtime.InteropServices;
public static class Sh {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct SEI { public int cbSize; public uint fMask; public IntPtr hwnd; public string lpVerb; public string lpFile; public string lpParameters; public string lpDirectory; public int nShow; public IntPtr hInstApp; public IntPtr lpIDList; public string lpClass; public IntPtr hkeyClass; public uint dwHotKey; public IntPtr hIcon; public IntPtr hProcess; }
  [DllImport("shell32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool ShellExecuteEx(ref SEI info);
  [DllImport("shlwapi.dll", CharSet=CharSet.Unicode)] static extern int AssocQueryString(int flags, int str, string assoc, string extra, System.Text.StringBuilder o, ref int n);
  public static string Open(string file, string cls){ var i=new SEI(); i.cbSize=Marshal.SizeOf(typeof(SEI)); i.lpVerb="open"; i.lpFile=file; i.nShow=1; if(cls!=""){ i.fMask=1; i.lpClass=cls; } return ShellExecuteEx(ref i) ? "ok" : "error "+Marshal.GetLastWin32Error(); }
  public static string Assoc(string ext,int what){ int n=1024; var b=new System.Text.StringBuilder(n); int r=AssocQueryString(0,what,ext,"open",b,ref n); return r==0?b.ToString():"none 0x"+r.ToString("x"); }
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr w);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr x);
}
'@
switch($Do){
 'open'  { [Sh]::Open($A,$B) }
 'assoc' { @{command=[Sh]::Assoc($A,1);app=[Sh]::Assoc($A,4);progid=[Sh]::Assoc($A,20);openWith=@((Get-Item "HKCU:\Software\Classes\$A\OpenWithProgids" -ea 0).Property);default=(Get-ItemProperty "HKCU:\Software\Classes\$A" -ea 0).'(default)'}|ConvertTo-Json -Compress }
 'keys'  { Add-Type -A System.Windows.Forms; $p=Get-Process mdviewer | ? MainWindowHandle -ne 0 | select -First 1; if([Sh]::GetForegroundWindow() -ne $p.MainWindowHandle){ [Sh]::keybd_event(0x12,0,0,[UIntPtr]::Zero); [Sh]::keybd_event(0x12,0,2,[UIntPtr]::Zero); [void][Sh]::SetForegroundWindow($p.MainWindowHandle); Start-Sleep -m 300 }; $front=[Sh]::GetForegroundWindow() -eq $p.MainWindowHandle; if(-not $front){ throw "MDviewer is not in front; no keys sent" }; [System.Windows.Forms.SendKeys]::SendWait($A); "front=$front" }
 'shot'  { Add-Type -A System.Windows.Forms,System.Drawing; $b2=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object Drawing.Bitmap $b2.Width,$b2.Height; [Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$i.Size); $i.Save($A) }
 'apps'  { $r=@(Get-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*,HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\* -ea 0 | ? DisplayName -like '*MDviewer*' | select DisplayName,DisplayVersion,InstallLocation,Publisher); ConvertTo-Json -Compress $r }
 'uia'   { Add-Type -A UIAutomationClient,UIAutomationTypes; $p=Get-Process mdviewer | ? MainWindowHandle -ne 0 | select -First 1; $root=[Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle); $all=$root.FindAll('Descendants',[Windows.Automation.Condition]::TrueCondition); foreach($e in $all){ $c=$e.Current; "{0}`t{1}`t{2}`t{3}" -f $c.ControlType.ProgrammaticName.Replace('ControlType.',''),$c.Name,$c.IsKeyboardFocusable,$c.LocalizedControlType } }
 'focus' { Add-Type -A UIAutomationClient,UIAutomationTypes; $c=[Windows.Automation.AutomationElement]::FocusedElement.Current; "{0}`t{1}" -f $c.ControlType.ProgrammaticName.Replace('ControlType.',''),$c.Name }
 'env'   { $k='HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'; @{windows=(Get-CimInstance Win32_OperatingSystem).Caption+' '+(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuild+'.'+(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').UBR; webview2=(Get-ItemProperty $k).pv; printers=@(Get-Printer|% Name)}|ConvertTo-Json -Compress }
 'webviews' { @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | ? CommandLine -like '*dev.chris0jeky.mdviewer*').Count }
 'ver'   { $v=(Get-Item $A).VersionInfo; "$($v.FileVersion) / $($v.ProductVersion)" }
}
