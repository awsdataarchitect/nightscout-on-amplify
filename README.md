# Nightscout-style follower on AWS Amplify

A private CGM follower app for Dexcom Share, built on the new AWS Amplify: Postgres, sign-in, hosting and the Data API on one platform, at $0 a month on the Basic plan. No EC2 box, no Docker Compose, no MongoDB Atlas. The write-up with costs and measurements is on the [Waltsoft blog](https://waltsoft.net/blog/nightscout-follower-on-aws-amplify/).

> This is a streamlined follower, not the complete Nightscout. It is **not for medical decisions**. Dexcom Share is an unofficial API and Dexcom can change it.

## What it does

- Polls Dexcom Share every 2.5 minutes while the app is awake and stores readings in Postgres.
- Dashboard: current value, trend arrow, age, a 3/6/12/24 h chart in mmol/L. A reading older than 15 minutes is struck through and the arrow is hidden.
- Nightscout-style API for uploaders and followers (`api-secret` header = SHA-1 of your secret): `POST/GET /api/v1/entries(.json)`, `GET /api/v1/entries/current`, `GET /api/v1/status.json`.
- Private by default: sign-up is closed, only people you add can sign in, and browsers can read only what row level security allows.

## What it does not do

Treatments, device status, profile, Care Portal, IOB/COB, alarms and push notifications, reports, API v2/v3, Mongo-style queries, roles and tokens, live push (it polls every 30 s). There is no MongoDB importer yet.

## Deploy your own

The script takes about two minutes (107 s measured on 2026-12-02, deploy included). The first time you also install a few tools, which takes longer.

### 1. What you need

| You need | How to check | Notes |
| --- | --- | --- |
| An AWS account with permission to use Amplify | `aws sts get-caller-identity` | See "Give your account permissions" in the [Amplify getting started guide](https://docs.aws.amazon.com/amplify/latest/userguide/getting-started.html). Tested with an administrator login only, not with a narrower policy. With a named profile, run `export AWS_PROFILE=your-profile` first. |
| AWS CLI v2, 2.43.0 or later | `aws amplifygen3 help` prints the command's manual | The `amplifygen3` commands are part of the AWS CLI. If the command is not found, [install or update the AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html). |
| A default AWS Region where Amplify backends are available | `aws configure get region` | The app is created in this Region. The docs list nine: N. Virginia, Ohio, Oregon, Mumbai, Sydney, Tokyo, Ireland, London and Stockholm. Tested in Ohio (us-east-2) only. Pass `--region` to use another. |
| Node.js 22.12 or later | `node --version` | |
| pnpm 11 or later | `pnpm --version` | `npm install -g pnpm` |
| Dexcom Share switched on | On the Dexcom app's main screen the triangle of dots is not grey | Turn Share on and add one follower (yourself counts). Use the login of the phone that carries the sensor. |

### 2. Get the code

```
git clone https://github.com/awsdataarchitect/nightscout-on-amplify
cd nightscout-on-amplify
pnpm install
```

### 3. Deploy

First a dry run. It prints the six steps and changes nothing:

```
node scripts/setup.mjs --owner you@example.com --dexcom-user YOUR_DEXCOM_NAME --dexcom-server US
```

If the plan looks right, run the same command with `--go` added.

| Option | Meaning |
| --- | --- |
| `--owner` | The email you will sign in with. The script marks it verified, so no confirmation email is needed. |
| `--dexcom-user` | The account name you use in the Dexcom app. Tested with a plain username. Nightscout's Dexcom troubleshooting page says email and phone-number logins can fail and describes creating a dependent account that has a username; this app was not tested with either. |
| `--dexcom-server` | `US`, `JP`, or `EU` for everywhere else. EU was tested against the live service; US and JP in unit tests only. |
| `--app` | Optional name for your app: lowercase letters, digits and hyphens, 2 to 39 characters, starting with a letter. Default `nightscout-poc`. |
| `--region` | Optional AWS Region. Default: `AWS_REGION`, `AWS_DEFAULT_REGION`, or the Region in `aws configure`. |
| `--no-dexcom` | Skip Dexcom. For a site that only receives uploads from xDrip+ or Loop; no Dexcom login is ever used. |

It asks for two passwords with hidden typing: your Dexcom password, and a new password for the dashboard (8 or more characters). Neither is taken as an argument or printed, so neither lands in your shell history. The Dexcom password and the Nightscout API secret are stored as secret variables, which the CLI and console never show again. In your account it creates two IAM roles (one per environment) and a few CloudWatch log groups.

The last lines look like this (your numbers and URL differ):

```
first sync: {"status":"ok","inserted":288}
fresh reading, 0.4 min old

Open https://preview-xxxx--nightscout-poc.amplify.app and sign in as you@example.com.
The Nightscout API secret for uploaders and followers is in .secrets/api-secret.txt (not printed).
```

### 4. Check that it works

1. Open the URL and sign in. You should see the current value, a trend arrow and a chart, and a line saying `Dexcom feed OK · synced just now` (or `N min ago`).
2. Keep it open for a few minutes: the number should change every 5 minutes.
3. After a day, run `node scripts/feed-gaps.mjs 24`. It counts the stored readings and the gaps between them, and prints no glucose values. A normal gap is 4.5 to 5.5 minutes; a hole is a gap over 7.5 minutes.
4. To use it from an uploader or follower app, give it the app URL and the secret in `.secrets/api-secret.txt`.

Open the dashboard, or have a follower app poll the API, at least once a day if you want a complete history: every read starts a sync, but the app asks Dexcom for at most the last 24 hours, so a longer period with nobody looking cannot be filled in afterwards.

### 5. Let someone else sign in

Sign-up is closed, so nobody can create their own account. Two things make a person a dashboard user, and `scripts/add-user.mjs` does both: a sign-in account in the backend, and a row in the `viewers` table (row level security shows readings only to people on that list; an account without the row can sign in and sees nothing).

```
node scripts/add-user.mjs --email person@example.com               # asks for their password (hidden, 8+ characters)
node scripts/add-user.mjs --email person@example.com --generate    # random password, saved in .secrets/users/ (not printed)
node scripts/add-user.mjs --email person@example.com --remove      # take their access away and delete the account
```

The app has no "forgot password" page. To set a new password for someone, run `aws amplifygen3 backend user edit --app NAME --env preview --email person@example.com --password` (it asks for the password). To list accounts: `aws amplifygen3 backend user list --app NAME --env preview`.

### 6. Run it again, change it, look at logs

- Running `setup.mjs --go` again is safe. The app and the owner account are kept. The dashboard password you type is ignored when the account already exists. Each run creates a new Nightscout API secret and rewrites `.secrets/api-secret.txt`, so update your uploaders.
- New Dexcom password: run setup again with the new one. Changing the credentials unlocks the bridge.
- New code: `pnpm install`, then `aws amplifygen3 deploy --app NAME --env preview`.
- Logs: `aws amplifygen3 logs get --app NAME --env preview --log-type runtime --since 1h`. The other types are `access`, `build`, `firewall`, `backend-access` and `database`. Access, firewall and backend-access logs are off in a new preview environment; `aws amplifygen3 logs-config get --app NAME --env preview` shows what is on and how to turn on the rest.

### 7. If something goes wrong

| What you see | What it means | What to do |
| --- | --- | --- |
| `error: dependencies are not installed` | Step 2's `pnpm install` was skipped | Run `pnpm install` in the project folder. Nothing was created in the cloud. |
| `error: amplify.jsonc not found` | You are in the wrong folder | `cd` into the folder that contains `amplify.jsonc`. |
| `the AWS CLI with aws amplifygen3 was not found` | Your AWS CLI is older than 2.43.0, or not v2 | Update the AWS CLI, then run `aws amplifygen3 help`. |
| `no AWS Region` or `could not read "NAME" ... in REGION` | No default Region, or the app is in another Region | Pass `--region`, or `aws configure set region <region>`. |
| `The security token included in the request is expired` | Your AWS login expired | Sign in again (`aws sso login` or `aws configure`) and rerun. |
| `create failed` or `deploy failed`, then the CLI's own message | Read the message | A permission error usually means your AWS user lacks Amplify permissions (step 1). For a build error run `aws amplifygen3 logs get --app NAME --env preview --log-type build`. |
| `401 invalid_credential: The request signature is not valid for this backend` from a script of your own | The SDK signed for the wrong Region. A backend address has no Region in it, so it signs for `AWS_REGION` or `AWS_DEFAULT_REGION` | `export AWS_REGION=<your app's Region>` before running the script (documented under "API keys and roles" in the user guide). |
| `Email or password is incorrect.` | Wrong dashboard login | Set a new password with the `backend user edit` command in step 5. |
| Signed in but "No readings yet" | The account is not on the `viewers` list | Run `node scripts/add-user.mjs --email that-address`. |
| `Dexcom sign-in is paused until HH:MM (...)` | Dexcom refused the login, and the app stopped trying on purpose so it cannot lock your Dexcom account | Check the login in the Dexcom app, then run setup again with the right password. |
| `Dexcom is not answering (...). Retrying automatically.` | Dexcom's service returned an error or timed out | Wait. Nothing to do. |
| `Stale data: no reading for N min` | Nobody opened the app lately, or the phone is not uploading | Open the dashboard: a view starts a sync. If it stays stale, check the Dexcom app. |
| `the backend is paused` / `Deployment failed. Backend status: PAUSED` | On the free Basic plan Amplify pauses a backend that no branch has used for 7 days, or that used up its monthly BCU-hours. A request does not resume it | `aws amplifygen3 backend resume --app NAME`, wait until `aws amplifygen3 app get --app NAME` shows the backend as READY. |

### 8. Remove everything

```
aws amplifygen3 db dump --app NAME --env preview       # optional: saves your tables (not your sign-in users)
aws amplifygen3 app delete --app NAME --yes
```

It deletes the app's environments and deployments and every environment's database, including all readings and sign-in users, with no final snapshot (`db dump` needs Docker or Finch, or your own `pg_dump` 17 or later). The CloudWatch log groups under `/aws/amplifygen3/NAME/` are kept; delete them in CloudWatch Logs if you want them gone.

### Cost

The Basic plan is $0 a month. Its allowances are on the [Amplify pricing page](https://aws.amazon.com/amplify/pricing/) and in "Pricing and spend limits" in the user guide:

- 25 apps, with 2 environments each
- 2 backends per account (10 on Pro), each with its own Postgres database
- 5 vCPU-hours and 400 GB-hours of server compute (builds count too)
- 1 million CDN requests and 100 GB of data transfer
- 100 BCU-hours for each backend
- 2 GB-months of database storage for the account, 1 GB-month for each branch

**Overage is not available on Basic.** When you pass the CDN or data-transfer allowance the site stops serving until it resets; when you pass the backend's BCU-hours Amplify pauses the backend. CloudWatch Logs are billed separately by CloudWatch (free tier: 5 GB a month).

Will a follower fit? A dashboard tab left open all month makes 86,400 sync calls, 8.6% of the million requests if each call counts. A year of readings is 105,120 rows, which took 17 MB in a local Postgres, under 1% of the 2 GB. Compute was not measured: the **Monitoring** page in the Amplify console shows requests, latency and data out for each environment, so look at it after a week.

## Keep your Dexcom account safe

If you also run Nightscout or another Share client on the same Dexcom account, rejected sign-ins from this app can lock that account too. The bridge is built to avoid that:

- One Dexcom call per 150 s across all instances (a single conditional UPDATE decides who goes).
- A failed sign-in locks the bridge for 30, 60, 120, 240, then 360 minutes. Any refusal it does not recognise during sign-in counts as a failed sign-in.
- 30 minutes are reserved before every sign-in, so a crash right after one cannot lead to a quick second attempt.
- Changing the Dexcom credentials unlocks it; nothing else does.

**Kill switch** (`db query` needs Docker or Finch running, or your own `psql` 16 or later passed with `--psql`):

```
aws amplifygen3 db query "update public.bridge_state set locked_until = now() + interval '1 day' where id = 1" --env preview     # stop
aws amplifygen3 db query "update public.bridge_state set locked_until = null where id = 1" --env preview                          # resume
```

## Things to know before you rely on it

- **Nothing runs while nobody is looking.** The app instance stops about five and a half minutes after the last request, and its timer stops with it. Every dashboard or API read starts a sync that fills the gap, but Dexcom Share returns at most 24 hours, so a longer period with nobody looking leaves a hole.
- **The backend sleeps** after 5 minutes without traffic and the next request wakes it in seconds (measured once each: 1.6 s after 7 minutes, 5.0 s after about 17 hours, against 0.3 s warm). The first page load of a sleeping app took about 1.3 s instead of 0.15 s. On the free Basic plan a backend that no branch has used for 7 days is paused instead, and a request does not wake a paused one (see "If something goes wrong").
- **To avoid holes**, open the dashboard or poll the API at least once a day, or add a scheduled Lambda function on Amazon EventBridge Scheduler that calls the backend. This app does not use one, so it stays on the free Basic plan; Lambda and EventBridge Scheduler are billed separately.
- **Variables.** The setup script stores `BRIDGE_PASSWORD` and `NS_API_SECRET` as secrets and the Dexcom user name and server as plain variables. Secrets are masked by `var list` and `var get`, but a plain variable's value is shown by both, so do not run them in a shared terminal or CI log. Set a new secret with `aws amplifygen3 var set NAME --secret`; without `--secret` the variable becomes plain.
- **The public sync route** (`POST /api/bridge/sync`) answers with a status only and cannot make Dexcom calls faster than the limits above. It does cost one database round trip per call.
- **No WebSockets, no `pg_cron`.** A WebSocket upgrade request gets a 400 from CloudFront, and the user guide does not mention WebSockets. The dashboard polls every 30 s instead. A migration that creates `pg_cron` fails with `permission denied to create extension`; the user guide lists the extensions you can use.
- **`aws amplifygen3 migration list` can say nothing was applied.** After a deploy it printed `0 applied, 2 pending` although both migrations had run and the app reads and writes the tables. If you see this, check the tables, not the list.
- **`aws amplifygen3 app get` shows no usage.** The console's Monitoring page does; from the command line there is no way to see how much of your Basic allowance you have used.
- Browsers can read five status columns of `bridge_state` and never the Dexcom session id (`scripts/rls-check.mjs`, 15 checks).

## Tests

```
pnpm run test                          # 43 unit tests, no network
node scripts/test-users.mjs create     # a throwaway viewer and outsider for the next two checks
node scripts/rls-check.mjs             # privilege boundary of the bridge tables, against your deployed app (15 checks)
node scripts/e2e.mjs                   # end to end against your deployed app (live mode: never writes a glucose row)
node scripts/test-users.mjs delete     # remove them again
node scripts/feed-gaps.mjs 24          # read-only: readings and gaps stored in the last 24 h (counts and times only)
node scripts/size-ladder-safe.mjs      # request bodies of 1 KB to 64 KB, all invalid so nothing is stored
node scripts/store-check.mjs           # the real SQL against a LOCAL backend with a fake Dexcom (needs `aws amplifygen3 local run`)
```

`scripts/cloud-claim-check.mjs` runs the claim SQL against a cloud database and refuses to run if the bridge has ever synced. `scripts/probe-sleep.mjs` measures what the first backend call sees after a long idle. Every script that signs requests reads the app's Region from the AWS CLI; for your own scripts, `export AWS_REGION=<your app's Region>`.

## Layout

`lib/dexcom.ts` Share client and mapping · `lib/bridge-core.ts` decisions (claim, lock, backoff) · `lib/bridge-store.ts` the SQL · `lib/bridge.ts` wiring and timer ·
`app/api/` routes · `components/Dashboard.tsx` · `migrations/` schema and row level security · `scripts/` setup, users and checks.

The Dexcom client is written from the documented behaviour of the Share web service as implemented by the MIT-licensed pydexcom. No code is copied from Nightscout's GPL-3.0 bridge.

## License

MIT. See [LICENSE](LICENSE).
