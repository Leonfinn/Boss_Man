---
title: Install Boss Man on Proxmox
seoTitle: Run AI agents on Proxmox: install Boss Man in a VM
description: Install Boss Man in a Proxmox VM or LXC container with Docker, step by step, with checks.
group: Start here
order: 2
lead: This page takes you from a Proxmox server to the Boss Man web page in your browser. Boss Man runs inside a new virtual machine, from ready-made images.
---

{{> install/known-fault}}

Not yet confirmed on a real Proxmox host. Choosing another machine? Go back to [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on).

A virtual machine (VM) is the better choice. Boss Man's network guard needs the VM's own kernel to keep agents off your home network, and most LXC containers do not have what it needs. An LXC container works too, with two Proxmox settings and a safe default for the guard: see [If you use an LXC container](#if-you-use-an-lxc-container) below. Why, and what to prove, is in [`docs/32-proxmox.md`](@repo/blob/main/docs/32-proxmox.md).

## Install from ready-made images

{{> install/what-you-need}}
- a Proxmox VE server with room for a new VM: at least 8 GB of memory for it, 16 GB for the default settings (size it as in [What machine do I need](/guides/install-boss-man#what-machine-do-i-need)), and 100 GB or more of disk.

### 1. Make the virtual machine

In the Proxmox web page, make a new VM and install Ubuntu Server or Debian in it, 64-bit. Give it the memory and disk above. This guide does not cover Proxmox's VM options: see the **Help** button in the Proxmox web page.

### 2. Open a terminal in the VM

Every command on this page runs in the VM, not on the Proxmox server itself. Use the VM's **Console** in the Proxmox web page, or connect from your laptop. Open Terminal (macOS) or PowerShell (Windows). Type `ssh`, a space, the user name you gave the VM, `@` and the VM's address, then press Enter. For example, with the user name `alex` and the address `192.168.1.20`, type `ssh alex@192.168.1.20`. The first time, type `yes` to trust the VM, then type its password.

Check the VM's kernel with `uname -r`. It must print 5.19 or newer. 6.12 or newer gives the full agent fence.

### 3. Install Docker

{{> install/install-docker}}

### 4. Install Boss Man with one command

{{> install/one-command}}

The address is the VM's, not the Proxmox server's. A Proxmox backup or snapshot of the VM is a useful extra copy of the keys, because they live on the VM's disk. It does not replace the copy the command tells you to make: a copy of a running database may not restore cleanly.

### 5. Make the owner account

Open the link the command printed. It is `http://` and the VM's address, followed by `:3100`.

{{> install/owner-account}}

## If you use an LXC container

Not yet confirmed on a real Proxmox host. Use a Debian or Ubuntu container (64-bit) with at least 8 GB of memory (16 GB for the default settings), open its **Console**, install Docker with step 3 above, and paste the same one command from step 4. The command notices it is in an LXC container. Two things differ:

1. **Docker needs two settings on the container.** In the Proxmox web page, select the container and open **Options → Features**. Tick **Nesting** and **keyctl**, then stop and start the container. Without them, Docker cannot start a container. The command tries one throwaway container first, before it asks or makes anything, and stops with one sentence naming these two settings. It has written nothing: make the change and paste the command again.
2. **No agent runs unless the network guard loads.** The guard keeps agents off your home network, and many LXC containers cannot load it. On a new install the command sets `BOSSMAN_NETGUARD=enforce` in `images.env`, so agents do not start at all when the guard cannot load, instead of starting with no protection. After the install, open **Settings → Server and runner → Runner** to see whether the guard is on. If it says unavailable, use a virtual machine instead. Use an unprivileged container (the Proxmox default). To accept agents with no guard anyway (they still wait until you press "Run agents without the network guard"), change that line to `BOSSMAN_NETGUARD=auto` in `images.env`, remove the launcher with `docker rm -f boss-man-launcher` (the start command alone leaves the running launcher on its old setting), then run the start command from "Start Boss Man" below again. The updater makes a new launcher with the new setting within a minute or two.

The address the command asks for is the container's own address on your network.

## Do it by hand

The one command above does steps 1 to 6 below for you. Use these if you would rather run each step yourself, or if the command stops and you want to see which step it was on. When you have started Boss Man, carry on with step 5 above, "Make the owner account", with the VM's address from step 7 below.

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

### 6. Start Boss Man

{{> install/start}}

### 7. Find the address

{{> install/find-the-address}}

This is the VM's address, not the Proxmox server's.

{{> install/after-the-install}}

{{> install/forgot-password}}

### If something goes wrong

{{> install/if-something-goes-wrong}}
{{> install/docker-install-problems}}
{{> install/page-does-not-open}}

{{> install/no-port-forward}}
