# Linedesk app for iOS and Android

How the web, mobile and desktop apps fit together: [docs/apps.md](../../docs/apps.md).

A native shell around the web app (Capacitor). The app opens the server's own pages (`server.url` in
`capacitor.config.ts`, default Linedesk Cloud), so the session, sync and every update come from the server as on the
web. The native parts are called by the web app when it runs in here (`apps/web/src/native/mobile` and `sign-in`):

- Sign-in with a provider (Google, Apple, Microsoft, GitHub, single sign-on) runs in the system's sign-in browser
  (iOS `ASWebAuthenticationSession`, Android Custom Tabs: `LinedeskAuthPlugin`) and the session comes back to the app
  with a one-use code and PKCE on the server's own https address, which only the app receives
  (`apps/api/src/app-sign-in.ts`). Google refuses sign-ins inside an app's web view. iOS 17.4 or later.
- Links to the server's start page (emails) and the sign-in hand-back open the app: universal links and app links, from
  `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` (`apps/api/src/app-links.ts`).
- Status bar, splash screen, the Android back button, the keyboard.
- No buying in the app: the web app hides every purchase step inside it (store rules).

## Build

```sh
pnpm install
cd apps/mobile
LINEDESK_APP_URL=https://your.server pnpm exec cap sync   # default: https://app.linedesk.ai
pnpm exec cap open ios        # Xcode (macOS)
cd android && ./gradlew assembleDebug   # JDK 21 and the Android SDK
```

Your own server needs its app named in `.env` (`MOBILE_IOS_APP_IDS`, `MOBILE_ANDROID_APP`) for links to open the app,
and your own bundle ID, team and keys in the iOS and Android projects. Icons and splash screens come from `brand/`
(`pnpm assets`, `@capacitor/assets`).

## Run against your dev stack

Follow the [development setup](../../CONTRIBUTING.md#set-up) and leave `pnpm dev` running. Check that
`http://localhost:5173` opens on your computer. In a second terminal, run the commands for your platform from `apps/mobile`.

**Android emulator.** Use JDK 21 and Android SDK Platform 36. Set `ANDROID_HOME` to your SDK directory and add
`$ANDROID_HOME/platform-tools` to your `PATH` for `adb`. Start an emulator and forward its port 5173 to your computer.
Repeat the `adb reverse` command whenever you restart the emulator.

```sh
adb reverse tcp:5173 tcp:5173
LINEDESK_APP_URL=http://localhost:5173 pnpm exec cap sync android
(cd android && ./gradlew installDebug)
```

Open Linedesk on the emulator. The local Android build can sign in without Firebase. To test push notifications,
supply your project's `android/app/google-services.json` before building.

**iOS Simulator (macOS).** The simulator can reach your Mac at `localhost` directly. Add `localhost` to the
`WKAppBoundDomains` array in `ios/App/App/Info.plist` for this run and remove it after testing. Choose an iPhone
simulator when prompted.

```sh
LINEDESK_APP_URL=http://localhost:5173 pnpm exec cap sync ios
pnpm exec cap run ios --scheme App --no-sync
```

Sign in with the email and password printed by `pnpm db:seed` to open the demo inbox. Provider sign-in, iOS universal
links and Android App Links need a public HTTPS address. To use a [local HTTPS address](../../docs/local.md), sync
with that `LINEDESK_APP_URL`, set its host in the Android manifest, iOS associated domains and `WKAppBoundDomains`,
and configure the server's app IDs as described under [Build](#build).
