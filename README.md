# MARS guide worker

Grabs TV guide data for channels the MARS guide hub has no guide for, and leaves the files in the R2 bucket `mars-epg-incoming`.
The hub reads them, checks them and publishes them as "MARS grabbed" guides.

- **iptv-org grabbers** (https://github.com/iptv-org/epg): once a day, only for the channels on the hub's wish list.
- **gracenote2epg** (https://github.com/th0ma7/gracenote2epg): US and Canada local stations, a few lineups every 6 hours.
- **Sports schedules** (ESPN's public scoreboards, which refuse the hub's server): every 30 minutes, for the editors' Live sports,
  My teams and Event pack categories.

## Files

| File | What it is |
|---|---|
| `run.mjs` | the worker (Node 22, nothing to install) |
| `r2.js` | uploads to and reads from R2 |
| `grab.yml` | the timetable; in the repository it must be at `.github/workflows/grab.yml` |

## Secrets (repository Settings → Secrets and variables → Actions)

`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`: an R2 token that can read and write **only** the bucket `mars-epg-incoming`.
The grabbers run in a job of their own, on a separate machine that never gets these. The versions of the two outside grabbers are fixed
at the top of `grab.yml` (`IPTV_ORG_EPG_COMMIT`, `GRACENOTE2EPG_VERSION`); change them on purpose only.

## Notes

- Keep the repository public: GitHub Actions minutes are free and unlimited for public repositories (a private one gets 2,000 minutes a month,
  too few for the daily grab). The secrets stay hidden either way.
- Once a week the worker updates `last-run.txt`, so GitHub does not turn off the timetable after 60 quiet days.
- To run it now: Actions → MARS guide worker → Run workflow.
