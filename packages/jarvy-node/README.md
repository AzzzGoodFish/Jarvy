# @goodfish/jarvy-node

Standalone zero-dependency compute node CLI for [Jarvy](https://github.com/AzzzGoodFish/Jarvy).

Connects a Linux or macOS machine (Node 22+) to a Jarvy control plane over outbound WSS to host Docker containers and KVM/libvirt Linux VM sandboxes, while also supporting grant-gated direct host access.

## Install

```bash
npm install -g @goodfish/jarvy-node
```

Or use the one-line installer generated on Jarvy's **Environments → Add → Compute node** page (works in private/offline networks without npmjs access).

## Quick Start

Generate a one-time pairing token in Jarvy (**Environments → Add → Compute node**), then run:

```bash
jarvy-node join https://your-jarvy-server --token jvy_pair_...
```

## Commands

```bash
jarvy-node join <server-url> --token <token> [--fingerprint <sha256>] [--name <name>]
jarvy-node start | on
jarvy-node stop  | off
jarvy-node status
jarvy-node logs [-n 50] [-f]
jarvy-node update [--check]
jarvy-node logout
```
