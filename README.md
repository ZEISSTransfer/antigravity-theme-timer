# antigravity-theme-timer

[English](./README.md) | [简体中文](./README_CN.md)

A lightweight, zero-dependency, fully reversible Scheduled Theme panel embedded directly inside **Antigravity 2.0 Desktop (Windows)** under **`Settings > Appearance`**.

Automatically switch Antigravity between your preferred Light and Dark themes on a daily schedule — **without ever touching Windows system dark/light mode**.

---

## Features

- **Native UI inside `Settings > Appearance`**: Reuses Antigravity's own CSS variables (`--background`, `--foreground`, `--border`, `--primary`, etc.) so the **Scheduled Theme** card blends seamlessly in both Light and Dark modes (and custom presets).
- **Never modifies Windows OS theme**: Only controls Antigravity's own theme state via its internal theme providers. All other Windows apps remain untouched.
- **Custom Day / Night schedule**: Configure daytime start (default `08:00`) and nighttime start (default `23:00`), including cross-midnight intervals (`23:00–08:00`) and inverted schedules.
- **Per-slot theme presets**: Choose either `Current Light/Dark Preset` (mode-only switch, preserving your custom colors) or specific Antigravity presets (`Default Light`, `Default Dark`, `Everforest`, `Nord`, `Catppuccin`, `Dracula`, `Tokyo Night`, `One Dark Pro`, `Solarized`, `Monokai`, `Gruvbox Material`, `Vesper`, plus dynamically detected plugin presets).
- **Startup & wake catch-up**: Checks the schedule on launch, on window focus/visibility, on sleep/wake resume, and on a 30-second interval — opening Antigravity at 02:00 AM immediately applies your Night theme.
- **Manual Override Protection**: Optional guard that detects when you manually switch themes via Antigravity's native controls and pauses auto-switching until the next scheduled boundary (displaying `Paused until HH:MM (manual override)` with a one-click **Resume schedule** link).
- **Switch Now button**: One-click manual flip between your configured Day and Night themes, coordinated with override protection.
- **Zero external dependencies**: Pure vanilla JavaScript runtime + pure Windows PowerShell scripts (no Node.js, Python, React toolchain, or `asar` CLI required).
- **100% reversible & idempotent**: Creates a byte-exact `resources\app.asar.bak` backup before patching. Safe to re-run after Antigravity auto-updates.

---

## Screenshots

### Light Mode

![Scheduled Theme panel in Settings > Appearance (Light Mode)](./docs/appearance-light.png)

### Dark Mode (with Manual Override Protection active)

![Scheduled Theme panel in Settings > Appearance (Dark Mode)](./docs/appearance-dark.png)

---

## Requirements

- **OS**: Windows 10 / 11 (built-in Windows PowerShell 5.1 or PowerShell 7+)
- **Target**: Antigravity 2.0 Desktop installed under `%LOCALAPPDATA%\Programs\antigravity` (or pass `-InstallDir <path>`)

---

## Usage

### 1. Install

1. Close Antigravity Desktop completely (or pass `-ForceClose`).
2. Open PowerShell in the repository root and run:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

If Antigravity is installed in a custom directory:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -InstallDir "D:\Path\To\Antigravity"
```

3. Launch Antigravity and open **`Settings > Appearance`**. You will see the **Scheduled Theme** section embedded directly in the page.

### 2. Check Status

Inspect whether the patch is active, not installed, or overwritten by a recent Antigravity update (read-only):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\status.ps1
```

### 3. After Antigravity Auto-Updates

When Antigravity updates itself, its installer replaces `resources\app.asar` with the new version. Simply close Antigravity and re-run `install.ps1`:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

The script automatically detects the new clean `app.asar`, refreshes `resources\app.asar.bak` with the new version's original binary, and re-applies the patch cleanly without duplicates. Your saved schedule and theme preferences are preserved automatically.

### 4. Uninstall

Close Antigravity and restore the original `resources\app.asar` byte-for-byte:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1
```

To also remove your saved schedule configuration from `%APPDATA%\antigravity\app_storage.json`:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1 -CleanConfig
```

---

## Project Structure

```text
antigravity-theme-timer/
├── src/
│   └── theme-timer.js        # Vanilla JS runtime (DOM observer, scheduler, override guard, native UI)
├── scripts/
│   ├── install.ps1           # Auto-locate Antigravity, check process, .bak backup, idempotent ASAR patch
│   ├── uninstall.ps1         # Byte-exact rollback from .bak (+ optional -CleanConfig)
│   └── status.ps1            # Read-only status check (Installed / Not Installed / Overwritten)
├── docs/                     # UI screenshots (light & dark mode)
├── README.md                 # English documentation
├── README_CN.md              # Chinese documentation
├── LICENSE                   # MIT License
└── .gitignore
```

---

## How It Works

1. **Pure-PowerShell ASAR Patching**: `install.ps1` parses the Electron `resources\app.asar` header directly in PowerShell/.NET, backs up the original file byte-for-byte to `resources\app.asar.bak`, and appends a self-contained marked block (`// === ANTIGRAVITY-THEME-TIMER-START ===` ... `// === ANTIGRAVITY-THEME-TIMER-END ===`) to `dist/preload.js` with recalculated SHA-256 block integrity metadata.
2. **Scoped Main-World Injection**: Inside local Antigravity Hub windows only (skipping SSH remote windows and embedded webviews), the preload snippet executes `src/theme-timer.js` via Electron's `webFrame.executeJavaScript`.
3. **Official Theme State Bridge**: `theme-timer.js` connects to Antigravity's `SettingsSyncedStateProvider` (`themeModeProvider` and `customThemeSeedsProvider`) and `window.nativeStorage`. Switching themes updates React state, CSS variables, syntax highlighting, the Windows titlebar overlay, and Antigravity's local theme preference — even when `Settings > Appearance` is closed.
4. **Port-Safe Persistence**: Because Antigravity's local language server binds to an ephemeral `127.0.0.1` port on every launch, configuration is persisted under the isolated namespace key `antigravity.themeTimer.v1` in `window.nativeStorage` (`%APPDATA%\antigravity\app_storage.json`), mirrored to `localStorage` as a session cache.

---

## Safety & Disclaimer

- This is an unofficial community project and is not affiliated with or endorsed by Google.
- `install.ps1` modifies only `dist/preload.js` inside `resources\app.asar` after creating a full byte-exact backup (`resources\app.asar.bak`). No other application binaries or Windows system settings are modified.
- Future Antigravity updates may change internal frontend structures or enable Electron ASAR integrity fuses (`EnableEmbeddedAsarIntegrityValidation`). If an update ever causes issues, run `.\scripts\uninstall.ps1` to immediately restore the clean application binary.

---

## License

[MIT](./LICENSE)
