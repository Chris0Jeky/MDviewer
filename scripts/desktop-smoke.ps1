<#
.SYNOPSIS
Runs the real Windows desktop executable and records functional and memory evidence.
.EXAMPLE
pwsh -File scripts/desktop-smoke.ps1 -Executable src-tauri/target/x86_64-pc-windows-msvc/release/mdviewer.exe
.NOTES
Requires Windows, PowerShell 7 and an interactive desktop with WebView2 installed.
No performance thresholds are imposed. Timings include polling/accessibility overhead;
memory is sampled after UI Automation has enabled accessibility, not a pristine baseline.
The script refuses to run alongside an existing app process and cleans up only its own
processes. Use a job timeout as an additional CI watchdog (for example, five minutes).
#>
[CmdletBinding()]
param(
    [string]$Executable,
    [string]$OutputDirectory,
    [ValidateRange(5, 120)][int]$TimeoutSeconds = 45,
    [ValidateRange(60, 600)][int]$OverallTimeoutSeconds = 180,
    [ValidateRange(0, 30)][int]$SettleSeconds = 2,
    [switch]$NoScreenshot,
    # Internal out-of-process UIA worker. It uses Windows PowerShell's framework UIA.
    [switch]$Probe,
    [long]$WindowHandle,
    [ValidateSet('heading', 'button', 'toggle', 'locate', 'type', 'save-dialog', 'screenshot')][string]$ProbeAction = 'heading',
    # 'type': the editor's full new text, as base64 of its UTF-8 bytes (newlines survive the command line).
    [string]$EditText,
    [string]$ButtonName,
    [string]$SavePath,
    [string]$DialogTitle = 'Save export',
    [int]$OwnerProcessId,
    [string]$ExpectedHeading,
    [string]$ProbeOutput,
    [string]$ScreenshotPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'lib/desktop-probe-json.ps1')

if ($Probe) {
    $result = [ordered]@{ found = $false; reason = $null; screenshot = $null; runtimeReady = $false }
    $runtimeReadyElapsedMs = $null
    $probeClock = [System.Diagnostics.Stopwatch]::StartNew()
    $phases = [System.Collections.Generic.List[object]]::new()
    function Write-ProbePhase([string]$Phase) {
        $phases.Add([pscustomobject]@{ phase = $Phase; elapsedMs = [Math]::Round($probeClock.Elapsed.TotalMilliseconds, 2) })
        $progress = [ordered]@{
            action = $ProbeAction; lastPhase = $Phase; phases = $phases.ToArray()
            runtimeReady = $result.runtimeReady; runtimeReadyElapsedMs = $runtimeReadyElapsedMs
            powershellVersion = $PSVersionTable.PSVersion.ToString()
            apartment = [System.Threading.Thread]::CurrentThread.GetApartmentState().ToString()
            sessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
        }
        Write-SmokeProbeJson ($ProbeOutput + '.progress.json') $progress
    }
    function Write-ProbeResult {
        Write-SmokeProbeJson $ProbeOutput $result
    }
    function Find-Button($Parent, [string]$Name) {
        # Workspace entry keeps its controls inert until rendering is ready.
        # Poll actual UIA availability; do not substitute a fixed settling delay.
        # "#id" addresses an element by its DOM id (WebView2's AutomationId), such as a More
        # menu item whose name also carries its shortcut; otherwise a button by its name.
        if ($Name.StartsWith('#')) {
            $identity = [System.Windows.Automation.PropertyCondition]::new(
                [System.Windows.Automation.AutomationElement]::AutomationIdProperty, $Name.Substring(1))
        } else {
            $identity = [System.Windows.Automation.AndCondition]::new(
                [System.Windows.Automation.PropertyCondition]::new(
                    [System.Windows.Automation.AutomationElement]::NameProperty, $Name),
                [System.Windows.Automation.PropertyCondition]::new(
                    [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
        }
        $condition = [System.Windows.Automation.AndCondition]::new(
            $identity,
            [System.Windows.Automation.PropertyCondition]::new(
                [System.Windows.Automation.AutomationElement]::IsEnabledProperty, $true),
            [System.Windows.Automation.PropertyCondition]::new(
                [System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false))
        return $Parent.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
    }
    function Get-ControlMetadata($Element, [switch]$IncludePatterns) {
        $current = $Element.Current
        $name = [string]$current.Name
        $id = [string]$current.AutomationId
        $class = [string]$current.ClassName
        $label = $current.LabeledBy
        $labelName = $(if ($null -ne $label) { [string]$label.Current.Name } else { '' })
        $value = $null
        $hasValue = $Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)
        $metadata = [ordered]@{
            name = $name.Substring(0, [Math]::Min(160, $name.Length))
            automationId = $id.Substring(0, [Math]::Min(160, $id.Length))
            controlType = $current.ControlType.ProgrammaticName
            className = $class.Substring(0, [Math]::Min(160, $class.Length))
            labeledByName = $labelName.Substring(0, [Math]::Min(160, $labelName.Length))
            nativeWindowHandle = $current.NativeWindowHandle
            isEnabled = $current.IsEnabled
            hasValuePattern = $hasValue
            isReadOnly = $(if ($hasValue) { $value.Current.IsReadOnly } else { $null })
        }
        if ($IncludePatterns) {
            try {
                $metadata.supportedPatterns = @($Element.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName } | Select-Object -First 12)
            } catch { $metadata.patternMetadataError = $_.Exception.GetType().Name }
        }
        return [pscustomobject]$metadata
    }
    function Initialize-ScreenshotRuntime {
        Write-ProbePhase 'loading-screenshot-drawing'
        Add-Type -AssemblyName System.Drawing
        Write-ProbePhase 'loading-screenshot-forms'
        Add-Type -AssemblyName System.Windows.Forms
        Write-ProbePhase 'compiling-screenshot-helper'
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SmokeWindow {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out RECT bounds);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
}
'@
    }
    try {
        Write-ProbePhase 'worker-started'
        if ($ProbeAction -ne 'screenshot') {
            Write-ProbePhase 'loading-uia-client'
            Add-Type -AssemblyName UIAutomationClient
            Write-ProbePhase 'loading-uia-types'
            Add-Type -AssemblyName UIAutomationTypes
        }
        if ($ProbeAction -eq 'save-dialog') {
            Write-ProbePhase 'compiling-native-save-helper'
            Add-Type -Path (Join-Path $PSScriptRoot 'desktop-save-button.cs')
        }
        if ($ScreenshotPath) { Initialize-ScreenshotRuntime }
        $result.runtimeReady = $true
        $runtimeReadyElapsedMs = [Math]::Round($probeClock.Elapsed.TotalMilliseconds, 2)
        Write-ProbePhase 'runtime-ready'
        if ($ProbeAction -ne 'screenshot') {
            Write-ProbePhase 'getting-window-element'
            $window = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$WindowHandle)
            Write-ProbePhase 'window-element-ready'
            if ($ProbeAction -eq 'type') {
                # #196: edit the source through the real app. The editor textarea (#editor-input) takes
                # its new text through UI Automation's ValuePattern, the path assistive technology uses;
                # Chromium turns it into an input event, so the app sees an edit, not a reload.
                Write-ProbePhase 'finding-editor'
                $editorCondition = [System.Windows.Automation.AndCondition]::new(
                    [System.Windows.Automation.PropertyCondition]::new(
                        [System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'editor-input'),
                    [System.Windows.Automation.PropertyCondition]::new(
                        [System.Windows.Automation.AutomationElement]::IsEnabledProperty, $true),
                    [System.Windows.Automation.PropertyCondition]::new(
                        [System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false))
                $editor = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $editorCondition)
                if ($null -eq $editor) { throw 'The source editor is not visible and enabled yet.' }
                $value = $null
                if (-not $editor.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)) {
                    throw 'The source editor offers no ValuePattern.'
                }
                if ($value.Current.IsReadOnly) { throw 'The source editor is read-only.' }
                $text = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($EditText))
                $result.editor = Get-ControlMetadata $editor
                $result.lengthBefore = $value.Current.Value.Length
                Write-ProbePhase 'focusing-editor'
                $editor.SetFocus()
                Write-ProbePhase 'setting-editor-value'
                # The ValuePattern reads back before the editor updates, so the saved file's bytes,
                # checked by the parent, are the proof that the edit took effect.
                $value.SetValue($text)
                $result.found = $true
                Write-ProbeResult
                exit 0
            }
            if ($ProbeAction -eq 'locate') {
                # Where a named element is on screen, and whether it lies inside the window (#334, #335).
                Write-ProbePhase 'locating'
                $located = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants,
                    [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $ButtonName))
                if ($null -eq $located) { throw 'The requested element is not there yet.' }
                $box = $located.Current.BoundingRectangle
                $windowBox = $window.Current.BoundingRectangle
                $result.top = $box.Y
                $result.inWindow = ($box.Top -ge $windowBox.Top) -and ($box.Bottom -le $windowBox.Bottom)
                $result.found = $true
                Write-ProbeResult
                exit 0
            }
            if ($ProbeAction -eq 'button') {
                Write-ProbePhase 'finding-button'
                $button = Find-Button $window $ButtonName
                if ($null -eq $button) { throw 'The requested button is not visible and enabled yet.' }
                $current = $button.Current
                $result.button = [ordered]@{
                    name = [string]$current.Name
                    isEnabled = $current.IsEnabled
                    isOffscreen = $current.IsOffscreen
                }
                if (-not $current.IsEnabled -or $current.IsOffscreen) { throw 'The requested button is no longer available.' }
                Write-ProbePhase 'getting-button-pattern'
                # A menu button (aria-haspopup, such as More) offers ExpandCollapse, not Invoke.
                $pattern = $null
                $expand = -not $button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)
                if ($expand) { $pattern = $button.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern) }
                $result.found = $true
                # Invoke can remain blocked while a modal dialog is visible. Publish
                # the attempt first; the next worker verifies the resulting state.
                Write-ProbeResult
                Write-ProbePhase 'invoking-button'
                if ($expand) { $pattern.Expand() } else { $pattern.Invoke() }
                Write-ProbePhase 'button-invoked'
                exit 0
            }
            if ($ProbeAction -eq 'toggle') {
                Write-ProbePhase 'finding-checkbox'
                $condition = [System.Windows.Automation.AndCondition]::new(
                    [System.Windows.Automation.PropertyCondition]::new(
                        [System.Windows.Automation.AutomationElement]::NameProperty, $ButtonName),
                    [System.Windows.Automation.PropertyCondition]::new(
                        [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::CheckBox),
                    [System.Windows.Automation.PropertyCondition]::new(
                        [System.Windows.Automation.AutomationElement]::IsEnabledProperty, $true))
                $checkbox = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
                if ($null -eq $checkbox) { throw 'The requested checkbox is not visible and enabled yet.' }
                $result.checkbox = Get-ControlMetadata $checkbox
                Write-ProbePhase 'getting-toggle-pattern'
                $pattern = $checkbox.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
                $result.found = $true
                # #334: the checkbox sits mid-document; a write-back must not move the view. Bring it
                # into view, note where it is on screen, and compare after the re-render below.
                $scrollItem = $null
                if ($checkbox.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scrollItem)) {
                    $scrollItem.ScrollIntoView()
                    Start-Sleep -Milliseconds 500
                }
                $result.checkboxTopBefore = $checkbox.Current.BoundingRectangle.Y
                # A neighbour that does not change measures the view; the toggled box redraws itself.
                $reference = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants,
                    [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, 'Keep this one (Done)'))
                if ($null -ne $reference) { $result.referenceTopBefore = $reference.Current.BoundingRectangle.Y }
                Write-ProbeResult
                Write-ProbePhase 'toggling-checkbox'
                $pattern.Toggle()
                Write-ProbePhase 'checkbox-toggled'
                # The Undo notice closes after 10 s unless focused; a later cold worker could miss
                # it. Focus it from this warm worker, which keeps it open for the Undo step.
                $undoCondition = [System.Windows.Automation.AndCondition]::new(
                    [System.Windows.Automation.PropertyCondition]::new(
                        [System.Windows.Automation.AutomationElement]::NameProperty, 'Undo'),
                    [System.Windows.Automation.PropertyCondition]::new(
                        [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
                $undoClock = [System.Diagnostics.Stopwatch]::StartNew()
                while ($undoClock.Elapsed.TotalSeconds -lt 6) {
                    $undo = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $undoCondition)
                    if ($null -ne $undo) { $undo.SetFocus(); $result.undoFocused = $true; break }
                    Start-Sleep -Milliseconds 100
                }
                Write-ProbeResult
                Write-ProbePhase 'undo-focused'
                exit 0
            }
            if ($ProbeAction -eq 'save-dialog') {
                $condition = [System.Windows.Automation.AndCondition]::new(
                    [System.Windows.Automation.PropertyCondition]::new(
                        [System.Windows.Automation.AutomationElement]::NameProperty, $DialogTitle),
                    [System.Windows.Automation.PropertyCondition]::new(
                        [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $OwnerProcessId))
                Write-ProbePhase 'finding-save-dialog'
                $dialog = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
                if ($null -eq $dialog) {
                    $dialog = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
                        [System.Windows.Automation.TreeScope]::Children, $condition)
                }
                if ($null -eq $dialog) { throw "The native '$DialogTitle' dialog is not visible yet." }
                $result.saveDialog = Get-ControlMetadata $dialog
                # Framework UIA can expose the dialog but omit all its children
                # on a second Save. The native bridge addresses only the unique
                # owned Edit/1001 under ComboBox/FloatNotifySink, then direct Button/1.
                Write-ProbePhase 'validating-native-save-controls'
                $dialogHandle = [IntPtr]$dialog.Current.NativeWindowHandle
                $saveHandle = [SmokeSaveButton]::Validate($dialogHandle, [uint32]$OwnerProcessId)
                Write-ProbePhase 'setting-and-notifying-native-filename'
                $editHandle = [SmokeSaveButton]::SetFilename($dialogHandle, [uint32]$OwnerProcessId, $SavePath)
                $result.filenameMethod = 'win32-dialog-edit'
                $result.filenameHandle = $editHandle.ToInt64()
                $result.filenameReadbackVerified = $true
                $result.saveButtonMethod = 'win32-button'
                $result.saveButtonHandle = $saveHandle.ToInt64()
                $result.found = $true
                Write-ProbeResult
                Write-ProbePhase 'invoking-native-save-button'
                [SmokeSaveButton]::Click($dialogHandle, [uint32]$OwnerProcessId)
                Write-ProbePhase 'save-button-invoked'
                exit 0
            }
            # 'pdf:<name>' looks for a PDF page region (role=region, "Page N") anywhere in the window:
            # the view creates pages only after the engine's wasm loaded and opened the file (P1-4).
            # The PDF host div itself is not exposed to UI Automation, so the window is the container.
            $pdfText = $ExpectedHeading.StartsWith('pdf:')
            if ($pdfText) { $ExpectedHeading = $ExpectedHeading.Substring(4) }
            $containerCondition = if ($pdfText) {
                [System.Windows.Automation.PropertyCondition]::new(
                    [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $OwnerProcessId)
            } else {
                [System.Windows.Automation.OrCondition]::new(
                    [System.Windows.Automation.PropertyCondition]::new(
                        [System.Windows.Automation.AutomationElement]::NameProperty, 'Markdown document'),
                    [System.Windows.Automation.PropertyCondition]::new(
                        [System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'reader-document'))
            }
            Write-ProbePhase 'finding-reader-document'
            $document = if ($pdfText) { $window } else { $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $containerCondition) }
            if ($null -eq $document) {
                $result.reason = 'The reader document is not present in the accessibility tree.'
            } else {
                $headingCondition = [System.Windows.Automation.PropertyCondition]::new(
                    [System.Windows.Automation.AutomationElement]::NameProperty, $ExpectedHeading)
                Write-ProbePhase 'finding-rendered-heading'
                $heading = $document.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $headingCondition)
                $result.found = $null -ne $heading
                if (-not $result.found) { $result.reason = 'The expected heading has not rendered in the reader.' }
            }
            Write-ProbePhase 'heading-query-complete'
        }
        if (($result.found -or $ProbeAction -eq 'screenshot') -and $ScreenshotPath) {
            try {
                Write-ProbePhase 'capturing-owned-window'
                [uint32]$windowOwner = 0
                [void][SmokeWindow]::GetWindowThreadProcessId([IntPtr]$WindowHandle, [ref]$windowOwner)
                if ($OwnerProcessId -le 0 -or $windowOwner -ne $OwnerProcessId) {
                    throw 'The capture window no longer belongs to the smoke application.'
                }
                [void][SmokeWindow]::SetProcessDPIAware()
                [void][SmokeWindow]::SetForegroundWindow([IntPtr]$WindowHandle)
                Start-Sleep -Milliseconds 150
                if ([SmokeWindow]::GetForegroundWindow() -ne [IntPtr]$WindowHandle -or
                    -not [SmokeWindow]::IsWindowVisible([IntPtr]$WindowHandle)) {
                    throw 'The test window could not be brought to the foreground.'
                }
                $bounds = [SmokeWindow+RECT]::new()
                if (-not [SmokeWindow]::GetWindowRect([IntPtr]$WindowHandle, [ref]$bounds)) {
                    throw 'The test window bounds are unavailable.'
                }
                $rectangle = [System.Drawing.Rectangle]::FromLTRB($bounds.Left, $bounds.Top, $bounds.Right, $bounds.Bottom)
                $rectangle.Intersect([System.Windows.Forms.SystemInformation]::VirtualScreen)
                if ($rectangle.Width -le 0 -or $rectangle.Height -le 0) { throw 'The test window is off screen.' }
                $bitmap = [System.Drawing.Bitmap]::new($rectangle.Width, $rectangle.Height)
                $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
                try {
                    $graphics.CopyFromScreen($rectangle.Location, [System.Drawing.Point]::Empty, $rectangle.Size)
                    $bitmap.Save($ScreenshotPath, [System.Drawing.Imaging.ImageFormat]::Png)
                } finally { $graphics.Dispose(); $bitmap.Dispose() }
                $result.screenshot = @{ saved = $true; file = [System.IO.Path]::GetFileName($ScreenshotPath) }
                Write-ProbePhase 'screenshot-complete'
            } catch {
                $result.screenshot = @{ saved = $false; reason = $_.Exception.Message }
            }
        }
    } catch {
        $message = [string]$_.Exception.Message
        $result.reason = 'UI Automation probe failed: ' + $_.Exception.GetType().Name + ': ' +
            $message.Substring(0, [Math]::Min(1024, $message.Length))
    }
    Write-ProbePhase 'worker-complete'
    Write-ProbeResult
    exit 0
}

if ($PSVersionTable.PSVersion.Major -lt 7 -or -not $IsWindows) {
    throw 'Run this harness using PowerShell 7 on Windows.'
}
# The same pure deadline policy tests run on every existing native CI smoke path.
& (Join-Path $PSScriptRoot 'test-desktop-probe-wait.ps1')
. (Join-Path $PSScriptRoot 'lib/desktop-probe-wait.ps1')
# A heading probe only reads the accessibility tree, so it may wait longer than an action. Its
# first UI Automation contact with a freshly loaded WebView2 window makes Chromium build that tree,
# and on a busy hosted runner AutomationElement.FromHandle alone has taken 11 to 18 seconds
# (worker-operation-timeout at getting-window-element/window-element-ready, Dec 2026). Actions
# keep the eight-second bound; every probe stays inside the operation and overall budgets.
$HeadingWorkerOperationMs = 30000
if (-not $Executable) { throw 'Pass -Executable with the built mdviewer.exe path.' }
# Windows PowerShell 5.1 can bind parameter defaults before PSScriptRoot is
# initialized. Only the parent harness needs this path; probe workers return above.
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $PSScriptRoot '../artifacts/desktop-smoke' }
$exe = (Resolve-Path -LiteralPath $Executable).Path
if ([System.IO.Path]::GetExtension($exe) -ine '.exe') { throw 'Executable must be a Windows .exe file.' }
$out = [System.IO.Path]::GetFullPath($OutputDirectory)
[void][System.IO.Directory]::CreateDirectory($out)
$workerShell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
$owned = [System.Collections.Generic.List[System.Diagnostics.Process]]::new()
$workerOutput = @{}
$workerClocks = @{}
$observed = @{}
$app = $null
$fixtureDirectory = $null
$failure = $null
$runClock = [System.Diagnostics.Stopwatch]::StartNew()
$metrics = [ordered]@{
    schemaVersion = 1
    status = 'running'
    startedAtUtc = [DateTime]::UtcNow.ToString('o')
    executable = [System.IO.Path]::GetFileName($exe)
    executableSha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    osVersion = [Environment]::OSVersion.VersionString
    powershellVersion = $PSVersionTable.PSVersion.ToString()
    runnerSessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    firstLaunch = $null
    secondLaunch = $null
    samples = @()
    probes = @()
    probeBudgets = @{ bootstrapMs = 30000; workerOperationMs = 8000; headingWorkerOperationMs = $HeadingWorkerOperationMs; operationSeconds = $TimeoutSeconds; overallSeconds = $OverallTimeoutSeconds }
    notes = @(
        'Startup timings are upper bounds observed by polling and UI Automation, not cache-controlled benchmarks.',
        'Samples include the app and its observed descendants; UI Automation worker processes are excluded.',
        'Private working set is resident unshared memory. Private bytes are committed memory, not resident RAM.',
        'Summed working sets can count shared pages more than once. No memory or timing pass threshold is used.',
        'UI Automation enables browser accessibility before memory sampling; compare runs with the same harness.'
    )
    cleanupErrors = @()
}

function Start-OwnedProcess([string]$File, [string[]]$Arguments, [string]$WorkingDirectory, [switch]$CaptureOutput) {
    $info = [System.Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $File
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WorkingDirectory = $WorkingDirectory
    $info.RedirectStandardOutput = $CaptureOutput.IsPresent
    $info.RedirectStandardError = $CaptureOutput.IsPresent
    foreach ($argument in $Arguments) { $info.ArgumentList.Add($argument) }
    $process = [System.Diagnostics.Process]::Start($info)
    $owned.Add($process)
    if ($CaptureOutput) {
        $workerClocks[$process.Id] = [System.Diagnostics.Stopwatch]::StartNew()
        # Drain both pipes concurrently so a parser/parameter error cannot block
        # on a full output pipe. Only the bounded diagnostic excerpts are saved.
        $workerOutput[$process.Id] = @{
            stdout = $process.StandardOutput.ReadToEndAsync()
            stderr = $process.StandardError.ReadToEndAsync()
        }
    }
    return $process
}

function Assert-SmokeDeadline {
    if ($runClock.Elapsed.TotalSeconds -ge $OverallTimeoutSeconds) {
        throw "The smoke run exceeded its overall $OverallTimeoutSeconds second deadline."
    }
}

function Get-AppTree {
    $rows = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, Name, CreationDate -OperationTimeoutSec 5)
    $ids = [System.Collections.Generic.HashSet[int]]::new()
    [void]$ids.Add($app.Id)
    do {
        $added = $false
        foreach ($row in $rows) {
            if ($ids.Contains([int]$row.ParentProcessId) -and -not $ids.Contains([int]$row.ProcessId) -and
                $null -ne $row.CreationDate -and $row.CreationDate.ToUniversalTime() -ge $app.StartTime.ToUniversalTime()) {
                [void]$ids.Add([int]$row.ProcessId)
                $added = $true
            }
        }
    } while ($added)
    $tree = @()
    foreach ($row in $rows) {
        if (-not $ids.Contains([int]$row.ProcessId)) { continue }
        try {
            $process = [System.Diagnostics.Process]::GetProcessById([int]$row.ProcessId)
            $identity = $process.StartTime.ToUniversalTime().Ticks
            $observed[[int]$row.ProcessId] = $identity
            $tree += [pscustomobject]@{
                Process = $process; ParentId = [int]$row.ParentProcessId; StartedTicks = $identity
            }
        } catch { } # A short-lived helper may have already exited.
    }
    return $tree
}

function Get-MemorySample([string]$Stage) {
    $tree = @(Get-AppTree)
    $counters = @{}
    $counterError = $null
    try {
        foreach ($counter in Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process -OperationTimeoutSec 5) {
            $counters[[int]$counter.IDProcess] = $counter
        }
    } catch { $counterError = 'Private working set counters were unavailable.' }
    $processes = @()
    foreach ($item in $tree) {
        $process = $item.Process
        try {
            $process.Refresh()
            if ($process.HasExited -or $process.StartTime.ToUniversalTime().Ticks -ne $item.StartedTicks) { continue }
            $counter = $counters[$process.Id]
            $privateWorkingSet = $null
            if ($null -ne $counter -and $null -ne $counter.PSObject.Properties['WorkingSetPrivate']) {
                $privateWorkingSet = [long]$counter.WorkingSetPrivate
            }
            $version = $null
            if ($process.ProcessName -eq 'msedgewebview2') {
                try { $version = $process.MainModule.FileVersionInfo.ProductVersion } catch { }
            }
            $processes += [pscustomobject]@{
                pid = $process.Id; parentPid = $item.ParentId; name = $process.ProcessName
                workingSetBytes = $process.WorkingSet64
                privateBytes = $process.PrivateMemorySize64
                privateWorkingSetBytes = $privateWorkingSet
                totalCpuMs = [Math]::Round($process.TotalProcessorTime.TotalMilliseconds, 2)
                webview2Version = $version
            }
        } catch { } # Exited processes contribute no current resident memory.
    }
    $complete = $processes.Count -gt 0 -and @($processes | Where-Object { $null -eq $_.privateWorkingSetBytes }).Count -eq 0
    $privateTotal = $null
    if ($complete) { $privateTotal = [long]($processes | Measure-Object -Property privateWorkingSetBytes -Sum).Sum }
    return [pscustomobject]@{
        stage = $Stage; sampledAtUtc = [DateTime]::UtcNow.ToString('o')
        processCount = $processes.Count
        webview2ProcessCount = @($processes | Where-Object name -eq 'msedgewebview2').Count
        workingSetBytes = [long]($processes | Measure-Object -Property workingSetBytes -Sum).Sum
        privateBytes = [long]($processes | Measure-Object -Property privateBytes -Sum).Sum
        privateWorkingSetBytes = $privateTotal
        privateWorkingSetComplete = $complete
        counterError = $counterError
        processes = $processes
    }
}

function Read-ProbeProgress([string]$ProbeFile) {
    # No initial snapshot or a snapshot mid-swap is normal. The caller keeps its
    # last valid readiness; corrupt snapshots and other I/O failures remain visible.
    return Read-SmokeProbeProgressJson ($ProbeFile + '.progress.json')
}

function Wait-ProbeWorker([System.Diagnostics.Process]$Worker, [string]$ProbeFile,
    [System.Diagnostics.Stopwatch]$OperationClock, [switch]$ReturnOnResult, [double]$WorkerOperationMs = 8000) {
    $clock = $workerClocks[$Worker.Id]
    $runtimeReadyAtMs = -1
    $lastProgress = $null
    while ($true) {
        $progress = Read-ProbeProgress $ProbeFile
        if ($null -ne $progress) {
            $lastProgress = $progress
            if ($runtimeReadyAtMs -lt 0 -and $progress.runtimeReady) {
                $runtimeReadyAtMs = $clock.Elapsed.TotalMilliseconds
            }
        }
        $Worker.Refresh()
        $elapsed = $clock.Elapsed.TotalMilliseconds
        $operationRemaining = $TimeoutSeconds * 1000 - $OperationClock.Elapsed.TotalMilliseconds
        $overallRemaining = $OverallTimeoutSeconds * 1000 - $runClock.Elapsed.TotalMilliseconds
        $decision = Get-SmokeProbeWaitDecision -ElapsedMs $elapsed -RuntimeReadyAtMs $runtimeReadyAtMs `
            -OperationRemainingMs $operationRemaining -OverallRemainingMs $overallRemaining `
            -WorkerOperationTimeoutMs $WorkerOperationMs -HasExited $Worker.HasExited -HasResult ([System.IO.File]::Exists($ProbeFile)) -ReturnOnResult $ReturnOnResult.IsPresent
        if ($decision -ne 'wait') {
            return [pscustomobject]@{
                decision = $decision; elapsedMs = [Math]::Round($elapsed, 2)
                runtimeReadyObservedAtMs = $(if ($runtimeReadyAtMs -ge 0) { [Math]::Round($runtimeReadyAtMs, 2) } else { $null })
                operationRemainingMs = [Math]::Round($operationRemaining, 2)
                overallRemainingMs = [Math]::Round($overallRemaining, 2)
                progress = $lastProgress
            }
        }
        Start-Sleep -Milliseconds 100
    }
}

function Stop-ProbeWorker([System.Diagnostics.Process]$Worker) {
    if (-not $Worker.HasExited) { $Worker.Kill($true); [void]$Worker.WaitForExit(2000) }
}

function Get-ProbeEvidence([string]$ProbeFile, [bool]$TimedOut, [System.Diagnostics.Process]$Worker, $Wait) {
    $progressPath = $ProbeFile + '.progress.json'
    $evidence = [ordered]@{
        timedOut = $TimedOut; lastPhase = 'worker-not-started'; progress = $null
        file = [System.IO.Path]::GetFileName($progressPath)
        exitCode = $null; stdout = $null; stderr = $null; result = $null
        workerPid = $Worker.Id; wait = $Wait; workerCpuMs = $null
    }
    try { $evidence.workerCpuMs = [Math]::Round($Worker.TotalProcessorTime.TotalMilliseconds, 2) } catch { }
    if ($Worker.HasExited) {
        $evidence.exitCode = $Worker.ExitCode
        $streams = $workerOutput[$Worker.Id]
        if ($null -ne $streams) {
            foreach ($streamName in @('stdout', 'stderr')) {
                $read = $streams[$streamName]
                if ($read.Wait(1000)) {
                    $text = $read.GetAwaiter().GetResult()
                    if ($text.Length -gt 0) {
                        $text = $text.Substring(0, [Math]::Min(16384, $text.Length))
                        $path = $ProbeFile + '.' + $streamName + '.txt'
                        [System.IO.File]::WriteAllText($path, $text, [System.Text.UTF8Encoding]::new($false))
                        $evidence[$streamName] = [pscustomobject]@{
                            file = [System.IO.Path]::GetFileName($path)
                            preview = $text.Substring(0, [Math]::Min(2048, $text.Length))
                        }
                    }
                }
            }
        }
    }
    $progress = Read-ProbeProgress $ProbeFile
    if ($null -eq $progress -and $null -ne $Wait) { $progress = $Wait.progress }
    if ($null -ne $progress) {
        $evidence.lastPhase = $progress.lastPhase
        $evidence.progress = $progress
    }
    $evidence.result = Read-SmokeProbeJson $ProbeFile
    return [pscustomobject]$evidence
}

function Capture-FailedWindow {
    if ($NoScreenshot -or $null -eq $app) { return }
    if ($runClock.Elapsed.TotalSeconds -ge $OverallTimeoutSeconds) {
        $metrics.failureScreenshot = @{ saved = $false; reason = 'No overall smoke budget remains for an owned-window diagnostic.' }
        return
    }
    $app.Refresh()
    if ($app.HasExited -or $app.MainWindowHandle -eq [IntPtr]::Zero) { return }
    # Independent of UIA: an accessibility-provider hang must not hide the
    # visible app state. This worker still verifies the window's owning PID.
    # A unique protocol file prevents a previous run's ready/result publication
    # from spending this worker's bootstrap allowance or masquerading as output.
    $probeFile = Join-Path $out ('failure-window-probe-' + [Guid]::NewGuid().ToString('N') + '.json')
    $arguments = @('-NoProfile', '-NonInteractive', '-MTA', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath,
        '-Probe', '-ProbeAction', 'screenshot', '-WindowHandle', $app.MainWindowHandle.ToInt64().ToString(),
        '-OwnerProcessId', $app.Id.ToString(), '-ProbeOutput', $probeFile,
        '-ScreenshotPath', (Join-Path $out 'failure-window.png'))
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $worker = Start-OwnedProcess $workerShell $arguments $out -CaptureOutput
    $wait = Wait-ProbeWorker $worker $probeFile $watch
    $timedOut = $wait.decision.EndsWith('-timeout')
    if ($timedOut) { Stop-ProbeWorker $worker }
    $evidence = Get-ProbeEvidence $probeFile $timedOut $worker $wait
    $metrics.probes += $evidence
    if ($null -ne $evidence.result) {
        $metrics.failureScreenshot = $evidence.result.screenshot
    } else {
        $metrics.failureScreenshot = @{ saved = $false; reason = "Diagnostic worker $($wait.decision) at phase: $($evidence.lastPhase)" }
    }
}

function Wait-ForHeading([string]$Heading, [string]$ScreenshotName) {
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $lastReason = 'No accessibility result was returned.'
    while ($watch.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
        Assert-SmokeDeadline
        $app.Refresh()
        if ($app.HasExited) { throw 'The application exited before the document rendered.' }
        $probeFile = Join-Path $out ('probe-' + [Guid]::NewGuid().ToString('N') + '.json')
        $arguments = @('-NoProfile', '-NonInteractive', '-MTA', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath,
            '-Probe', '-WindowHandle', $app.MainWindowHandle.ToInt64().ToString(),
            '-OwnerProcessId', $app.Id.ToString(),
            '-ExpectedHeading', $Heading, '-ProbeOutput', $probeFile)
        if (-not $NoScreenshot) { $arguments += @('-ScreenshotPath', (Join-Path $out $ScreenshotName)) }
        $worker = Start-OwnedProcess $workerShell $arguments $out -CaptureOutput
        $wait = Wait-ProbeWorker $worker $probeFile $watch -WorkerOperationMs $HeadingWorkerOperationMs
        $timedOut = $wait.decision.EndsWith('-timeout')
        if ($timedOut) { Stop-ProbeWorker $worker }
        $evidence = Get-ProbeEvidence $probeFile $timedOut $worker $wait
        $metrics.probes += $evidence
        if ($timedOut) {
            # Repeatedly killing cold or hung workers proves no application
            # state. Keep the first bounded failure and its phase diagnostics.
            throw "Heading worker $($wait.decision) after $($wait.elapsedMs) ms at phase: $($evidence.lastPhase). No rendered-heading assertion passed."
        } elseif ($null -ne $evidence.result) {
            $result = $evidence.result
            if (-not $result.runtimeReady) { throw "Heading worker bootstrap failed: $($result.reason)" }
            if ($result.found) { return $result }
            $lastReason = $result.reason
        } else {
            throw "The UI Automation worker exited with code $($evidence.exitCode) before returning a probe. See its captured stdout/stderr."
        }
        Start-Sleep -Milliseconds 200
    }
    throw "Rendered heading was not verified within $TimeoutSeconds seconds. $lastReason"
}

function Invoke-SmokeAction([string]$Action, [string]$Name = '', [string]$Destination = '', [string]$Title = '', [string]$Text = '') {
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $lastReason = 'No accessibility result was returned.'
    while ($watch.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
        Assert-SmokeDeadline
        $app.Refresh()
        if ($app.HasExited) { throw 'The application exited during native export verification.' }
        $probeFile = Join-Path $out ('probe-' + [Guid]::NewGuid().ToString('N') + '.json')
        $arguments = @('-NoProfile', '-NonInteractive', '-MTA', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath,
            '-Probe', '-ProbeAction', $Action, '-WindowHandle', $app.MainWindowHandle.ToInt64().ToString(),
            '-OwnerProcessId', $app.Id.ToString(), '-ProbeOutput', $probeFile)
        if ($Name) { $arguments += @('-ButtonName', $Name) }
        if ($Destination) { $arguments += @('-SavePath', $Destination) }
        if ($Title) { $arguments += @('-DialogTitle', $Title) }
        if ($Text) { $arguments += @('-EditText', [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($Text))) }
        $worker = Start-OwnedProcess $workerShell $arguments $out -CaptureOutput
        $wait = Wait-ProbeWorker $worker $probeFile $watch -ReturnOnResult
        $timedOut = $wait.decision.EndsWith('-timeout')
        if ($timedOut) { Stop-ProbeWorker $worker }
        $evidence = Get-ProbeEvidence $probeFile $timedOut $worker $wait
        $metrics.probes += $evidence
        if ($timedOut) {
            throw "Native UI '$Action' worker $($wait.decision) after $($wait.elapsedMs) ms at phase: $($evidence.lastPhase). No action retry was attempted."
        }
        if ($null -ne $evidence.result) {
            $result = $evidence.result
            if (-not $result.runtimeReady) { throw "Native UI '$Action' worker bootstrap failed: $($result.reason)" }
            if ($result.found) { $script:lastProbeResult = $result; return }
            $lastReason = $result.reason
        } else {
            throw "The UI Automation worker exited with code $($evidence.exitCode) before returning a probe. See its captured stdout/stderr."
        }
        Stop-ProbeWorker $worker
        Start-Sleep -Milliseconds 200
    }
    throw "Native UI action '$Action' ('$Name') did not become available before the timeout. $lastReason"
}

function Wait-ExportFile([string]$Path, [scriptblock]$Validate) {
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    while ($watch.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
        Assert-SmokeDeadline
        if ([System.IO.File]::Exists($Path)) {
            try {
                $bytes = [System.IO.File]::ReadAllBytes($Path)
                if (& $Validate $bytes) {
                    return [pscustomobject]@{
                        bytes = $bytes.Length
                        sha256 = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
                        file = [System.IO.Path]::GetRelativePath($out, $Path).Replace('\', '/')
                    }
                }
            } catch [System.IO.IOException] { } # The writer may still hold its file handle.
        }
        Start-Sleep -Milliseconds 200
    }
    # Name the file and what was there: the metrics artifact is not always reachable, the log is.
    $seen = if (-not [System.IO.File]::Exists($Path)) { 'no file was written' } else {
        try { "a $(([System.IO.FileInfo]::new($Path)).Length)-byte file failed its check" } catch { 'the file could not be read' }
    }
    throw "The native export did not produce the expected complete file $([System.IO.Path]::GetFileName($Path)) within $TimeoutSeconds seconds: $seen."
}

try {
    $name = [System.IO.Path]::GetFileNameWithoutExtension($exe)
    if (@(Get-Process -Name $name -ErrorAction SilentlyContinue).Count -gt 0) {
        throw 'An application process with this name is already running. Close it before this isolated smoke run.'
    }
    $fixtureDirectory = Join-Path ([System.IO.Path]::GetTempPath()) ('MDviewer smoke ' + [Guid]::NewGuid().ToString('N'))
    [void][System.IO.Directory]::CreateDirectory($fixtureDirectory)
    $firstName = "first caf$([char]0x00e9) $([char]0x6587)$([char]0x4ef6).md"
    $secondName = "second caf$([char]0x00e9) $([char]0x6587)$([char]0x4ef6).markdown"
    $firstHeading = 'MDviewer native first heading'
    $secondHeading = 'MDviewer native forwarded heading'
    [System.IO.File]::WriteAllText((Join-Path $fixtureDirectory $firstName),
        "# $firstHeading`n`nA **rendered** Markdown document with a Unicode filename.`n", [System.Text.UTF8Encoding]::new($false))
    $secondText = "# $secondHeading`n`nThis document arrived through the second native launch.`n"
    [System.IO.File]::WriteAllText((Join-Path $fixtureDirectory $secondName), $secondText, [System.Text.Encoding]::Unicode)
    $launch = [System.Diagnostics.Stopwatch]::StartNew()
    $app = Start-OwnedProcess $exe @((Join-Path $fixtureDirectory $firstName)) ([System.IO.Path]::GetDirectoryName($exe))
    while ($launch.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
        Assert-SmokeDeadline
        $app.Refresh()
        if ($app.HasExited) { throw 'The executable exited before creating its main window. Check WebView2 installation.' }
        if ($app.MainWindowHandle -ne [IntPtr]::Zero) { break }
        Start-Sleep -Milliseconds 100
    }
    if ($app.MainWindowHandle -eq [IntPtr]::Zero) { throw 'The application did not create a main window before the timeout.' }
    $windowMs = [Math]::Round($launch.Elapsed.TotalMilliseconds, 2)
    $metrics.firstLaunch = [ordered]@{
        windowCreated = $true; headingVerified = $false; pid = $app.Id
        sessionId = $app.SessionId; launchToWindowMs = $windowMs
    }
    $firstProbe = Wait-ForHeading $firstHeading 'first-document.png'
    $metrics.firstLaunch = [ordered]@{
        windowCreated = $true; headingVerified = $true; pid = $app.Id
        sessionId = $app.SessionId
        argumentKind = 'absolute Unicode path with spaces; UTF-8 document'
        launchToWindowMs = $windowMs
        launchToVerifiedHeadingMs = [Math]::Round($launch.Elapsed.TotalMilliseconds, 2)
        screenshot = $firstProbe.screenshot
    }
    Start-Sleep -Seconds $SettleSeconds
    $metrics.samples += Get-MemorySample 'first-document'

    $forward = [System.Diagnostics.Stopwatch]::StartNew()
    # This launch intentionally supplies a relative Unicode path from a different cwd.
    $second = Start-OwnedProcess $exe @($secondName) $fixtureDirectory
    if (-not $second.WaitForExit([Math]::Min(15000, $TimeoutSeconds * 1000))) {
        throw 'The second launch stayed alive instead of forwarding to the existing instance.'
    }
    if ($second.ExitCode -ne 0) { throw 'The second launch failed while forwarding its document.' }
    $exitMs = [Math]::Round($forward.Elapsed.TotalMilliseconds, 2)
    $secondProbe = Wait-ForHeading $secondHeading 'forwarded-document.png'
    $hosts = @(Get-Process -Name $name -ErrorAction SilentlyContinue)
    if ($hosts.Count -ne 1 -or $hosts[0].Id -ne $app.Id) { throw 'Single-instance verification found an unexpected host process.' }
    $metrics.secondLaunch = [ordered]@{
        secondProcessExited = $true; exitCode = $second.ExitCode; headingVerified = $true
        originalHostRetained = $true; hostProcessCount = $hosts.Count
        argumentKind = 'relative Unicode path with spaces; UTF-16LE BOM document'
        launchToExitMs = $exitMs
        launchToVerifiedHeadingMs = [Math]::Round($forward.Elapsed.TotalMilliseconds, 2)
        screenshot = $secondProbe.screenshot
    }
    Start-Sleep -Seconds $SettleSeconds
    $metrics.samples += Get-MemorySample 'forwarded-document'

    # Reader measurements are complete before loading the optional editor/PDF path.
    $exportDirectory = Join-Path $out ('exports-' + [Guid]::NewGuid().ToString('N'))
    [void][System.IO.Directory]::CreateDirectory($exportDirectory)
    $markdownPath = Join-Path $exportDirectory 'saved-source.md'
    $pdfPath = Join-Path $exportDirectory 'saved-document.pdf'
    $expectedSourceBytes = [System.Text.UTF8Encoding]::new($false).GetBytes($secondText)
    # The paginated workspace is More > Export PDF… (S5: the bar keeps one mode button, Edit).
    Invoke-SmokeAction 'button' 'More'
    Invoke-SmokeAction 'button' '#reader-workspace'
    Invoke-SmokeAction 'button' 'Save Markdown'
    Invoke-SmokeAction 'save-dialog' -Destination $markdownPath
    $markdownEvidence = Wait-ExportFile $markdownPath {
        param([byte[]]$bytes)
        $bytes.Length -eq $expectedSourceBytes.Length -and
            [Convert]::ToBase64String($bytes) -ceq [Convert]::ToBase64String($expectedSourceBytes)
    }
    Invoke-SmokeAction 'button' 'Download PDF'
    Invoke-SmokeAction 'save-dialog' -Destination $pdfPath
    $pdfEvidence = Wait-ExportFile $pdfPath {
        param([byte[]]$bytes)
        $bytes.Length -gt 5 -and [System.Text.Encoding]::ASCII.GetString($bytes, 0, 5) -ceq '%PDF-' -and
            [System.Text.Encoding]::ASCII.GetString($bytes, [Math]::Max(0, $bytes.Length - 1024), [Math]::Min(1024, $bytes.Length)).Contains('%%EOF')
    }
    # Owned Save As: the forwarded UTF-16LE BOM document, unedited, must land
    # byte-identical to its source (encoding, BOM and line endings preserved).
    $ownedPath = Join-Path $exportDirectory 'saved-as.markdown'
    $expectedOwnedBytes = [System.IO.File]::ReadAllBytes((Join-Path $fixtureDirectory $secondName))
    Invoke-SmokeAction 'button' 'Save As'
    Invoke-SmokeAction 'save-dialog' -Destination $ownedPath -Title 'Save Markdown'
    $ownedEvidence = Wait-ExportFile $ownedPath {
        param([byte[]]$bytes)
        $bytes.Length -eq $expectedOwnedBytes.Length -and
            [Convert]::ToBase64String($bytes) -ceq [Convert]::ToBase64String($expectedOwnedBytes)
    }
    # #196 acceptance: an in-place Save after an edit made through the real app. Save As bound the
    # document to $ownedPath; edit the source in the editor, then Save (no dialog) must rewrite that
    # file with exactly the new text, still UTF-16LE with its BOM and LF endings.
    $typedText = $secondText + "Edited in the native smoke, then saved in place.`n"
    $expectedTypedBytes = [byte[]](@(0xFF, 0xFE) + [System.Text.Encoding]::Unicode.GetBytes($typedText))
    Invoke-SmokeAction 'type' -Text $typedText
    $typedProbe = $script:lastProbeResult
    Invoke-SmokeAction 'button' 'Save'
    $typedEvidence = Wait-ExportFile $ownedPath {
        param([byte[]]$bytes)
        $bytes.Length -eq $expectedTypedBytes.Length -and
            [Convert]::ToBase64String($bytes) -ceq [Convert]::ToBase64String($expectedTypedBytes)
    }
    $metrics.exports = [ordered]@{
        workspaceOpened = $true
        nativeSaveDialogsVerified = 3
        ownedSaveAsExactSourceBytes = $true
        ownedSaveAs = $ownedEvidence
        ownedSaveAfterEditExactBytes = $true
        ownedSaveAfterEdit = $typedEvidence
        ownedSaveAfterEditEditor = [ordered]@{ lengthBefore = $typedProbe.lengthBefore }
        markdownExactUtf8Bytes = $true
        markdown = $markdownEvidence
        pdfHeaderAndEofVerified = $true
        pdf = $pdfEvidence
    }
    Start-Sleep -Seconds $SettleSeconds
    $metrics.samples += Get-MemorySample 'workspace-after-export'
    # Actionable write-back (A3): a reader checkbox saves the bound file in place, changing
    # exactly the mark; Undo restores the original bytes. CRLF endings must survive both.
    Invoke-SmokeAction 'button' "$([char]0x2190) Reading view"
    $tasksHeading = 'MDviewer native tasks'
    $tasksName = 'tasks.md'
    $tasksPath = Join-Path $fixtureDirectory $tasksName
    # Long enough to scroll, with the task in the middle (#334: a write-back keeps the view still).
    $tasksFiller = (1..40 | ForEach-Object { "Paragraph $_ of the native task smoke, invented text.`r`n`r`n" }) -join ''
    $tasksText = "# $tasksHeading`r`n`r`n$tasksFiller- [ ] Ship the smoke`r`n- [x] Keep this one`r`n`r`n$tasksFiller"
    $tasksBytes = [System.Text.UTF8Encoding]::new($false).GetBytes($tasksText)
    $toggledBytes = [System.Text.UTF8Encoding]::new($false).GetBytes($tasksText.Replace('- [ ] Ship', '- [x] Ship'))
    [System.IO.File]::WriteAllBytes($tasksPath, $tasksBytes)
    $third = Start-OwnedProcess $exe @($tasksName) $fixtureDirectory
    if (-not $third.WaitForExit([Math]::Min(15000, $TimeoutSeconds * 1000))) {
        throw 'The task-file launch stayed alive instead of forwarding to the existing instance.'
    }
    [void](Wait-ForHeading $tasksHeading 'tasks-document.png')
    Invoke-SmokeAction 'toggle' 'Ship the smoke (To do)'
    $script:lastToggleResult = $script:lastProbeResult
    $topBefore = $script:lastProbeResult.checkboxTopBefore
    $toggledEvidence = Wait-ExportFile $tasksPath {
        param([byte[]]$bytes)
        [Convert]::ToBase64String($bytes) -ceq [Convert]::ToBase64String($toggledBytes)
    }
    # #334: the toggled item is where it was on screen; #335: Undo is inside the window.
    Start-Sleep -Milliseconds 700
    $referenceBefore = $script:lastToggleResult.referenceTopBefore
    Invoke-SmokeAction 'locate' 'Ship the smoke (Done)'
    $taskAfter = $script:lastProbeResult.top
    Invoke-SmokeAction 'locate' 'Keep this one (Done)'
    $referenceAfter = $script:lastProbeResult.top
    if ($null -eq $referenceBefore -or [Math]::Abs($referenceAfter - $referenceBefore) -gt 2) {
        throw "The view moved after the write-back: the next item was at $referenceBefore and is at $referenceAfter (the task: $topBefore, then $taskAfter)."
    }
    Invoke-SmokeAction 'locate' 'Undo'
    if (-not $script:lastProbeResult.inWindow) { throw 'The Undo control is outside the window after a write-back.' }
    Invoke-SmokeAction 'button' 'Undo'
    $undoneEvidence = Wait-ExportFile $tasksPath {
        param([byte[]]$bytes)
        [Convert]::ToBase64String($bytes) -ceq [Convert]::ToBase64String($tasksBytes)
    }
    # Readable data (D3): a forwarded .json renders as its readable view (heading = file name),
    # and both Save As and Save a copy write the raw bytes under a .json name.
    $dataName = 'service.json'
    $dataPath = Join-Path $fixtureDirectory $dataName
    $dataText = "{`n  `"name`": `"demo-service`",`n  `"port`": 8080`n}`n"
    $dataBytes = [System.Text.UTF8Encoding]::new($false).GetBytes($dataText)
    [System.IO.File]::WriteAllBytes($dataPath, $dataBytes)
    $fourth = Start-OwnedProcess $exe @($dataName) $fixtureDirectory
    if (-not $fourth.WaitForExit([Math]::Min(15000, $TimeoutSeconds * 1000))) {
        throw 'The data-file launch stayed alive instead of forwarding to the existing instance.'
    }
    [void](Wait-ForHeading $dataName 'data-document.png')
    $dataSaveAsPath = Join-Path $exportDirectory 'saved-data.json'
    Invoke-SmokeAction 'button' 'More'
    Invoke-SmokeAction 'button' '#reader-save-as'
    Invoke-SmokeAction 'save-dialog' -Destination $dataSaveAsPath -Title 'Save'
    $dataSaveAsEvidence = Wait-ExportFile $dataSaveAsPath {
        param([byte[]]$bytes)
        [Convert]::ToBase64String($bytes) -ceq [Convert]::ToBase64String($dataBytes)
    }
    $dataCopyPath = Join-Path $exportDirectory 'copied-data.json'
    Invoke-SmokeAction 'button' 'More'
    Invoke-SmokeAction 'button' '#reader-save-copy'
    Invoke-SmokeAction 'save-dialog' -Destination $dataCopyPath
    $dataCopyEvidence = Wait-ExportFile $dataCopyPath {
        param([byte[]]$bytes)
        [Convert]::ToBase64String($bytes) -ceq [Convert]::ToBase64String($dataBytes)
    }
    # D4: a forwarded CSV renders its readable view, and Save As writes its raw bytes as .csv.
    $csvName = 'people.csv'
    $csvPath = Join-Path $fixtureDirectory $csvName
    $csvBytes = [System.Text.UTF8Encoding]::new($false).GetBytes("name,role`r`nAda,lead`r`nLin,ops`r`n")
    [System.IO.File]::WriteAllBytes($csvPath, $csvBytes)
    $fifth = Start-OwnedProcess $exe @($csvName) $fixtureDirectory
    if (-not $fifth.WaitForExit([Math]::Min(15000, $TimeoutSeconds * 1000))) {
        throw 'The CSV launch stayed alive instead of forwarding to the existing instance.'
    }
    [void](Wait-ForHeading $csvName 'csv-document.png')
    $csvSaveAsPath = Join-Path $exportDirectory 'saved-people.csv'
    Invoke-SmokeAction 'button' 'More'
    Invoke-SmokeAction 'button' '#reader-save-as'
    Invoke-SmokeAction 'save-dialog' -Destination $csvSaveAsPath -Title 'Save'
    $csvSaveAsEvidence = Wait-ExportFile $csvSaveAsPath {
        param([byte[]]$bytes)
        [Convert]::ToBase64String($bytes) -ceq [Convert]::ToBase64String($csvBytes)
    }
    # P1b / P1-4: a forwarded PDF opens in a PDF tab under the production CSP: the engine's wasm
    # loads and draws, and its text layer is in the accessibility tree. The file is hand-assembled.
    $pdfName = 'smoke.pdf'
    $pdfPath = Join-Path $fixtureDirectory $pdfName
    $pdfObjects = @(
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        "<< /Length 47 >>`nstream`nBT /F1 24 Tf 72 700 Td (Native PDF smoke) Tj ET`nendstream"
    )
    $pdfSource = "%PDF-1.7`n"
    $pdfOffsets = @()
    for ($i = 0; $i -lt $pdfObjects.Count; $i++) {
        $pdfOffsets += $pdfSource.Length
        $pdfSource += "$($i + 1) 0 obj`n$($pdfObjects[$i])`nendobj`n"
    }
    $pdfXref = $pdfSource.Length
    $pdfSource += "xref`n0 $($pdfObjects.Count + 1)`n0000000000 65535 f `n"
    foreach ($offset in $pdfOffsets) { $pdfSource += ("{0:D10} 00000 n `n" -f $offset) }
    $pdfSource += "trailer`n<< /Size $($pdfObjects.Count + 1) /Root 1 0 R >>`nstartxref`n$pdfXref`n%%EOF`n"
    [System.IO.File]::WriteAllBytes($pdfPath, [System.Text.Encoding]::ASCII.GetBytes($pdfSource))
    # PDF weight (PDF_WORKBENCH.md, "Weight"): recorded numbers, never a threshold. One row before any
    # PDF, one with a PDF open (engine loaded) and one after it closed, each after the same settle.
    # Neither a sample nor the close may fail the run: a problem is recorded in notMeasured and the
    # functional results above stand.
    $weight = [ordered]@{ settleSeconds = 12; rows = [ordered]@{}; notMeasured = $null }
    function Add-PdfWeightRow([string]$Stage) {
        try {
            Start-Sleep -Seconds $weight.settleSeconds
            $sample = Get-MemorySample $Stage
            $metrics.samples += $sample
            $weight.rows[$Stage] = [ordered]@{
                processCount = $sample.processCount; privateBytes = $sample.privateBytes
                workingSetBytes = $sample.workingSetBytes; privateWorkingSetBytes = $sample.privateWorkingSetBytes
            }
            Write-Host ("PDF weight {0}: processes {1}, private {2:N1} MB, working set {3:N1} MB" -f $Stage, $sample.processCount, ($sample.privateBytes / 1MB), ($sample.workingSetBytes / 1MB))
        } catch { $weight.notMeasured = "${Stage}: $($_.Exception.Message)" }
    }
    Add-PdfWeightRow 'pdf-before'
    $sixth = Start-OwnedProcess $exe @($pdfName) $fixtureDirectory
    if (-not $sixth.WaitForExit([Math]::Min(15000, $TimeoutSeconds * 1000))) {
        throw 'The PDF launch stayed alive instead of forwarding to the existing instance.'
    }
    [void](Wait-ForHeading 'pdf:Page 1' 'pdf-document.png')
    Add-PdfWeightRow 'pdf-open'
    try {
        # The tab's close button is hidden until the pointer is over it, so UI Automation cannot
        # see it: close through More > Close document. The document that shows next proves it.
        Invoke-SmokeAction 'button' 'More'
        Invoke-SmokeAction 'button' '#reader-close'
        [void](Wait-ForHeading ([System.IO.Path]::GetFileName($csvSaveAsPath)) 'pdf-closed.png')
        Add-PdfWeightRow 'pdf-closed'
    } catch { $weight.notMeasured = "pdf-closed: $($_.Exception.Message)" }
    # Closing the last PDF drops the engine: the numbers may be missing, the app may not.
    $app.Refresh()
    if ($app.HasExited) { throw 'The application exited when its last PDF closed.' }
    if ($weight.notMeasured) { Write-Host "PDF weight not fully measured. $($weight.notMeasured)" }
    $metrics.pdfWeight = $weight
    $metrics.pdf = [ordered]@{ forwardedPdfPageRegionVerified = $true }
    $metrics.data = [ordered]@{
        csvHeadingVerified = $true; csvSaveAsExactRawBytes = $true; csvSaveAs = $csvSaveAsEvidence
        readableHeadingVerified = $true
        saveAsExactRawBytes = $true; saveAs = $dataSaveAsEvidence
        saveCopyExactRawBytes = $true; saveCopy = $dataCopyEvidence
    }
    $metrics.actionable = [ordered]@{
        toggledExactBytes = $true; toggled = $toggledEvidence
        undoneExactBytes = $true; undone = $undoneEvidence
        lineEndings = 'crlf'
    }
    $metrics.status = 'passed'
} catch {
    $failure = $_.Exception.Message
    $metrics.status = 'failed'
    $metrics.failure = $failure
    try { Capture-FailedWindow } catch {
        $metrics.failureScreenshot = @{ saved = $false; reason = 'The owned-window diagnostic could not complete.' }
    }
} finally {
    # Refresh ownership while the host is still alive, then terminate its complete tree.
    if ($null -ne $app) {
        try { [void](Get-AppTree) } catch { }
    }
    foreach ($process in $owned) {
        try {
            $process.Refresh()
            if (-not $process.HasExited) { $process.Kill($true); [void]$process.WaitForExit(5000) }
        } catch { $metrics.cleanupErrors += 'An owned process could not be terminated.' }
    }
    # Also handle observed children that exited/reparented during host shutdown.
    foreach ($processId in $observed.Keys) {
        try {
            $process = [System.Diagnostics.Process]::GetProcessById([int]$processId)
            if ($process.StartTime.ToUniversalTime().Ticks -eq $observed[$processId]) { $process.Kill() }
        } catch [System.ArgumentException] { } # Already exited.
        catch { $metrics.cleanupErrors += 'An observed child process could not be terminated.' }
    }
    if ($fixtureDirectory) {
        try { Remove-Item -LiteralPath $fixtureDirectory -Recurse -Force } catch {
            $metrics.cleanupErrors += 'Temporary smoke fixtures could not be removed.'
        }
    }
    if ($metrics.cleanupErrors.Count -gt 0 -and -not $failure) {
        $failure = 'The smoke run could not clean up every owned process or fixture.'
        $metrics.status = 'failed'
        $metrics.failure = $failure
    }
    $metrics.finishedAtUtc = [DateTime]::UtcNow.ToString('o')
    $metricsPath = Join-Path $out 'metrics.json'
    [System.IO.File]::WriteAllText($metricsPath, ($metrics | ConvertTo-Json -Depth 9), [System.Text.UTF8Encoding]::new($false))
    Write-Host "Desktop smoke $($metrics.status). Metrics: $metricsPath"
}
if ($failure) { throw "Desktop smoke failed: $failure" }
