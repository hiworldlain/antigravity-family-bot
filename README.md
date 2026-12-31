# Antigravity family bot

Splits one shared Google Antigravity plan between your family, on Telegram. Google AI Ultra counts as 20 Pros a week. A plan file says how many Pros each person gets, and a family bot tells them how much they have used.

```
Sam, your share of the family plan:
Gemini: 1.2 of 3 Pros used (40%), 1.8 Pros left (60%), resets Wed 30 Dec, 4:39 PM
Claude and GPT: 0.3 of 3 Pros used (10%), 2.7 Pros left (90%), resets Thu 31 Dec, 1:59 AM
```

- **Each person** gets a message when 50% and when 100% of their Pros are used, when the whole plan runs out and when it is back.
- **At 100%,** the counter on their computers pauses Antigravity for them until the reset. Work that is already running may finish.
- **Your family's group chat** gets a message about the whole plan only when a weekly quota runs out or resets (send `/usage` anytime to check in between).
- **You** get all of these, and the week's total an hour before each reset: the whole plan, everyone's share and tokens, and how much of each share is an estimate. Only you hear when someone's counter is broken.
- **Everyone** can ask the bot anything, in private or in the group, such as "how much do I have left?". Your [Hermes](https://github.com/NousResearch/hermes-agent) profile `family-agent` answers.

**Who runs what:** each person uses Antigravity on their own computer with their own Google account. A small counter there reports how many tokens they use. Your Mac only runs the bot.

**Everyone must be in your Google family group.** Google says that Antigravity limits are [shared by the entire family group](https://support.google.com/googleone/answer/9004015). The bot can't see the use of someone outside it.

The bot reads the real quota on your Mac by itself, which uses none of it. There is no web page. Your own Hermes bot is not involved.

## Set it up

Do this on a computer that stays on, such as a Mac mini, where Hermes is installed and you already chat with your own Hermes bot on Telegram.

**1. Install Google's Antigravity command and sign in** with your own account, or any account in the family group:

```
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy login
```

Check that `agy usage` prints your quota.

**2. Get this repository, and make the family's Hermes profile:**

```
git clone https://github.com/hiworldlain/antigravity-family-bot
cd antigravity-family-bot
hermes profile create family-agent
hermes -p family-agent chat
```

The last line starts a chat. If it doesn't answer, give the profile a model first, as you did for your own Hermes.

Tell the agent what its job is. Copy `agent/SOUL.md` from this repository to `~/.hermes/profiles/family-agent/SOUL.md`. In the copy, write your name in place of `OWNER`, and the full places of the two files in your home folder in place of `PLAN_FILE` and `USAGE_FILE`, such as `/Users/sam/family-plan.md` and `/Users/sam/family-usage.md`.

**3. Make the bot.** In Telegram, send `/newbot` to [@BotFather](https://t.me/BotFather) and follow the steps. Copy the token it gives you, and keep it private. Don't use your own Hermes bot, and don't put this token into Hermes.

**4. Deploy your private relay.** The counters and the bot communicate through your own authenticated relay on Google Cloud's free Starter Tier (Cloud Run + Firestore — 24-hour message retention, 32 KB payloads, up to 5,000 posts/topic/day, and 2-minute counter checks):

```
./relay/deploy.sh
```

It prints an unclaimed `https://...run.app#<claim_secret>` line protected by a one-time claim secret. Leave it unclaimed until the next step so only your Mac generates and holds the bearer token. Re-running `./relay/deploy.sh` later updates the relay code in place without rotating `CLAIM_SECRET` or requiring a re-claim.

**5. Switch it on.** Paste the Telegram bot token and the `URL#secret` line from `deploy.sh` into the boxes that open:

```
python3 family_limit.py setup
```

`setup` generates a random bearer token on your Mac, claims the relay once (saving only its SHA-256 hash in Firestore), and stores the URL and bearer token in `bot.json` (`0600`). Running `python3 family_limit.py setup` later for upgrades reuses your saved relay without asking again; use `python3 family_limit.py setup --relay` when you want to switch to a new relay. Once claimed, `/_claim` refuses all further requests. If a token is ever exposed, either deploy a fresh relay service/URL and switch seamlessly with `setup --relay`, or reset the existing relay in place by deleting `relay/config` in Firestore, re-running `CLAIM_SECRET=<new-secret> ./relay/deploy.sh`, running `setup --relay`, tapping **Yes, send it** in Telegram when prompted, and re-sending `/counter` (existing counters cannot auto-update over a revoked token on the same URL). To keep the two plan files somewhere else than in your home folder, write the place after `setup`, such as `setup ~/family/family-plan.md`. Don't use Documents, Desktop or Downloads, because macOS can keep background programs out of those.

**6. Open the link that it prints and tap Start.** The bot knows you from Hermes' own list of allowed users, `TELEGRAM_ALLOWED_USERS` in `~/.hermes/.env`. The first one there must be you.

On a Mac, the bot runs in the background and starts when you log in, so log in again after a power cut or a restart. On other systems, keep the command that it prints running.

## Add the group chat

Add the bot to your family's group yourself. It ignores groups that someone else adds it to, until you write to it there.

In the group, `/usage` shows the whole plan, and your own share if you have one. To talk to the bot, mention `@<bot_username>` directly (plain replies to the bot's messages without `@<bot_username>` do not trigger a reply).

**To let the bot see recent group messages as context when mentioned, make it an admin of the group** (you can turn all of its admin rights off). It never replies unprompted to normal chat or forwarded messages; it only keeps up to 20 recent messages (within 2 hours) in memory as read-only context for the next `@<bot_username>` mention.

## Give everyone their Pros

Write to the bot in Telegram what you want, in private or by mentioning `@<bot_username>` in the group: "give Sam 3 and Kim 1". `family-agent` works out what you mean, and the bot changes the plan and tells you the result. It does this only for you, only with the names and numbers in your own message (never from background context or forwarded messages), and never gives out more than 20 Pros.

These work too, in private or in the group:

| Send | What happens |
| --- | --- |
| `/add Sam 3, Kim 1` | Gives them these Pros, or changes them |
| `/remove Sam` | Takes Sam out for good |
| `/pause off` | In private, stops pausing people at 100%. They still get a message. `/pause on` starts it again. |
| `/reset [gemini\|claude]` | In private, clears tracked shares and realigns one or both weekly quotas with the current live reading |
| `/donemove` | In private, ends an active relay migration early and stops polling the old relay |
| `/usage` | In private, shows the whole plan and everyone's share |

The plan is kept in `family-plan.md` in your home folder, with one line for each person, like `- Sam: 3`. You can also change that file, or ask `family-agent` in a normal chat in the Hermes app. The bot reads it every minute. If a line has a mistake, the bot tells you and keeps the old plan.

The bot also writes `family-usage.md` next to the plan file every minute, so that `family-agent` can tell you in the Hermes app what everyone has used, with the tokens of each model and a compact audit trail of recent quota drops and resets. Hermes must be allowed to read that folder.

Then each person does this:

1. Tap **Join** under the bot's message in the group, press **Start** and choose their name. The bot tells you who has joined. Only people in the group can do this. If the button is far up, write `/join` in the group to get it again. For someone else, `/usage` shows you a private link that works for one person.
2. On each computer where they use Antigravity, also if it is only controlled from a phone, save the `family-counter.js` file from the bot in Downloads, and paste the one line that the bot sends into Terminal or PowerShell. Nothing else has to be installed, because it uses the Node.js inside Antigravity.
3. Restart Antigravity (you can delete the downloaded `family-counter.js` copy afterward, since it holds your private token and has been copied into `~/.family-counter`). A Mac also says that software from Google can run in the background. That is the counter, which checks local Antigravity logs every 2 minutes, sending nothing when idle, and checks for signed updates once an hour.

They can send the bot `/usage` to see their share, and `/counter` to get the file and the line again. To take the counter off a computer: run `~/.family-counter/run remove` in Terminal on a Mac, or `& "$HOME\.family-counter\run.cmd" remove` in PowerShell on Windows. Someone who only has the `agy` command, without the app, needs [Node.js](https://nodejs.org) and runs `node ~/Downloads/family-counter.js`. Node.js 18 is enough to count. From 22.13 on, the counter also reads SQLite `gen_metadata` directly and notices when it is broken.

Both lines were tried on real computers, a Mac and a PC with Windows.

**Add yourself the same way.** You need no link if your name in the plan is your first name in Telegram. Send `/counter` to get your counter. Use that no counter explains is charged to you when nobody else worked around that time, so be in the plan yourself.

## How the split works

Google reports how much of each weekly quota (`gemini-weekly` and `3p-weekly`) is left, but not who used it. So the counter on each computer reports which model that person used and how many tokens. Every minute, the bot reads the weekly quotas only (never the 5-hour limits) and splits each drop between the people who worked in its tight time window.

- **Big jobs count more.** A cached input token counts as a tenth of a new one, and an output token as six, like in Google's prices for Gemini Pro.
- **Heavy models count more.** At first, Flash, Haiku and GPT-OSS models count as a quarter of the others. When one person works with only one model, the bot learns from the real quota what that model costs, and uses that when people work at the same time. First-party Antigravity models (`auto`, `Orchestrator`, `Neon`, `Carbon`, `Hydrogen`, `Helium`, `Argon`, `Genie`) are counted under Gemini; third-party models (`Claude`, `GPT`) are counted under Claude and GPT.
- **One Pro is always a twentieth (5%) of the weekly plan.** Google doesn't publish a number of credits for this quota, only the percent that is left, so the bot counts in Pros. Even if the bot starts mid-week, a Pro keeps its real size and usage from before the bot started is shown separately rather than shrinking anyone's Pros.
- **Drops settle after 5 minutes, and what is charged locks after 20 minutes.** Google's number can wobble by 1–2% and come back, so the bot waits for a drop to steady and settle (5 minutes) and allows brief concurrent refinement before it locks the drop at 20 minutes. A later report never changes a share that is locked.
- **Every bit of use is charged to someone.** The bot goes through these steps for each drop of the quota:

  | When | What the bot does |
  | --- | --- |
  | 5 minutes to 20 minutes after the drop | Splits it between the requests that fit in time (from 10 minutes before the last change of the quota to 10 minutes after the drop), each up to what it can plausibly cost |
  | Until 1 hour after | What is left waits for late reports from that time, and they pay for it |
  | At 1 hour, if someone worked | The rest is shared out by the tokens that everyone used from 6 hours before the drop until then |
  | At 1 hour, if nobody worked | The rest goes to you, the owner. If you aren't in the plan, everyone pays by their Pros |

  In your `/usage`, the last two steps are marked, like `0.8 of 5 Pros (16%), 0.4 estimated`. Others see only their total. "Unknown" is left only for use while nobody was in the plan.
- **Clean resets on scheduled rollovers and bonus quota gifts.** When a weekly quota resets on schedule, refills back to 100% from an official bonus gift, or jumps up past recent unfinalized drops, the bot hard-clears that quota's prior shares, drops, tokens, and Unknowns and blocks pre-reset requests from bleeding into the new cycle. Any inconsistent state auto-heals on check, and the owner can run `/reset` in private if needed.
- **Use without a counter is charged to the wrong person.** It comes from a computer without a counter, or from Remote Agents, which run on Google's computers, and the bot can't tell whose it is. Know these effects:
  - Someone without a counter, or with a broken one, uses up the Pros of the people who work at the same time, or yours.
  - Your own Remote Agents count for you while nobody else works, so you can reach 50% or 100% and be paused by them. Give yourself more Pros, or send `/pause off`.
  - While others work, Remote Agents are charged to them as well, by their tokens.
  - An estimate can come up to 1 hour late, and so can the message and the pause that follow from it.

  Each step is recorded with its reason in `family-usage.md` and in `bot.log`.
- **It is an estimate.** The total is Google's, but each person's part is worked out from the tokens.
- **The pause works on trust.** It covers only the models whose Pros are used up. To end it early, give the person more Pros. Someone who takes the counter off is not paused, and their use is charged to the others (see above). If the counter has a problem, Antigravity carries on as normal.
- **What people write in Antigravity stays private.** The counter reads only the model name, timestamp, and token counts from Antigravity's local SQLite `gen_metadata` records (with `transcript_full.jsonl` fallback). It sends only those numbers plus a random computer ID, OS, version, and health state through your private authenticated relay under a long random topic, flushing promptly when a turn ends.

## Broken counters and new versions

Every 2 minutes, each counter checks local Antigravity conversation databases (including active sessions) to catch any turns that hooks missed, compares how many requests Antigravity recorded with how many were counted, and sends nothing over the network when idle (checking once an hour for signed counter updates):

| Did Antigravity work? | Was it counted? | What you hear |
| --- | --- | --- |
| No | No | Nothing. A quiet counter is fine. |
| Yes | Yes | Nothing |
| Yes | Only later, by this check | Antigravity doesn't run the counter there |
| Yes | Yes, but without tokens | An update of Antigravity has probably changed its files |
| Yes | No | The counter is broken |

The bot writes to you once about each problem, and only to you. It needs about 3 requests to be sure. `family-agent` looks after the counters in its own chat in the Hermes app, called "Counter watch", and you can ask it about them there or in Telegram: "is everyone's counter OK?". A computer that is off sends nothing, and a counter that can't run at all can't say so. Its use is then charged to the others or to you, as an estimate.

**When there is a new version of the counter,** put it on this computer with `git pull` and the setup. You can try it on your own computers first, because `/counter` gives you the newest one and everyone else the last one that you released. The bot then asks you if it should go to everyone. After you tap **Yes, send it**, each computer takes it within about an hour. It checks that the version was signed on your computer, tries it, and keeps the old one if it doesn't work. The key for that is made in the setup and never leaves your computer.

**To move existing counters to a new self-hosted relay** (for example, when changing Google Cloud projects or regions), deploy the new relay with `./relay/deploy.sh`, run `python3 family_limit.py setup --relay`, and paste the new `URL#secret` line printed by `deploy.sh` to claim it. Next, tap **Yes, send it** in Telegram when the bot asks to release the signed counter update. Keep the old relay running while family computers verify the signature, test the new relay connection, and switch over automatically—nobody in the family has to run anything by hand. As soon as all active computers have reported on the new relay (keeping a 30-day grace window for offline computers, or end early anytime with `/donemove`), the bot reads the old relay one final time for them and stops polling it. `/usage` shows the live move progress until every computer has moved.

**To move the bot to another computer,** copy the whole folder `~/.hermes/profiles/family-agent/family-limit` and the plan file, and run the setup there. Without that folder, everyone has to join and set up the counter again.

## What the family can reach

Commands and numbers are answered by the script, without AI. Every other message goes to `family-agent` in a Hermes chat that is made with all of its tools off. When you ask for other Pros, the agent only writes down the change, and the script checks that it was you. So nobody can use the bot to open files or run commands on your computer, even if you give that profile tools for your own use. This was checked with Hermes 1.1.0. Only the chat "Counter watch" keeps the tools that you gave the profile. Nobody can write there from Telegram.

- **You see the chats in the Hermes app.** Your own Telegram chat and each group are listed under `family-agent`, as "Telegram: ..." with the name. What you type there is answered there, but it doesn't go to Telegram and can't change the plan. A group gets a new chat every day, and the old ones stay in the list with their day.
- **Private chats of other people are not listed.** They are kept in Hermes' history on this computer, and the bot tells people so when they join.
- **What people write to the bot goes to the AI model that you chose in Hermes.** With a local model, it stays on your computer. With one from a company, that company gets it too.
- **The agent answers one question at a time,** so that your own bot stays quick if they share a local model.

## Look after it

| What you want | Command |
| --- | --- |
| See the quota now | `agy usage` |
| See what everyone has used | Send `/usage` to the bot, or ask `family-agent` in the Hermes app |
| See if the bot runs | `launchctl print gui/$(id -u)/family-limit.bot` |
| Read its problems | `cat ~/.hermes/profiles/family-agent/family-limit/bot.log` |
| Update it, or use a new token | `git pull`, then `python3 family_limit.py setup` |
| Move to a new relay | Deploy new relay with `./relay/deploy.sh`, then `python3 family_limit.py setup --relay` |
| Go back to an older version | `git checkout` that version, then `python3 family_limit.py setup`. Shares that were already charged stay. |
| See how well the split works | `python3 tools/diagnose_bot.py`. It prints numbers and models, but no names. |

To remove everything on a Mac:

```
launchctl bootout gui/$(id -u)/family-limit.bot
rm ~/Library/LaunchAgents/family-limit.bot.plist
rm -r ~/.hermes/profiles/family-agent/family-limit
```

## If something is wrong

1. **No messages at all.** Send `/usage` to check whether the bot reads the quota, and run `agy usage` on the Mac (if it asks you to sign in, run `agy login`) and check that the computer is on and awake. Silence during normal use is expected: automatic messages go out only when someone reaches 50% or 100% of their Pros, when a weekly quota runs out or resets, or an hour before a reset.
2. **The bot doesn't answer.** Look in the log above. `HTTPError 401` means the token was replaced, so run the setup again. `HTTPError 409` means that something else uses the same bot.
3. **It answers `/usage` but not questions.** Run `hermes -p family-agent chat` and check that the profile's model works.
4. **Someone's share stays at 0%.** Until their first counter connects, `/usage` shows you "no counter yet" next to their name.

## Good to know

- **Gemini has one weekly quota, and Claude and GPT share another.** They reset at different times, so each has its own weekly total.
- **Only the weekly quotas are counted; the shorter 5-hour limits are strictly ignored.** `agy usage` shows both, and the bot only reads `gemini-weekly` and `3p-weekly`.

## Report or fix a bug

[Open an issue](../../issues) and write what you did, what you expected and what happened instead. The last lines of `bot.log` help too. Never post your bot token, an invite link or your own `family-counter.js`, because that file holds your private code.

To fix something yourself, fork the repository, make the change, run the tests and open a pull request.

## Files

- `family_limit.py`: the family bot, the quota messages and the split
- `agent/SOUL.md`: the instructions for `family-agent`
- `counter/family-counter.js`: the counter for each person's computers
- `tools/`: scripts that only read, to check the split (`diagnose_bot.py`), how finely Google's quota moves (`sample_quota.py`) and which token numbers Antigravity writes down (`token_fields.js`)
- `relay/`: self-hosted authenticated relay for Google Cloud Run + Firestore (`main.py`, `deploy.sh`, `firestore.rules`)
- `test/test_family_limit.py`, `test/test_shares.py`, `test/test_relay.py`, `test/run_parallel.py`: the tests. Run them with `python3 test/run_parallel.py` (or `python3 -m unittest discover test`). They need Node.js.

## Contributors

- [@hiworldlain](https://github.com/hiworldlain) — project creator and maintainer
- [@1780628162w-ops](https://github.com/1780628162w-ops) — counter accuracy, quota attribution, and cross-platform reliability
