# EGIRLZ Community

The Windows desktop app keeps its interface and catalogue images on each participant's computer. The Node.js backend remains on the host computer and provides shared accounts, email verification, administrator settings, and the SQLite database.

## Run the backend on the host computer

Requirements: Node.js 22.13 or newer.

1. Install dependencies with `npm ci`.
2. Copy `.env.example` to `.env`.
3. Configure `ADMIN_EMAIL`, `ADMIN_USERNAME`, and `ADMIN_ACCESS_CODE`. The administrator account must register with this email and login. The access code is an additional server-checked secret, not a replacement for the password.
4. Configure Gmail SMTP so the server can send six-digit verification codes. In the Google Account, enable 2-Step Verification and create an App Password. Put that generated password in `SMTP_PASSWORD` (do not use your regular Google password). Set `SMTP_USER` and `SMTP_FROM` to the same Gmail address, with `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, and `SMTP_SECURE=true`.
5. On Windows, double-click `start-app-host.bat`. It starts the shared backend and a public HTTPS tunnel. Keep the window open while participants use the app.
6. Copy the `Application backend address` printed in the host window. Participants enter this address the first time they launch the app.
7. Register using the configured administrator email and login, choose a unique password, and enter the six-digit code sent to the email address. That account receives administrator rights; other registrations are regular accounts.

Restart the backend after changing `.env`. If Google rejects SMTP authentication, verify the Gmail address and App Password; never share the App Password in chat. Keep `.env` and the `data` directory private and out of source control. The SQLite database and uploaded catalogue images are stored under `data`.

The backend listens on port 3000. If Windows Firewall prompts about Node.js, allow private-network access. Otherwise, add a private-profile inbound TCP rule for port 3000 from an elevated PowerShell:

```powershell
New-NetFirewallRule -DisplayName "EGIRLZ backend (LAN)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3000 -Profile Private
```

The free tunnel address can change when restarted, and is only available while the host computer and launcher window stay on. Participants must update their app connection setting after its address changes. Do not expose the backend with router port-forwarding.

## Build and run the Windows app

1. Install dependencies with `npm ci`.
2. Run the app locally with `npm run desktop`.
3. On first launch, enter the backend's public HTTPS address. The app saves this setting for the current Windows user. Press `Ctrl+,` later to change the address.
4. Build a Windows installer with `npm run dist:win`. The installer is written to `src-tauri/target/release/bundle/nsis`.

The desktop app uses Tauri 2. Install Rust stable and the Microsoft C++ Build Tools with the Windows 10/11 SDK to build locally. The app bundles the interface and catalogue pictures. Each participant installs the Tauri Windows app; all participants must enter the same backend address to share accounts and saved settings. The backend host must remain on and reachable. A temporary tunnel address may change when the tunnel restarts, so update the app's connection setting when that happens.

Administrator access is checked by the backend for every admin API request. Hiding or guessing an app screen does not grant administrator access.

## GitHub Releases and automatic updates

The first Tauri release must be installed manually; the previous Electron installer cannot update itself into Tauri. Uninstall the Electron app from Windows Settings before installing Tauri. The new app reuses its saved server address when that setting is still present. After that, the app checks GitHub Releases on startup and every six hours, shows an in-app update prompt, and installs the signed update when the user clicks it.

Before publishing:

1. Generate a Tauri updater signing key locally in PowerShell: `New-Item -ItemType Directory -Force "$env:USERPROFILE\.tauri"` followed by `npm run tauri -- signer generate --ci -w "$env:USERPROFILE\.tauri\egirlz-updater.key"`. This creates an unpassworded private key; protect that file and never share it in chat or commit it.
2. Put the generated public key in `src-tauri/tauri.conf.json` as `plugins.updater.pubkey`.
3. In the GitHub repository, open **Settings → Secrets and variables → Actions** and add `TAURI_SIGNING_PRIVATE_KEY` with the full private key. Add `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` only if you protected the key with a password.
4. Increment the version in `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json` together.
5. Push a version tag, for example `v2.0.0`. GitHub Actions builds the NSIS installer, signs updater artifacts, publishes a GitHub Release, and uploads `latest.json`.

The updater verifies the release signature before installation. The public signing key is safe to commit; never commit the private signing key. GitHub Actions must have permission to create releases in the repository.
