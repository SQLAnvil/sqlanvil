<!-- Format: references/prd-format.md, "practices.md". -->

# Practices

## Sources

| ID | Title | Location | Covers | Read | Decision |
|---|---|---|---|---|---|
| S-01 | PostgreSQL documentation, Lexical Structure | https://www.postgresql.org/docs/current/sql-syntax-lexical.html | names in PostgreSQL SQL | 2026-12-24 | approved |
| S-02 | node-postgres documentation, Queries | https://node-postgres.com/features/queries | query parameters in the `pg` driver | 2026-12-24 | approved |
| S-03 | node-postgres documentation, pg.Pool | https://node-postgres.com/apis/pool | transactions and connection errors in the `pg` driver | 2026-12-24 | approved |

## Practices

| ID | Source | Object (glob) | Applies to | Practice |
|---|---|---|---|---|
| P-01 | S-01 | `cli/api/dbadapters/postgres*` | code | Every name the generator derives from another name is at most 63 bytes long. |
| P-02 | S-02 | `cli/api/dbadapters/postgres.ts` | code | Every caller-supplied value in a catalog query is passed as a `$n` parameter. |
| P-03 | S-03 | `cli/api/dbadapters/postgres*` | code | All statements of one transaction run on the same client. |
| P-04 | S-03 | `cli/api/utils/postgres.ts` | code | Every `pg.Pool` has an `error` listener. |
