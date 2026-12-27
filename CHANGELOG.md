# Changelog

## v0.4.3 — 2026-12-27

HMS can now show when the attendance device connects and disconnects.

### Features

- The app tells HMS when it connects to, loses, or disconnects from the device, so the HMS Punch Log can show it

## v0.4.2 — 2026-12-21

Windows installers are back: v0.4.0 and v0.4.1 were released for macOS only.

### Fixes

- On Windows, the app no longer briefly reports the device as connected right after the connection drops (this also stopped the Windows installers from building)

## v0.4.1 — 2026-12-21

New app icon: a fingerprint with a check mark, used for the app, the installers, the dock or taskbar, and the system tray.

## v0.4.0 — 2026-12-21

A much steadier device connection, automatic syncing, and tools to load employees and check HMS from the app.

### Features

- The connection to the device is watched all the time: a dropped link is noticed within seconds and the app reconnects on its own, then syncs once to pick up punches made while it was down
- Auto sync in Settings: turn it on or off and choose how often stored punches are sent to HMS (1 to 1440 minutes)
- Punches HMS could not accept are kept and sent again automatically, starting 5 seconds later
- **Test webhook** on the Device tab tells you whether HMS is up, whether it accepts the secret, and what is wrong if not
- **Load from HMS** on the Users tab adds HMS employees to the device and corrects names; it never deletes anyone, and fingerprints are kept
- The app tells HMS which employees have a fingerprint or card on the device, so HMS can show it
- Optional employee list URL; by default it is taken from the webhook URL
- Attendance log rows show the employee's name, whether the punch reached HMS, and the state chosen on the device (Check-in, Check-out, Break, Overtime)
- System log in Settings records connects, disconnects, sync results and every failure, stored on this computer
- Device settings are locked; unlock them from Settings with a short PIN for 2 minutes
- Buttons show icons and a spinner while they work

### Fixes

- The app no longer reports "connected" after the device has silently dropped the link
- Large attendance downloads are no longer cut short by live punches arriving at the same time
- A punch that was waiting to be sent now turns to "Sent to HMS" as soon as it is delivered
- The Users table no longer overlaps its action buttons

## v0.3.0 — 2026-07-16

Auto-connect and attendance sync on startup, richer user management, and a demo mode for trying the app without a device.

### Features

- On launch, the app auto-connects to your saved device and syncs attendance when a webhook is configured, so previous punches show up without a manual sync
- Attendance log keeps history across machines and sessions, and shows new punches as they arrive
- Users can be synced to the portal one at a time; conflicts (same ID / different name, or same name / different ID) ask which side to keep so both end up matching
- Fingerprint and card icons appear beside a user’s name when those credentials are stored
- Optional User ID editing when updating a user
- Demo mode (toggle in code) seeds sample users and punches from Settings, with simulate attendance and full demo user CRUD
- Settings shows the app version in the bottom corner

### Fixes

- Role select and form labels render correctly (border and required asterisks stay inline)
- Rows-per-page control no longer clips page-size numbers
- Punch history sheet is wider so the full table and actions are visible

## v0.2.0 — 2026-07-16

Launch at login with tray-first startup, a Settings tab, and clearer punch labels.

### Features

- The app can start automatically when you sign in to your computer, and can open in the system tray by default so it stays out of the way
- A system tray icon lets you show the window or quit; closing the window keeps the app running in the tray
- New **Settings** tab to turn launch-at-login and start-in-tray on or off
- Punch history and forwarded attendance events show as **punched** instead of check-in / check-out (your backend still decides check-in vs check-out)

### Fixes

- Opening the UI in a normal browser tab now explains that you need the desktop app window
- Status messages and action buttons no longer sit flush against each other
