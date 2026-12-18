# SyncDo — Cross-Device To-Do List (HTML, CSS & JS)

A lightweight, pure **HTML / CSS / JavaScript** To-Do list where you can **create, edit, close, reopen, and delete tasks from any device**, with automatic offline queuing and conflict-free cross-device sync.

## Files

- `index.html` — Responsive app layout, task composer, edit modal, and Cross-Device Sync setup modal.
- `styles.css` — Light & dark theme styling, mobile-friendly layout, status badges, and modals.
- `app.js` — Task state, per-task last-write-wins merge engine, `localStorage` + `BroadcastChannel` tab sync, and cloud sync drivers.

## Quick Start

1. Open `index.html` in your browser (or host the folder on GitHub Pages, Netlify, Vercel, or any static web server so your phone and laptop can open the same URL).
2. Create tasks using the top bar, and click the checkbox or **Close** button to close tasks (or filter by **Open** / **Closed**).

## How to Sync Across Devices (Phone ↔ Laptop)

Click **Sync Setup** in the top-right corner and pick one of the built-in sync modes:

### Option 1: Firebase Realtime Database (Instant ~1s Live Push)
1. Create a free Firebase project and enable **Realtime Database**.
2. Copy your database URL (e.g., `https://your-project-default-rtdb.firebaseio.com`).
3. In **Sync Setup**, choose **Firebase Realtime DB**, paste your URL, enter (or generate) a **Sync Room Code**, and click **Save & Connect**.
4. Click **Copy Pairing Link** and open that link on your phone/other browser (or enter the same URL & Room Code).
   - Uses REST `PATCH` + Server-Sent Events (`EventSource`), so creating or closing a task on one device updates all other connected devices automatically.

### Option 2: GitHub Gist (Private Cloud Sync)
1. Generate a GitHub Personal Access Token with the **`gist`** scope.
2. In **Sync Setup**, choose **GitHub Gist**, paste your token, and click **Create Sync Gist**, then **Save & Connect**.
3. On your other device, choose **GitHub Gist**, enter your token and the same Gist ID (or use **Copy Pairing Link**).

### Option 3: Custom REST / Self-Hosted Server
- Point **Custom REST** to any endpoint returning/accepting JSON `{ "tasks": { ... } }` via `GET` and `PUT` (optionally with an SSE `/events` stream).

## Conflict-Free Merging

Every task stores `updatedAt`, `createdBy`, `closedAt`, `closedBy`, and a `deleted` tombstone. If Device A creates a task while offline and Device B closes another task while offline, syncing merges both changes cleanly without overwriting either device's work.
