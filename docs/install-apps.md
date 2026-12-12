# Install and hand out the apps

Matatu OS ships five client apps: four browser apps that install as standalone
apps (PWAs) and one Android app for crews. This page covers building them,
putting them online, and getting each one onto a phone or computer.

## 1. What each app is for

| App | Who uses it | Folder | Suggested host |
|---|---|---|---|
| Platform Creator | Matatu OS operator, SACCO onboarding and billing | `release/creator` | `creator.example.com` |
| SACCO Admin | SACCO managers, dispatch, finance | `release/admin` | `admin.example.com` |
| Crew / Driver | Drivers, conductors, turnboys, inspectors | `release/driver` | `driver.example.com` |
| Matatu GO | Passengers | `release/passenger` | `ride.example.com` |
| Driver for Android | Driver handsets, native GPS and offline points | EAS build | Play Store or APK |

The four browser apps are the same installable apps on Windows, Android, iPhone
and iPad. The native Android app exists for reliable background GPS and
SecureStore login on crew handsets.

## 2. Build the release bundles

Run from the repository root:

```powershell
$env:VITE_API_URL="https://api.example.com"
corepack pnpm release:build
```

`release:build` builds the four web apps in order, checks that each bundle has
its manifest, icons, service worker and offline page, then copies them to
`release/<app>`. Keep the `release/` folder for upload only; never edit files
inside it.

`VITE_API_URL` is baked into the JavaScript at build time. If you skip it, the
apps fall back to `https://<page-host>:8080`, which only works if the API
really is reachable on that host and port.

Preview a production bundle locally (secure context, so the service worker and
install card work):

```powershell
corepack pnpm --filter @matatu/passenger exec vite preview
```

## 3. Put the bundles online

Installation and offline launch require HTTPS. Any static host works as long
as it serves `index.html` for unknown paths (SPA fallback); the repository's
reference deployment is one Linux server running Caddy for TLS plus the API.

1. Point DNS for the four hostnames and the API hostname at the server.
2. Copy `deploy/Caddyfile.example` to `/etc/caddy/Caddyfile`, replace every
   `example.com` hostname and the ACME email, and reload Caddy.
3. Upload each bundle to `/srv/matatu-os/apps/<app>/dist`.
4. Run the API with `deploy/matatu-api.service` and
   `deploy/env.production.example` as the environment template.
5. List every web hostname in the API environment:
   `WEB_ORIGIN=https://admin.example.com` and
   `ADDITIONAL_WEB_ORIGINS=https://creator.example.com,https://driver.example.com,https://ride.example.com`.
   A missing origin shows up as a CORS error at sign-in.

The five steps above are automated for the reference server:
`sudo bash scripts/server-provision.sh` once, then `sudo bash scripts/deploy.sh`
for every release. See [`docs/server-deploy.md`](server-deploy.md), including the
`--dry-run` preview and rollback steps.

The Caddyfile already sets HSTS, a strict CSP, immutable caching for hashed
assets, and `no-cache` for `sw.js`, `manifest.webmanifest` and `index.html`, so
a new release reaches installed apps on next launch.

## 4. Installing on each platform

Every marketing link and staff invite should point at the HTTPS hostname; the
app itself guides the install.

- **Android (Chrome, Edge, Samsung Internet):** open the URL, tap the
  three-dot menu, choose **Install app** or **Add to Home screen**. The app
  appears in the launcher with its own icon. The in-app **Get the app** card
  shows the **INSTALL** button on this platform when the browser offers it.
- **iPhone / iPad (Safari):** open the URL, tap **Share**, then **Add to Home
  Screen**. iOS never shows an install button, so the in-app card shows these
  steps instead.
- **Windows (Edge or Chrome):** open the URL and choose
  **Apps → Install this site as an app** (Chrome: **Cast, save and share →
  Install page as app**). This creates a Start-menu app with its own window.
  For the local checkouts, `corepack pnpm apps:install` creates the same
  Start-menu entries in a **Matatu OS** folder; each shortcut starts the local
  stack when needed and opens the dashboard in an app window using the
  `MatatuOS-Edge` profile, so the sign-in survives restarts.
- **In-app card:** the sign-in screen and the settings/help section of each app
  show **Get the app** with the correct instructions for the device in use.

### Account access and sign-up

In Matatu GO, choose **Create an account**, enter a Kenyan mobile number, and
verify the SMS code before choosing a name and password. Sign-up requires the
API's Africa's Talking SMS service to be configured; it will not create an
account if a verification message cannot be queued. A verified passenger
number can also set a password for an existing passenger identity.

The SACCO Admin sign-in screen accepts verified sign-up requests with the
applicant's SACCO name and registration. The request creates no workspace
access until the platform Creator approves it; approval creates a BASIC SACCO
workspace. Production requires the Creator to complete an MFA step-up to
approve or reject a request. SMS configuration is required for verification.

Driver and crew accounts remain invite-only: an authorized SACCO operator
issues a staff invite, which the recipient activates in the Driver app. Creator
registration is closed. In staging and production, set `CREATOR_OWNER_PHONE`
in the API environment to the existing platform Creator owner's Kenyan phone
number; startup fails closed if this allowlist is missing. Set the same value
in development to enforce the owner-only login there too. Do not put the
owner's password or verification code in configuration.

Installed apps run in their own window without browser chrome. They still need
the API and database to be online for bookings, tickets and manifests.

## 5. Offline behaviour

The service worker caches the app shell only: the start page, the manifest and
the hashed build assets. If the network drops, a previously opened app still
launches and shows a branded **No connection** page for anything it cannot
serve.

No API response, ticket, manifest, ledger entry or signed-in session is ever
cached by the service worker. Offline data is limited to what the live page
already holds in memory, plus GPS points the driver app has not yet uploaded.
Those points are stored on the device (browser IndexedDB, native AsyncStorage),
capped at 500 per trip, and retried in batches; they are discarded once the
trip completes.

When the shell changes in a way that must invalidate old assets, bump `CACHE`
in `apps/<app>/public/sw.js` (currently `matatu-shell-v3`).

## 6. Native Android app for crews

Prerequisites: a free Expo account, the project registered once, and a public
HTTPS API URL.

```powershell
cd apps/driver-native
npx eas-cli login
npx eas-cli init            # once: links the project and writes extra.eas.projectId
$env:EXPO_PUBLIC_API_URL="https://api.example.com"
corepack pnpm build:apk     # EAS preview profile, produces an installable .apk
```

The build finishes with a download link and a QR code. On a handset, open the
link (or scan the QR) and allow **Install unknown apps** for the browser. The
APK is signed by EAS; keep the keystore EAS generates, because app updates must
use the same one.

- `EXPO_PUBLIC_API_URL` is compiled into the app, so rebuild after changing it.
- The app asks for foreground and background location when a trip starts;
  Android also asks to allow location "all the time". Test on a physical phone.
- GPS points taken without a signal survive app restarts and phone reboots.
  The status pill shows how many points are waiting; they upload when the
  network returns. A trip that ends while offline sends what it can, then
  clears the rest.
- Play Store delivery: `corepack pnpm --filter @matatu/driver-native
  build:android-store` produces an `.aab`, then `npx eas-cli submit`.
- Local development without EAS: `corepack pnpm --filter @matatu/driver-native
  start` and scan the Expo Go QR code.

## 7. Releasing an update

1. Rebuild with `corepack pnpm release:build`.
2. Upload the new `release/<app>` folders over the old ones.
3. Installed web apps pick up the new shell on their next launch; the service
   worker is fetched with `no-cache`.
4. For the native app, bump `version` in `apps/driver-native/app.json` (or use
   the production profile's `autoIncrement`) and run `build:apk` again; hand out
   the new APK or publish to Play.

## 8. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| No **INSTALL** button, only instructions | Must be HTTPS or `localhost`; use Chrome/Edge/Safari directly, not an in-app browser |
| Install card missing entirely | The page is served from a host that strips scripts, or an old cached bundle is running; hard reload once |
| Install prompt never appears on iPhone | Expected: iOS has no install prompt, use **Share → Add to Home Screen** |
| Sign-in fails with a CORS error | Add the exact origin to `WEB_ORIGIN` / `ADDITIONAL_WEB_ORIGINS` and restart the API |
| App opens to **No connection** | The API or network is down; the shell is cached but live data is not |
| Old version keeps loading | `sw.js` or `index.html` is being cached by a proxy; keep the Caddy `no-cache` rules |
| APK installs but cannot reach the API | `EXPO_PUBLIC_API_URL` was wrong at build time; set it and rebuild |

## 9. What only you can supply

Code and configuration are ready; going live still needs items no repository
can provide:

- a domain and a Linux host with ports 80/443 open,
- DNS records for the four web hosts and the API host,
- production M-Pesa Daraja credentials per SACCO,
- an SMS sender/provider account,
- an Expo account for the APK and, if desired, a Play Store listing,
- MFA enrolment for each administrator and a tested backup/restore routine.

The full pre-launch checklist lives in
[production-go-live-checklist.md](production-go-live-checklist.md).
