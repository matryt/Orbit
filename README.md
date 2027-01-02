# Orbit 🛸

[![CI](https://github.com/matryt/Orbit/actions/workflows/ci.yml/badge.svg)](https://github.com/matryt/Orbit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/matryt/Orbit?include_prereleases&label=release)](https://github.com/matryt/Orbit/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8D8?logo=tauri&logoColor=white)](https://tauri.app)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev)
[![Rust](https://img.shields.io/badge/Rust-2024-orange?logo=rust&logoColor=white)](https://www.rust-lang.org)

**Orbit** is a desktop client for **SFTP**, **S3** and **Kubernetes containers**, on macOS, Windows and Linux. Inspired by **Transmit**, **Linear** and **Raycast**, and built with Tauri v2, Rust and React, it aims to replace tools like Cyberduck and FileZilla with something fast, minimalist and developer-friendly. Its transfer engine is written in Rust and used less than 20 MiB of memory in [our SFTP benchmark](benchmarks/RAPPORT.md).

![Dragging a local folder onto an SFTP server, then previewing a remote file with Quick Look](docs/images/demo.gif)

---

## 📸 Screenshots

| | |
| --- | --- |
| **Dual pane and transfers**<br>![Local and remote panes side by side, with a folder upload in progress](docs/images/dual-pane.png) | **Quick Look**<br>![Preview of a remote YAML file](docs/images/quick-look.png) |
| **S3, every bucket in one connection**<br>![Context menu of an S3 object, with the option to share a link](docs/images/s3.png) | **Kubernetes**<br>![Context menu of a pod: terminal, logs and port forward](docs/images/kubernetes.png) |
| **Permissions and ownership**<br>![Permissions editor with a read, write and execute grid](docs/images/permissions.png) | **Light theme**<br>![SFTP folder in the light theme](docs/images/light-theme.png) |

---

## ✨ Features

### Connections

- 🔑 **SFTP**: password, SSH key (OpenSSH or PuTTY `.ppk`) or SSH agent (ssh-agent, 1Password, Secretive, Pageant). Supports bastions (ProxyJump), SOCKS5 and HTTP proxies, `known_hosts` verification and an optional sudo mode for protected files.
- 🪣 **S3 and compatible storage**: AWS S3, Cloudflare R2, MinIO, Scaleway, Wasabi, Ceph... with custom endpoints and regions. Open a single bucket or browse all of them from one connection, and share files with presigned links (up to 7 days).
- 🔐 **Buckets encrypted with rclone**: browse, preview and download the decrypted files of an [rclone `crypt`](https://rclone.org/crypt/) remote, read-only. Supports the default `crypt` settings on a whole bucket; decryption happens on your computer.
- ☸️ **Kubernetes containers**: browse the files of running containers through your own `kubectl` and kubeconfig (namespaces → pods → containers → files), with upload, download, preview and local editing. Open a `kubectl exec` shell, follow logs or forward a port in your terminal. Containers need a `sh` shell (GNU or BusyBox).
- 🚦 **Labels and confirmations**: give a connection a colored label such as `prod`, shown in the sidebar and above its files. Orbit can also ask before it uploads, copies or edits files there.
- 🗂️ **Organized connections**: group them into collapsible folders, duplicate them, import them from `~/.ssh/config`, or export and import them as JSON without secrets.
- 🌐 **Shared profiles**: read connections from JSON files, for example in a Git repository your team clones. See [Shared Profiles](#-shared-profiles).
- 🔒 **Secrets in the OS keyring**: passwords, passphrases and secret keys go to the macOS Keychain, Windows Credential Manager or the Secret Service on Linux (GNOME Keyring, KWallet, KeePassXC). Never in plain text on disk.

### Files and transfers

- 🖱️ **Drag & drop**: between the local and remote panes, or from Finder, Windows Explorer and Linux file managers.
- ⚡ **Streaming transfers**: files and whole folders are streamed without being loaded into RAM, 8 at a time by default (adjustable from 1 to 10). Pause, resume and retry them; interrupted SFTP and S3 transfers pick up where they stopped, while Kubernetes ones start the file again. On a name conflict, replace, skip or keep both.
- 👁️ **Quick Look**: preview source code, JSON, YAML, Markdown, logs and other text files without saving them locally (first 2 MB), and images up to 32 MB (JPEG, PNG, WebP, GIF, SVG... and HEIC on macOS).
- ✏️ **Edit locally**: open a remote file in your system text editor, or in the one chosen in the settings (VS Code, Zed, Sublime Text...). Every save is uploaded back, with conflict detection if the server copy changed meanwhile. The local copy lives in a private cache folder and is deleted when you finish, disconnect or quit. Not available in sudo mode.
- 🏷️ **Permissions and ownership**: change modes (grid or octal, including SUID, SGID and sticky bits), owner and group, recursively if needed.
- 📂 **File operations**: create, rename, copy, duplicate and delete files and folders, or compute the size of a folder. S3 copies run server-side.
- 💻 **Open in terminal**: start an SSH session in the current remote folder, in your usual terminal app.

### Application

- 🪟 **Native look**: translucent sidebar on macOS, frameless window on Windows, GTK decorations on Linux. Light, dark or system theme.
- 🌍 **English and French**: follows the system language, or the one chosen in the settings.
- ⚙️ **Settings window**: theme, language, text editor, log files, global proxy, action history and updates in one place.
- 🕘 **Action history** (opt-in): keeps the last 10 to 1000 actions (100 by default) with their outcome and the files that failed. Retry failed files or copy a report for a bug. Stored locally only, never with secrets.
- 🔄 **In-app updates**: signed updates installed from within Orbit, which you can postpone or skip.

### Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Space` | Quick Look |
| `↑` / `↓` | Select the previous / next item |
| `Enter` | Open a folder, or preview a file |
| `F2` | Rename |
| `Delete` or `Backspace` | Delete (asks for confirmation) |
| `Cmd/Ctrl + C`, `Cmd/Ctrl + V` | Copy, paste |
| `Cmd/Ctrl + D` | Duplicate |
| `Cmd/Ctrl + F` | Filter the current folder |
| `Cmd/Ctrl + B` | Toggle the dual pane |
| `Cmd/Ctrl + ,` | Settings |
| `Escape` | Cancel a drag, clear the filter or close Quick Look |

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
      "label": "prod",
      "labelColor": "red",
      "confirmChanges": true,
      "authType": "key",
      "keyPath": "~/.ssh/${env:ORBIT_SSH_KEY}"
    }
  ]
}
```

- `id` must be stable: local customisations and keyring secrets are attached to it.
- `${USER}` and `${env:NAME}` are resolved on each machine; unresolved variables are reported.
- `label` (up to 16 characters) is shown next to the connection, in the `labelColor`: `red`, `orange`, `green`, `blue`, `purple` or `gray`. `confirmChanges` makes Orbit ask before uploading, copying or editing files. Older versions ignore these three fields.
- Each user can **customise** a shared profile (*Customize...*): name, username, auth method, key path, agent socket, sudo, S3 access key, folder, label, confirmation before changes. Only the differences are stored locally in `overrides.json` (app config directory); *Reset* drops them. Host, port, endpoint, bastion and proxy stay owned by the shared file.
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

With [WinGet](https://learn.microsoft.com/windows/package-manager/winget/):

```powershell
winget install Matryt.Orbit
```

A new version can take a few days to reach WinGet, because each one is reviewed there. Orbit's in-app updates do not depend on it.

Or with the installer:

1. Download the Windows installer (`Orbit_x.x.x_x64-setup.exe`).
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
  * Windows (PowerShell): `Get-FileHash Orbit_*_x64-setup.exe -Algorithm SHA256`
* **GitHub Artifact Attestation**: Verify the binary was built by the official CI:
  ```bash
  gh attestation verify Orbit_* --owner matryt
  ```

---

## 🐞 Logs & Bug Reports

Since v0.8.0, Orbit writes its errors to log files on your computer. **Nothing is ever sent automatically.** Open their folder from *Settings → General → Open the log folder*, or directly if Orbit does not start:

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

    subgraph Backend ["Backend (Rust)"]
        Trait["StorageProvider Trait"]
        S3["aws-sdk-s3 (Multipart & Custom Endpoints)"]
        SFTP["russh & russh-sftp (SSH Pure Rust)"]
        K8s["kubectl (Kubernetes containers)"]
        Keyring["keyring-rs (macOS Keychain / Windows Credential / Secret Service)"]
    end

    UI --> Commands
    Commands --> Trait
    Commands --> Keyring
    Trait --> S3
    Trait --> SFTP
    Trait --> K8s
    S3 --> Channels
    SFTP --> Channels
    K8s --> Channels
    Channels --> Store
```

- **Frontend**: Tauri v2, React 19, TypeScript, Vite, Tailwind CSS, Lucide Icons, Zustand, i18next.
- **Backend**: Rust 2024 edition, Tokio async runtime, `aws-sdk-s3`, `russh` / `russh-sftp`, `kubectl` (run as a subprocess), `keyring-rs`, `window-vibrancy`.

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
# Type check, build and test the frontend
npm run build
npm test

# Check Rust formatting and lints, then run the tests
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

## 🎯 Project Philosophy

Orbit is developed as an open-source project to solve the daily frustration of slow, outdated file transfer clients.

- **Built for my own needs first**: I add what I use, and I'm open to ideas I don't need today but could see myself using one day, or that make Orbit genuinely better. What I won't take on is maintaining something niche I would never touch, like WebDAV. If that is what you need, the MIT license lets you fork Orbit and add it.
- **Zero Feature Creep**: Orbit focuses strictly on being fast, beautiful, and rock-solid for SFTP, S3 and Kubernetes containers. We intentionally avoid legacy protocols (FTP, WebDAV, etc.).
- **Pull Requests Welcome**: Contributions that fix bugs, improve performance, or refine UX are warmly welcomed! Please open an issue first to discuss substantial additions. Suggestions are open too, as long as they fit a simple, fast tool.

See the [changelog](CHANGELOG.md) (in French) for what each version brought and what is coming in the next one.

---

## 🔐 Privacy

Orbit has no telemetry, account or server of its own. See the [Privacy Policy](PRIVACY.md) for what is stored on your computer, what is sent to the services you connect to, and how to delete it.

---

## 📄 License

Distributed under the **MIT License**. See `LICENSE` for more information.
