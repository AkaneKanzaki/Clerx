# Clerx agent guide

> This is a runbook for a coding agent, not an executable file. The executable installer is `deploy/install.sh`.

Clerx is a shared training-payment tracker and certificate generator:

- `web` — Astro/Svelte UI, internal API proxy, dashboards.
- `data-service` — Node/Express shared DuckDB service on port 4000.
- `packages/shared` — shared Zod request/response contracts.

Certificates and spreadsheet preparation run in the browser. Do not move that work back to the server.

## Environment check first

If the host is Windows or this is the development laptop, do **not** run the Debian installer. Use the development commands near the end of this file.

If the host is Debian and the user asks to deploy or update the shared server, follow the deployment runbook below.

## Deploy on Debian

### 1. Ask only what cannot be discovered

Ask the user for:

1. The exact URL teammates will open, for example `http://192.168.1.10:8080`.

Clerx has **no login**. Run it only on a trusted network or behind a VPN.

Confirm the host:

```bash
cat /etc/os-release
id
getent hosts "$(hostname)"
```

The script requires root, Debian, and Node.js 24 or newer. It installs missing packages itself.

### 2. Put the project on the server

The project may be extracted anywhere, but the running copy must be `/opt/clerx`. The installer copies the current tree there when needed. Never copy Windows `node_modules`, `target`, or `dist` directories.

If transferring from a laptop, create and send an archive from the project root:

```bash
git ls-files -z --cached --others --exclude-standard | tar --null -czf ../Clerx-deploy.tar.gz -T -
scp ../Clerx-deploy.tar.gz SERVER_USER@SERVER_IP:/tmp/
```

On the server:

```bash
mkdir -p /tmp/clerx-transfer
tar -xzf /tmp/clerx-deploy.tar.gz -C /tmp/clerx-transfer
```

### 3. Run the installer

```bash
cd /tmp/clerx-transfer
sudo bash deploy/install.sh --origin "http://192.168.1.10:8080"
```

Replace the origin with the address the user confirmed. If the project is already at `/opt/clerx`, run the script there instead.

The installer is idempotent and safe to rerun. It:

- installs Debian packages and Node.js 24;
- creates the `clerx` service account and `/var/lib/clerx`;
- copies source to `/opt/clerx`, excluding dependencies, builds, databases, and `.env` files;
- installs Node dependencies and builds the web app;
- preserves existing `/etc/clerx/*.env` values except the origin and data directory;
- preserves the DuckDB database, settings, versions, backups, and audit log;
- installs and starts `clerx-data`, `clerx-web`, and Caddy on port 8080;
- creates no accounts because there is no login.

### 4. Verify the deployment

```bash
systemctl is-active clerx-data clerx-web caddy
curl -s -o /dev/null -w 'data=%{http_code}\n' http://127.0.0.1:4000/health
curl -s -o /dev/null -w 'web=%{http_code}\n' http://127.0.0.1:3000/dashboard.web
ss -ltn | grep -E ':(3000|4000|8080)'
journalctl -u clerx-data -u clerx-web -u caddy --since '10 minutes ago' --no-pager
```

Expected:

- all three services are `active`;
- both URLs return `200`;
- ports 3000 and 4000 listen on `127.0.0.1` only; Caddy listens on `0.0.0.0:8080`;
- no service errors in the journal.

Then open the confirmed URL from another computer. No login is required; anyone who can reach port 8080 has full access, so keep the server on a trusted network or behind a VPN such as Tailscale.

### 5. Report to the user

Report:

- the team URL;
- that there is no login;
- that ports 3000 and 4000 are not exposed;
- any failed check with the exact journal line.

Do not claim success without the service and HTTP checks.

## Updates

Rerun the installer after transferring new source:

```bash
cd /tmp/clerx-transfer
sudo bash deploy/install.sh --origin "http://192.168.1.10:8080"
```

The installer stops services while replacing code, preserves `/var/lib/clerx` and `/etc/clerx`, rebuilds, and restarts. Do not delete `/var/lib/clerx` to troubleshoot; it contains the live database and backups.

## Local development

Windows laptop or any development machine:

```bash
npm ci --prefix packages/shared
npm ci --prefix web
npm ci --prefix data-service

# terminal 1
cd data-service
DATA_DIR=./data PORT=4000 APP_ORIGIN=http://127.0.0.1:3000 npm start

# terminal 2
cd web
DATA_SERVICE_URL=http://127.0.0.1:4000 npm run dev
```

Verification:

```bash
cd data-service
npm run typecheck
npm test

cd ../web
npm run check
npm test
npm run build
```


## Operational constraints

- One writer only: run a single data-service process against each DuckDB database directory.
- Keep `clerx-data` and `clerx-web` bound to `127.0.0.1`; Caddy is the public entry point.
- Server memory is limited for the 8 GB HDD machine: DuckDB uses 1 GB and two threads; imports/exports are queued.
- Browser workloads are intentional: certificates, PDF/PNG/ZIP creation, spreadsheet preview, and XLSX-to-CSV preparation.
- Limits: 25 MiB per browser spreadsheet, 100 MiB per upload, 1 GiB total staged work; retention is 24 hours.
- Backups created in Settings live under `/var/lib/clerx/backups`. Copy them to another disk; local backups do not survive disk failure.
- Plain HTTP is only for a trusted LAN. If access leaves it, restrict access with a VPN such as Tailscale.

## Agent safety rules

- Do not print local environment files or secrets into chat.
- Do not overwrite or delete `/var/lib/clerx`, `/etc/clerx`, or user changes in the repository.
- Do not expose ports 3000/4000, enable a firewall rule that can lock out SSH, or change unrelated Caddy sites.
- Do not bypass `caddy validate` or a failed systemd start; diagnose with the journal.
- Do not commit or push unless the user asks.
