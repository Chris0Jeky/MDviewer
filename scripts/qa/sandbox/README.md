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

`large-library.mjs` is the second half: a first hour with an installer on 50,000 invented files (install, first start,
first documents within 10 seconds, search, open, edit, save, close, start again, uninstall). It needs a fresh Sandbox:

```bat
copy /y C:\g\large-library.mjs C:\mdv\tools\
cd /d C:\mdv\tools
node.exe large-library.mjs C:\g\new\src-tauri\target\release\bundle\nsis\MDviewer_1.0.0_x64-setup.exe C:\made\files-50000 C:\g\out\walk
```

`measure_a_large_folder` in `src-tauri/src/search_scale_tests.rs` makes the library (`MDV_FILES=50000`, in the folder named by `MDV_SCALE_DIR`). Pack it as a tar file and
unpack it inside the Sandbox, because a shared folder is slow and the walk changes one file.

The checks that every result holds a word asked for, that every file is read and that only the opened file changes
were added after the 1.0.0 release and have not been run yet: a first failure there can be the script, not the app.

Two traps. Without a network the installer cannot fetch WebView2: if the Sandbox image has its files but not
its registration, add the version under `HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`
(`pv`). SmartScreen cannot answer without a network either, so its warning is not checked here.
