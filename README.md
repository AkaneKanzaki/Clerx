# Clerx

Clerx is a browser-based training-payment tracker and certificate generator for internal teams. The production app runs on a Debian server and is opened by teammates in a web browser.

> **There is no login.** Anyone who can reach Clerx can view and change its data, import and export files, and access settings and backups. Keep it on a trusted private network or behind a VPN; do not expose it directly to the public internet.

## Applications

| Path | Purpose |
| --- | --- |
| [`web`](web/) | Astro and Svelte user interface, dashboards, imports, editing, exports, and browser-based certificate generation. |
| [`data-service`](data-service/) | Node.js and DuckDB service for shared data, validation, versions, audit history, jobs, and backups. |
| [`packages/shared`](packages/shared/) | Zod schemas and TypeScript contracts shared by the web app and data service. |

The browser prepares spreadsheet imports and generates certificates on each teammate’s computer. The data service stores the shared database and queues heavier import, export, and maintenance jobs.

## Features

- Monthly and daily training-payment dashboards, schedules, and broadcast displays.
- CSV, TSV, and XLSX imports with browser preview, header-row selection, column mapping, validation, and replace, append, or upsert modes.
- Shared filtering, row editing, bulk operations, version history, rollback, and audit history.
- CSV and XLSX exports, saved views, configurable analysis metrics, column masking, and DuckDB backups.
- Browser-based certificates from supported spreadsheet, CSV, and text-based PDF inputs, exported as PDF or PNG archives.

## Requirements

- Node.js 24 or newer and npm.
- A current browser with JavaScript, Web Workers, and Canvas support for file preview and certificate generation.
- For the shared deployment: Debian, Caddy, and a trusted LAN or VPN.

## Local development

Run from the repository root. Install the shared package **first** so its `zod` dependency is available beside the shared source files:

```bash
npm ci --prefix packages/shared
npm ci --prefix web
npm ci --prefix data-service
```

Start the data service in the first terminal:

```bash
cd data-service
```

Linux or macOS:

```bash
APP_ORIGIN=http://localhost:3000 npm start
```

Windows PowerShell:

```powershell
$env:APP_ORIGIN = 'http://localhost:3000'
npm start
```

Start the web app in a second terminal:

```bash
cd web
npm run dev
```

Open <http://localhost:3000>. The data service listens on port 4000 and stores local development data under `data-service/data/` by default. Set `DATA_DIR` to use another directory.

## Debian deployment

From the project directory on the Debian server, run:

```bash
sudo bash deploy/install.sh --origin http://192.168.1.10:8080
```

Replace the example address with the exact URL teammates will use. The installer prepares Node.js, installs all three npm packages in the required order, builds the web app, and starts the web app, data service, and Caddy.

See the [deployment guide](deploy/README.md) for transferring the project from a laptop, firewall guidance, verification, updates, and backups. The web and data services bind to loopback; Caddy serves port 8080. Do not open ports 3000 or 4000 to the network.

## Checks

Run these commands from the relevant package directory:

```bash
# Data service
cd data-service
npm run typecheck
npm test

# Web app
cd ../web
npm run check
npm test
npm run build
```

The web test command includes certificate unit tests, browser-import parser tests, and proxy tests.

## Data and resource limits

- Production DuckDB data and backups live under `/var/lib/clerx`.
- Import uploads are limited to 100 MiB each; staged work is limited to 1 GiB in total.
- Expired upload and job files are removed after 24 hours.
- DuckDB is configured for 1 GiB of memory and two threads by default.
- Copy backups to another disk; local backups do not protect against server-disk failure.

## Repository layout

```text
data-service/     Shared Node.js and DuckDB service
web/              Astro/Svelte web app and browser certificate assets
packages/
  shared/         Shared Zod and TypeScript contracts
deploy/           Debian installer, Caddy, and systemd configuration
```
