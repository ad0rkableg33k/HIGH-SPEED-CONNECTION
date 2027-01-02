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
| Cage Match and Public Viewing | `/jail-setup` (pick the mode) `/cagematch` |
| Sync Guard | `/syncguard add` `remove` `list` `now` |
| Server Log | `/logs setup` `status` `route` `ignore` `test` |
| Swear jar | `/swearjar setup \| leaderboard \| reset \| addword \| removeword \| words` (needs `MESSAGE_CONTENT_INTENT=true`) |
| Sticky notes | `/sticky set \| edit \| remove \| list` |
| Community pool | `/pool total \| setup \| add \| spend \| undo \| goal` |
| Channel index | `/channel-index` `/export-channels` |
| Lookups and moderation | `/userinfo` `/roleinfo` `/serverinfo` `/botinfo` `/purge` (skips pinned messages) |
| Timed purges | `/autopurge timer \| every \| daily \| filters \| now \| off \| list` |
| Neko | `/neko` `/nekos` `/nsfw` `/nekohelp` |
| Waifu | `/waifu` `/waifuhelp` |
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
   | `MESSAGE_CONTENT_INTENT` | optional | Set to `true` for the swear jar, and so the server log can show what edited and deleted messages said (see Server Log) |
   | `WAIFU_IM_API_KEY` | optional | Makes `/waifu` use waifu.im by default (its newer API probably wants a key) |
   | `FLUXPOINT_API_KEY` | optional | Turns on the Fluxpoint NSFW gif source in `/waifu` |

3. In the Developer Portal, enable **Server Members Intent**.
4. Invite it with the permissions it needs (this includes Move Members, Speak, Stream and Use Soundboard for Cage Match; **if the bot was invited before Cage Match existed, re-invite it or grant those four by hand**. **View Audit Log** is also included: it lets the jail tell admin changes from everyone else's (see below)):
   https://discord.com/oauth2/authorize?client_id=1533481401922355210&permissions=2257815204261590&integration_type=0&scope=applications.commands+bot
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

Run `/jail-setup` and pick what to set up: **Both**, **Cage Match only** or **Jail only**. Then pick the staff role
(and a bots role if you have one), flip the options you want, and press **Build**.
Keep the bot's role **above** every role it should be able to remove, and above `Jailed`, `Cage Match` and `Public Viewing`.
Servers set up before Cage Match existed keep working as jail-only until `/jail-setup` is run again.

- `/jail who reason [notes] [time] [where]`: saves and strips their roles, adds `Jailed`, pings staff in `#jail`.
  The reason is visible to them. Notes are staff only. `time` (`30m`, `2h`, `3d`) auto-releases.
  `where` is the channel it happened in, shown in `#jail`, the staff log, the dashboard and the history.
- `#jail-staff` gets every action, and flags repeat offenders. `/jail-record` shows someone's history.
- **Appeal** button: opens a form, then a private ticket channel with staff. Staff accept or deny.
  A denied appeal can be retried after 24 hours.
- Unjail gives roles back. Timeout does too, then applies a Discord timeout. Kick and ban remove them.
- Leaving doesn't work: they're re-jailed on return.
- `#jail` is purged below the pinned header once nobody present is still jailed.
- Everyone with the **Public Viewing** role is pinged when someone is jailed, and can watch `#jail` but not type in it.
- Permissions are re-checked on every channel change and every 5 minutes. **Admins, the owner and other bots are never fought.**
  Extra roles and permissions you add to a jail channel are left alone. If an admin changes the jail's own settings
  on purpose, the bot accepts it, leaves that channel exactly as they set it, and says so quietly in the staff channel
  instead of putting it back. Anyone else's changes are put back. To tell them apart the bot reads the audit log, so give it
  **View Audit Log**. Without it, the bot can't tell who made a change and puts it back. Pressing **Build** in `/jail-setup`
  forgets the admin-approved channels and restores everything to default.
- Admins, the owner and bots can't be jailed. Booster and integration roles can't be removed.

## Staff control panel

A pinned panel in the jail staff channel (posted by the bot within a few minutes of an update, and on every **Build**; if someone
deletes it, it comes back) so nobody has to remember the commands. Buttons for **Jail someone**, **Start Cage Match**,
**Unjail / Timeout / Kick / Ban**, **End a Cage Match**, **Who's in right now** and a link to the dashboard. Pick the member(s) from a
menu, then fill in a short form (what for, notes, how long, where). Only staff can use it and the menus are private to the person clicking.
The counts on it update as people are jailed and released.

## Web dashboard (jail page)

The jail page now has forms to **jail someone** and to **start a Cage Match**, with who (a username or an ID), what (the reason),
where (pick the channel) and when (how long). Active prisoners and Cage Matches show the same who / what / where / when, with
**End match** for staff. Everything the commands do can be done from the page or from Discord.

## Cage Match

For when two or more people are fighting in a voice or text channel and won't stop. Staff run
`/cagematch user1 user2 [user3] [user4] [reason] [where]`. The bot saves their roles, gives them the **Cage Match** role, locks them out of every
other channel and pulls them into the **Cage Match** voice channel (anyone not in voice yet is pulled in the moment they join one).
The welcome message there mentions the fighters and **@Public Viewing**, with these buttons:

- **We are done fighting**: every fighter has to press it. Staff can press it to release everyone early.
- **Move to Cage Match VC**: puts you back in the cage voice channel.
- **Leave the server**: asks "are you sure?" privately, and only **Confirm Leave (Kick)** kicks you.

If any fighter leaves or is kicked, the match ends and everyone else gets their roles back. Fighters can't be jailed at the same time,
and bots, admins and the owner can't be put in a match. Giving someone the **Cage Match** role by hand works too.

`/jail-setup` options: **Open spectating** lets everyone watch the cage voice channel without the role, and **Delete welcome on end**
removes the welcome message instead of leaving it with its buttons switched off.

## Server Log

A log of what happens in the server, and **who did it**: `/logs setup` (Manage Server) creates a private `#server-logs` that only staff can read (or use `/logs setup channel:#somewhere`).
`/logs status` shows what is logged, a health check, and a menu to switch each kind on or off.

| Log | What it records | On by default |
|---|---|---|
| Members | Joins (with a warning for brand-new accounts), leaves, nickname and avatar changes (and who changed a nickname), boosts | yes |
| Messages | Edits (before and after), deletes (with **who deleted it**), purges (with **who ran `/purge`**, plus a text file of what was deleted), pins | yes |
| Moderation | Bans, unbans, kicks, timeouts, prunes, members moved or disconnected from voice | yes |
| Roles | Roles given or taken (and by whom), roles created, edited (with the permission changes spelled out) or deleted | yes |
| Channels | Channels created, edited, deleted, and permission changes | yes |
| Server | Server settings, emojis, stickers, invites, webhooks, integrations, bots added, events | yes |
| AutoMod | AutoMod hits and rule changes | yes |
| Voice | Joining, leaving and moving between voice channels | no (busy) |
| Threads | Threads created, edited, deleted | no |

- `/logs route category channel` sends one kind to its own channel (for example Moderation to `#mod-log`). `/logs ignore` skips message edits and deletes in a channel. `/logs test` sends a test line.
- **Who did it** comes from the audit log, so the bot needs **View Audit Log**. Lines are sent in batches, and a flood of events is capped so the channel never gets spammed.
- **Message text** needs the privileged **Message Content** intent: switch it on under *Bot* in the Discord Developer Portal, **then** add `MESSAGE_CONTENT_INTENT=true` to the `.env` file on the server and restart the bot. Do it in that order, because Discord refuses to log the bot in if the bot asks for an intent that is not switched on. Without it the log still shows who and where, just not the text.
- Message text is only remembered while the bot is running (in memory, never saved), so a message from before a restart shows as "not cached". Edits and deletes are never missed, only their text.
- The bot's own actions (the jail, for example) are not logged here, because they already have their own log. Tell your members the server is logged: it is good practice, and the law in some places requires it.

## Sync Guard

For servers that give people their own categories (boosters, VIPs, friends) where they can change whatever they like inside it.
Channels only follow their category's permissions while they are **synced** to it, so Sync Guard watches the categories (or single
channels) you choose and puts anything that drifted back in sync, automatically.

- `/syncguard add` a category (everything in it) or a single channel. It's checked right away.
- It reacts when someone edits a watched channel, edits the category (the channels follow), or creates or moves a channel into it, and it re-checks everything every 10 minutes.
- `/syncguard remove`, `/syncguard list` (shows what is in sync) and `/syncguard now` (re-sync everything immediately). Needs **Manage Server**.
- The jail's lock-outs for `Jailed` and `Cage Match` stay on every channel and are never compared, so the two never fight. The jail's own channels are never touched.
- Needs the bot to have **Manage Channels** and the permissions it copies (a bot can only hand out permissions it holds). If it can't sync something, it says so in the jail staff channel.

## Public Viewing

A role anyone can opt into from the `#public-viewing` checkpoint channel (inside the jail category). Everyone can see and read it, nobody can type in it,
and its button gives or removes the **Public Viewing** role. Spectators can view, read, react, connect and use the soundboard in the jail
and the cage, but can't type or talk there. They keep normal access to the rest of the server. Jailed and Cage Match members can't see the checkpoint.

## Neko commands

`/neko` is SFW and works anywhere. `/nekos` only works in age-restricted
channels and takes up to 5 comma-separated tags. Some tags are blocked.
`/nekos` downloads the picture and uploads it itself, so it can't vanish if nekos.moe is slow.

## Waifu commands

`/waifu [source] [tags] [nsfw]` (guide: `/waifuhelp`). Leave `tags` empty for a random pic. The `tags` box suggests categories as you type.

| Source | What | Token |
|---|---|---|
| nekos.best (default) | SFW: `waifu` `neko` `kitsune` `husbando` | none |
| waifu.im | SFW and NSFW, several tags at once | probably needed: `WAIFU_IM_API_KEY` |
| Purrbot | NSFW gifs, age-restricted channels only | none |
| Fluxpoint | NSFW gifs, age-restricted channels only | `FLUXPOINT_API_KEY` |

Turning on `nsfw` on the default source gives an NSFW gif from Purrbot. If waifu.im fails, `/waifu` falls back to nekos.best (SFW)
or Purrbot (NSFW), says so in the embed, and logs the reason as `[waifu] waifu.im failed`. The same blocked-tag filter as `/nekos` applies everywhere.

## Files

| File | What |
|---|---|
| `index.js` | Bot and dashboard |
| `jail.js`, `cage-match.js`, `neko.js`, `waifu.js`, `pool.js`, `sticky-command.js` | Command modules (`cage-match.js` is loaded by `jail.js`) |
| `index.html`, `tos.html`, `privacy.html`, `images/` | Public site |
| `other/` | Parked things, not loaded by the bot |

## Legal

- [Terms of Service](https://ad0rkableg33k.github.io/HIGH-SPEED-CONNECTION/tos.html)
- [Privacy Policy](https://ad0rkableg33k.github.io/HIGH-SPEED-CONNECTION/privacy.html)
- Contact: dragon.exe@atomicmail.io
