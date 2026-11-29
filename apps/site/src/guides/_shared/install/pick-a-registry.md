The images are the same in every registry. This setting only decides where Docker downloads them from.

- **GitHub's registry (`ghcr.io`) is the default** and the only one published today. It has no download limit for public images. Leave `images.env` as it is.
- **Docker Hub** is supported by the setting but is not published yet, so it is untested. When it is, you change one line in `images.env`: `BOSSMAN_REGISTRY=docker.io/<namespace>`.

Docker Hub limits anonymous downloads per IP address. If a pull fails with `toomanyrequests`, run `docker login` with a free Docker Hub account and try again, or go back to `ghcr.io`. The digests are the same, so nothing else changes.

The database image, `pgvector/pgvector`, always comes from Docker Hub, so that limit can apply to it even when you use `ghcr.io`. To take it from somewhere else, set `BOSSMAN_DB_IMAGE` in `images.env`.
