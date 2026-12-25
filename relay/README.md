# MrTerminal phone access: the relay

Use the terminals running in MrTerminal on your computer from your phone's
browser. This folder is the small Cloudflare Worker that connects the two,
and the phone page it serves. You deploy it once, to your own Cloudflare
account; it runs on the free Workers plan.

```
 iPhone Safari  ──dials out──▶  your relay (this Worker)  ◀──dials out──  MrTerminal
 phone page                     passes sealed messages                    decides who gets in
```

## Set it up (about five minutes)

You need Node 20 or newer and a Cloudflare account (the free plan is enough).

```sh
cd relay
npm install
npx wrangler login      # opens the browser to sign in to Cloudflare, once
npm run deploy          # builds the phone page and deploys the Worker
```

`npm run deploy` prints the relay's address, something like
`https://mrterminal-relay.<your-subdomain>.workers.dev`.

Then, in MrTerminal:

1. Open **Settings → Phone** and paste that address into **Relay address**.
2. Tick **Phone access**. The dot turns green once the app reaches the relay.
3. Click **Pair a phone** and scan the QR code with your phone's camera.
4. Check that the phone and the computer show the same six digits, name the
   phone, and click **Allow**.

On an iPhone, tap **Share → Add to Home Screen** to keep it like an app.

To update the relay after pulling a newer MrTerminal, run `npm run deploy`
here again.

## What the phone can do

- See every project and its terminals, with what is running in each.
- Run a project's scripts and saved commands, start an agent from the
  **+ Terminal** menu (Claude Code, Codex…), or open a plain shell.
- Open any terminal and type in it: a key bar adds Esc, Tab, sticky Ctrl and
  Alt, arrows, Ctrl-C / D / Z / L / R, Home, End, Page Up / Down and Paste.
  Full-screen programs (vim, htop, less, Claude Code) work; dragging a finger
  scrolls back through output.
- **Fit** (on by default) gives the terminal the phone's size while you look
  at it, so full-screen programs lay out for the phone; the computer shows
  "Sized for a phone" and takes its own size back when you leave. Turn Fit off
  to see the terminal at the computer's size and scroll sideways.
- **⋯ → Select text** shows the output as text you can select and copy.

Terminals the phone opens or uses are brought to the front on the computer
too, as with everything `mrt` and agents do.

## Security

- **Sealed end to end.** The computer and the phone agree keys with ECDH
  (P-256) when each connection opens and seal every message with AES-GCM
  (`src/shared/remote/channel.ts`). The relay sees that a computer and a phone
  are connected, their IP addresses, and the size and timing of messages. It
  never sees what you type, what terminals print, or project names.
- **The computer decides who gets in.** The list of paired phones is in
  `~/.mrterminal/remote.json` on the computer, with the computer's private key
  encrypted by the system keychain. A phone that is not on the list cannot
  connect, whatever the relay does.
- **Pairing** uses a one-time secret in the QR code, after the `#`, so it is
  never sent to the relay. It expires after two minutes or one use, and both
  screens show a six-digit code to compare before you click Allow.
- **The phone's private key** is created in the browser and cannot be
  exported from it.
- **Removing a phone** (Settings → Phone → Remove) cuts it off at once.
  **Reset phone access** removes every phone and makes new keys and a new
  room, so old pairings and links stop working. Use it if a phone is lost.
- **Turning Phone access off** disconnects the computer from the relay.
- One limit to know: the phone page's code is served by your Worker, so
  whoever controls your Cloudflare account could change it. Protect that
  account with two-factor sign-in. The page loads no third-party scripts and
  sends a strict Content-Security-Policy (`web/public/_headers`).

## Keeping the computer reachable

While Phone access is on, MrTerminal keeps the computer from going to sleep
when it is idle. A laptop with its lid closed still sleeps (unless it is on
power with an external display), and then the phone shows "Mac is offline"
until it wakes. The phone reconnects by itself.

## Costs and limits

Durable Objects run on the Workers Free plan: 100,000 requests a day, where
WebSocket messages count 20 to 1 ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)).
The app batches terminal output (every 30 ms at most), so a person using it is
far below that. Keep-alive pings are answered without waking the relay.

## Developing

```sh
npm run dev         # builds the phone page, runs the relay on http://localhost:8787
npm run typecheck
```

Point MrTerminal's relay address at `http://localhost:8787` to try it, and
open the pairing link in a phone-sized browser window. The repository's
`scripts/smoke/phone-e2e.cjs` drives the whole flow (pairing, running a
script, typing, vim, Claude Code, reconnecting, removing the phone) against a
local relay and a real build of the app.

Layout:

```
src/worker.ts     the Worker and the Room Durable Object (one per computer)
web/              the phone page (no framework; xterm.js for terminals)
  link.ts         connection, pairing, reconnects, IndexedDB
  main.ts         screens: projects, run sheet, terminal with key bar
../src/shared/remote/   the sealed channel and message types, shared with the app
```
