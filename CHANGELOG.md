# Changelog

Notable changes to tududi. Versions match the git tags and the
`chrisvel/tududi` image tags (without the `v`).

## Unreleased

### Added

- Drag an Inbox item onto an area in the sidebar to file it there. It becomes
  a task in that area, with the tags, project, dates, repeat, person and files
  it would get from "Save as Task", and leaves the Inbox. The area you drop it
  on wins over a `~Area` in its text.
- Marketing hosts (`TUDUDI_LANDING_HOSTS`) serve `/.well-known/security.txt`,
  which points to private vulnerability reporting on this fork's GitHub
  repository. `SECURITY.md` points there too. Ported from upstream
  chrisvel/tududi#2236.

### Security

- Require js-yaml 4.3.3 or newer for the nested 4.x copies
  (GHSA-2xrw-5p2q-h55j).

### Fixed

- The calendar sync conflict screen no longer picks the server's version for
  you. Each conflict needs your choice before anything is applied, so a task
  you never looked at is not overwritten.
- The calendar sync card now warns you when a conflict needs your choice, and
  gives you a button to open it. The warning never appeared before.
- Resolving a calendar sync conflict right after the server refused a save no
  longer deletes the task. The conflict now waits until a sync has fetched the
  server's version. Keeping the local version also keeps edits you made while
  the conflict was waiting. The conflict screen shows due date differences, and
  asks you to choose when it has no differences to show.
- Choosing to keep the local version of a calendar sync conflict now sticks.
  A later sync could silently replace it with the other server's version, and
  the local version was never sent there. For a conflict that was already
  waiting when you updated, you may be asked to choose once more.
- Calendar sync no longer loses an edit made on the other server when the
  download or saving of that task fails, or after a dry run. The next sync
  asks for it again, and stops after five failed syncs in a row. Only servers
  that use sync tokens were affected.
- The card at the top of Today asks how much you did for a habit that counts
  an amount, where "Mark done" only showed an error. For a quit habit it shows
  "Slipped", where "Mark done" recorded a slip. The "Add" button of the amount
  field has its colours again.
- The API's completion time numbers include tasks you tick off without first
  marking them in progress, timed from when they were created. They reported
  no completion data for such a task and left it out of the averages. The
  productivity metrics also count the tasks you created, which always showed
  as 0.
- You can check habits on and off from the Today page. A planned habit's row
  has the same check-in control as the Habits page, and clicking the tick of a
  done habit takes back the day's latest check-in. Ported from upstream
  chrisvel/tududi#2229.
- Saving someone else's task that you have edit rights on keeps the owner's
  tags. They were replaced by copies in your own tag list, including when you
  only changed the status. AI assistants connected over MCP had the same fault.
- When you remove someone from a project, a person they gave edit rights on
  your task no longer keeps those rights because someone else shared it with
  them as view only. They keep view access, and keep edit rights only if
  someone else still gives them. This also holds for a task that left the
  project without the move being recorded in its history. Moving a task to
  another parent task or goal, away from the one that gave edit rights, no
  longer ends a view-only share the task is still under, and also ends edit
  rights on a task you had shared as view only. A move that only changes the
  project does not: edit rights the old project's share added to your view-only
  share of a task stay. Moving many shared tasks at once no longer stalls the
  app. Accepting your invitations also opens a task that was moved while they
  were unanswered.

  Shares made before this update are not corrected, so someone may still have
  edit rights they should have lost. To fix one, remove that person from the
  shares of the task, or of the parent task, project or goal you shared with
  them, and share it again at the level you want.
- The next dates listed on a task that repeats monthly now start from its due
  date, so they match where the task moves when you complete it. A task due
  every 3 months could list the wrong months, and one due this month could
  leave this month out. An overdue task that repeats from its completion date
  lists dates counted from today, whatever its repeat type.
- You can save changes to a goal you have edit rights on even when you cannot
  edit the area it is in. Every save failed with "Invalid area".
- AI assistants connected over MCP can open and edit goals and areas shared
  with you, following the same rules as the web app. They were listed, then
  reported as not found. Only the owner can delete them.
- When someone's access to your project drops from edit to view only, people
  they gave edit rights on your tasks drop to view only too, unless someone who
  can edit the task still gives them edit rights. A share you made of the task
  itself goes back to the level you gave. The same applies when someone loses
  your project completely, to people left with view only who had given others
  edit rights. If the person gets edit rights back, they have to share again.
  Rights passed on by someone who had already dropped to view only before this
  update are not corrected.
- Searching for several tags, or opening a saved view that uses them, shows
  nothing when one of the tags no longer exists. That tag was ignored, so items
  with only the other tags were shown.
- You can change the status of a task you have edit rights on even when you
  cannot edit the project, area, goal or parent task it is filed under.
- Changing a subtask's status in the task window no longer removes the
  subtask's area.
- Completing a repeating task counts in Reports (completions per week and per
  area), in the statistics AI assistants read over MCP and in the "Completed
  Today" list of the Telegram summary. Only the last occurrence of a series
  was counted there.
- Typing "every 2nd day" or "every third week" when you add a task repeats it
  at that interval. "Every 2nd day" made a task that repeated on the 2nd of
  each month, and "every 4th of July" one that repeated on the 4th of each
  month; that one now only sets the date.
- Adding a subtask in the task window or on the task page no longer deletes
  subtasks that screen had not loaded, such as ones added on another device.
  New subtasks go to the end of the list and take the parent's priority, and
  people who can edit a shared task can add subtasks to it. Reload open tabs
  to get the fix.
- A subtask added by an AI assistant connected over MCP goes to the end of the
  list instead of the top.

## 2.2.1

### Added

- Search has a "has no Area" filter. It finds tasks that have no area of their
  own and are not in a project that has one. Add "has no Project" to list only
  the tasks that are not filed anywhere.

### Fixed

- AI assistants connected over MCP that ask to include archived contacts get
  active and archived contacts. They got only the archived ones.
- Search no longer shows results for text you have since changed or cleared
  when an older search answers late.
- The month arrows in the calendar and in the date and time picker no longer
  skip a month or stay put when you are on the 29th to 31st.
- Asking an AI assistant connected over MCP for habit check-ins or statistics
  by date now covers whole days in your timezone, including the end day.

## 2.2.0

### Added

- An instance that runs in hosted mode can offer a churn report: a read-only
  summary at `GET /api/churn-report` with totals of sign-ups, trials,
  subscriptions, cancellations and deleted accounts, and nothing that
  identifies a person. It is off until `TUDUDI_CHURN_REPORT_TOKEN` is set.
  In hosted mode, deleting an account now adds to anonymous daily totals.
  Ported from upstream chrisvel/tududi#2222.
- Three color themes, Sage, Clay and Mulberry, next to the current look, now
  called Classic. Appearance has its own page in the top-right user menu
  instead of a tab in Profile Settings, and choices save when you click them.
  Ported from upstream chrisvel/tududi#2225.

### Changed

- Links to the Cloud marketing homepage show a new preview picture, and a
  title and description written for sharing, in all 26 languages. The homepage
  is served only on the hostnames in `TUDUDI_LANDING_HOSTS`. Ported from
  upstream chrisvel/tududi#2224.
- In light mode, text that sits on a background photo turns light on dark
  photos and darker on the others, so titles are easier to read. Ported from
  upstream chrisvel/tududi#2225.
- Saving your profile no longer turns the System light or dark mode off.
  Ported from upstream chrisvel/tududi#2225.

## 2.1.12

### Changed

- The Cloud marketing homepage has a new design built around a building, in
  all 26 languages. It is served only on the hostnames in
  `TUDUDI_LANDING_HOSTS`. Ported from upstream chrisvel/tududi#2221.
- When a decided price rise starts, the marketing pages, the blog and the
  subscription page show the new price by themselves. The built-in rise
  starts on 1 January 2027 (UTC). What the payment provider charges is set
  there and does not follow. A site that sets its own prices in
  `TUDUDI_PRICING_JSON` and plans no rise must include `"next":null`. Ported
  from upstream chrisvel/tududi#2221.

### Fixed

- Completing the last occurrence of a repeating task counts it once in the
  completed today list and in the weekly completion numbers, not twice.

## 2.1.11

### Security

- Updated semver, postcss-selector-parser, css-select, htmlparser2 and
  domutils, which are used only in development, to patched releases. Raised
  the minimum versions of axios, hono, es-toolkit and unzipper to patched
  releases that were already installed. Ported from upstream
  chrisvel/tududi#2218.

## 2.1.10

### Fixed

- Someone who can edit your task or note can no longer move it to a project,
  area, goal or parent task you cannot edit yourself. This holds on the web,
  over MCP, through CalDAV and in spreadsheet imports, where the rest of the
  row is still applied. Sharing a goal now covers only the goal owner's items,
  a subtask moved to another project leaves its parent, and tasks, lists,
  project pages, search and the Everyone views leave out subtasks you cannot
  open. On the first start, a migration takes subtasks that sit in a different
  project than their parent out from under it, and removes access that shared
  goals gave over other people's items, unless another share still gives it.
  It saves what it changes, so it can be undone: see "Undoing the 2.1.10
  sharing clean-up" in `docs/database.md`. Ported from upstream
  chrisvel/tududi#2214.
- Moving a parent task no longer carries someone else's subtask to a place its
  owner cannot edit. The subtask leaves the parent and stays in its project.
  One its owner had already moved to another project is not pulled back. A
  subtask without a project of its own is open through the project or area of a
  task above it only if the subtask's owner can open that place too.
- When you stop sharing a project, access to your tasks also ends for people
  the other person had passed them on to, by sharing a parent task or project
  of their own. That includes people who passed a task on to each other, and
  tasks that were taken out of the project before you stopped sharing it. They
  can no longer pass on a task they cannot open.
- When you stop sharing a project, the other person is also taken off your open
  tasks that had already left it, unless they can still open the task in
  another way. Task history now records a move that names the project by its
  uid, which this relies on.
- When you assign a task that is not in a project to someone and they add steps
  to it, you can open and edit those steps, on the web and over MCP. A
  migration does the same for steps added before, if they have not changed
  since they were added. For any other, whoever added it can add it again.

## 2.1.9

### Added

- The Cloud plans page and the trial reminder email announce a decided price
  rise until the day it starts, as the marketing page already does.
- MCP apps that sign in with OAuth (claude.ai connectors, ChatGPT, the Claude
  apps) can now connect to tududi without an API key: tududi runs its own
  OAuth server, you approve the app on a consent page, and Profile > MCP
  lists connected apps so you can remove them. It is on when the public URL
  is https (or localhost) and `TUDUDI_ENCRYPTION_KEY` or
  `TUDUDI_SESSION_SECRET` is set; `TUDUDI_MCP_OAUTH=false` turns it off. The
  tokens it issues open only the MCP endpoint. See
  `docs/14-mcp-integration.md`. Ported from upstream chrisvel/tududi#2185.
- The focus timer now sounds an alarm and leaves a notification that stays
  visible when a session ends, so you do not miss it. The timer also counts
  from the clock, so it ends on time in a background tab. The notification
  appears only if you allow notifications, which browsers usually offer only
  over HTTPS or on `localhost`; without it you still get the sound and the
  on-page message.
- Telegram bot tokens and remote calendar (CalDAV) passwords are now
  encrypted at rest with the same key as every other stored secret. Values
  saved earlier are encrypted on the next start, and older CalDAV passwords
  still read. `npm run secrets:rotate` (with `--dry-run` to preview) moves
  every stored secret to the current key so an old key can be retired; see
  `docs/32-encryption-keys.md`.
- The task side panel can now copy a link to the task and delete the task, so
  a task opened from search or a list no longer has to be opened on its own
  page first.
- Notes opens on a table of every note instead of jumping into the latest
  one. Sort by title, project, tags, updated or created; move, resize and
  hide columns; search titles and content; and filter by several tags and
  projects at once. Search and filters stay in the address, so Back returns
  to the same view.
- Calendar event titles on Today, Plan my day and the timeline now open the
  event's meeting or web link in a new tab when the calendar feed gives one,
  so you can join a meeting from tududi.
- `DB_POOL_ACQUIRE_MS` and `DB_POOL_IDLE_MS` set how long a query waits for a
  free database connection and how long an unused one stays open, so installs
  on slow disks can raise the wait. The defaults are unchanged.
- `LLM_EXTRA_BODY` adds provider-specific fields, as a JSON object, to every AI
  assistant request. It cannot replace the model, prompt, token limits or
  response handling, and is not sent to a base URL a user set themselves.
- Today asks "What's on your mind?" while your account has no tasks of its own.
  Write one thing per line and each becomes a task on today's plan; a line
  with another date stays off today. Accounts that have tasks see no change.
  Ported from upstream chrisvel/tududi#2207.
- tududi now records when each account last made a signed-in request, to
  within 15 minutes, and signing up with an email address sets your timezone
  from the browser instead of UTC. Ported from upstream chrisvel/tududi#2207.
- On tududi Cloud, someone who signs up and does not come back gets one short
  email the next morning, in their timezone. It goes out once, and whoever got
  it does not get the empty account email, or a come back email for the same
  quiet spell. Ported from upstream chrisvel/tududi#2207.

### Changed

- `GET /api/health/ready` now returns `pendingMigrationCount` (a number)
  instead of the `pendingMigrations` list, and no longer includes the
  database error text. The probe needs no sign-in, so those details now go
  to the server log. Ported from upstream chrisvel/tududi#2192.
- The sidebar's notes panel now shows the three most recent notes and the tag
  chips. The project folders and the search box moved to the notes table.
- After adding a single task from the capture box, an Open link next to Undo
  opens it in the task side panel. While the box is idle, its hint now points
  to the `/` menu for project, area, date and tags.
- On tududi Cloud, a running trial now gets the come back email after 2 quiet
  days instead of 7, while more than 3 days of the trial are left, so it never
  goes out on the day of a trial reminder. Ported from upstream
  chrisvel/tududi#2207.

### Fixed

- Project owners see the tasks and notes other people add to their projects in
  every list, search, export, CalDAV and MCP, not only on the project page.
  Today, Upcoming, metrics and plan suggestions still show only your own work.
  Ported from upstream chrisvel/tududi#2199.
- The Cloud plans page and the trial reminder email say what the trial and Pro
  include: the trial already has the AI assistant and one member, and Pro is
  for one person.
- The sign-in page can load its sign-in options again when your session has
  used up its request limit, instead of showing "Could not load the sign-in
  options". Hidden browser tabs also stop checking for new inbox items and
  notifications, so many open tabs use up less of that limit. Ported from
  upstream chrisvel/tududi#2205.
- A project started from a template now begins on the day you choose in every
  timezone, where the Americas got it a day early. Its tasks also keep their
  due times, start dates, time estimates, subtask order and subtask tags.
  Templates saved before this change have already lost those details; save
  the project as a template again to get them back.
- Restoring a backup now keeps a project's restricted setting, notes pinned to
  the sidebar, whether a note's public page shows its color and background, the
  day a habit reminder was last sent, and the created and updated dates of
  people. Before, these went back to their defaults without a word, also when
  moving from 1.x to 2.0.
- A task's activity history no longer says the end date of a repeating task
  changed when you only edited other repeat settings, such as the interval.
- Saving a project as a template no longer adds a second copy of its tasks to
  All Tasks, Upcoming, search, the daily plan, task counts, summaries and
  CalDAV, and no longer sends reminders for them. Copies already pushed to a
  remote calendar stay there until you delete them.
- A recurring task with an end date now includes that day. Before, the series
  stopped one occurrence early, or two for users west of UTC. Completing,
  skipping, the Upcoming preview, the next dates list and CalDAV sync all
  treat the end date as a day in your timezone. Ported from upstream
  chrisvel/tududi#2202.
- The development server now starts on webpack-dev-server 6, which drops the
  `websocket-driver` package that `npm audit` reports as critical. Running
  `npm start` needs Node 22.15 or newer. Ported from upstream
  chrisvel/tududi#2201.
- People a project was shared with no longer keep access to tasks and notes
  that left it in ways the earlier fix did not cover: notes left behind when
  the project is deleted, tasks moved to another goal, and subtasks moved
  under another parent task. Access that tasks and notes kept from moves made
  before these fixes is removed by a migration on the next start. Ported from
  upstream chrisvel/tududi#2192.
- Guest accounts can no longer create projects, areas or goals by cloning a
  template, applying an onboarding starter or importing a spreadsheet; these
  now check the same role permission as the create screens.
- A project's cover can only be set to a fresh upload, an outside link, or a
  cover you can already see. Before, you could point your own project at
  another user's uploaded cover and read it.
- Removing a link between two tasks now needs edit access to both tasks, the
  same as adding one.
- Editing a task from a calendar app (CalDAV), or updating it with a
  spreadsheet import, now does what editing it on the website does. A welcome
  example you change this way becomes your own task, so "remove the examples"
  no longer deletes it. Completing or cancelling a parent task this way now
  completes or cancels its subtasks, and a calendar edit now appears in the
  task history. A new test makes the same edit through the website, a calendar
  app and an import, and requires the results to match.
- Repeated failed sign-ins to the API documentation, to uploaded files and to
  the OpenID Connect account-link routes, and requests to the calendar (CalDAV)
  settings API, are now rate-limited per address like the rest of the API.
  Signed-in use is not throttled.
- Moving a task out of a shared project from a calendar app (CalDAV) or with
  a spreadsheet import, or undoing an import that had moved it, now takes
  away the access the project's collaborators had to the task and its
  subtasks, as a move in the app already did. The subtasks now move with the
  task on these paths too.
- A subtask now takes its parent's project, area and goal however it is
  added (from a task row, the task page or the MCP `add_subtask` tool), and
  moves with the parent when you change the parent's project, area or goal
  on the web or through MCP `update_task`. Subtasks already sitting
  elsewhere line up the next time their parent moves.
- Sign-up now refuses an email address longer than 254 characters before
  checking its format, so a crafted, very long value can no longer stall the
  server.
- The account created at startup from `TUDUDI_USER_EMAIL`, and
  `npm run user:create`, no longer write the full email address to the log;
  it is shown as `j***@example.com`.
- Webhooks now send `task.updated` when you add or remove a task's tags, and
  the task in a webhook message lists its tags.
- Editing only a task's tags through MCP `update_task`, a spreadsheet import or
  an import undo now marks the task changed, so CalDAV clients pick it up.
  MCP tag edits also send `task.updated` webhooks.
- Habits restored from an old backup no longer come back marked done, which
  hid them from All tasks and other task lists. Restoring now brings them back
  open, and habits already imported that way are reopened once when the server
  next starts. Their check-in history is not changed, and archived or
  cancelled habits stay as they are.
- The sidebar now scrolls when the pointer is over an item in an expanded
  section. Before, the mouse wheel could do nothing there, most visibly in
  Firefox.
- Copying a code block inside a task no longer saves the task and closes the
  panel.
- On a Mac, keyboard shortcuts are now shown with the Option key name instead
  of Alt.
- Checklists written in Markdown are readable in dark mode again. Their text
  no longer turns dark on a dark background.
- On a Mac, shortcuts that use Option with a letter now work, and recording
  one stores the letter instead of the symbol Option types.
- Restoring a backup no longer accepts another account's encrypted calendar
  feed addresses or webhook settings. Exports now sign these values for the
  account that made them, and a restore only brings them back into that
  account (matched by account id, or by email on another instance). Exports
  made before this change, including every 1.x export used to move to 2.0,
  restore without their calendar feeds and webhooks; add them again by hand,
  before you remove the old install's data. See `docs/32-encryption-keys.md`.
- A Telegram bot token entered in the form of an encrypted stored secret is
  now encrypted like any other token instead of being kept as given, so the
  profile can no longer be used to read back the plain value of a secret
  copied out of a database dump or backup.
- The AI assistant's connection to a base URL you set is now pinned to an
  address checked at connect time, so a web address that answers with a
  public address first and an internal one next can no longer steer the
  server into its own network.
- A subscribed calendar whose current and repeating events alone come to
  more than 5 MB is now refused with a clear message. Feeds of up to 50 MB
  are still read when most of their size is old events, but one feed can no
  longer make the server hold about 1 GB of memory.
- Typing a very long run of punctuation after an @name in the inbox no longer
  freezes parsing. Trimming the punctuation at the end of the name now stays
  fast.
- Opening tududi on a slow connection now shows a loading screen instead of a
  blank page while translations load, and gives up on a stalled translation
  request after about 5 seconds.
- A complimentary Pro plan that has an end date now shows the subscribe
  option on the billing page, so you can subscribe before it ends.
  Previously the option was hidden while the free access lasted.
- Importing a backup now keeps the original dates of comments, task
  relations and feeds instead of stamping them with the import time.
- Picking an area in the focus popover now lists the projects of that area.
- Updated dependencies to fix nine open security alerts: hono, i18next (to
  version 26), fast-xml-parser, and the glob and minimatch copies used by
  the API docs and editor tooling.
- Clearing a project's area on its page now removes the old area from the
  page straight away. Previously the old area stayed in view until you
  reloaded.
- A project shared with you now shows the area you placed it in on its own
  page, and after you edit or complete it, instead of the owner's area. The
  owner still sees their own area.
- AI suggestions for a project now receive the project's area, and AI
  suggestions for a task now receive its project's goal and area. The web app
  read them from a field the API does not send, so the assistant never saw
  them.
- Tasks that repeat every few weeks on Sunday plus another weekday (for
  example Sunday and Wednesday every 2 weeks) now land on the right dates.
  Weeks start on Monday, so Sunday closes a week. Previously the next date
  could come a week early or late.
- Editing, completing or reopening an example task over MCP (`update_task`,
  `complete_task`), or adding a subtask to one (`add_subtask`), now makes it
  the user's own task, the same as editing it in the web UI. Previously the
  task stayed marked as an example, so "remove examples" deleted it.
- Skipping an occurrence of a recurring task in a shared project no longer
  flips its Area card to the owner's area; the response uses the viewer's own
  area, like the other task responses.
- Completing a recurring task over MCP (`complete_task`, or `update_task`
  with status done) now moves it to its next due date and records the
  completion, the same as completing it in the web UI. Previously it was just
  marked done and the series stopped.
- Changing a task's status over MCP (`complete_task`, or `update_task`) now
  carries its subtasks along and records the change in the task's history,
  the same as in the web UI. Previously subtasks stayed open and the change
  was missing from the timeline and productivity metrics.

## 1.6.0

### Changed

- tududi Cloud is open: the marketing page links every Cloud call to action
  to registration and announces the launch in the hero. The waitlist, its
  "opening soon" copy and the `cloudOpen` pricing flag are gone; hosted
  registration follows the admin toggle alone. The page's email signup is
  now for release notes only.

## 1.5.0

### Security

- Sharing a project, task, or note now creates an invitation that the
  recipient accepts from a notification; nothing appears in their workspace
  before that. The share endpoint answers the same way for known and unknown
  emails (#1472).
- `GET /api/users` is admin only; the share dialog takes an exact email
  (#1472).
- Avatars are visible to their owner and collaborators only; Telegram
  polling status is per user (#1472).
- Passwords must be at least 8 characters. Password logins are recorded in
  the auth audit log, and login is rate limited per email address as well as
  per IP (#1474).
- CalDAV Basic auth is rate limited and no longer fails with 500 for accounts
  without a password. CalDAV endpoints are off unless `FF_ENABLE_CALDAV=true`
  (#1475).

### Added

- Self-service password reset by email (`/forgot-password`) (#1474).
- Self-service account deletion (Profile > Security), with a complete
  erasure shared with admin deletion: attachments, backups, contacts,
  calendars, identities, audit log, sessions (#1475).
- `POST /api/resend-verification` for unverified accounts (#1475).
- `TUDUDI_HOSTED_MODE` for public multi-user instances: no implicit first
  admin, no bootstrap role assignment, SSO auto-provisioning respects the
  registration toggle, and the server refuses to start half-configured
  (#1473, #1476).
- Several app processes can share one PostgreSQL database: schema and
  migrations run under an advisory lock, scheduled jobs and Telegram polling
  elect one runner, and rate limits are stored in the database (#1476).
- `GET /api/health/ready` reports database reachability and pending
  migrations; `GET /api/health` stays a liveness probe.
- Structured JSON logging (pino) with `LOG_LEVEL` and `LOG_FORMAT`;
  health probes are not logged.
- Docker images are published by CI on release tags
  (`.github/workflows/docker-publish.yml`).
- Plans and limits for hosted instances: a Free and a Pro tier defined in
  `backend/config/plans.js` and overridable with `TUDUDI_PLANS_JSON`.
  Only creating is ever limited; reading, editing, completing, deleting and
  exporting always work, so an account over its limits loses nothing
  (#1478, #1479).
- Subscriptions, a billing tab in the profile, and an admin billing page
  with per-account plan overrides (#1482, #1483, #1484).
- `TUDUDI_REQUIRE_SUBSCRIPTION` makes a hosted instance sell access rather
  than upgrades: without a subscription the app answers `402`
  `SUBSCRIPTION_REQUIRED` and the browser lands on a subscription page.
  Billing, the profile and data export stay reachable.
- A public demo sandbox (`TUDUDI_DEMO_ENABLED`): one shared account, seeded
  and wiped on a timer, opened in a click with no password to publish.
- A Cloud waitlist on the marketing page, stored on the instance itself, and
  an admin dashboard at `/admin` with users, billing, waitlist and content.
- Cloudflare Turnstile captcha on registration, password reset and
  verification resend, on when `TURNSTILE_SITE_KEY` and
  `TURNSTILE_SECRET_KEY` are set.
- Lemon Squeezy as a payment provider beside Stripe, chosen with
  `BILLING_PROVIDER`. The `billing_accounts` and `billing_events` columns
  that named Stripe are now `provider_*`.
- Backup format 2: an export now carries goals, people, habit completions
  and the attachments themselves, and an import into another account
  rewires every reference (#1486).
- The marketing page can be served by the same image: hostnames listed in
  `TUDUDI_LANDING_HOSTS` get it, in 25 languages, and product paths on those
  hosts redirect to `FRONTEND_URL`. Off unless the variable is set.

### Fixed

- The entrypoint no longer resets the bootstrap admin's password on every
  start; pass `--update-password` to `scripts/user-create.js` to do that
  (#1473).
- The nightly token cleanup job had been failing on a wrong require path
  (#1476).
- Owners can share tasks and notes directly, not only projects (#1472).
- `GET /api/tasks` pages in the database instead of slicing in memory, so a
  large task list no longer loads in full on every request (#1487).
- The login page rendered its password form twice (#1493).

### Changed

- Translations for all 24 non-English locales cover the new billing,
  password reset, share invitation and account deletion strings (#1488).

## 1.4.2

See the GitHub release notes for this and earlier versions.
