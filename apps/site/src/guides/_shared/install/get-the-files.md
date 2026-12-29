Find the newest release and download its two files:

```sh Run in the boss-man folder
V=$(curl -fsSL https://github.com/Leonfinn/Boss_Man/releases.atom | grep -o 'releases/tag/v[0-9][0-9A-Za-z.-]*' | head -n 1 | cut -d / -f 3)
if [ -n "$V" ]; then
  echo "$V"
  curl -fsSLO https://github.com/Leonfinn/Boss_Man/releases/download/$V/docker-compose.images.yml
  curl -fsSLO https://github.com/Leonfinn/Boss_Man/releases/download/$V/images.env
else
  echo "Nothing was downloaded: the newest Boss Man release could not be found. Wait a few minutes and paste these lines again."
fi
```

It prints the newest version, which starts with `v`. Every release is listed on the [releases page](@repo/releases).

`images.env` holds the download address and a fingerprint (called a digest) of every part. Do not edit the fingerprints.

Optional: check that Boss Man's release signed these files, with a free tool called [cosign](https://docs.sigstore.dev/cosign/installation/). Download the two signature files of the same release into the same folder:

```sh Run in the boss-man folder
curl -fsSLO https://github.com/Leonfinn/Boss_Man/releases/download/$V/images.env.sigstore.json
curl -fsSLO https://github.com/Leonfinn/Boss_Man/releases/download/$V/docker-compose.images.yml.sigstore.json
```

Then run these two commands there, one for each file:

```sh Run in the boss-man folder (checks images.env)
cosign verify-blob --bundle images.env.sigstore.json --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity https://github.com/Leonfinn/Boss_Man/.github/workflows/release.yml@refs/heads/main images.env
```

```sh Run in the boss-man folder (checks docker-compose.images.yml)
cosign verify-blob --bundle docker-compose.images.yml.sigstore.json --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity https://github.com/Leonfinn/Boss_Man/.github/workflows/release.yml@refs/heads/main docker-compose.images.yml
```

Each prints `Verified OK` when the file is the one the release signed.

:::worked
`ls` in the folder shows `docker-compose.images.yml` and `images.env`.
:::
