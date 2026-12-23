# Release check in Windows Sandbox

`release-qa.mjs` installs 0.2.0, upgrades it, opens files from Windows, works with real key presses, reads
every control the way a screen reader does, uninstalls, and installs again from nothing. It uses invented
files, prints one `PASS`, `FAIL` or `INFO` line per row, writes `rows.json` and exits 1 when a row failed. It
refuses to run anywhere but in Windows Sandbox. Allow 10 to 20 minutes.

The Sandbox needs two shared folders:

| In the Sandbox | Holds |
| --- | --- |
| `C:\g` (writable) | `release-qa.mjs`, `helpers.ps1`, `new\` (the `mdviewer-windows-x64` artifact of the Windows Desktop run, unpacked) and `v020b\` (the same tree with the 0.2.0 installer). Results go to `C:\g\out\qa` |
| `C:\mdv\tools` | `node.exe` and a `node_modules` with `@playwright/test` |

Turn networking and printers off in the `.wsb` file, so nothing leaves the Sandbox and no real printer is
reachable. Then, inside it:

```bat
copy /y C:\g\release-qa.mjs C:\mdv\tools\
cd /d C:\mdv\tools
node.exe release-qa.mjs > C:\g\out\qa.log 2>&1
```

Two traps. Without a network the installer cannot fetch WebView2: if the Sandbox image has its files but not
its registration, add the version under `HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`
(`pv`). SmartScreen cannot answer without a network either, so its warning is not checked here.
