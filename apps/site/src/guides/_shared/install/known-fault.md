:::note New installs: agents may not start yet
A new install from the ready-made images, versions 0.1.0-beta.3 to beta.7, may not be able to run a Claude agent. That includes the CEO, the agent you give your first task to, unless you chose another program for it. Installs built from source are not affected. We are working on a fix.

**What you would see:** Boss Man installs and opens as normal, but your first task fails. **Settings → Server and runner → Runner** says "Claude Code isn't installed on this runner".

**It isn't something you did.** This is a fault in Boss Man: it asks for a program image under a name that isn't on the machine. Your machine and your internet connection are not the cause, even though the message may go on to mention the internet. Pressing **Reconnect runner** may not fix it.

**If you haven't installed yet:** please wait for the release that fixes this.

**If you have already installed:** nothing you did was wrong. Keep your install, and update when the release that fixes this is out.
:::
