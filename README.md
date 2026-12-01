# ccmove

Moves your Claude Code setup to another Windows PC: sessions and memory, settings, skills, plugins, the project folders those sessions point at, and the secrets that live next to them (.env files, ~/.ssh, .NET user-secrets, user environment variables, MCP server config). Everything goes into one bundle encrypted with your passphrase (AES-256-GCM, scrypt).

![Picking what to bring: project folders with sizes, a category list, and a load meter](docs/screenshots/pick-projects.png)

Windows only for now. Requires Node 22.15 or newer on both PCs (for fast zstd compression; Node 24 LTS is a good pick). There are no dependencies: copy this folder over, or put it on the USB stick next to the bundle.

## Install

Do this on both PCs:

1. Install Node 24 LTS from nodejs.org.
2. Click **Code**, then **Download ZIP** at the top of this page, and unzip it anywhere. `git clone` works too.
3. Double-click `ccmove-gui.cmd`.

## Point-and-click version

Double-click `ccmove-gui.cmd`, or run `ccmove gui`. Your browser opens a step-by-step page. Pick which PC you're on, then:

- **Old PC:** scan, uncheck anything you don't want, make the bundle, and share it on your network.
- **New PC:** download or pick the bundle, choose what to restore, preview the changes, and restore.

The page only runs on this PC (127.0.0.1) and works only from the link printed in the console window. Keep that window open while you use it.

| | |
|---|---|
| ![Start screen asking which PC this is](docs/screenshots/start.png) | ![Sessions grouped by the folder they were started in, with titles and dates](docs/screenshots/pick-sessions.png) |
| Pick which side you're on. | Sessions are grouped by the folder they worked in. |
| ![Packing progress with a percentage and time left](docs/screenshots/pack.png) | ![Sharing over the network with the address and code to type on the new PC](docs/screenshots/move.png) |
| Packing shows real progress. | Share over the network, or copy the file to a USB stick. |
| ![Restore finished with the next steps listed](docs/screenshots/done.png) | |
| On the new PC it tells you what's left to do. | |

The screenshots use made-up data.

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

- Folders land at the same paths by default. If your Windows user name is different, that path is remapped automatically. To put a folder somewhere else, use for example `--map "C:\Dev=D:\Dev"`. Session files, project entries and memory paths are rewritten to match. Keeping the same paths is the most tested route, so use folder moves only when you need them.
- Nothing is deleted. Any file that gets replaced is first copied to `~\.ccmove-backup\<time>\`.
- When this PC's copy of a project file, secret, or Claude session is newer, it is kept (`--force` overrides that). Claude's own settings and plugins come from the bundle, and this PC's versions are backed up first. `history.jsonl` is merged, not replaced.
- Existing `.claude.json` settings and login are kept. Only project entries and MCP servers that are missing get added.
- `--apply-env` sets the bundle's user environment variables that are missing here (for example JAVA_HOME and ANDROID_HOME), keeping `%VAR%` values expandable.
- Folders headed for a drive this PC doesn't have are skipped and counted, and everything else still restores. Run it again with `--map` to put them somewhere else.
- If a few files can't be written (another program has them open), the restore finishes, lists them, and running it again retries only those.
- Only restore bundles you made yourself. A bundle decides where its project folders go, the same way a zip file does.

## Not moved on purpose

- `node_modules`, .NET `bin`/`obj`, `.vite`, `.venv` and caches. Reinstall or rebuild these.
- Symlinks and junctions. They are listed so you can recreate them.
- OneDrive folders, which sync on their own.
- A session that ran inside `~\.claude`, `~\.ssh` or another secrets folder doesn't turn that folder into a project. Those folders move by their own rules.
- Your Claude login. Use `/login` instead; `--include-credentials` exists but can sign out one of the PCs.
- Machine-only Claude state: daemon, session-env, shell snapshots, telemetry.
- Windows Credential Manager, DPAPI and keyring logins: git credential manager, gh, az, Docker. Sign in again for these.

## Development

`npm test` runs the end-to-end tests (`node --test`) against a fake home folder in your temp directory. They never touch your real Claude data. The code lives in `lib/`:

- Commands: `pack.js`, `unpack.js` (restore and verify), `lan.js` (send and receive), `scan.js` (dry run, inventory and the GUI's scan).
- The bundle: `frames.js` (encryption and compression) and `bundle.js` (the records inside).
- Shared: `discover.js` (where things live on a PC), `walk.js` (which files to pack), `remap.js` (moving folders), `ui.js` (sentences for people, events for the GUI), `util.js`.

### One-file exe

`npm run build:exe` packs everything into `dist/ccmove.exe` (about 115 MB). It fetches a pinned version of [Bun](https://bun.sh) through npx to do it, and builds the exe so that it ignores any `.env` or `bunfig.toml` in the folder it is run from. The exe runs on a PC with no Node: double-click it for the point-and-click version, or run `ccmove.exe pack ...` like the commands above. Its bundles and Node's are the same format.

`CCMOVE_EXE=dist/ccmove.exe npm test` runs the end-to-end tests (pack, verify, restore, send, receive, the GUI server) against the exe. Tests that call the code in `lib/` directly still run in Node.

## Note

ccmove is an independent tool. It isn't made by, endorsed by, or affiliated with Anthropic. It reads and writes the files Claude Code keeps on disk, and those can change between Claude Code versions.

## License

MIT. See LICENSE.
