# Backup And Restore

## PostgreSQL

Production provider requirements:

- automated backups;
- PITR where available;
- encrypted storage;
- documented retention;
- regular restore drills.

Local drill command:

```bash
npm run backup:restore:drill
```

Set `BACKUP_SOURCE_DATABASE_URL` and a separate, empty, local `BACKUP_RESTORE_DATABASE_URL` whose database name starts with `daja_restore_`. The script dumps a consistent source snapshot, restores it in one transaction, compares row counts in all public tables and records a checksum. It leaves the source untouched. Populate a synthetic source separately for a local drill. Before production cutover, record the backup date, measured restore duration and critical flow results against the restored data.

## R2

Media metadata is protected by PostgreSQL backups. R2/object storage should use provider lifecycle/versioning where useful. Derivatives can be regenerated from originals if metadata and original objects are intact.
