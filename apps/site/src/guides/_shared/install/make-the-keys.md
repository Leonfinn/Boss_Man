```sh Run in the boss-man folder
docker compose --env-file images.env -f docker-compose.images.yml run --rm setup
```

This writes the master key and a **one-time setup code** into a storage area Docker keeps for them (a Docker volume) called `config`, and the database password into one called `db-secret`. It also prints the one-time setup code in your terminal. Note it down for the "Create owner account" page. Once your owner account exists, the setup code stops working. It is safe to run again: it never replaces a file that exists, and it prints the same code.

**Back up the master key and the database password**, and keep the copies off this machine. Without the master key, Boss Man cannot read your stored secrets again. Without the database password, the server cannot reach its database. Run these two in the same folder (they use the default project name `boss-man`; not yet run on a real install):

```sh Copy the master key and database password into one file (readable only by you)
(umask 077 && docker run --rm -v boss-man_config:/from/config:ro -v boss-man_db-secret:/from/db-secret:ro pgvector/pgvector:0.8.7-pg17-bookworm tar czf - -C /from . > boss-man-keys.tgz)
```

The file it makes is readable only by you. The setup step prints a command that does the same at the end.

```sh Copy the database backups into a folder
docker compose --env-file images.env -f docker-compose.images.yml cp backup:/backups/. ./boss-man-backups
```

Boss Man makes a database backup every day by itself (the newest 14 are kept on this machine, so copy them off now and then). Move `boss-man-keys.tgz` and the `boss-man-backups` folder to another machine or disk, and treat the keys file like a password. To restore onto a fresh install, follow "Daily database backup, copy-off and restore" in [`docs/35-install-from-images.md`](@repo/blob/main/docs/35-install-from-images.md).
