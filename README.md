# Orbit 🛸

[![CI](https://github.com/matryt/Orbit/actions/workflows/ci.yml/badge.svg)](https://github.com/matryt/Orbit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/matryt/Orbit?include_prereleases&label=release)](https://github.com/matryt/Orbit/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8D8?logo=tauri&logoColor=white)](https://tauri.app)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev)
[![Rust](https://img.shields.io/badge/Rust-100%25-orange?logo=rust&logoColor=white)](https://www.rust-lang.org)

**Orbit** is a modern, lightweight, blazing-fast SFTP and S3 desktop client inspired by **Transmit**, **Linear**, and **Raycast**. Built with Tauri v2, pure Rust, and React, Orbit is engineered to replace legacy tools like Cyberduck and FileZilla with a sleek, minimalist, and developer-friendly experience.

---

## ✨ Features

- ⚡ **Pure Rust Engine**: Powered by `tokio` and `russh`. High-performance streaming transfers without loading files into RAM.
- 🔑 **Modern SFTP**: Pure Rust SFTP client with password and SSH Key authentication (`ed25519`, `rsa`, `id_ecdsa`).
- 🪣 **Universal S3 & S3-Compatible Storage**: Native support for AWS S3, Cloudflare R2, MinIO, Scaleway, Wasabi, and Ceph with custom endpoint URLs, virtual folder navigation, multipart uploads, and region configuration.
- ☸️ **Kubernetes Containers**: Browse the files of running containers through your own `kubectl` and kubeconfig (namespaces → pods → containers → files), with upload, download, preview and local editing, plus one-click `kubectl exec` shell, log following and port forwarding in your terminal. Containers need a `sh` shell (GNU or BusyBox).
- 🖱️ **Fluid Dual-Pane Drag & Drop**: High-performance pointer-based transfers between local and remote panes with multi-file selection, target folder dropping, and instant cancellation via `Escape`, alongside native OS file drops from macOS Finder, Windows Explorer and Linux file managers.
- 🔒 **Native OS Keyring Security**: Credentials, passwords, and SSH passphrases are encrypted and stored directly in your operating system's native secure store (macOS Keychain, Windows Credential Manager, or the Secret Service on Linux: GNOME Keyring, KWallet, KeePassXC). Never plain text.
- 🪟 **Native macOS, Windows & Linux Experience**:
  - **macOS**: Native window vibrancy (translucent sidebar), hidden title bar overlay, and smooth gestures.
  - **Windows**: Sleek frameless dark window with integrated titlebar controls.
  - **Linux**: Native GTK window decorations, `.deb`, `.rpm` and AppImage packages with in-app updates.
- 👁️ **Quick Look (`Space`)**: Instant preview for source code, JSON, YAML, Markdown, server logs, and images without downloading them locally.
- 📂 **Flexible Explorer Layout**:
  - Single-pane remote browser by default.
  - Dual-pane (**Local | Remote**) view toggled instantly via the toolbar or `Cmd/Ctrl + B`.
  - Search filter (`Cmd/Ctrl + F`) and clickable breadcrumb navigation.
- ✏️ **Edit Locally**: Right-click a remote file → *Edit locally* to open it in your system text editor (TextEdit / Notepad / `$VISUAL` or GNOME Text Editor, Kate...), or in the editor chosen in the settings (VS Code, Zed, Sublime Text...). Every save is uploaded back atomically, with conflict detection if the server copy changed meanwhile. The local copy lives in a private (`0700`) cache folder and is deleted when you finish, disconnect or quit.
- 🏷️ **File Metadata & Permissions**: View permissions, owners, and groups (`owner:group`), size, and modification timestamps.
- 🌍 **English & French**: The interface follows the system language, or the one chosen in the settings.
- ⚙️ **Settings**: Theme, language, text editor, log files, global proxy, action history and updates in one window (gear at the bottom of the sidebar, or `Cmd/Ctrl + ,`).
- 📦 **Connection Profiles Management**: Save, edit, reconnect, or export/import connection profiles as clean JSON (with secrets safely kept in the OS keychain) to easily share configurations.
- 🗂️ **Connection Folders**: Group connections into collapsible sidebar folders (*Move to...* on a connection, or the *Folder* field of the form). Rename a folder, remove it (its connections move back to the top level) or create a connection directly inside it. Folders are kept in exports, and shared files can set them too.
- 🕘 **Action History (opt-in)**: Asked once at first launch. Keeps the last 10 to 1000 actions (100 by default) with their outcome: uploads, downloads, deletions, renames, copies, permission changes and local edit syncs. A folder transfer is a single entry listing the files that failed and why; actions cut short by a crash or a forced quit show up as *interrupted*. Retry failed files or copy a report for a bug from the *History* tab (clock button). Stored locally only (`history.json` in the app data folder), never with secrets.
- 🌐 **Shared Profiles (e.g. from a Git repository)**: Point Orbit at one or more JSON files (sidebar → *Sources*), typically inside a repository you clone and `git pull` yourself. Orbit reads them on every load and never writes to them. See [Shared profiles](#-shared-profiles) below.

---

## 🌐 Shared Profiles

A shared file uses the same format as the profile export (a bare array also works) and must never contain secrets:

```json
{
  "version": 1,
  "profiles": [
    {
      "id": "prod-web",
      "name": "Prod Web",
      "type": "sftp",
      "host": "web.corp.example",
      "port": 22,
      "username": "${USER}",
      "folder": "Production",
      "authType": "key",
      "keyPath": "~/.ssh/${env:ORBIT_SSH_KEY}"
    }
  ]
}
```

- `id` must be stable: local customisations and keyring secrets are attached to it.
- `${USER}` and `${env:NAME}` are resolved on each machine; unresolved variables are reported.
- Each user can **customise** a shared profile (*Customize...*): name, username, auth method, key path, agent socket, sudo, S3 access key, folder. Only the differences are stored locally in `overrides.json` (app config directory); *Reset* drops them. Host, port, endpoint, bastion and proxy stay owned by the shared file.
- On an `id` collision, the local profile wins and the shared one is ignored (with a warning).
- If a shared profile disappears (removed from the file, or the source is removed) while you had customised it, it shows up as **orphan**: it can no longer be connected to or edited, only deleted (which also clears its keyring secrets). If the source file is merely unreadable (e.g. moved), its profiles are hidden and the error is shown in *Sources* instead.

---

## 📥 Installation

Download the latest release for your platform from the [GitHub Releases](https://github.com/matryt/Orbit/releases) page.

### macOS (Apple Silicon ARM64)

1. Download `Orbit_x.x.x_aarch64.dmg`.
2. Open the DMG and drag **Orbit** to your `/Applications` folder.
3. **First launch (Gatekeeper)**: Because Orbit is currently built without a paid Apple Developer certificate, macOS may show an *"unidentified developer"* prompt. Run the following command once in your terminal to allow it:

```bash
xattr -cr /Applications/Orbit.app
```

> [!NOTE]
> **Intel Mac (`x86_64`)**: Official prebuilt packages target Apple Silicon (ARM64) natively. If you are using an Intel Mac, you can easily build Orbit from source:
> ```bash
> git clone https://github.com/matryt/Orbit.git && cd Orbit
> npm install && npm run tauri build
> ```
> The compiled application will be generated in `src-tauri/target/release/bundle/dmg/`.

### Windows (10 / 11)

1. Download the Windows installer (`Orbit_x.x.x_x64-setup.exe` or `.msi`).
2. Run the installer and launch Orbit from the Start menu.

### Linux (x64)

Pick the package matching your distribution:

* **Debian / Ubuntu / Mint**: `sudo apt install ./Orbit_x.x.x_amd64.deb`
* **Fedora / RHEL**: `sudo dnf install ./Orbit-x.x.x-1.x86_64.rpm`
* **openSUSE**: `sudo zypper install ./Orbit-x.x.x-1.x86_64.rpm`
* **Other distributions**: `chmod +x Orbit_x.x.x_amd64.AppImage && ./Orbit_x.x.x_amd64.AppImage` (bundles GTK and WebKitGTK, no system package needed)

All packages need **glibc 2.35 or newer**: Ubuntu 22.04, Debian 12, Fedora 36, openSUSE Tumbleweed or later (openSUSE Leap 15.x ships glibc 2.31 and is not supported).

All three formats update from within Orbit (the `.deb` / `.rpm` update asks for your password through `pkexec`).

> [!NOTE]
> **Saved passwords** go through the freedesktop **Secret Service**: GNOME Keyring (GNOME, Cinnamon, XFCE...), KWallet 5.97+ (KDE Plasma) or KeePassXC with Secret Service integration enabled. A minimal window manager without one of these cannot store secrets.
>
> **External terminal** (*Open in terminal*): Orbit uses `$TERMINAL` when set (options and quotes allowed, e.g. `alacritty -o 'font.size=12'`), otherwise the first of `x-terminal-emulator`, `gnome-terminal`, `ptyxis`, `kgx`, `konsole`, `kitty`, `alacritty`, `wezterm`, `ghostty`, `foot`, `xfce4-terminal`, `terminator`, `xterm`.
>
> **Blank window with an NVIDIA GPU**: Orbit sets `WEBKIT_DISABLE_DMABUF_RENDERER=1` automatically when the proprietary NVIDIA driver is loaded. If the window still stays blank, also try `WEBKIT_DISABLE_COMPOSITING_MODE=1`.

### 🛡️ Verify Download Integrity & Provenance

Orbit releases include cryptographic SHA-256 checksums and GitHub Artifact Attestations (Sigstore / SLSA) to ensure download integrity:

* **SHA-256 Checksum**: Compare with `SHA256SUMS.txt` on the release:
  * macOS: `shasum -a 256 Orbit_*.dmg`
  * Linux: `sha256sum Orbit_*`
  * Windows (PowerShell): `Get-FileHash Orbit_*_setup.exe -Algorithm SHA256`
* **GitHub Artifact Attestation**: Verify the binary was built by the official CI:
  ```bash
  gh attestation verify Orbit_* --owner matryt
  ```

---

## 🐞 Logs & Bug Reports

Orbit writes its errors to log files on your computer. **Nothing is ever sent automatically.** Open their folder from *Settings → General → Open the log folder*, or directly if Orbit does not start:

| System | Folder |
| --- | --- |
| macOS | `~/Library/Logs/Orbit` |
| Windows | `%LOCALAPPDATA%\com.orbit.app\logs` |
| Linux | `~/.local/share/com.orbit.app/logs` (or under `$XDG_DATA_HOME` when set) |

- `orbit.log`: errors and connection steps. Older files are kept as `orbit_<date>.log`, up to 5 files of 2 MB.
- `crash.log`: only exists if the Rust backend crashed. Once full (256 KB), it is renamed to `crash.old.log`.

Passwords, keys, URLs, servers, users, buckets and paths are masked before being written. Masking cannot catch everything, so read the files before attaching them to a [bug report](https://github.com/matryt/Orbit/issues/new/choose).

---

## 🛠️ Architecture & Tech Stack

```mermaid
graph LR
    subgraph Frontend ["Frontend (Webview)"]
        UI["React 19 + TypeScript"]
        Tailwind["Tailwind CSS + Lucide Icons"]
        Store["Zustand Store"]
    end

    subgraph IPC ["Tauri v2 IPC"]
        Channels["Tauri Channels (Progress Streaming)"]
        Commands["Tauri Commands"]
    end

    subgraph Backend ["Backend (Pure Rust)"]
        Trait["StorageProvider Trait"]
        S3["aws-sdk-s3 (Multipart & Custom Endpoints)"]
        SFTP["russh & russh-sftp (SSH Pure Rust)"]
        Keyring["keyring-rs (macOS Keychain / Windows Credential / Secret Service)"]
    end

    UI --> Commands
    Commands --> Trait
    Trait --> S3
    Trait --> SFTP
    S3 --> Channels
    SFTP --> Channels
    Channels --> Store
```

- **Frontend**: Tauri v2, React 19, TypeScript, Vite, Tailwind CSS, Lucide Icons, Zustand.
- **Backend**: Rust 2024 edition, Tokio async runtime, `aws-sdk-s3`, `russh` / `russh-sftp`, `keyring-rs`, `window-vibrancy`.

---

## 💻 Local Development

### Prerequisites

- [Node.js](https://nodejs.org/) v22+
- [Rust](https://www.rust-lang.org/tools/install) (stable toolchain)
- **Linux** (if developing on Linux), on Debian / Ubuntu:
  ```bash
  sudo apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf file xdg-utils
  ```
  On Fedora: `sudo dnf install webkit2gtk4.1-devel libappindicator-gtk3-devel librsvg2-devel patchelf`.
  `npm run tauri build` then writes the `.deb`, `.rpm` and AppImage into `src-tauri/target/release/bundle/`.

### Setup

```bash
# Clone the repository
git clone https://github.com/matryt/Orbit.git
cd Orbit

# Install frontend dependencies
npm ci

# Run development server with Tauri desktop window
npm run tauri dev
```

### Testing & Linting

```bash
# Type check and build frontend
npm run build

# Check Rust formatting and lints
cd src-tauri
cargo fmt --all -- --check
cargo clippy -- -D warnings
cargo test
```

### Integration Tests (SFTP, S3 & Kubernetes)

These run against real servers in disposable containers, bound to `127.0.0.1`. The Kubernetes ones also need `kubectl`, and only ever use the test cluster (k3s). A plain `cargo test` skips them.

```bash
docker compose -f src-tauri/tests/docker-compose.yml up -d --build --wait
cargo test --manifest-path src-tauri/Cargo.toml --test integration -- --ignored
docker compose -f src-tauri/tests/docker-compose.yml down -v
```

### Docker (Headless CI Verification)

You can also run all validation checks locally in an isolated Linux container:

```bash
docker build -t orbit-ci .
```

---

## 🎯 Project Philosophy & Roadmap

Orbit is developed as an open-source project to solve the daily frustration of slow, outdated FTP/S3 clients.

- **Zero Feature Creep**: Orbit focuses strictly on being fast, beautiful, and rock-solid for S3 and SFTP. We intentionally avoid obscure legacy protocols (FTP over telnet, WebDAV, etc.).
- **Pull Requests Welcome**: Contributions that fix bugs, improve performance, or refine UX are warmly welcomed! Please open an issue first to discuss substantial additions.

### Roadmap & Upcoming Features
- [x] High-performance pure Rust SFTP streaming engine (v0.1)
- [x] Remote file operations: New folder, inline rename, delete with confirmation (v0.1)
- [x] Secure credentials management via native OS Keyring (v0.1)
- [x] Quick Look instant preview and dual-pane browsing (v0.1)
- [x] **Universal S3 Provider** (AWS S3, Cloudflare R2, Scaleway, MinIO) *(v0.2)*
- [x] **Dual-pane & OS Drag-and-Drop** with multi-selection and Escape cancel *(v0.2)*
- [ ] Recursive directory upload and download
- [ ] Remote file permissions editor (`chmod`)
- [x] "Edit in external editor" with automatic upload on save
- [ ] SSH Agent support (`ssh-agent` / Pageant)

---

## 📄 License

Distributed under the **MIT License**. See `LICENSE` for more information.
