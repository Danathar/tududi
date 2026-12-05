# Moving from SQLite (1.x) to 2.0

[← Back to Index](../CLAUDE.md)

---

## Overview

tududi 2.0 runs on PostgreSQL only. A 1.x install that kept its data in the SQLite file (`/app/db/production.sqlite3` in Docker) does not upgrade in place. You move the data with the JSON backup: export the instance on 1.x, then import it into a fresh 2.0 install on PostgreSQL.

2.0 will not start on top of the old file by accident. If the SQLite file is still on the volume and holds data, startup stops with a message that points here. Nothing is read from it and nothing is deleted.

If your 1.x install already ran on PostgreSQL (`DATABASE_URL` set), none of this applies. Upgrade to the final 1.x release, start it once, then move to 2.0. See [16-postgresql.md](16-postgresql.md).

---

## Before You Start

- Upgrade the 1.x install to the **final 1.x release** first. Its export covers the most data (comments, task relations, daily plans and the rest listed below).
- Sign in as an **admin**. An admin's export holds every account on the instance; a regular user's export holds only their own data.
- Keep the old volume (`tududi_db`) until you have checked the new install. The move does not touch it.

---

## Steps

**1. Export on 1.x.** Open the Backup & Restore page (`/backup`), choose **Create Backup Now**, then **Download** the new backup. The file is a `.json.gz`. It contains every account with its password hash, so keep it as safe as the database.

**2. Keep the uploads folder.** Attachments, avatars and project images are embedded in the backup, but copy `./uploads` anyway as a fallback.

**3. Stop 1.x.**

```bash
docker compose down
```

**4. Set up 2.0 with PostgreSQL.** Take the new `docker-compose.yml` from the 2.0 release. It runs a `postgres:16-alpine` service next to tududi. Add a database password and keep your existing `TUDUDI_*` settings in `.env`:

```bash
DB_PASSWORD=a-long-random-password
TUDUDI_USER_EMAIL=admin@example.com      # use the same admin email as on 1.x
TUDUDI_USER_PASSWORD=your-secure-password
```

Using the same admin email matters: the import maps the exporting admin's own data and contact card onto the account that imports it.

Keep the same `TUDUDI_SESSION_SECRET` (and `TUDUDI_ENCRYPTION_KEY` or `TUDUDI_OIDC_SECRET_ENCRYPTION_KEY` if you set one). A 1.x export restores without its calendar feeds and webhooks, even with the same key: 2.0 only restores them from a signed export, and 1.x does not sign. Add them again after the import, before you remove the old 1.x data. The app shows only the host of each saved address, so get the full address from the calendar provider or the receiving service. A webhook added again gets a new signing secret, which the receiving service needs. See [32-encryption-keys.md](32-encryption-keys.md).

**5. Deal with the old SQLite volume.** Either remove the `./tududi_db:/app/db` line from the compose file, or leave it mounted and set:

```bash
TUDUDI_ALLOW_DIALECT_SWITCH=true
```

Without one of the two, 2.0 stops at startup because it finds the SQLite file.

**6. Start 2.0.**

```bash
docker compose up -d
docker compose logs -f tududi
```

The database starts empty and tududi creates the schema. Wait for `Server running on port 3002`.

**7. Import.** Sign in as the admin, open Backup & Restore (`/backup`), choose **Import from File**, and select the file from step 1. The import merges the backup into the new instance: accounts, their data and the sharing between them come back.

**8. Check.** Sign in as another user, open a shared project, look at a few tasks with attachments and a recurring task. Then take a first database backup (see [backups.md](backups.md)).

When everything looks right and you have added your calendar feeds and webhooks again, you can delete the old `tududi_db` folder and drop `TUDUDI_ALLOW_DIALECT_SWITCH` from `.env`.

---

## What Comes Across

- Accounts, with their password hashes, so everyone signs in with the same password
- Roles, user groups and their members, direct shares and group shares
- Areas, goals and projects, including cover images
- Tasks with subtasks, recurrence, completions and task history
- Tags, notes, inbox items, views and people
- Attachments on tasks, notes, projects and inbox items, and avatars
- Comments and reactions
- Task relations
- Daily plans and their items
- Custom ordering of tasks, projects, areas and goals

Every row gets a new numeric id; references between rows are kept through uids. A 1.x export has no uid for a link from one account's item to another account's item, such as a task someone added to a project shared with them. The import rebuilds that link from the backup when the backup's shares give that person access to the item, or to the project or area that holds it. Otherwise the item comes across outside it.

Rows keep their original created and updated dates, finished projects keep their completion date, and tasks keep their due time. A subtask whose parent was deleted before the backup comes across as a top-level task.

Daily plans, comment edits and task relations keep their dates only when the backup comes from 1.15.2 or later; an older backup gives them the import time.

## What You Set Up Again

- **API tokens.** Create new ones and update your scripts, MCP clients and integrations.
- **Two-factor sign-in.** Each user enrols their authenticator app again.
- **SSO links.** Users who signed in with an SSO provider link it again on first sign-in.
- **CalDAV sync.** Reconnect clients and remote calendars.
- **Push notifications.** Each device allows notifications again.
- **Sessions.** Everyone signs in again.
- **Calendar feeds and webhooks.** Add them again before you delete the old 1.x data; the 1.x export does not restore them.
- **Logs and history**, such as the sign-in audit log, the email log and webhook deliveries, start empty.

---

## Troubleshooting

**Startup stops: a tududi 1.x SQLite database was found.** The SQLite file is still mounted and holds data. Do step 5.

**Startup stops: no database configured.** `DATABASE_URL` is not set. Use the 2.0 `docker-compose.yml`, or set `DATABASE_URL` to your own PostgreSQL server.

**The import says the file is not a valid backup.** The file was not made by tududi, or it is from a newer release than the one you import into.

**Shares or other accounts are missing after import.** The export was taken by a user who is not an admin, so it held only their own data. Take the export again as an admin.

---

## Related Documentation

- [Database (PostgreSQL)](16-postgresql.md)
- [Backups & Restoration](backups.md)
