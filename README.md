# Genosub — Task Manager + O2D

Dashboard, All Tasks (delegation + checklist), Approvals and the O2D
(Order to Dispatch) system, with Users / Access and Profile.

## Run
```
npm install
cp .env.example .env   # fill in
npm start              # http://localhost:3000
```

## Environment
See `.env.example`. Minimum to deploy: `NODE_ENV=production` and
`SESSION_SECRET`. With `DB_*` set, the first boot creates the tables from
`schema.sql` and the first admin from `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
O2D orders and uploaded files are stored in MySQL. Google is optional:
`O2D_SHEET_ID` keeps orders in a Google Sheet instead, `DRIVE_FOLDER_ID`
sends uploads to Google Drive (both need `GOOGLE_CREDENTIALS_B64`).

## Files
- `server.js` — Express app + API
- `mysql-db.js` — MySQL pool
- `schema.sql` — tables (run automatically on a fresh database)
- `public/` — `index.html` (login), `app.html` (app), `theme.css` / `theme.js`
