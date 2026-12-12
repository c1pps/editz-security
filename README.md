# editz.fun: what the extension can and can't do

This repo publishes the parts of the [editz.fun](https://editz.fun) Chrome extension that touch your trading tabs, your recordings and the network, so you can check them yourself. They are the exact files shipped in version **0.9.20**. Their SHA-256 hashes are in [HASHES.txt](HASHES.txt).

It is here to be read, not installed. The video editor and the export code are not published, so this is not a working extension.

## In short

- **No wallet access.** editz never connects to a wallet, never signs anything, never asks for a private key or a seed phrase.
- **Three sites only.** The page script runs on Terminal (padre.gg), Axiom and GMGN, nowhere else.
- **Read-only on those sites.** It reads what the page shows (trade notifications, the position box, the token name, your clicks on buy and sell). It never clicks, types or sends a transaction for you.
- **Your videos stay on your computer.** The recording is kept in your browser (IndexedDB) and exported to your own disk. It is never uploaded.
- **Your trade log, only if you want it.** Signed in with "Save my trades on my account" on (switch in the popup), each detected trade is saved to your account so you can see it on editz.fun/account: coin name and address, buy or sell, amount, market cap at the click, position box values, site, paper or not, time. Never the video, never a wallet address. Switch it off and nothing is sent; delete it all from the account page.
- **One server.** The extension talks to the editz.fun Supabase project only, to sign you in, check your plan and your monthly clip count, and save your trade log (see above).

## Permissions

| Permission | Why it is needed |
|---|---|
| `tabCapture` | Record the tab you choose. |
| `offscreen` | The recorder runs in a hidden extension page, which Chrome requires to keep recording. |
| `storage` | Your settings, your session and the trades of the current recording. |
| `scripting` | Load `content.js` into a trading tab that was already open when you start recording. |
| `identity` | The "Continue with Google" sign-in. |
| Host permissions: `padre.gg`, `axiom.trade`, `gmgn.ai` (and their subdomains) | Read the trades on those three sites only. |

## Files

| File | What it does |
|---|---|
| [`manifest.json`](manifest.json) | The permissions above and the three sites where `content.js` runs. |
| [`content.js`](content.js) | Reads the trading page: buy and sell clicks, confirmation toasts, the position box, the token name and address. It also downloads the coin picture already shown on the page, to use it in your edit. |
| [`background.js`](background.js) | Starts and stops the recording, keeps the list of trades, passes account requests to `lib/account.js`, and sends the trade log (`syncTrades`) when you are signed in and the switch is on. |
| [`offscreen.html`](offscreen.html), [`offscreen.js`](offscreen.js) | Record the tab and keep the last minutes in your browser. |
| [`lib/db.js`](lib/db.js) | The local storage (IndexedDB) of the recording. |
| [`lib/account.js`](lib/account.js) | Every request the extension makes to a server: sign-in (email code or Google), session refresh, the plan and clip-count functions, and `saveTrades` (the trade log). |

Search these files for `fetch(` to see every network request they make.

The editor (not published) runs in your browser. Its only network request is the SOL price in dollars from CoinGecko, to show amounts in dollars. It sends nothing about you or your trades.

## Check it against your installed copy

1. In Chrome, open `chrome://extensions`, turn on **Developer mode** and copy the ID of editz.fun.
2. Open the extension's folder:
   - Mac: `~/Library/Application Support/Google/Chrome/Default/Extensions/<ID>/<version>/`
   - Windows: `%LOCALAPPDATA%\Google\Chrome\User Data\Default\Extensions\<ID>\<version>\`
3. Hash a file and compare it with [HASHES.txt](HASHES.txt). For example, on Mac: `shasum -a 256 content.js`.

The Chrome Web Store adds an `update_url` line to `manifest.json`, so that file will differ. Every other file must match exactly.

## License

Source available for review only. Copyright © 2026 Jules Neveu EI. All rights reserved: you may read this code, but not copy, modify, redistribute or use it in another product. See [LICENSE](LICENSE).
