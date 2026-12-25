# 511: A Windows computer's folder list had no WSL

**Date**: 2026-12-25
**Reported by**: Ray (Discord): on Windows, a WSL folder can no longer be picked in herdr.

## What people saw

Choosing a folder on a Windows computer from another computer or a phone, "This PC" listed `C:`, `D:` and so on, and no WSL distro. A folder inside WSL could only be reached by typing `\\wsl.localhost\…` by hand. On the desktop, the path bar of such a folder then showed steps that led nowhere (`\`, `\wsl.localhost`).

## Cause

Alma draws its own folder list whenever the folder is on another computer. Both lists behind it probe `A:\` to `Z:\` and stop there:

- `GET /api/herdr/dirs` (`server-go/internal/herdr/dirs.go`, `windowsDrives`): New workspace on a remembered computer;
- `GET /api/fs/browse?path=This PC` (`server-go/internal/fsbrowse`, `browseDrives`): New project, on the phones and on the desktop.

A distro is no drive, so neither ever named one, although everything after the pick already understood `\\wsl.localhost\<distro>\…`. The path bar took everything up to the first `\` for the disk's top, which for a network path is `\`.

## Fix

- `workspaces.WslRoots` gives each distro's top as Windows names it, the default's first, from the list `wsl.exe -l -v` already kept for a minute. A listing waits at most 2 s for it, and Docker Desktop's own distros are left out. Nothing touches the distro itself, so a stopped one isn't started by looking at "This PC".
- Both lists name them after the drives. In `/api/fs/browse` a distro is `Ubuntu (WSL)`, and above its top is "This PC", so phones need no update.
- The desktop shows `Ubuntu (WSL)` for them, and the path bar's first step of a network path is its share.

## The same report, second half

On the Windows computer itself, New workspace's "Choose…" opens Windows' own folder dialog. Alma never told it where to start, so it ignored `\\wsl.localhost\…` in the folder field and opened at the place Windows had used last. Any other dialog can move that place, which would explain why it seemed to work one day and not the next (not confirmed on a real computer).

- The dialog now opens at the folder typed, or the nearest one above it that exists (`pickStart`). This is looked up off the UI thread, because a stopped distro starts for it.
- A bare `\\wsl.localhost` has no stat, only the shell can open it. It is handed over as it is, and a picker of folders no longer splits a path without a stat into a folder and a file name.
- With nothing typed, on Windows it opens next to the most used workspace's folder.

## Not covered

- Windows' own folder dialog still shows its "Linux" entry only when Explorer does.
- Not tried on a real Windows computer: checked with unit tests and a Windows build and vet.

## Lesson

"All the places a folder can be" is more than the drive letters on Windows. When a kind of path is taught to the opening side (WSL folders in herdr), the choosing side needs it as well.
