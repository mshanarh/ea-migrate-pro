# EA Migrate bridge on a new Ubuntu server (Termius)

The bridge is `bridge.py` + `scalper_daemon.py` (FastAPI on port 8000).
On Ubuntu the MetaTrader 5 terminal runs under Wine in a Docker container
named `mt5` (`gmag11/metatrader5_vnc:2.4`), and the bridge talks to it
through `mt5linux` (version 0.1.9, `rpyc` 5.0.1) on port 8001.

## 1. Prepare the server

- Create an Ubuntu 22.04 or 24.04 server (2 GB RAM or more).
- Open these ports in the VPS firewall / cloud security group:
  - `80` and `443` when you use Caddy (HTTPS)
  - `8000` only if you skip Caddy
  - `22` for SSH (Termius connects here)
- Note the server's public IP address.

## 2. Run the installer from Termius

Connect to the server in Termius, then run:

```bash
curl -fsSL https://eamigratepro.vercel.app/bridge/setup-ubuntu.sh -o setup-ubuntu.sh
sudo bash setup-ubuntu.sh --with-mt5-docker --with-caddy
```

What it does:

1. Installs Python, a virtual environment, `fastapi`, `uvicorn`, `rpyc==5.0.1`, `numpy`, and `mt5linux==0.1.9` (with `--no-deps`, because its old `numpy==1.21.4` pin does not build on Python 3.13/3.14).
2. Downloads `bridge.py` and `scalper_daemon.py` to `/opt/ea-migrate-bridge`.
3. Installs Docker and starts the MT5 container (`mt5`, image `gmag11/metatrader5_vnc:2.4`) on ports `3000` (terminal UI) and `8001` (mt5linux). The first start installs MT5 inside the container and takes 5-10 minutes.
4. Installs a systemd service `ea-migrate-bridge` (starts on boot, restarts on failure).
5. Installs Caddy for HTTPS on `https://bridge.<server-ip-with-dashes>.sslip.io`, and serves the MT5 browser desktop on `https://mt5.<server-ip-with-dashes>.sslip.io`.
6. Runs a health check.

Options:

- Without Docker: `sudo bash setup-ubuntu.sh --with-caddy`
- Without Caddy: `sudo bash setup-ubuntu.sh --with-mt5-docker`
- Change the bridge key: `sudo MT5_BRIDGE_KEY='your-key' bash setup-ubuntu.sh ...`
  (the default is `my_secret_bridge_key_2026`, the same key the app uses).

## 3. Log in to MetaTrader 5

The container has a browser desktop (KasmVNC) on port 3000, bound to localhost.
Caddy serves it with HTTPS at `https://mt5.<server-ip-with-dashes>.sslip.io`,
so a phone browser is enough (no PC or SSH tunnel needed). Wait 5-10 minutes
after the first start until MT5 finishes installing.

Open `https://mt5.<server-ip-with-dashes>.sslip.io` in your phone browser
(or `http://localhost:3000` through an SSH tunnel on a PC). Tap the desktop
to use MT5. Log in with the VNC user and
password saved on the server in `/opt/ea-migrate-bridge/mt5-vnc-login.txt`
(`cat /opt/ea-migrate-bridge/mt5-vnc-login.txt`). In MT5: finish or close the
first-run account wizard, log in with the broker account, and add every traded
symbol (XAUUSD, BTCUSD, ...) to Market Watch so the terminal downloads history.

## 4. Check the bridge

```bash
curl -H "x-bridge-key: my_secret_bridge_key_2026" http://127.0.0.1:8000/health
```

Expected: `{"status":"online","mt5":"ready","account":...}` (account may be
null before the first login through the app). If it says `down`, wait for the
container to finish installing and check `docker logs mt5`.

```bash
systemctl status ea-migrate-bridge
journalctl -u ea-migrate-bridge -f
```

## 5. Point the app at the new server

In Vercel → Project → Settings → Environment Variables set:

- `VITE_MT5_BRIDGE_URL` = `https://bridge.<server-ip-with-dashes>.sslip.io`
  (the URL printed by the installer)
- `MT5_BRIDGE_URL` = the same URL (used by server functions)
- `MT5_BRIDGE_KEY` = your bridge key (only needed if you changed it)

Then redeploy. The old server used `https://bridge.83-136-253-67.sslip.io`;
if the new server has the same IP, no app change is needed.

## Notes

- The scalper daemon starts when the app calls `/scalper/start`; it runs inside
  the bridge service, so the systemd service keeps it alive.
- State and logs: `/opt/ea-migrate-bridge/scalper.state.json`,
  `bridge.log`, `scalper-events.log`.
- Bridge crash recovery restarts the container with `docker restart mt5`, so
  Docker must stay installed and running.
