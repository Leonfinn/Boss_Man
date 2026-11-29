---
title: Install Boss Man on Proxmox
description: Take a Proxmox server to the Boss Man web page: a new virtual machine, Docker, two files, the keys, start, and your owner account, from ready-made images.
group: Start here
order: 2
lead: This page takes you from a Proxmox server to the Boss Man web page in your browser. Boss Man runs inside a new virtual machine, from ready-made images.
---

Not yet confirmed on a real Proxmox host. Choosing another machine? Go back to [Which machine are you installing on](/guides/install-boss-man#which-machine-are-you-installing-on).

Use a virtual machine (VM), not an LXC container. Boss Man's network guard needs the VM's own kernel to keep agents off your home network, and most LXC containers do not have what it needs. LXC is not supported. Why, and what to prove if you use one anyway, is in [`docs/32-proxmox.md`](@repo/blob/main/docs/32-proxmox.md).

## Install from ready-made images

{{> install/what-you-need}}
- a Proxmox VE server with room for a new VM: at least 4 GB of memory for it (size it as in [What machine do I need](/guides/install-boss-man#what-machine-do-i-need)), and 100 GB or more of disk.

### 1. Make the virtual machine

In the Proxmox web page, make a new VM and install Ubuntu Server or Debian in it, 64-bit. Give it the memory and disk above. This guide does not cover Proxmox's VM options: see the **Help** button in the Proxmox web page.

### 2. Open a terminal in the VM

Every command on this page runs in the VM, not on the Proxmox server itself. Use the VM's **Console** in the Proxmox web page, or connect from your laptop. Open Terminal (macOS) or PowerShell (Windows), and use the user name and address you gave the VM:

```sh Run on your laptop
ssh <your user name>@<host-ip>
```

For example, `ssh alex@192.168.1.20`. The first time, type `yes` to trust the VM, then type its password.

Check the VM's kernel with `uname -r`. It must print 5.19 or newer. 6.12 or newer gives the full agent fence.

### 3. Install Docker

{{> install/install-docker}}

### 4. Make the folder

{{> install/home-folder}}

### 5. Get the files

{{> install/get-the-files}}

### 6. Pick a registry (you can skip this)

{{> install/pick-a-registry}}

### 7. Make the keys

{{> install/make-the-keys}}

A Proxmox backup or snapshot of the VM is a useful extra copy, because the key volumes live on the VM's disk. It does not replace the two copies above: a copy of a running database may not restore cleanly.

### 8. Let other computers reach it

{{> install/let-others-reach-it}}

### 9. Start Boss Man

{{> install/start}}

### 10. Make the owner account

{{> install/find-the-address}}

This is the VM's address, not the Proxmox server's.

{{> install/owner-account}}

{{> install/after-the-install}}

### If something goes wrong

{{> install/if-something-goes-wrong}}
{{> install/docker-install-problems}}
{{> install/page-does-not-open}}

{{> install/no-port-forward}}
