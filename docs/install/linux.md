# Install on Linux

Runs SODA as a systemd service, without Docker. It needs systemd 250 or later, for example Ubuntu 24.04, Debian 12 or RHEL 9.

First [register SODA in Entra ID](../entra-setup.md), both SODA Scanner and SODA Portal. You also need a DNS name such as `soda.example.com`.

Run the commands as root.

## 1. Install the program

Download `soda-<version>-linux-x64.tar.gz` from the repository's **Releases** page, or [build it](../dev/contributing.md#packages). It includes everything it needs.

```bash
useradd --system --home /var/lib/soda --shell /usr/sbin/nologin soda
mkdir -p /opt/soda /etc/soda
tar xzf soda-*-linux-x64.tar.gz -C /opt/soda --strip-components=1
```

## 2. Create the scanner's certificate

This makes the key in memory and saves it encrypted for this machine, using its TPM if there is one:

```bash
cd /dev/shm && umask 077
openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=SODA Scanner ($(hostname))" -keyout soda.key -out soda.crt
cat soda.crt soda.key | systemd-creds encrypt --name=scanner.pem - /etc/soda/scanner.pem.cred
cp soda.crt /root/soda-scanner.crt
rm soda.key soda.crt
umask 022
```

In Entra, upload `/root/soda-scanner.crt` under **SODA Scanner → Certificates & secrets → Certificates**. It's the public half and isn't secret.

## 3. Fill in the settings

```bash
cp /opt/soda/app/soda.env.example /etc/soda/soda.env
chmod 644 /etc/soda/soda.env
nano /etc/soda/soda.env
```

```ini
ENTRA_TENANT_ID=<tenant ID>
ENTRA_PORTAL_CLIENT_ID=<SODA Portal client ID>
GRAPH_CLIENT_ID=<SODA Scanner client ID>
SODA_TENANT_NAME=<contoso>
```

The service sets the scanner's sign-in itself, so leave `SODA_SCANNER_AUTH` as it is. To scan automatically, add a [schedule](../configuration.md#scheduled-scans).

## 4. Check the settings

This signs in to Microsoft 365 and names any permission that's missing. The key is decrypted into memory only for the check.

```bash
(umask 077 && systemd-creds decrypt --name=scanner.pem /etc/soda/scanner.pem.cred /run/soda-check.pem)
SODA_HOME=$(mktemp -d) SODA_ENV_FILE=/etc/soda/soda.env SODA_SCANNER_AUTH=certificate \
  SODA_CERT_PATH=/run/soda-check.pem /opt/soda/soda doctor --connect
rm /run/soda-check.pem
```

It's normal for it to say there's no scan yet.

## 5. Start the service

```bash
cp /opt/soda/soda.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now soda
journalctl -u soda -f
```

The log should say `listening`. The data folder is `/var/lib/soda`.

## 6. Add HTTPS

SODA listens only on `127.0.0.1:8080`. Put a web server in front of it. With [Caddy](https://caddyserver.com), the whole `/etc/caddy/Caddyfile` is:

```
soda.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

Add the address to SODA Portal's [redirect URIs](../entra-setup.md#redirect-uris), open it, and [run the first scan](../using-soda.md#scanning).
