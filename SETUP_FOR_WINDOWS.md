# StockFlow local setup (Windows 10/11 + VS Code)

Everything runs locally. No AWS account, paid hosting, or cloud database is needed.

## You need to do these steps

1. Install **Node.js 20 LTS or newer**, **Git**, and **Docker Desktop** (WSL2 backend). Start Docker Desktop.
2. Open this folder in VS Code.
3. In the VS Code terminal (PowerShell), start PostgreSQL:

   ```powershell
   docker compose up -d
   ```

4. Configure the backend:

   ```powershell
   cd server
   Copy-Item .env.example .env
   ```

   Open `server/.env`. Keep the local `DATABASE_URL` as provided. Replace both JWT secrets with different random values. Generate values with:

   ```powershell
   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
   ```

   Run it twice and paste the two outputs into `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET`.

5. Install and initialize the backend:

   ```powershell
   npm install
   npm run prisma:generate
   npm run prisma:migrate
   npm run seed
   npm run dev
   ```

   Keep this terminal open. API health check: `http://localhost:4000/health`.

6. Open a **second** VS Code terminal and configure the frontend:

   ```powershell
   cd client
   Copy-Item .env.example .env
   npm install
   npm run dev
   ```

   Open the localhost URL printed by Vite (normally `http://localhost:5173`).

## Demo login

- Email: `admin@stockflow.dev`
- Password: `Password123!`

This is a local demo account only. Never use this password in a public deployment.

## Validate the concurrency upgrade

Use a disposable local database/product. Login, copy the access token from the login response, and run the API smoke test from a third terminal:

```powershell
cd server
$env:API_URL='http://localhost:4000/api/v1'
$env:ACCESS_TOKEN='paste-access-token-here'
$env:PRODUCT_ID='1'
$env:REQUESTS='20'
node scripts/concurrency-smoke.mjs
```

The test attempts simultaneous one-unit sales. It must print `PASS: no overselling detected.` The script creates real test orders and reduces stock, so use demo data or reset the local database afterward.

## If something fails

- `docker` is not recognized: install/start Docker Desktop, then reopen VS Code.
- Port `5432` is busy: stop the other local PostgreSQL service or change the host port in `docker-compose.yml` and update `DATABASE_URL` accordingly.
- Prisma says the database is not ready: wait a few seconds after `docker compose up -d`, then retry.
- Login fails: check that `npm run seed` completed and the backend is still running.

## What I still need from you

You only need to step in for local setup (install/start Docker Desktop, paste your two locally generated JWT secrets into `.env`, and run the commands). **Do not send me your `.env`, passwords, JWT secrets, access tokens, or any other credentials.** If a command shows an error, send me the error text or a screenshot with secrets hidden.
