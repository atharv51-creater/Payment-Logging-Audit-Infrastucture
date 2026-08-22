# Deploying AuditPay with Docker + nginx + a domain

Assumes: an Ubuntu/Debian VPS, this project folder already sitting on it
(e.g. `/root/auditpay` or `/home/youruser/auditpay`), and a domain you
control. Run every command below **on the VPS**, over SSH, from inside the
project folder unless noted otherwise.

Architecture: nginx runs directly on the VPS (not in Docker) and terminates
TLS. It reverse-proxies to the app container, which only listens on
`127.0.0.1:3000` -- never exposed to the internet directly. This is the
standard, low-maintenance setup for a single app on one VPS.

---

## 0. Point your domain at the VPS

In your domain registrar / DNS provider, add:

| Type | Host | Value           |
|------|------|-----------------|
| A    | @    | your VPS's IPv4 |
| A    | www  | your VPS's IPv4 |

DNS can take a few minutes to a few hours to propagate. Check with:
```bash
dig +short yourdomain.com
```
Don't move on to the certbot step until this returns your VPS's IP.

---

## 1. Install Docker + Docker Compose

Skip this if `docker --version` and `docker compose version` already work.

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
newgrp docker   # or log out/in -- picks up the group change immediately
docker --version
docker compose version
```

---

## 2. Set up your `.env`

```bash
cp env.example .env
nano .env
```

Fill in your real wallet address/keys as before. Two things to change
specifically **for production**:

```ini
SERVER_URL=https://yourdomain.com
CORS_ORIGIN=https://yourdomain.com
```

`.env` is already excluded from the Docker build context (`.dockerignore`)
and should already be in your VPS's `.gitignore` -- never commit it.

---

## 3. Build the client bundle

**This step is easy to forget, so don't.** `docker compose up -d --build`
(next step) rebuilds the *server* image only. `client/` is excluded from
the Docker build context entirely (see `.dockerignore`), so Docker never
runs `npm install`/`npm run build` in there and has no way to know if it's
stale -- it just copies whatever's already sitting in `public/js/` as-is.

If this is your first deploy, or you've touched anything under
`client/src`, `client/vite.config.js`, or `client/package.json` since your
last deploy, rebuild the bundle now, from the project root:

```bash
cd client
npm install
npm run build          # writes into ../public/js -- that's what Docker ships
cd ..
```

Then confirm it's actually current before moving on:
```bash
npm run check-client-build
```
This exits non-zero and prints exactly what to do if anything in `client/`
is newer than what's in `public/js/` (i.e. you forgot to rebuild, or the
build silently failed). It's read-only, so it's always safe to run.

If you haven't touched `client/` since your last deploy, you can skip the
`npm install && npm run build` and just run the check to confirm.

---

## 4. Build and run the app container

Everything needed is already in the project folder: `Dockerfile`,
`.dockerignore`, and `docker-compose.yml`.

```bash
docker compose up -d --build
```

Check it's healthy:
```bash
docker compose ps
docker compose logs -f app        # Ctrl+C to stop following
curl http://127.0.0.1:3000/health
```

The app is now running, but only reachable from the VPS itself
(`127.0.0.1:3000`) -- that's intentional. nginx is next.

**Redeploying later** (after a `git pull` or file edit on the VPS): if the
change touched `client/`, redo step 3 first. Either way, then:
```bash
npm run check-client-build   # cheap safety net -- catches a forgotten step 3
docker compose up -d --build
```
Data persists across this in the `auditpay-data` volume regardless of
rebuilds.

---

## 5. Install nginx

```bash
sudo apt update
sudo apt install -y nginx
sudo systemctl enable --now nginx
```

Check it's up: visit `http://<your-vps-ip>` in a browser -- you should see
the nginx welcome page.

### Firewall

If you use `ufw`:
```bash
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'   # opens 80 + 443
sudo ufw enable               # if not already enabled
sudo ufw status
```
Don't open port 3000 externally -- it's bound to localhost only, so there's
nothing to open.

---

## 6. Add the site config

A ready-to-use config is already in this repo at
`deploy/nginx/auditpay.conf`. Copy it in and edit the domain:

```bash
sudo cp deploy/nginx/auditpay.conf /etc/nginx/sites-available/auditpay.conf
sudo sed -i 's/yourdomain.com/YOUR-REAL-DOMAIN.com/g' /etc/nginx/sites-available/auditpay.conf
sudo ln -s /etc/nginx/sites-available/auditpay.conf /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default   # remove the default placeholder site
sudo mkdir -p /var/www/html                    # for the certbot challenge later
```

Test and reload:
```bash
sudo nginx -t
sudo systemctl reload nginx
```

Visit `http://yourdomain.com` -- it should now show your app (over plain
HTTP for now).

---

## 7. Get a free TLS certificate (Let's Encrypt via certbot)

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d yourdomain.com -d www.yourdomain.com
```

Certbot will ask for an email (for renewal/expiry notices) and whether to
redirect HTTP to HTTPS -- **choose yes/redirect**. It edits
`/etc/nginx/sites-available/auditpay.conf` in place to add the `443`
server block and the redirect (see
`deploy/nginx/auditpay.ssl-reference.conf` in this repo for roughly what
that looks like afterward).

Verify:
```bash
curl -I https://yourdomain.com
```

### Auto-renewal

Certbot installs a systemd timer automatically. Confirm it's there and
that a renewal would succeed:
```bash
systemctl list-timers | grep certbot
sudo certbot renew --dry-run
```
Nothing further to do -- certs renew themselves before their 90-day
expiry.

---

## 8. (Optional) Layer on hardening

Once step 7 works, you can merge in the extra security headers / gzip
settings shown in `deploy/nginx/auditpay.ssl-reference.conf`:

```bash
sudo nano /etc/nginx/sites-available/auditpay.conf
# paste in the add_header / gzip lines from the reference file
sudo nginx -t && sudo systemctl reload nginx
```

---

## Everyday operations

| Task                          | Command                                          |
|--------------------------------|---------------------------------------------------|
| View app logs                  | `docker compose logs -f app`                       |
| Restart app                    | `docker compose restart app`                       |
| Rebuild after **server** code changes (`src/`, `scripts/`) | `docker compose up -d --build` |
| Rebuild after **client** code changes (`client/`) | step 3, then `docker compose up -d --build` |
| Check the client bundle is current | `npm run check-client-build`                  |
| Stop app                       | `docker compose down`                              |
| Check nginx config validity    | `sudo nginx -t`                                    |
| Reload nginx after edits       | `sudo systemctl reload nginx`                      |
| Tail nginx logs                | `sudo tail -f /var/log/nginx/auditpay.error.log`  |
| Back up the SQLite volume      | see the comment in `docker-compose.yml`            |

## Troubleshooting

- **502 Bad Gateway from nginx** -- the container isn't up or isn't
  healthy. Check `docker compose ps` and `docker compose logs app`.
- **certbot fails the HTTP-01 challenge** -- DNS hasn't propagated yet
  (recheck `dig +short yourdomain.com`), or port 80 isn't open in the
  firewall.
- **CORS errors in the browser console** -- `CORS_ORIGIN` in `.env` doesn't
  match the origin you're loading the app from; update it and
  `docker compose up -d --build`.
- **The site is up but a client-side change/fix doesn't seem to be live** --
  you almost certainly edited `client/` and deployed without redoing step 3
  first; `docker compose up -d --build` silently ships whatever was already
  in `public/js/`, stale or not. Run `npm run check-client-build` to
  confirm, then see step 3.
