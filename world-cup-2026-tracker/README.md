# World Cup 2026 Tracker

A self-contained web app that tracks all 2026 FIFA World Cup matches with kickoff
times shown in **Pacific Daylight Time (PDT)**, automatically refreshes scores,
and fires **browser notifications** when one of your watched teams plays.

Default watched teams: **Colombia, Canada, Germany, England, Argentina**.

## Run it

No build step or server is required — it's plain HTML/CSS/JS.

- **Simplest:** open `index.html` in a browser (Chrome/Edge/Firefox/Safari).
- **Recommended** (avoids any `file://` quirks), serve the folder locally:

  ```bash
  cd world-cup-2026-tracker
  python3 -m http.server 8080
  # then open http://localhost:8080
  ```

Click **🔔 Enable notifications** once and accept the browser prompt so alerts can
fire. Notifications only fire while the tab is open (this is a client-only app with
no backend).

## How it works

- **Schedule + scores** are fetched at runtime from the free, CORS-enabled
  [TheSportsDB](https://www.thesportsdb.com/) API. The schedule and live scores are
  owned by the provider; this app converts times to PDT, highlights watched teams,
  and notifies you.
- **PDT conversion** uses the `America/Los_Angeles` IANA zone, which resolves to
  PDT (UTC−7) during the June–July tournament window — so daylight saving is handled
  correctly and automatically.
- **Auto-refresh** polls the provider every 60 seconds (configurable). The
  "Updated …" time in the footer shows the last successful refresh.
- **Notifications** fire for watched teams on: ~30 min before kickoff, at kickoff,
  on each goal, and at full time. Each alert is de-duplicated (stored in
  `localStorage`) so a page reload won't re-spam you.

## Settings (⚙ button)

| Setting | Default | Notes |
| --- | --- | --- |
| Watched teams | Colombia, Canada, Germany, England, Argentina | Comma-separated; match the provider's team names. |
| Auto-refresh interval | 60s | Minimum 15s. |
| API key | `3` | TheSportsDB free/public test key. Replace with your own Patreon key for faster live updates. |
| League ID | `4429` | TheSportsDB's FIFA World Cup league id. |
| Season | `2026` | |

If no matches load, the **League ID** or **Season** may differ on the provider —
adjust them in Settings. The status bar will tell you what the provider returned.

## Known limitations

- **Client-only:** notifications and score refresh happen only while the tab is
  open. For 24/7 background alerts you'd need a backend service or push worker.
- **Live-score latency:** the free API tier updates scores with some delay. A paid
  TheSportsDB key (set it in Settings) gives faster/live updates.
- **Provider data:** match times, venues, and team names come from the provider as-is.
  The default league/season values target the 2026 World Cup; verify them in Settings
  if results look off.
