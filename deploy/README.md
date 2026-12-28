# Deploy Clerx on Debian

Clerx is a shared browser application with no login. Anyone who can reach its URL can read and change shared data, run imports and exports, and access settings. Use a trusted private network or VPN; do not expose Clerx directly to the public internet.

## Install or update

Transfer the repository to the Debian server or clone it there. From the repository root, run:

```bash
sudo bash deploy/install.sh --origin http://192.168.1.10:8080
```

Replace the example address with the exact URL teammates will open. The installer sets up Node.js 24, the web and data services, systemd units, and Caddy. It preserves the database and configuration when rerun.

For a server without Git access, transfer an archive from the project directory using Git Bash or WSL:

```bash
(git ls-files -z --cached --others --exclude-standard | while IFS= read -r -d '' file; do
  if [[ -e "$file" || -L "$file" ]]; then printf '%s\0' "$file"; fi
done) | tar --null -czf ../Clerx-deploy.tar.gz -T -
scp ../Clerx-deploy.tar.gz SERVER_USER@SERVER_IP:/tmp/
```

On Debian, extract it and run the installer:

```bash
mkdir -p /tmp/clerx-transfer
tar -xzf /tmp/Clerx-deploy.tar.gz -C /tmp/clerx-transfer
cd /tmp/clerx-transfer
sudo bash deploy/install.sh --origin http://192.168.1.10:8080
```

## Verify

```bash
systemctl is-active clerx-data clerx-web caddy
curl -s -o /dev/null -w 'data=%{http_code}\n' http://127.0.0.1:4000/health
curl -s -o /dev/null -w 'web=%{http_code}\n' http://127.0.0.1:3000/dashboard.web
ss -ltn | grep -E ':(3000|4000|8080)'
```

All services should be active, both HTTP checks should return `200`, and only Caddy’s port `8080` should be reachable from the team network. The web and data services bind to loopback ports `3000` and `4000`.

Open the configured URL from another team computer. No account or password is required.

## Firewall and HTTPS

Restrict port 8080 to the trusted team network with the Debian firewall. For UFW, replace the example subnet with the actual LAN subnet:

```bash
ufw allow from 192.168.1.0/24 to any port 8080 proto tcp
```

Do not create public forwarding rules for ports 3000 or 4000. If team access leaves the LAN, place the server behind a VPN such as Tailscale. If a team-managed HTTPS endpoint is required, set up a VPN or an independently authenticated reverse proxy in front of Clerx; the app itself has no user authentication.

## Runtime limits and persistent data

- Web service: 1 GiB memory limit.
- Data service: 2 GiB memory limit; DuckDB defaults to 1 GiB and two threads.
- Upload size: 100 MiB; total queued and staged work: 1 GiB.
- Job queue: up to eight waiting jobs; temporary jobs expire after 24 hours.
- Browser spreadsheet selection: 25 MiB maximum per source file.
- Database and local backups: `/var/lib/clerx`.

Copy `/var/lib/clerx` backups to separate storage. Backups on the same HDD do not protect against disk failure. Do not run the desktop app against `/var/lib/clerx` while `clerx-data` is running.

Service logs:

```bash
journalctl -u clerx-data -u clerx-web -u caddy -f
```
