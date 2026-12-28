### Reset a forgotten owner password

There is no reset email. If you forget the owner password, open a terminal on the machine Boss Man runs on and run this command. If you set a custom `COMPOSE_PROJECT_NAME`, change `boss-man` to your project name.

```sh Run on the machine Boss Man runs on
C=$(docker ps -q --filter label=com.bossman.install=boss-man --filter label=com.bossman.colour | head -n 1); if [ -n "$C" ]; then docker exec -it "$C" node dist/reset-password.js; else echo "No running Boss Man server container was found. Start Boss Man first."; false; fi
```

The command finds whichever Boss Man server container is currently running (including after in-app updates), shows your owner username, and prompts twice for a new password of at least 12 characters with nothing echoed to the screen.

All companies, tickets, wiki pages, secrets and settings stay intact. Every existing browser sign-in is ended at once, and any login lockout from earlier wrong guesses is cleared so you can sign straight back in. Not yet confirmed on a real host.

**Older releases.** Releases `0.1.0-beta.7` and earlier (and any release made before this tool was added; see [What's new](/whats-new) for which release first includes it) do not ship `dist/reset-password.js`, so the command stops with `Cannot find module`. You do not need to sign in to update first: follow [Updating when the Install button fails](/guides/updates-and-backups#updating-when-the-install-button-fails) (or [Install a release by hand](/guides/install-a-release-by-hand) for installs made before `0.1.0-beta.5`). That paste block applies even though you never pressed **Install**; skip step 1 under "Before you start" (which reads Settings), copy off your keys and backups from the terminal as step 3 shows, and paste the block in the folder with `images.env`. To see when the update has finished without signing in, run `docker logs --tail 20 boss-man-updater` (replace `boss-man` with your project name if you set `COMPOSE_PROJECT_NAME`) and wait for a line containing `The server was moved to the release` (about 15–20 minutes including the safety watch), then run the reset command again.
