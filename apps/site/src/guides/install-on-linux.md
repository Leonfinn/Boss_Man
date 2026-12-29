---
title: Install Boss Man on a Linux machine
seoTitle: Install Boss Man on Linux with Docker Compose
description: Step-by-step install of Boss Man on a 64-bit Linux machine with Docker, with a check after each step.
group: Start here
order: 2
lead: This page takes you from a 64-bit Linux machine to the Boss Man web page in your browser, from ready-made images. Nothing is built on your machine.
---

{{> install/known-fault}}

{{install-test}} A person has also installed it this way on plain x86 Linux (27 November 2026). On arm64 only the automatic test has run it so far: a person's install there is not yet confirmed. Choosing another machine? Go back to [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on).

## Install from ready-made images

{{> install/what-you-need}}
- a 64-bit Linux machine (x86-64 or arm64) with at least 8 GB of memory (16 GB for the default settings), kernel 5.19 or newer. Size it as in [What machine do I need](/guides/install-boss-man#what-machine-do-i-need).

### 1. Open a terminal on the machine

A terminal is a window where you paste a command and press Enter. To paste, right-click or press Ctrl+Shift+V.

- **A machine with a screen.** Open its Terminal app.
- **From your laptop.** Open Terminal (macOS) or PowerShell (Windows). Type `ssh`, a space, the user name you gave the machine, `@` and the machine's address, then press Enter. For example, with the user name `alex` and the address `192.168.1.20`, type `ssh alex@192.168.1.20`. The first time, type `yes` to trust the machine, then type its password.

Check the kernel with `uname -r`. It must print 5.19 or newer. 6.12 or newer gives the full agent fence. Then type `cat /sys/kernel/security/lsm`. The list it prints should include `landlock`. If it doesn't, Boss Man still installs, but this machine has no agent fence. That is the case on 64-bit Raspberry Pi OS: read [what you get on a Raspberry Pi](/guides/what-keeps-agents-fenced-in#64-bit-raspberry-pi-os) before you go on.

### 2. Install Docker

{{> install/install-docker}}

### 3. Install Boss Man with one command

{{> install/one-command}}

### 4. Make the owner account

Open the link the command printed. It is `http://` and the address you gave, followed by `:3100`. On the machine itself you can also open `http://localhost:3100`.

{{> install/owner-account}}

## Do it by hand

The one command above does steps 1 to 6 below for you. Use these if you would rather run each step yourself, or if the command stops and you want to see which step it was on. When you have started Boss Man, carry on with step 4 above, "Make the owner account", with the address from step 7 below.

### 1. Make the folder

{{> install/home-folder}}

### 2. Get the files

{{> install/get-the-files}}

### 3. Pick a registry (you can skip this)

{{> install/pick-a-registry}}

### 4. Make the keys

{{> install/make-the-keys}}

### 5. Let other computers reach it

{{> install/let-others-reach-it}}

Skip this step only if you will open Boss Man in a browser on this same machine.

### 6. Start Boss Man

{{> install/start}}

### 7. Find the address

{{> install/find-the-address}}

{{> install/after-the-install}}

{{> install/forgot-password}}

### If something goes wrong

{{> install/if-something-goes-wrong}}
{{> install/docker-install-problems}}
{{> install/page-does-not-open}}

{{> install/no-port-forward}}
