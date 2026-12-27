# Antigravity family bot

Splits one shared Google Antigravity plan between your family, on Telegram. Google AI Ultra counts as 20 Pros a week. A plan file says how many Pros each person gets, and a family bot tells them how much they have used.

```
Sam, your share of the family plan:
Gemini: 1.2 of 3 Pros used (40%), 1.8 Pros left (60%), resets Wed 30 Dec, 4:39 PM
Claude and GPT: 0.3 of 3 Pros used (10%), 2.7 Pros left (90%), resets Thu 31 Dec, 1:59 AM
```

- **Each person** gets a message when 50% and when 100% of their Pros are used, when the whole plan runs out and when it is back.
- **At 100%,** the counter on their computers pauses Antigravity for them until the reset. Work that is already running may finish.
- **Your family's group chat** gets a message about the whole plan at every 10%.
- **You** get all of these, and the week's total an hour before each reset: the whole plan, everyone's share and tokens, and what was used without a counter. Only you hear when someone's counter is broken.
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

**2. Make the family's Hermes profile,** if you don't have it yet:

```
hermes profile create family-agent
```

Tell the agent what its job is. Copy `agent/SOUL.md` from this repository to `~/.hermes/profiles/family-agent/SOUL.md`, and write your name in place of `OWNER`, and the places of `family-plan.md` and `family-usage.md` in place of `PLAN_FILE` and `USAGE_FILE`.

**3. Make the bot.** In Telegram, send `/newbot` to [@BotFather](https://t.me/BotFather) and follow the steps. Copy the token it gives you, and keep it private. Don't use your own Hermes bot, and don't put this token into Hermes.

**4. Switch it on.** Paste the token into the box that opens:

```
git clone https://github.com/hiworldlain/antigravity-family-bot
cd antigravity-family-bot
python3 family_limit.py setup
```

To keep the plan file somewhere else than in your home folder, write the place after `setup`, such as `setup ~/Documents/family-plan.md`.

**5. Open the link that it prints and tap Start.** The bot knows you from Hermes' own list of allowed users, `TELEGRAM_ALLOWED_USERS` in `~/.hermes/.env`. The first one there must be you.

On a Mac, the bot runs in the background and starts when you log in, so log in again after a power cut or a restart. On other systems, keep the command that it prints running.

## Add the group chat

Add the bot to your family's group yourself. It ignores groups that someone else adds it to, until you write to it there.

In the group, `/usage` shows the whole plan, and your own share if you have one. To talk to the bot, reply to one of its messages or mention its name.

**To let it answer without that, make it an admin of the group.** You can turn all of its admin rights off. Telegram shows an admin every message, so the bot first tells the group that it can see them and that they are kept on your computer. It then answers when it can help, and stays quiet when people talk to each other.

## Give everyone their Pros

Write to the bot in Telegram what you want, in private or in the group: "give Sam 3 and Kim 1". `family-agent` works out what you mean, and the bot changes the plan and tells you the result. It does this only for you, and never gives out more than 20 Pros. In the group, write each name and its number.

These work too, in private or in the group:

| Send | What happens |
| --- | --- |
| `/add Sam 3, Kim 1` | Gives them these Pros, or changes them |
| `/remove Sam` | Takes Sam out for good |
| `/pause off` | In private, stops pausing people at 100%. They still get a message. `/pause on` starts it again. |
| `/usage` | In private, shows the whole plan and everyone's share |

The plan is kept in `family-plan.md` in your home folder, with one line for each person, like `- Sam: 3`. You can also change that file, or ask `family-agent` in a normal chat in the Hermes app. The bot reads it every minute. If a line has a mistake, the bot tells you and keeps the old plan.

The bot also writes `family-usage.md` next to the plan file every 3 minutes, so that `family-agent` can tell you in the Hermes app what everyone has used, with the tokens of each model. Hermes must be allowed to read that folder.

Then each person does this:

1. Tap **Join** under the bot's message in the group, press **Start** and choose their name. The bot tells you who has joined. Only people in the group can do this. If the button is far up, write `/join` in the group to get it again. For someone else, `/usage` shows you a private link that works for one person.
2. On each computer where they use Antigravity, also if it is only controlled from a phone, save the `family-counter.js` file from the bot in Downloads, and paste the one line that the bot sends into Terminal or PowerShell. Nothing else has to be installed, because it uses the Node.js inside Antigravity.
3. Restart Antigravity. A Mac also says that software from Google can run in the background. That is the counter, which checks itself once an hour with Antigravity's own program.

They can send the bot `/usage` to see their share, and `/counter` to get the file and the line again. To take the counter off a computer, paste the line again with `remove` after its last `$f`. Someone who only has the `agy` command, without the app, needs [Node.js](https://nodejs.org) 18 or newer and runs `node ~/Downloads/family-counter.js`.

The line for Windows has not been tried on a real Windows computer yet.

**Add yourself the same way.** You need no link if your name in the plan is your first name in Telegram. Send `/counter` to get your counter. Without a counter on your own computers, your use can be counted as someone else's.

## How the split works

Google reports how much of the weekly quota is left, but not who used it. So the counter on each computer reports which model that person used and how many tokens. Every 3 minutes, the bot reads what is left and splits each drop between the people who worked around that time.

- **Big jobs count more.** A cached input token counts as a tenth of a new one, and an output token as six, like in Google's prices for Gemini Pro.
- **Heavy models count more.** At first, Flash, Haiku and GPT-OSS models count as a quarter of the others. When one person works with only one model, the bot learns from the real quota what that model costs, and uses that when people work at the same time.
- **One Pro is a twentieth of the plan.** Google doesn't publish a number of credits for this quota, only the percent that is left, so the bot counts in Pros. In the first week a Pro is smaller, because shares start from what is left at the first reading. After each reset, they start from the full quota.
- **Shares are 15 to 30 minutes behind.** Google's number often drops by 1% for a few minutes and comes back, so the bot waits until a drop stays. The counters report every 3 minutes, and every 10 minutes after about 6 hours of work in a day, to stay within the relay's daily limit.
- **A late report corrects the last day.** A computer can be closed or offline for hours, so the bot splits the last 24 hours again at every check.
- **Use without a counter** gets its own "Unknown" line after about 2 hours and is charged to nobody. It comes from a computer without a counter, or from Remote Agents, which run on Google's computers. If someone else is working at that moment, it is counted as theirs.
- **It is an estimate.** The total is Google's, but each person's part is worked out from the tokens.
- **The pause works on trust.** It covers only the models whose Pros are used up. To end it early, give the person more Pros. Someone who takes the counter off is not paused, and their use shows up as "Unknown". If the counter has a problem, Antigravity carries on as normal.
- **What people write in Antigravity stays private.** The counter looks in Antigravity's chat files for the token numbers. It sends the time, the name of the model and the numbers. About itself, it sends a random name for the computer, the system, its version and if it works. They travel through [ntfy.sh](https://ntfy.sh), a free public relay, under a long random name.

## Broken counters and new versions

About once an hour, each counter checks itself. It compares on that computer how many requests Antigravity has written down with how many were counted, and sends only the result:

| Did Antigravity work? | Was it counted? | What you hear |
| --- | --- | --- |
| No | No | Nothing. A quiet counter is fine. |
| Yes | Yes | Nothing |
| Yes | Only later, by this check | Antigravity doesn't run the counter there |
| Yes | Yes, but without tokens | An update of Antigravity has probably changed its files |
| Yes | No | The counter is broken |

The bot writes to you once about each problem, and only to you. It needs about 3 requests to be sure. `family-agent` looks after the counters in its own chat in the Hermes app, called "Counter watch", and you can ask it about them there or in Telegram: "is everyone's counter OK?". A computer that is off sends nothing, and a counter that can't run at all can't say so. Its use then shows up as "Unknown".

**When there is a new version of the counter,** put it on this computer with `git pull` and the setup. You can try it on your own computers first, because `/counter` gives you the newest one and everyone else the last one that you released. The bot then asks you if it should go to everyone. After you tap **Yes, send it**, each computer takes it within about an hour. It checks that the version was signed on your computer, tries it, and keeps the old one if it doesn't work. The key for that is made in the setup and never leaves your computer. Make a copy of `update-key.pem` if you move the bot to another computer, or everyone has to set up the counter again.

## What the family can reach

Commands and numbers are answered by the script, without AI. Every other message goes to `family-agent` in a Hermes chat that is made with all of its tools off. When you ask for other Pros, the agent only writes down the change, and the script checks that it was you. So nobody can use the bot to open files or run commands on your computer, even if you give that profile tools for your own use. This was checked with Hermes 1.1.0. Only the chat "Counter watch" keeps the tools that you gave the profile. Nobody can write there from Telegram.

- **You see the chats in the Hermes app.** Your own Telegram chat and each group are listed under `family-agent`, as "Telegram: ..." with the name. What you type there is answered there, but it doesn't go to Telegram and can't change the plan. A group gets a new chat every day, and the old ones stay in the list with their day.
- **Private chats of other people are not listed.** They are kept in Hermes' history on this computer, and the bot tells people so when they join.
- **The agent answers one question at a time,** so that your own bot stays quick if they share a local model.

## Look after it

| What you want | Command |
| --- | --- |
| See the quota now | `agy usage` |
| See what everyone has used | Send `/usage` to the bot, or ask `family-agent` in the Hermes app |
| See if the bot runs | `launchctl print gui/$(id -u)/family-limit.bot` |
| Read its problems | `cat ~/.hermes/profiles/family-agent/family-limit/bot.log` |
| Update it, or use a new token | `git pull`, then `python3 family_limit.py setup` |

To remove everything on a Mac:

```
launchctl bootout gui/$(id -u)/family-limit.bot
rm ~/Library/LaunchAgents/family-limit.bot.plist
rm -r ~/.hermes/profiles/family-agent/family-limit
```

## If something is wrong

1. **No messages at all.** Run `agy usage`. If it asks you to sign in, run `agy login`. Then check that the computer is on and awake. Silence can also be normal: the next message comes only after another 10% is used.
2. **The bot doesn't answer.** Look in the log above. `HTTPError 401` means the token was replaced, so run the setup again. `HTTPError 409` means that something else uses the same bot.
3. **It answers `/usage` but not questions.** Run `hermes -p family-agent chat` and check that the profile's model works.
4. **Someone's share stays at 0%.** Until their first counter connects, `/usage` shows you that they have not set it up yet.

## Good to know

- **Gemini has one weekly quota, and Claude and GPT share another.** They reset at different times, so each has its own weekly total.
- **The shorter 5-hour limits are not included.** `agy usage` shows those.

## Report or fix a bug

[Open an issue](../../issues) and write what you did, what you expected and what happened instead. The last lines of `bot.log` help too. Never post your bot token, an invite link or your own `family-counter.js`, because that file holds your private code.

To fix something yourself, fork the repository, make the change, run the tests and open a pull request. Tries on Windows are very welcome.

## Files

- `family_limit.py`: the family bot, the quota messages and the split
- `agent/SOUL.md`: the instructions for `family-agent`
- `counter/family-counter.js`: the counter for each person's computers
- `test/test_family_limit.py`: the tests. Run them with `python3 -m unittest discover test`. They need Node.js.

## Contributors

- [@hiworldlain](https://github.com/hiworldlain) — project creator and maintainer
- [@1780628162w-ops](https://github.com/1780628162w-ops) — counter accuracy, quota attribution, and cross-platform reliability
