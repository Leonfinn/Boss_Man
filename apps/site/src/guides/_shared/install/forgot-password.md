### Reset a forgotten owner password

There is no reset email. If you forget the owner password, open a terminal on the machine Boss Man runs on and run this command. If you set your own `COMPOSE_PROJECT_NAME`, change `boss-man` to that name.

```sh Run on the machine Boss Man runs on
C=$(docker ps -q --filter label=com.bossman.install=boss-man --filter label=com.bossman.colour | head -n 1); if [ -n "$C" ]; then docker exec -it "$C" node dist/reset-password.js; else echo "No running Boss Man server was found. If a line above says permission denied, type sudo -i and run this again. If not, check that Boss Man is started and that this is the machine it runs on. If your install has its own project name, use that name in the command in place of boss-man."; false; fi
```

It shows your owner username, then asks for the new password twice. Use at least 12 characters. Nothing shows on the screen as you type.

**Success:** the last line says "Open Boss Man in your browser and sign in with your new password."

Your companies, tickets, wiki pages, secrets and settings stay as they are. Every browser that was signed in is signed out. If wrong guesses had locked the sign-in, it is unlocked. The command also works after updates. Not yet confirmed on a real host.

**If it stops with `Cannot find module`,** your release is older than this command. Releases `0.1.0-beta.7` and earlier don't have it. Update first, from the same terminal. You don't need to sign in.

1. Look in [What's new](/whats-new) for the first release that has the password reset. If no release has it yet, wait for the next one.
2. Open [Updating when the Install button fails](/guides/updates-and-backups#updating-when-the-install-button-fails). Use it even if you never pressed **Install**. If you installed before `0.1.0-beta.5`, follow [Install a release by hand](/guides/install-a-release-by-hand) instead, then go to step 5 here.
3. Under "Before you start", skip steps 1 and 2, because they need you to be signed in. Do step 3: copy your keys and backups off the machine. Any work agents are doing stops during the update.
4. Paste the block from that page in the folder with `images.env`.
5. Wait about 15 to 20 minutes, then run `docker logs --tail 20 boss-man-updater`. If you set your own project name, use it in place of `boss-man`.
6. When a line says `The server was moved to the release`, run the reset command again. If a line says `did not finish`, the update failed and your old version is still running: see [If an update fails](/guides/how-updates-work#if-an-update-fails).
