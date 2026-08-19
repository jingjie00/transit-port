# Transit Port

Browser-based encrypted handoff app using Firebase Realtime Database only. It supports:

- One password-protected session containing many text/file items.
- A public session directory: users can see all session names and open one with its password.
- A single workspace: create or open a session, then add/open items from the same screen.
- Local/server labels showing what is only in this browser and what is already published to Firebase.
- Firebase temporary storage: encrypted base64 chunks stored in RTDB per item.
- WebRTC live transfer: direct browser-to-browser transfer per item, with Firebase signaling.
- Text display with copy and expand controls.
- Image preview and file download for received files.
- Password-derived AES-GCM encryption before anything leaves the sender browser.

## Setup

1. Create a Firebase project.
2. Enable Realtime Database.
3. The app is already configured for the `transit-port` Firebase project. To use another project, copy `.env.example` to `.env.local` and fill in your Firebase web app values.
4. Publish the rules from `database.rules.json`.
5. Run:

```bash
npm install
npm run dev
```

## Usage

Create a named session with a password, or choose an existing session from **All Sessions** and enter its password. The **Local here** area is for the current browser's draft item. The **Already in server** area lists encrypted items that have been published to Firebase. WebRTC live items are listed on the server too, but the actual bytes still come from the browser labeled as local/live.

## Security model

This is a browser-only app, so there is no trusted server that can verify a password before Firebase reads. The app protects content by encrypting the manifest and chunks in the browser with a key derived from the session password.

Session names and encrypted records are public so the app can display all sessions. Someone can fetch ciphertext from RTDB, but cannot view item names, read text, or rebuild usable files without the password. Use strong passwords for public deployments.

Firebase temporary storage is capped to 20 MB per item in this app to avoid burning through the free RTDB quota. Use WebRTC live mode for larger transfers, but keep both browsers open until completion.
