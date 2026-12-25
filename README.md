# PackageHub

A modern dark Fluent / Windows 11 style Electron storefront and package manager for **Microsoft WinGet**, **Chocolatey**, **Scoop**, and **Microsoft Store (`msstore`)**.

## Features

- **Discover Storefront** — Featured hero banner, category filters, and curated apps with one-click toggle between WinGet, Chocolatey, and Scoop.
- **Unified Browse & Search** — Search live WinGet, Chocolatey, Scoop, and Microsoft Store repositories (`Ctrl+K` shortcut).
- **Installed Manager** — View installed packages across WinGet, Chocolatey, and Scoop, see available updates, filter by source or updates-only, update/uninstall individual apps, or run **Update All**.
- **Package Details Drawer** — Slide-over metadata view fetched via `winget show`, `choco info`, or `scoop info` (version, publisher, license, homepage, description, tags).
- **Live Activity Console** — Collapsible bottom console streaming real-time command output with cancel support.
- **Accelerated Downloads (Default for WinGet)** — IDM-style multi-connection `curl` byte-range engine (4 / 8 / 16 parallel chunks) with per-chunk live progress bars, SHA256 verification, automatic single-stream fallback, and a one-click **Turbo ON/OFF** toggle in the titlebar and **Downloads** tab.
- **Portable Bundles** — Export installed packages to a JSON bundle and import/restore selected apps on any Windows PC.

## Getting Started

```powershell
git clone https://github.com/Emmaotiki5/packagehub.git
cd packagehub
npm install
npm start
```

> **Note:** Scoop is optional — PackageHub automatically detects whether Scoop is installed and keeps WinGet/Chocolatey working seamlessly either way. Installing, updating, or uninstalling certain Chocolatey or machine-wide WinGet packages may require running as **Administrator**.
