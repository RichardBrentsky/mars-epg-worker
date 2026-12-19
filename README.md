# MARS guide worker

Grabs TV guide data for channels the MARS guide hub has no guide for, and leaves the files in the R2 bucket `mars-epg-incoming`.
The hub reads them, checks them and publishes them as "MARS grabbed" guides.

- **iptv-org grabbers** (https://github.com/iptv-org/epg): once a day, every channel on the hub's wish list (no limit), each website in
  parts of about 800 channels. Every part is a job of its own; up to 20 run side by side, each on its own GitHub machine.
  Each job asks one request at a time at a polite pace; channels refused with "too many requests" are asked again 10 minutes later,
  slower (twice at most).
- **Xumo (own grabber, in run.mjs):** the iptv-org Xumo grabber finds channels by their place in Xumo's list, which Xumo keeps changing.
  `grabXumo` reads Xumo's whole guide page by page instead (about 40 requests per day of guide for all channels) and keeps the wanted
  channels by their Xumo id.
- **gracenote2epg** (https://github.com/th0ma7/gracenote2epg): US and Canada local stations, every city every day, each city a job of its
  own, show details off (the website refuses those first).
- **Sports schedules** (ESPN's public scoreboards, which refuse the hub's server): every 30 minutes, for the editors' Live sports,
  My teams and Event pack categories.

Every job leaves a short report (`out/report-<job>.json`: channels asked, with listings, requests refused). The hub shows the totals per
website in its status, so a shortfall is seen at once.

## Files

| File | What it is |
|---|---|
| `run.mjs` | the worker (Node 22, nothing to install) |
| `r2.js` | uploads to and reads from R2 |
| `grab.yml` | the timetable; in the repository it must be at `.github/workflows/grab.yml` |

## Secrets (repository Settings → Secrets and variables → Actions)

- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`: an R2 token that can read and write **only** the bucket
  `mars-epg-incoming`. The grabbers run in jobs of their own, on separate machines that never get these.
- `ARTIFACT_KEY`: any long random text (40 characters or more). Everything the jobs pass to each other is scrambled with it
  (AES-256-GCM): GitHub lets any signed-in user download a public repository's run files for a day, and with this they cannot read them.
  Without it the worker stops rather than send anything unscrambled.

The versions of the two outside grabbers are fixed at the top of `grab.yml` (`IPTV_ORG_EPG_COMMIT`, `GRACENOTE2EPG_VERSION`); change
them on purpose only.

## Notes

- Keep the repository public: GitHub Actions minutes are free and unlimited for public repositories (a private one gets 2,000 minutes a
  month; the daily grab needs about 1,800 a day). The secrets stay hidden either way.
- GitHub skips most timed runs of a small repository, so the MARS guide hub starts every run itself (the full grab once a day, the
  sports schedules every 30 minutes) with a token that can only start runs of this repository. There is no timetable in `grab.yml`.
- To run it now: Actions → MARS guide worker → Run workflow (choose daily or sports).
