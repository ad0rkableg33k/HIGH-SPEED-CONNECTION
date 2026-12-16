# High-Speed Connection Bot
### (aka G33KY Bot)

A Discord community-management bot, configurable per server with slash commands
or the web dashboard. Node.js, discord.js, MongoDB.

**Dashboard:** https://squeezing-vanquish-shudder.ngrok-free.dev

## Features

| Feature | Commands |
|---|---|
| Camera policy | `/camera-setup` `/camera-policy` `/camera-status` `/camera-monitor` `/camera-exempt-role` `/camera-timing` `/camera-announcement` |
| VC passwords | `/vc-password set \| clear \| status \| panel` |
| Temp roles and role buttons | `/setup` or dashboard |
| Sticky notes | `/sticky set \| edit \| remove \| list` |
| Community pool | `/pool total \| setup \| add \| spend \| undo \| goal` |
| Channel index | `/channel-index` `/export-channels` |
| Lookups and moderation | `/userinfo` `/roleinfo` `/serverinfo` `/botinfo` `/purge` |
| Neko | `/neko` `/nekos` `/nekohelp` |
| General | `/help` `/setup` |

Speed Match is hibernating. See `other/speed-match/`.

## Setup

1. Install Node.js (22 LTS) and run `npm install`.
2. Create a `.env` file. Never commit it.

   | Variable | Needed | Purpose |
   |---|---|---|
   | `DISCORD_TOKEN` | yes | Bot token |
   | `GUILD_ID` | yes | Home server ID |
   | `MONGODB_URI` | yes | Database |
   | `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | dashboard | OAuth login |
   | `DISCORD_REDIRECT_URI` | dashboard | `<dashboard url>/auth/callback` |
   | `SESSION_SECRET` | recommended | Keeps logins across restarts |
   | `DASHBOARD_URL` | optional | Link shown in `/help` |
   | `PORT` | optional | Default 3000 |

3. In the Developer Portal, enable **Server Members Intent**.
4. Give the bot Move Members, Manage Channels, Manage Roles and Manage Messages.
5. `npm start`. Slash commands register globally on startup.

## Deploying

Push to GitHub, then on the server run `bots update`. Check with `bots status`
(service name `high-speed`).

## Camera policy

1. Someone is in a monitored voice channel with no camera: silent grace period (2 min).
2. Still off: one reminder in the channel chat, then a countdown (3 min).
3. Still off: disconnected from voice.

Turning the camera on cancels it. Exempt roles are never warned.

## Neko commands

`/neko` is SFW and works anywhere. `/nekos` only works in age-restricted
channels and takes up to 5 comma-separated tags. Some tags are blocked.

## Files

| File | What |
|---|---|
| `index.js` | Bot and dashboard |
| `neko.js`, `pool.js`, `sticky-command.js` | Command modules |
| `index.html`, `tos.html`, `privacy.html`, `images/` | Public site |
| `other/` | Parked things, not loaded by the bot |

## Legal

- [Terms of Service](https://ad0rkableg33k.github.io/HIGH-SPEED-CONNECTION/tos.html)
- [Privacy Policy](https://ad0rkableg33k.github.io/HIGH-SPEED-CONNECTION/privacy.html)
- Contact: dragon.exe@atomicmail.io
