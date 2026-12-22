# talentsouq-monitor

Checks TalentSouq production every 10 minutes and alerts by email and by ntfy
push when something breaks, then again when it recovers.

This repo is public so GitHub Actions minutes are free. It holds no secrets
and no user data, and its logs only print check names with pass or fail.

## What it checks

| Check | Fails when |
|---|---|
| Website home, privacy, terms; admin sign-in | not HTTP 200 |
| Backend health (`ops-health` in Supabase) | edge function errors in 15 min, a scheduled job's last run failed, 3+ failed database-to-function calls in 15 min, 5+ bounces or any spam complaint in 24 h, active jobs without match data, the database 70% busy or under 10% memory free |
| Sign-in, jobs and profile | the flagged monitor account can't sign in or read jobs and its own profile |
| Stripe and Resend webhook endpoints | an unsigned request isn't refused with a 4xx |
| SSL certificates | expiring within 14 days |

A check alerts after **two failed runs in a row**, so one blip never pages
anyone. Each problem alerts once, and you get a message when it clears.
Every day at 09:00 Dubai a summary email arrives. **If it stops arriving, the
monitor itself is down.** (GitHub also emails the repo owner when a run fails.)

## Run by hand

Actions → monitor → Run workflow, with mode `check`, `daily` or `test-alert`.

## Settings

Secrets (Settings → Secrets and variables → Actions):

| Name | What |
|---|---|
| `MONITOR_SECRET` | same value as `MONITOR_SECRET` in Supabase Edge Function secrets |
| `SUPABASE_ANON_KEY` | the public anon key |
| `MONITOR_EMAIL`, `MONITOR_PASSWORD` | the flagged monitor account (test data, no emails) |
| `RESEND_API_KEY` | a send-only Resend key |
| `ALERT_EMAIL_TO` | where alerts go (comma-separated) |
| `NTFY_TOPIC` | the private ntfy topic name |

What to do about an alert: `docs/launch-readiness/RUNBOOK.md` in the karehan repo.
