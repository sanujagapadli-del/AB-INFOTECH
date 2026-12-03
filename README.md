# Genosub — Task Manager + O2D + Leads CRM

Dashboard, All Tasks (delegation + checklist), Approvals, the O2D
(Order to Dispatch) system and a Leads CRM, with Users / Access and Profile.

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

## Leads CRM
IndiaMART and Meta (Facebook / Instagram lead ads) leads in one list, worked
like NeoDove: campaigns with stages, an agent per lead, click-to-call with the
call result logged, follow-ups, dashboard and call reports.

- API keys are entered in the app: **Leads CRM → Settings** (admin). They are
  stored encrypted with `SESSION_SECRET` — changing that secret means entering
  the keys again.
- IndiaMART: CRM key (Pull API). One fetch per 5 minutes, at most 7 days back.
- Meta: Page ID + a long-lived Page access token with `leads_retrieval`,
  `pages_show_list`, `pages_read_engagement`, `pages_manage_ads`.
- New leads are fetched every 10 minutes by default (Settings), or with
  **Fetch leads**. On Vercel there is no timer — use the button.
- Access (Users → Access → Leads CRM): `crm` = own leads only,
  `crm-all` = every lead + assign + fetch. Admin also gets Settings.
- A phone number already in the CRM is never doubled: the new enquiry is added
  to that lead's timeline instead.

## Files
- `server.js` — Express app + API
- `crm.js` — Leads CRM API (mounted by server.js); `public/crm.js` + `public/crm.css` its screens
- `mysql-db.js` — MySQL pool
- `schema.sql` — tables (run automatically on a fresh database)
- `public/` — `index.html` (login), `app.html` (app), `theme.css` / `theme.js`
