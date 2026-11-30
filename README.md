# ccmove

Moves your Claude Code setup to another Windows PC: sessions and memory, settings, skills, plugins, the project folders those sessions point at, and the secrets that live next to them (.env files, ~/.ssh, .NET user-secrets, user environment variables, MCP server config). Everything goes into one bundle encrypted with your passphrase (AES-256-GCM, scrypt).

Windows only for now. Requires Node 22.15 or newer on both PCs (for fast zstd compression; Node 24 LTS is a good pick). There are no dependencies: copy this folder over, or put it on the USB stick next to the bundle.

## Getting it onto the other PC

1. Install Node 24 LTS from nodejs.org.
2. On GitHub, open this repo, click **Code**, then **Download ZIP**, and unzip it anywhere. If you have git, `git clone` works too.
3. Double-click `ccmove-gui.cmd`.

## Point-and-click version

Double-click `ccmove-gui.cmd`, or run `ccmove gui`. Your browser opens a step-by-step page. Pick which PC you're on, then:

- **Old PC:** scan, uncheck anything you don't want, make the bundle, and share it on your network.
- **New PC:** download or pick the bundle, choose what to restore, preview the changes, and restore.

The page only runs on this PC (127.0.0.1) and works only from the link printed in the console window. Keep that window open while you use it.

## Old PC (command line)

```
ccmove inventory                 # what moves, and what needs a fresh sign-in
ccmove pack --dry-run            # sizes, largest folders, secret files found
ccmove pack E:\move.ccm          # asks for a passphrase twice
```

For a FAT32 USB stick, add `--split 3900M` to stay under its 4 GB file limit.

## Getting the bundle across

- **USB:** copy the `.ccm` file, or all of its `.001`, `.002` parts.
- **Same network:** on the old PC run `ccmove send E:\move.ccm`. It prints the exact `ccmove receive <ip:port> <code>` command to run on the new PC. If the download is cut off, run the same command again and it resumes.

## New PC

Close Claude Code first, then:

```
ccmove unpack move.ccm --dry-run     # shows what would change; writes nothing
ccmove unpack move.ccm
claude                               # then /login
```

- Folders land at the same paths by default. If your Windows user name is different, that path is remapped automatically. To put a folder somewhere else, use for example `--map "C:\Dev=D:\Dev"`. Session files, project entries and memory paths are rewritten to match.
- Nothing is deleted. Any file that gets replaced is first copied to `~\.ccmove-backup\<time>\`.
- When this PC's copy of a file is newer, it is kept (`--force` overrides that). `history.jsonl` is merged, not replaced.
- Existing `.claude.json` settings and login are kept. Only project entries and MCP servers that are missing get added.
- `--apply-env` sets the bundle's user environment variables that are missing here (for example JAVA_HOME and ANDROID_HOME).

## Not moved on purpose

- `node_modules`, .NET `bin`/`obj`, `.vite`, `.venv` and caches. Reinstall or rebuild these.
- Symlinks and junctions. They are listed so you can recreate them.
- OneDrive folders, which sync on their own.
- Your Claude login. Use `/login` instead; `--include-credentials` exists but can sign out one of the PCs.
- Machine-only Claude state: daemon, session-env, shell snapshots, telemetry.
- Windows Credential Manager, DPAPI and keyring logins: git credential manager, gh, az, Docker. Sign in again for these.

## Note

ccmove is an independent tool. It isn't made by, endorsed by, or affiliated with Anthropic. It reads and writes the files Claude Code keeps on disk, and those can change between Claude Code versions.

## License

MIT. See LICENSE.
