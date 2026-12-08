```sh Run in the boss-man folder
docker compose --env-file images.env -f docker-compose.images.yml up -d
```

Compose starts the database (`db`), a small web front door (`proxy`) and the `updater`, the part that downloads and starts the rest. The updater then downloads the server, launcher, runner and network-guard images and makes the server and the launcher itself. On the first start this takes a few minutes, which is normal.

Boss Man keeps two copies of its server so it can update without a gap, called blue and green. You will see blue first; green appears after an update.

:::worked
These commands show it running. The first lists the install's containers:

```sh Run in the boss-man folder
docker ps --filter label=com.bossman.install=boss-man --format '{{.Names}}  {{.Status}}'
```

Straight away it shows `boss-man-db-1`, `boss-man-proxy-1` and `boss-man-updater`. Within a few minutes `boss-man-server-blue` and `boss-man-launcher` join them. Each status starts with `Up`. Then this prints a short line of JSON that starts `{"ok":true`:

```sh Run in the boss-man folder
curl -sS http://127.0.0.1:3100/api/health
```

If `boss-man-server-blue` or `boss-man-launcher` has not appeared after 10 minutes, the updater's log says what it is waiting for:

```sh Run in the boss-man folder
docker compose --env-file images.env -f docker-compose.images.yml logs --tail 30 updater
```
:::
