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
| Jail | `/jail-setup` `/jail` `/unjail` `/jail-timeout` `/jail-kick` `/jail-ban` `/jail-record` `/jail-dashboard` |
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
4. Invite it with the permissions it needs:
   https://discord.com/oauth2/authorize?client_id=1533481401922355210&permissions=2253417155652694&integration_type=0&scope=applications.commands+bot
5. `npm start`. Slash commands register globally on startup.

## Deploying

Push to GitHub, then on the server run `bots update`. Check with `bots status`
(service name `high-speed`).

## Camera policy

1. Someone is in a monitored voice channel with no camera: silent grace period (2 min).
2. Still off: one reminder in the channel chat, then a countdown (3 min).
3. Still off: disconnected from voice.

Turning the camera on cancels it. Exempt roles are never warned.

## Jail

Run `/jail-setup`, pick the staff role (and a bots role if you have one), press **Build jail**.
Keep the bot's role **above** every role it should be able to remove.

- `/jail who reason [notes] [time]`: saves and strips their roles, adds `Jailed`, pings staff in `#jail`.
  The reason is visible to them. Notes are staff only. `time` (`30m`, `2h`, `3d`) auto-releases.
- `#jail-staff` gets every action, and flags repeat offenders. `/jail-record` shows someone's history.
- **Appeal** button: opens a form, then a private ticket channel with staff. Staff accept or deny.
  A denied appeal can be retried after 24 hours.
- Unjail gives roles back. Timeout does too, then applies a Discord timeout. Kick and ban remove them.
- Leaving doesn't work: they're re-jailed on return.
- `#jail` is purged below the pinned header once nobody present is still jailed.
- Permissions are re-checked on every channel change and every 5 minutes.
- Admins, the owner and bots can't be jailed. Booster and integration roles can't be removed.

## Neko commands

`/neko` is SFW and works anywhere. `/nekos` only works in age-restricted
channels and takes up to 5 comma-separated tags. Some tags are blocked.

## Files

| File | What |
|---|---|
| `index.js` | Bot and dashboard |
| `jail.js`, `neko.js`, `pool.js`, `sticky-command.js` | Command modules |
| `index.html`, `tos.html`, `privacy.html`, `images/` | Public site |
| `other/` | Parked things, not loaded by the bot |

## Legal

- [Terms of Service](https://ad0rkableg33k.github.io/HIGH-SPEED-CONNECTION/tos.html)
- [Privacy Policy](https://ad0rkableg33k.github.io/HIGH-SPEED-CONNECTION/privacy.html)
- Contact: dragon.exe@atomicmail.io
