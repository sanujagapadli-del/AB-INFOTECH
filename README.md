# AB INFOTECH — Task Manager + O2D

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
O2D orders live in a Google Sheet (`O2D_SHEET_ID` + `GOOGLE_CREDENTIALS_B64`);
without them the O2D pages simply stay empty.

## Files
- `server.js` — Express app + API
- `mysql-db.js` — MySQL pool
- `schema.sql` — tables (run automatically on a fresh database)
- `public/` — `index.html` (login), `app.html` (app), `theme.css` / `theme.js`
