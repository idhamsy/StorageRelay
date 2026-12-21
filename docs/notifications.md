# Email notifications

Part of the StorageRelay documentation: back to the [README](../README.md).

- [What is emailed](#what-is-emailed)
- [Without email: what the app shows](#without-email-what-the-app-shows)
- [Set it up](#set-it-up)
- [Limits on emails](#limits-on-emails)

The app can email you when something needs you: a run that failed, an OAuth
remote whose access is about to end, a scheduled run that could not start.
Email is **off until you set it up**; without it the app works just the same,
and the warnings in the app (below) show without email too.

## What is emailed

Every email is plain text, in English, with times in UTC, and holds a
link into the app (which asks for the Access sign-in first, like any other
page). Its last lines link to **Settings → Notifications**, where you change
or turn off the emails. The 5-minute schedule check makes and sends them, so an email comes at
most about 5 minutes after the event.

- **A run that failed**, or that **finished with failed files** (a backup or a
  copy), and a verify that failed or found problems. A run you cancelled sends
  nothing. A failed run's email has a **Reason** line, for example
  `Reason: Dropbox refused access — reconnect the Dropbox remote "Photos"
  (Remotes → Reconnect)`, or "See the run page" for a reason that is not one
  of the app's own fixed texts.
- **At most one failure email per job in 24 hours, until a run succeeds**,
  counted apart for backup or copy runs and for verify runs. After a failure email, later
  failures of the same job and run kind are not emailed until 24 hours after
  the mailed run ended, or until a run of that job and kind succeeds in
  between: then the next failure is emailed at once. So no email after a
  recent failure email can mean the job failed again; the Jobs page shows it.
  A scheduled backup that cannot start is retried at each check for an hour,
  and these retries give one email too. A failure email that could not be
  delivered holds nothing back.
- **"Finished"**, for a job whose **Email me when this job finishes** box is
  ticked (in the job's Schedule section, for both job types). Only runs that
  end after you ticked it are emailed, never an earlier one; a run already
  going when you tick it is emailed when it ends. You can change the box while
  a run of the job is going. For a clean verify run the email says it found
  no problems.
- **A Google Drive or OneDrive remote's access ends**, when the provider
  reported when it ends (Google does, for an app left in Testing: 7 days after
  each Connect or Reconnect). Reminders 24 hours before, 6 hours before, when
  it has ended, and once a day for 3 more days, then no more. Only the latest
  one due is sent: a reminder whose time passed while email was off is not sent
  late. Each names the scheduled jobs that use the remote. A reconnect stops
  them, and the access end of the new sign-in gets reminders of its own.
- **"Reconnect needed"**, once, when the provider refuses a remote's stored
  access (revoked, a disabled client secret, unused too long), at most one
  such email per remote in 24 hours. A remote whose reported end has passed
  gets the reminders above instead.
- **A scheduled job skipped 3 times in a row** because its previous run was
  still running. One email for that run, at most one per job in 24 hours, and
  only while that run is still going.
- **A scheduled run that was not started** because the job's source or
  destination needs a reconnect (below). **One email per job and remote**,
  until that remote is reconnected; if email was off at the skip, the email
  goes at the next skipped occurrence.

**What an email never holds:** a file or folder name, a path, a storage
provider's message, a token, a key, a client ID or secret, or an account. Only
the job's or the remote's name (with control characters removed, at most 100
characters), the remote's storage type (Google Drive, OneDrive, Dropbox or pCloud),
counts, a status word, a failed run's reason (one of the app's own fixed texts,
with codes only), times and the link. To read
what went wrong, open the link. The app's queue in the database holds ids and
fixed codes only.

## Without email: what the app shows

- The Remotes page shows when a Google Drive or OneDrive remote's access ends
  ("Access expires in 3 days 22 h"), in red within 2 days of it, and "Access
  expired … ago. Reconnect it." after.
- The job editor warns under the source or the destination when its access
  ends within 2 days or has ended, and a banner on every page names the remotes
  that need a reconnect.
- **Run now** and **Verify** are refused ("Reconnect Photos first") when a
  remote the run would use needs a reconnect: one the provider refused, or one
  past the end it reported (Verify looks at the destination only).
- **The schedule does not start a run on such a remote either.** That
  occurrence is skipped and is not run later, also after a reconnect a few
  minutes on; the job waits for its next scheduled time. A run already going
  when the access ends still fails ("source refused access — reconnect the
  remote"), and is emailed as a failed run.
- **A run with nothing to copy still checks the destination.** When a backup or
  copy run has nothing to copy, it sends the destination one small
  request that needs the remote's sign-in (the first request of **Test**, for
  example Dropbox's account check), so a revoked or expired access is found by
  the next run, not only by the next run that has work: that run fails with
  "destination refused access — reconnect the remote", and a Google Drive,
  OneDrive, Dropbox or pCloud remote shows "Reconnect needed" (with the banner and the
  email). A destination that does not answer for a while does not fail such a
  run.
- A skipped scheduled occurrence shows on the job's card and in its editor:
  "Skipped today 02:00: the previous run was still running." or
  "…: Photos needed a reconnect." ("Skipped 3 times, last …" for several in a
  row). The line stays until a later backup or copy run of the job starts.

If a remote shows as needing a reconnect and you think its access still
works, reconnect it, or press **Test** on its row after about an hour (a
refresh that works clears a wrong end time; within the first hour **Test** uses
the access it already holds and does not refresh). Browsing its folders does
the same. Nothing else clears it: skipped scheduled runs do not try.

## Set it up

Cloudflare sends the emails from the Worker through a `send_email` binding.
Two ways, both on a domain that is on your Cloudflare account:

- **To your own address, free.** Turn on **Email Routing** for the domain and
  add your address under **Email Routing → Destination addresses**; Cloudflare
  emails it a link to confirm, once. The Worker can then send only to
  confirmed destination addresses. Such emails are free and not counted.
- **To any address.** Onboard the domain under **Email Sending** (in beta when
  this was written). The Workers Paid plan includes 3,000 emails a month, then
  0.35 USD per 1,000
  ([Cloudflare Email Service](https://developers.cloudflare.com/email-service/),
  read 2026-11-24; check it, it changes).

Then, in order:

1. In your copy's `wrangler.jsonc`, remove the `//` in front of the line
   `// "send_email": [{ "name": "EMAIL" }],` and commit it. The line is
   commented out because a deploy with it on an account where neither is set
   up has not been tried.
2. Deploy: `npm run deploy` (manual path), or push (a Deploy-button copy).
3. Open the app at the address you use it at (your custom domain if it has
   one), go to **Settings → Notifications**, enter **To** (your address) and
   **From** (an address on the domain, for example
   `storagerelay@example.com`), and **Save**. These addresses only send and
   receive emails; they cannot sign in (see [One user](deploy.md#one-user)). The links
   in the emails use the address of the page you saved from, so save from the
   main one, not from `workers.dev`.
4. **Send a test email.** It goes at once, at most one every 20 seconds. If
   Cloudflare refuses it, the card shows Cloudflare's code and what to do.

Until the binding is deployed the card says "This Worker has no email
binding." Notifications start when both addresses are saved: no run that
ended before is emailed (a remote that needs a reconnect at that moment, or
whose access is about to end, still gets its email). One exception: if you
save the addresses before you deploy the binding, the first check after that
deploy can email failed runs of the last 24 hours (at most one per job and run
kind). To turn email off, clear both addresses and save: nothing is kept for
later, and turning it on again sends no email for a run that ended meanwhile
(a remote's state, as above, is still emailed).

**The first emails may land in spam** with some mail providers, as for any
new sending domain. Mark one as "not spam" and add the From address to your
contacts. If they keep going to spam, check that the domain's SPF, DKIM and
DMARC records that Cloudflare adds when you turn on Email Routing or onboard
the domain are in place in its DNS.

To restrict the binding further, Cloudflare's `send_email` binding takes
`destination_address` or `allowed_destination_addresses` (see
[docs/SECURITY.md](SECURITY.md#what-the-app-relies-on)).

## Limits on emails

- At most **5 emails per 5-minute check** and **50 in any 24 hours**; more
  wait for a later check. Failure emails and reminders go first, then the
  skipped-run emails, then the "finished" emails.
- A send Cloudflare refuses is tried again after 5 minutes, 15 minutes, 1
  hour and 4 hours (5 tries); after that, **Settings → Notifications** counts
  it under "N emails could not be sent" (until the next email goes out) and
  shows the last code. A check stops sending at the first refusal, so a broken
  setup costs one try per check.
- An email not sent within 24 hours of its event is dropped (old news).
- The test email is outside these limits.
- The app keeps its record of each email for 30 days, then deletes it. So a
  remote left needing a reconnect is emailed again about once a month, and so
  is a job whose scheduled runs it keeps from starting.
- A run that ended while no schedule check ran for more than 24 hours, or that
  history cleanup removed before a check saw it, is never emailed.
- A "skipped 3 times" email whose third skip came while email was off is not
  sent for that run. A "Reconnect needed" email that was dropped (email off)
  or could not be delivered is not made again while the remote stays in that
  state, until its record is deleted after 30 days; the banner still shows it.
- Rarely, a failure email is held back for up to 24 hours although a run
  succeeded after the last failure email. This happens when 4 runs that left
  no email (cancelled runs, or failures whose email was dropped or could not
  be delivered) followed that success, all within the 24 hours: the success
  has then left the history (5 runs are kept) and no longer lifts the hold.
  If the success ended before the check that queued that failure email (at
  most 5 minutes after the failure), 3 such runs are enough.
- Rarely, an email is sent twice: if the Worker stops between a send and its
  record, the send is tried again after the wait. A repeat is preferred to a
  lost alert.
