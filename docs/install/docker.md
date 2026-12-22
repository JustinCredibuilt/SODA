# Install with Docker

One image holds the web app, the scanner and the schedule. It runs as a non-root user with a read-only file system, and keeps its data in a volume mounted at `/data`.

First [register SODA in Entra ID](../entra-setup.md), both SODA Scanner and SODA Portal.

- [On a server](#on-a-server)
- [On AWS](#on-aws)
- [On Kubernetes](#on-kubernetes)

## On a server

These steps are for Linux with Docker Compose. Run them as root.

### 1. Get SODA

Clone the repository to `/opt/soda`.

### 2. Create the scanner's certificate

Follow [step 2 of the Linux guide](linux.md#2-create-the-scanners-certificate). Create `/etc/soda` first with `mkdir -p /etc/soda`.

### 3. Fill in the settings

```bash
cd /opt/soda
cp soda.env.example soda.env
nano soda.env
```

```ini
ENTRA_TENANT_ID=<tenant ID>
ENTRA_PORTAL_CLIENT_ID=<SODA Portal client ID>
GRAPH_CLIENT_ID=<SODA Scanner client ID>
SODA_TENANT_NAME=<contoso>
SODA_SCAN_TIMEZONE=<America/Edmonton>
```

Containers use UTC unless you set the time zone. To scan automatically, add a [schedule](../configuration.md#scheduled-scans).

### 4. Start it as a service

`soda-docker.service` decrypts the certificate into memory at startup and starts SODA with it, so the key is never written to disk unencrypted.

```bash
cp deploy/server/soda-docker.service /etc/systemd/system/
systemctl edit soda-docker
```

In the editor, add your address:

```ini
[Service]
Environment=COMPOSE_PROFILES=https
Environment=SODA_DOMAIN=soda.example.com
```

```bash
systemctl daemon-reload
systemctl enable --now soda-docker
```

This also starts a web server that gets an HTTPS certificate for that name. The name must point to the server, and ports 80 and 443 must be reachable from the internet. If you have your own web server, leave these two lines out and point it at `http://127.0.0.1:8080`.

### 5. Check it

```bash
export SODA_CERT_FILE=/run/soda/scanner.pem
docker compose exec soda /nodejs/bin/node cli.mjs doctor --connect
```

Add the address to SODA Portal's [redirect URIs](../entra-setup.md#redirect-uris), open it, and [run the first scan](../using-soda.md#scanning).

## On AWS

Use an EC2 instance such as `t3.medium` with an encrypted EBS disk, and the steps above with these changes:

1. Create the certificate on any trusted Linux computer. Store the certificate and key together, as PEM text, in **Secrets Manager** under the name `soda/scanner`.
2. Give the instance a role that allows `secretsmanager:GetSecretValue` on that secret only, and install the AWS CLI.
3. In `soda-docker.service`, comment out the `systemd-creds` line and use the AWS line below it.

Fargate and ECS services aren't suitable. They delete a task's disk when the task stops, and SODA's database isn't safe on EFS.

## On Kubernetes

- Run **one** replica, with the `Recreate` strategy.
- Mount a block-storage volume at `/data`, writable by user 65532. Don't use a network file share.
- Mount the certificate and key from a Secret, and set `SODA_SCANNER_AUTH=certificate` and `SODA_CERT_PATH` to its path.
- Pass the other settings as environment variables.
- Use `/healthz` for liveness and `/readyz` for readiness, on port 8080.
