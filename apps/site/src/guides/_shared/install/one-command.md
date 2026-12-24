One pasted command does the rest: it makes the `boss-man` folder in your home folder, downloads the newest release's two files, makes the keys, starts Boss Man and waits until it answers. It needs only Docker, which you just installed.

First find this machine's address on your network. The command asks for it, so that a browser on your laptop can open the page:

```sh Run on the machine
hostname -I
```

It prints one or more addresses. Use the first, usually starting `192.168.` or `10.`. Ignore any starting `172.`, which belong to Docker.

Now paste the command:

```sh Run on the machine
curl -fsSL "https://github.com/Leonfinn/Boss_Man/releases/download/$(curl -fsS "https://api.github.com/repos/Leonfinn/Boss_Man/releases?per_page=1" | grep '"tag_name"' | cut -d '"' -f 4 | head -n 1)/install-images.sh" | bash
```

It asks one question: the address the web page should listen on. Type the address from above, or press Enter to open Boss Man only in a browser on this machine. The first start downloads the images, so it takes a few minutes. When it ends, it prints the link to open.

To skip the question, use this instead: it fills in this machine's own address for you, so there is nothing to edit. This is also how to run it where there is no terminal to ask on: with no address and no terminal it stops at once, says how to give the address, and has made nothing:

```sh Run on the machine
curl -fsSL "https://github.com/Leonfinn/Boss_Man/releases/download/$(curl -fsS "https://api.github.com/repos/Leonfinn/Boss_Man/releases?per_page=1" | grep '"tag_name"' | cut -d '"' -f 4 | head -n 1)/install-images.sh" | bash -s -- --host "$(hostname -I | cut -d ' ' -f 1)"
```

That second command uses the first address `hostname -I` prints. If your machine has no `hostname -I`, or you want another address, use the first command and type the address when it asks. To listen on this machine only, or on every address, change `"$(hostname -I | cut -d ' ' -f 1)"` at the end to `127.0.0.1` or `0.0.0.0`.

The command is safe to run again. If the `boss-man` folder already has Boss Man in it, it keeps the two files, the keys and all your data, says what it kept, and only starts anything that has stopped. It never installs a newer release over a running one: do that with the **Install** button in Settings. Every time it ends well it prints a command that copies the two keys into one file (on a repeat run it says "if you have not copied them yet"). Run it once and move that file off this machine: without the master key, Boss Man cannot read your stored secrets again.

If the command stops with `curl: (22)` straight away, GitHub did not name the newest release (it answers each address only 60 times an hour, and a release made before this command existed has no script). Wait a few minutes and paste it again, or use "Do it by hand" below.

If you have [cosign](https://docs.sigstore.dev/cosign/installation/) installed, the command also checks the signature of the two files. Without it, it says so and carries on.

The automatic install test runs this command on a clean x86 and a clean arm64 machine after each release. A person has not yet run it on a real machine (5 December 2026).

:::worked
The last lines say `Boss Man is running. Open http://<your address>:3100 in a browser and make the owner account.` On a first install, a line starting `One-time setup code:` follows it: note the code down, you type it in the next step.
:::
