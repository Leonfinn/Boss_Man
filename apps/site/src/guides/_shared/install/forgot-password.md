### Reset a forgotten owner password

There is no reset email. If you forget the owner password, open a terminal on the machine Boss Man runs on and run this command. If you set a custom `COMPOSE_PROJECT_NAME`, change `boss-man` to your project name.

```sh Run on the machine Boss Man runs on
C=$(docker ps -q --filter label=com.bossman.install=boss-man --filter label=com.bossman.colour | head -n 1); if [ -n "$C" ]; then docker exec -it "$C" node dist/reset-password.js; else echo "No running Boss Man server container was found. Start Boss Man first."; false; fi
```

The command finds whichever Boss Man server container is currently running (including after in-app updates), shows your owner username, and prompts twice for a new password of at least 12 characters with nothing echoed to the screen.

All companies, tickets, wiki pages, secrets and settings stay intact. Every existing browser sign-in is ended at once, and any login lockout from earlier wrong guesses is cleared so you can sign straight back in. Not yet confirmed on a real host.
