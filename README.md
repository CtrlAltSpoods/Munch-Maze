# Munch Maze

A self-hosted, multiplayer maze-chase game that runs in any web browser.

Start a maze and anyone can join it from the lobby list or a shared link. Players eat pellets together, dodge ghosts, and clear the level to unlock the next one, which is bigger. Every new maze is its own game with a unique id; its levels are generated from a **seed**, so the same seed always builds the same layouts (two games can share a seed without ever mixing).

- Level 1 is a 15×11 maze with 1 ghost. Each level adds 4 tiles in each direction, up to 63×51, and more ghosts (up to 6).
- Every completed level makes the game **5% faster** up to level 10 (about ×1.55 by then), then **1% faster** a level after that. From level 10 the ghosts also close the gap on players by 0.5% a level, until (around level 84) they are exactly as fast as you.
- Every new maze opens in a **lobby**: players gather, see who's in and copy the invite link, and the host presses *Start game* when everyone's ready. The host can also choose a **starting level**: each browser remembers the highest level it has reached (a `mm_best_level` cookie), and the lobby offers every level up to that, so players can continue where they left off (up to level 50). The running-mazes list marks mazes that are still in their lobby.
- Between levels the maze pauses for the **host**, the player who started it, who presses *Start level N* (or Enter/Space) when everyone is ready. Other players see who they're waiting for. If the host leaves, the longest-present player takes over, and the original host gets it back if they return.
- No player limit, no external services, no npm dependencies. Accounts are optional and use **passkeys** (no passwords, nothing to set up).
- Each maze is **Public** (listed by its lobby name under “Mazes running now” for anyone on the server; the list never shows seeds) or **Invite only** (never listed; joined through a private link like `http://your-server:8080/#lobby-name~k3j9x2m4p8qa`). Public lobbies can also have a **password**: they stay listed (tagged “Password”), but joining from the list or a link asks for it. Passwords are stored only as salted scrypt hashes and wrong guesses are limited to 8 per address per 10 minutes.
- Ten chomping characters: Chomper, Shark, Polar Bear, Piranha, Croc, Wolf, Dino, Whale, Dragon and Gem. Character N unlocks when you clear level N, and so does colour N of each character's five. Five premium animated finishes (Rainbow, Gold Rush, Plasma, Galaxy, Prism) unlock at 10, 20, 30, 40 and 50 levels cleared. Progress is kept per browser in a `mm_cleared` cookie.
- **Power-ups** from level 3: 1 or 2 glowing loot crates appear at random. Walking into one pauses everyone for an 8 s vote on opening it (most votes wins; a tie or no votes opens it). On a no it's binned; on a yes a slot machine reveals what's inside, then it kicks in as play resumes: Mega Ghost, Nuke (rare: everyone must survive a 10 s countdown, and one death cancels it; then a jet drops it and the whole maze is blown away; level passed), Reverse Controls (6 s), Laser Beamz (eats pellets and zaps ghosts), Mega Pellet, Just A Lil Bomb, EARTHQUAKE, Controller Died, Autopilot and Phone A Ghost, Hacker (10 s: ghosts eat pellets as they roam), each with its own sound and visuals.
- Clearing a level drops a big bass hit and a level-up fanfare while the music fades out over the drop.
- Neon arcade presentation: glowing mazes that pulse with the music, softly chasing marquee lights, a warp-speed starfield (with the rare planet drifting past) that speeds up with the game and with your streak, sparks, coin showers and confetti. Eat pellets back to back to build a **streak** (NICE → SWEET → ON FIRE → JACKPOT → MEGA JACKPOT); from a 100 streak the screen rumbles gently until the streak ends, and clearing a level spins slot reels to reveal the next maze. These are visual and sound rewards only; scores come from the server. Players with *reduce motion* turned on get no screen shake, softer flashes and fewer particles. Fonts load from Google Fonts, falling back to system fonts offline.
- When anyone eats a big pellet the music cuts to an electro **boss fight** (faster, distorted, with an alarm lead) until the ghosts recover, and everyone hears the power-up, panned towards whoever ate it. Other players' pellet munching plays as a quieter, higher pip that fades with distance.
- An original electro soundtrack and arcade sound effects, generated live in the browser. Music and effects have their own volume sliders (10% and 40% by default, remembered per browser); press **M** to mute.
- High scores are kept in a SQLite database, `/data/munch-maze.db`, with one entry per player (their best run). Guests are matched by name, ignoring case and extra spaces; players with an account are matched by account, so their scores stay theirs when they change name. An old `scores.json` is imported automatically the first time and renamed to `scores.json.imported`.

## Run it

```sh
docker run -d --name munch-maze -p 8080:8080 -v ./data:/data ghcr.io/YOUR_GITHUB_USERNAME/munch-maze:latest
```

Then open `http://<host>:8080`. A `compose.yaml` is included as well.

Without Docker (Node 20 or newer):

```sh
npm start        # serves on :8080
npm test         # end-to-end smoke test
```

## Settings

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `8080` | Port inside the container |
| `SERVER_NAME` | `Munch Maze` | Shown in the browser tab |
| `MAX_PLAYERS_PER_MAZE` | `0` | `0` means unlimited |
| `MAX_MAZES` | `200` | How many mazes can run at once |
| `SHOW_LOBBY` | `true` | List running mazes on the start screen; set `false` for private games |
| `DEFAULT_SEED` | *(empty)* | Seed used when a player leaves it blank; empty means random |
| `TICK_RATE` | `30` | Simulation steps per second (10–60) |
| `MAX_CONNECTIONS` | `1000` | Most players connected at once across the server; `0` = no limit |
| `MAX_CONNECTIONS_PER_IP` | `20` | Most connections from one address; `0` = no limit |
| `ALLOWED_ORIGINS` | *(empty)* | Other websites allowed to open game connections, comma-separated (`https://site.example`), or `*` for any |
| `TRUST_PROXY` | `false` | Set `true` behind a reverse proxy so per-IP limits and Origin checks use `X-Forwarded-For` / `X-Forwarded-Host` |
| `TEST_MODE` | `false` | Set `true` to give each maze's host an effects menu beside the map. Picking one pauses the game, the slot lands on that effect (no randomness) and it activates. Crates still spawn as normal. Off: no menu, everything stays random |
| `PUBLIC_URL` | *(empty)* | The game's HTTPS address, e.g. `https://maze.example.com`. Passkey accounts only work there. Optional, but set it if your proxy rewrites the `Host` header |
| `RP_ID` | *(the address's domain)* | Passkey domain. Set a parent domain (`example.com`) to share passkeys between sub-domains |
| `ADMIN_ACCOUNTS` | *(empty)* | Account numbers allowed into `/admin.html`, comma-separated (the `#12` shown under *Your player* when signed in) |
| `DISCORD_WEBHOOK_URL` | *(empty)* | Optional Discord channel webhook for announcements (new #1 score, level 20/30/40… clears). Or put it in a file and set `DISCORD_WEBHOOK_URL_FILE` to its path (a Docker secret) |
| `TZ` | *(container default)* | Time zone for the weekly (Monday reset) and daily leaderboards; Unraid sets it for you |
| `DATA_DIR` | `/data` | Where `munch-maze.db` (scores, accounts and the public half of each passkey) lives |
| `PUID` / `PGID` | `1000` / `1000` | Owner of the data folder. Unraid's template uses `99` / `100` |

The container starts as root only to `chown` the data folder, then switches to `PUID:PGID`.

### Playing

- **Co-op** (default): everyone clears the maze together. A fallen teammate leaves a glowing marker for 8 seconds; touch it to bring them back (even from game over).
- **Versus**: pick it under New maze > Mode. Red and blue teams race for pellets; run into an opponent you're facing to steal their streak.
- **Daily maze**: "Play today's daily maze" gives everyone the same layouts for the day, with its own leaderboard.
- **Boss levels**: every 10th level has a giant ghost that throws fireballs. Eat it while it's blue three times to beat it (+2000 for everyone).
- **Bonus fruit** appears in the middle at 30% and 70% of pellets eaten.
- **Emotes**: keys 1-4. When you're out of lives you keep watching and can cheer (keys 1-3).
- **Achievements, profiles and the weekly board** need an account. Click any name with a blue tick to see their profile.
- **Player levels**: signed-in players earn XP from everything they do (pellets, ghosts, boss hits, fruit, crates, high fives, revives, level clears) plus big bonuses for achievements and challenges. Levels unlock **trails** (Sparks, Neon ribbon, Rainbow wake, Bubbles, Pixel stream, Comet, Stardust, Lightning) and **exit effects** for when a ghost gets you (Pixel shatter, Confetti, Black hole, Firework, Glitch, Ghostly rise), picked under *Your player*. Everyone in the maze sees yours.
- **Challenges**: three daily and three weekly challenges, the same for everyone on the server, under the *Challenges* tab. Daily ones reset at midnight and weekly ones on Monday (server time: set `TZ`).
- **Themes**: the maze changes look every 10 levels: Neon City, Ice Caverns, Lava Core, Deep Sea and Space Station, then round again.
- **Challenge modifiers**: in the lobby the host can turn on One life, Fast ghosts, No big pellets and Fog. Each adds to everyone's score (One life +50%, the others +25%), and scoreboards show the multiplier a run was set with. Not available on the daily maze.
- **Co-op roles**: the host can switch on roles in the lobby, then everyone picks Scout (10% faster, sees further in fog), Tank (shrugs off one hit per level) or Medic (revives from much further away). Roles can be changed between levels.
- **Controllers**: plug in a gamepad and press a button. D-pad or left stick moves (and moves between buttons on menus), A or Start confirms and starts levels, B and X vote on crates (X cheers while you're out), Y, LB and RB are emotes, Back mutes.
- **Dropped connections**: if a player's connection drops they keep their place in the maze for 30 seconds (others see them as "reconnecting"); the game reconnects by itself and puts them back where they were, in the same state. Pressing *Leave maze* leaves straight away.
- **Install as an app**: on HTTPS, browsers offer an *Install as app* button on the title screen (on iPhone and iPad: Share, then Add to Home Screen). Browsers only allow this over HTTPS (or on `localhost`), so put the game behind a reverse proxy with a certificate to use it; on a plain `http://` LAN address the button doesn't appear.

## Admin page

Visit `/admin.html` signed in with an account listed in `ADMIN_ACCOUNTS` (an **Admin** link appears in your account box). It shows live mazes (with a kick button), lets you rename accounts, make one-time **sign-in links**, reserve names nobody may use, reset the daily/weekly/all-time scores, and change the server name, lobby list, test mode, player cap and Discord webhook without restarting. Settings saved there are stored in the database and override the container variables.

To make yourself an admin: create an account on the title screen, note the number shown next to *Signed in* (`#1` for the first account), set `ADMIN_ACCOUNTS=1` on the container and restart it.

## Accounts (passkeys)

Everyone can play as a guest. Under *Your player*, **Create account** makes a passkey (Face ID, Touch ID, Windows Hello, an Android phone, or a password manager like 1Password or Bitwarden) and claims the name in the name box. There is no password and nothing for the server owner to set up. An account:

- **claims its name**: no guest or other player can use it, ignoring case and spacing. Renaming (just edit the name box) moves the claim, and the scores stay with the account.
- keeps your scores, XP, player level, unlocks, achievements and challenge progress, on any device: **Sign in with a passkey** there. Passkeys synced by your phone or password manager work everywhere you're signed into it.
- has a permanent number (`#12`) and can have more than one passkey (**Add a passkey**, for example a second phone or a security key).
- gets a blue tick next to its name on the boards and in mazes.

Signed-in browsers get a random session cookie (HttpOnly, SameSite, 30 days); the database keeps only a hash of it. For each passkey the server stores only its public key, so the database holds nothing that could sign in as anyone.

**Passkeys only work over HTTPS with a domain name** (or on `localhost`). Browsers refuse them on `http://` addresses and on IP addresses like `http://192.168.1.10:8080`. Put the game behind a reverse proxy with a certificate (Nginx Proxy Manager, SWAG, Caddy, Traefik, a Cloudflare Tunnel…) at something like `https://maze.example.com`, with WebSockets on (see below). Everything else works on plain `http://`; the account buttons just explain why they're unavailable there. If your proxy rewrites the `Host` header, set `PUBLIC_URL=https://maze.example.com`.

**Lost passkey?** An admin opens `/admin.html`, finds the account and presses **Sign-in link**. The link signs into that account once, within 24 hours (making a new one cancels the old one), and the player then adds a new passkey. Only send it to the account's owner.

### Upgrading from Discord login

Earlier versions used Discord to sign in. That's gone, and so are `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` and `ADMIN_DISCORD_IDS` (the server warns if they're still set; remove them, and delete the app at discord.com/developers if you like). Announcements to a Discord channel (`DISCORD_WEBHOOK_URL`) still work. On first start the database is upgraded:

- Every account keeps its name, number, scores, XP and achievements. A copy of the old database is saved as `munch-maze.db.before-passkeys`.
- Anyone still signed in stays signed in (for up to 30 days from their last Discord login) and is asked to **Add a passkey**. If they're signed in on a plain `http://` or IP address, where passkeys can't work, and `PUBLIC_URL` is your HTTPS address, a **Continue on HTTPS** button carries them over, still signed in. Players who aren't signed in any more need a sign-in link from an admin.
- Admins in `ADMIN_DISCORD_IDS` become admins by account number. Because an admin has no passkey yet, the server log prints a one-time link for each one, like `https://<your address>/#signin=…`. Open it on your HTTPS address (it's valid for 24 hours, and a new one is printed at each restart until you've added a passkey), then press **Add a passkey**. To change admins later, use `ADMIN_ACCOUNTS`.

## Announcements in Discord (optional)

Set `DISCORD_WEBHOOK_URL` (or paste it on the admin page) to a channel webhook (Channel settings, Integrations, Webhooks) and the game posts new #1 scores and clears of level 20, 30, 40 and so on. The webhook URL is never logged or sent to browsers (the admin page shows it masked) and is removed from the process environment once read. Anyone who can run `docker inspect` on the host can still read a container variable, so if other people have access to your server, put the URL in a file readable only by you and point `DISCORD_WEBHOOK_URL_FILE` at it instead.

## Connection safety

Everything a player sends is treated as untrusted: names and lobby names are Unicode-normalised with control, invisible and direction-changing characters removed, every game message is type- and range-checked (bad ones are ignored, and an error in one message or one maze can't take the server down), and the page only ever shows player text as text. On top of that:

- Pages carry a strict Content-Security-Policy (no inline or third-party scripts, no framing), plus `nosniff`, `no-referrer` and HSTS when served over HTTPS.
- Every POST must be JSON from the game's own site, with a small body. Sessions use HttpOnly, SameSite cookies, stored only as hashes; the database file is readable only by the game's user.
- Passkey sign-ins are checked on the server: the challenge is single-use and expires in 5 minutes, the answer must come from this site's own address (origin and domain), the signature must match the stored public key, and a passkey whose counter goes backwards (a cloned key) is refused.
- Per-address limits: 240 API requests and 40 sign-in requests a minute, 10 new accounts an hour, 15 new mazes per 10 minutes, wrong lobby passwords, and about 60 game messages a second.
- The container drops root as soon as it has fixed the data folder's owner, and refuses to keep running as root if it can't. Never set `TEST_HOOKS` on a real server: it exists only for the automated tests.

- Only the game's own page can open game connections. Browsers on other websites are refused unless listed in `ALLOWED_ORIGINS`.
- Each address can hold `MAX_CONNECTIONS_PER_IP` connections, and the server holds `MAX_CONNECTIONS` in total. Players who disconnect free their slot straight away; dead connections are dropped after 45 seconds of silence.
- The WebSocket layer follows RFC 6455 strictly: unmasked, oversized, badly fragmented or non-UTF-8 frames close the connection. `npm test` checks all of this.

### Behind a reverse proxy

The game uses a WebSocket at `/ws`, so the proxy must pass `Upgrade` and `Connection` headers. Set `TRUST_PROXY=true`, otherwise every player appears to come from the proxy's address and the per-IP limit applies to all of them together. If the proxy rewrites the `Host` header, also set `PUBLIC_URL` to your public address (for example `https://maze.example.com`); it's also the address passkeys work at. In Nginx Proxy Manager, tick **Websockets Support**. SWAG and Traefik handle it by default. Serving from a sub-path works as long as the proxy strips the prefix.

## How it works

- `shared/maze.js` builds a level from `seed + level number`. It is loaded by both the server and the browser, so both always build the identical maze. A level is a mirrored maze with a central ghost house, extra loops, no dead ends, and a wrap-around tunnel from level 2.
- `server/` is plain Node: an HTTP server for the page, a small WebSocket implementation (`ws.js`), and one `Game` per maze, keyed by a random id (`game.js`). The server owns pellets, ghosts, scores, lives and level changes, and sends state 15 times a second.
- `public/` is the client. Each browser moves its own player for instant controls and reports which pellets it ate. The server checks that the player is next to the pellet before awarding points.
- If a player's connection drops, reconnecting within 2 minutes resumes their score and lives.

The server trusts each client's reported position, so a modified client could still move faster than it should. That's fine for friends and home servers. Add stricter movement checks before running a competitive public server.