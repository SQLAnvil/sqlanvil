<!-- Format: references/prd-format.md, "Requirement blocks". -->

# Postgres

### FR-101 Fail on the first bad Postgres connection
Status: approved
Source: cli/api/dbadapters/postgres.ts:64 @a3f9f10a
  cli/api/dbadapters/supabase.ts:31 @a3f9f10a
  cli/api/utils/postgres.ts:46 @a3f9f10a
Acceptance (EARS):
- AC-101.1 When a Postgres adapter is created, the adapter shall open 1 connection and run `select 1` on it before `create` resolves.
- AC-101.2 If that first connection fails, the Postgres adapter shall reject `create` with
  `Could not connect to Postgres at <host>:<port> as "<user>": <the driver's message>`, after exactly 1 connection attempt.
- AC-101.3 If that first connection fails on a Supabase project, the Supabase adapter shall reject `create` with
  `Could not connect to Supabase Postgres at <host>:<port> as "<user>": <the driver's message>`, after exactly 1 connection attempt.
- AC-101.4 If that first connection fails and the credentials hold no port, the adapter shall name in its message the port it tried, 5432.
- AC-101.5 Where the credentials hold `defaultSchema`, the adapter shall put that schema first in the search path of every connection and keep the login role's own search path after it.
- AC-101.6 If the credentials hold no `user` or no `database`, the adapter shall reject `create` before it opens a connection, with a message that names the missing field, whatever `PGUSER`, `PGDATABASE`, `PGHOST` and `PGPORT` hold.
- AC-101.7 Where the credentials hold no password, the adapter shall log in with the value of the environment variable `PGPASSWORD`.
- AC-101.8 If a connection is not ready 30 seconds after the adapter started to open it, the adapter shall reject the call that needed it.
- AC-101.9 While a call waits for a free connection, the adapter shall not count that wait towards the 30 seconds of AC-101.8.
- AC-101.10 When a Supabase adapter is created with port 6543, the adapter shall print a warning on stderr that names port 6543 and tells the user to use the Session pooler on port 5432.
Errors: POSTGRES_CONNECTION_FAILED, SUPABASE_CONNECTION_FAILED, POSTGRES_CREDENTIALS_INVALID, SUPABASE_TRANSACTION_POOLER (contracts/errors.yaml)
Edge cases: PostgreSQL 15 and newer are supported; 15 is the version tested (owner, 2026-12-24); port shown as 0 → AC-101.4 (E-054); `defaultSchema` ignored → AC-101.5 (E-058); driver fallbacks to `PG*` variables → AC-101.6, AC-101.7 (E-060); no connect timeout → AC-101.8 (E-061); no warning for port 6543 → AC-101.10 (E-062)
Tests: T-101.1 [warehouse], T-101.2 [integration], T-101.3 [integration], T-101.4 [integration], T-101.5 [warehouse], T-101.6 [integration], T-101.7 [integration], T-101.8 [integration], T-101.9 [warehouse], T-101.10 [integration]  (test-cases/postgres.yaml)
Traces: `df_credentials` host, port, user, password

### FR-102 Choose TLS from sslMode
Status: approved
Source: cli/api/dbadapters/postgres.ts:42 @a3f9f10a
  cli/api/dbadapters/supabase.ts:13 @a3f9f10a
Acceptance (EARS):
- AC-102.1 Where `sslMode` is `disable`, in any letter case, the adapter shall connect without requesting TLS.
- AC-102.2 Where `sslMode` is absent or is `allow`, `prefer` or `require`, in any letter case, the adapter shall connect over TLS and accept a certificate that no trusted authority signed.
- AC-102.3 If `sslMode` is `verify-ca` or `verify-full`, in any letter case, and no trusted authority signed the server's certificate, the adapter shall reject `create` before it sends the user name or the password.
- AC-102.4 If `sslMode` is `allow`, `prefer` or `require` and the server refuses TLS, the adapter shall reject `create` and send no login data.
- AC-102.5 Where `sslMode` is `verify-ca`, the adapter shall accept a server certificate that a trusted authority signed for another host name; where it is `verify-full`, the adapter shall reject it.
- AC-102.6 Where the environment variable `NODE_EXTRA_CA_CERTS` names a file with a private authority's certificate when the process starts, the adapter shall trust that authority under `verify-ca` and `verify-full`.
- AC-102.7 If `sslMode` is any other text, the adapter shall reject `create` before it opens a connection, with a message that lists `disable`, `allow`, `prefer`, `require`, `verify-ca` and `verify-full`.
Errors: POSTGRES_CONNECTION_FAILED, SUPABASE_CONNECTION_FAILED, POSTGRES_CREDENTIALS_INVALID (contracts/errors.yaml)
Edge cases: TLS without a certificate check is the intended default when `sslMode` is absent, and `allow` and `prefer` keep requiring TLS, unlike libpq (owner, 2026-12-24); the host-name check of `verify-ca` → AC-102.5 (E-052); an unknown `sslMode` → AC-102.7 (E-059)
Tests: T-102.1 [integration], T-102.2 [integration], T-102.3 [integration], T-102.4 [integration], T-102.5 [integration], T-102.6 [integration], T-102.7 [integration]  (test-cases/postgres.yaml)
Traces: `df_credentials` sslMode

### FR-103 Cap the connections of one adapter
Status: live (since 5.2.0)
Source: cli/api/utils/postgres.ts:23 @a3f9f10a
Acceptance (EARS):
- AC-103.1 Where `concurrencyLimit` is N, the adapter shall hold at most N connections to the database at one time and make further statements wait for a free one.
- AC-103.2 Where no `concurrencyLimit` is given, the adapter shall hold at most 10 connections to the database at one time, on Supabase as well.
Errors: -
Tests: T-103.1 [warehouse], T-103.2 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-104 Run one statement and limit its rows
Status: live (since 6.3.1)
Source: cli/api/dbadapters/postgres.ts:84 @0ab1ce5a
  cli/api/dbadapters/postgres.ts:112 @0ab1ce5a
  cli/api/utils/postgres.ts:111 @0ab1ce5a
Acceptance (EARS):
- AC-104.1 When a statement returns rows, the adapter shall resolve `rows` with one plain object per row, keyed by column name, and `metadata` as an empty object.
- AC-104.2 Where the caller passes no options, the adapter shall return at most 1000 rows, and stop earlier once the measured size of the rows reaches 1048576 bytes.
- AC-104.3 Where `rowLimit` is N, the adapter shall return the first N rows of the result.
- AC-104.4 Where `byteLimit` is B, the adapter shall leave out the row that brings the running measured size to B bytes or more, and every row after it.
- AC-104.5 Where the caller passes options with neither `rowLimit` nor `byteLimit`, the adapter shall return every row.
- AC-104.6 Where `params` is an array, the adapter shall bind its values to `$1`, `$2` and so on, in order.
- AC-104.7 While a statement runs, the adapter shall set no time limit on it.
- AC-104.8 When a run executes an operation whose statement returns rows, the database shall run that statement to its end, however few of its rows the runner reads.
- AC-104.9 When a run executes a pre-operation or a post-operation whose statement returns rows, the database shall run that statement to its end, however few of its rows the runner reads.
Errors: -
Edge cases: a row limit that stops an operation part-way → AC-104.8 (E-064); a row limit that stops a pre-operation or a post-operation part-way, and hides an error of its later rows → AC-104.9 (E-075); a pre-operation or a post-operation that selects many rows takes as long as reading them all
Tests: T-104.1 [warehouse], T-104.2 [warehouse], T-104.3 [warehouse], T-104.4 [warehouse], T-104.5 [warehouse], T-104.6 [warehouse], T-104.7 [warehouse], T-104.8 [warehouse], T-104.9 [warehouse], T-104.10 [warehouse]  (test-cases/postgres.yaml)
Traces: FR-023

### FR-105 Report a failing statement
Status: live (since 5.2.0)
Source: cli/api/dbadapters/postgres.ts:119 @a3f9f10a
  cli/api/utils/postgres.ts:76 @a3f9f10a
  cli/api/utils/postgres.ts:131 @a3f9f10a
Acceptance (EARS):
- AC-105.1 If the database rejects a statement, the adapter shall reject the call with `Error executing postgres query: <the database's message>`.
- AC-105.2 If the database rejects a statement and `includeQueryInError` is true, the adapter shall reject the call with `Error encountered while running "<statement>": <the database's message>`.
- AC-105.3 When a statement has failed, the adapter shall close that connection once, print no `already been released` message, and run the next statement.
Errors: POSTGRES_QUERY_FAILED (contracts/errors.yaml)
Tests: T-105.1 [warehouse], T-105.2 [warehouse], T-105.3 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-106 Reject a result with two columns of one name
Status: live (since 5.2.0)
Source: cli/api/utils/postgres.ts:119 @a3f9f10a
  cli/api/utils/postgres.ts:158 @a3f9f10a
Acceptance (EARS):
- AC-106.1 If a result with at least 1 row has 2 columns of the same name, the adapter shall reject the call with `Error executing postgres query: Ambiguous column name: <name>`.
- AC-106.2 When a result with 2 columns of the same name holds no rows, the adapter shall resolve an empty `rows` list.
Errors: POSTGRES_AMBIGUOUS_COLUMN (contracts/errors.yaml)
Tests: T-106.1 [warehouse], T-106.2 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-107 Reject a cancelled statement
Status: live (since 6.3.1)
Source: cli/api/utils/postgres.ts:144 @0ab1ce5a
Acceptance (EARS):
- AC-107.1 When the caller calls the handler it received through `onCancel` while the statement runs, the adapter shall reject the call with `Error executing postgres query: Query cancelled.`.
- AC-107.2 When a statement is cancelled, the adapter shall ask the server to cancel it and reject the call without waiting for the statement to end by itself.
- AC-107.3 When the server has cancelled a statement that writes, the database shall hold none of its changes.
Errors: POSTGRES_QUERY_CANCELLED (contracts/errors.yaml)
Edge cases: a cancelled statement that runs on and commits → AC-107.2, AC-107.3 (E-055)
Tests: T-107.1 [warehouse], T-107.2 [warehouse], T-107.3 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-108 Run a raw statement
Status: approved
Source: cli/api/dbadapters/postgres.ts:92 @a3f9f10a
  cli/api/dbadapters/postgres.ts:126 @a3f9f10a
Acceptance (EARS):
- AC-108.1 When `executeRaw` succeeds, the adapter shall resolve `rows`, an empty `schema` list and an empty `metadata` object.
- AC-108.2 Where the caller passes no options to `executeRaw`, the adapter shall return at most 1000 rows.
- AC-108.3 Where a client held by `withClientLock` gets `params` as an object, the client shall bind the object's values to `$1`, `$2` and so on, in the order of its keys.
- AC-108.4 Where the adapter's own `executeRaw` gets `params` as an object, the adapter shall bind the object's values as AC-108.3 says.
Errors: -
Edge cases: named `params` on the adapter's own `executeRaw` → AC-108.4 (E-053)
Tests: T-108.1 [warehouse], T-108.2 [warehouse], T-108.3 [warehouse], T-108.4 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-109 Hold one connection, and survive losing one
Status: live (since 5.2.0)
Source: cli/api/utils/postgres.ts:55 @a3f9f10a
  cli/api/utils/postgres.ts:31 @a3f9f10a
  cli/api/utils/postgres.ts:89 @a3f9f10a
  cli/api/utils/postgres.ts:148 @a3f9f10a
  cli/api/dbadapters/postgres.ts:103 @a3f9f10a
Acceptance (EARS):
- AC-109.1 While a `withClientLock` callback runs, the adapter shall run every statement of that callback on the same connection.
- AC-109.2 When a `withClientLock` callback throws, the adapter shall rethrow that error and give the connection back.
- AC-109.3 If the server closes an idle pooled connection, the adapter shall print a stderr line starting `pg.Pool idle client error` and run the next statement on another connection.
- AC-109.4 If the server closes a connection held by `withClientLock` between 2 statements, the adapter shall print a stderr line starting `pg.Client client error` and open another connection for the next lock.
- AC-109.5 When 15 statements run one after another on 1 connection, the adapter shall raise no `MaxListenersExceededWarning`.
Errors: POSTGRES_CONNECTION_LOST (contracts/errors.yaml)
Tests: T-109.1 [warehouse], T-109.2 [warehouse], T-109.3 [warehouse], T-109.4 [warehouse], T-109.5 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-110 Return bigint values without losing digits
Status: approved
Source: cli/api/utils/postgres.ts:14 @a3f9f10a
Acceptance (EARS):
- AC-110.1 When a result holds a `bigint` value from -9007199254740991 to 9007199254740991, the adapter shall return it as a JavaScript number.
- AC-110.2 When a result holds a `bigint` value outside that range, the adapter shall return it as a string of its exact digits.
Errors: -
Edge cases: a `bigint` outside the safe range → AC-110.2 (E-044)
Tests: T-110.1 [warehouse], T-110.2 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-111 Evaluate SQL with EXPLAIN
Status: live (since 5.2.0)
Source: cli/api/dbadapters/postgres.ts:139 @a3f9f10a
Acceptance (EARS):
- AC-111.1 When `evaluate` gets SQL that Postgres can plan, the adapter shall return one evaluation per non-empty query, with status `SUCCESS` and the query as given, without the `explain` prefix.
- AC-111.2 If Postgres rejects a query under `explain`, the adapter shall return an evaluation with status `FAILURE`, the error's message and no error location, and still evaluate the remaining queries.
- AC-111.3 When `evaluate` gets a query that writes, the adapter shall leave the data unchanged.
- AC-111.4 When `evaluate` gets an incremental table, the adapter shall return the evaluations of its incremental queries first, marked `incremental`, then those of its full-build queries.
Errors: -
Tests: T-111.1 [warehouse], T-111.2 [warehouse], T-111.3 [warehouse], T-111.4 [warehouse]  (test-cases/postgres.yaml)
Traces: FR-024, FR-084

### FR-112 List and create schemas
Status: live (since 6.3.1)
Source: cli/api/dbadapters/postgres.ts:306 @1b7835fd
  cli/api/dbadapters/postgres.ts:315 @1b7835fd
Acceptance (EARS):
- AC-112.1 When `schemas` is called, the adapter shall return the name of every schema of the connected database except `information_schema` and every name that starts with `pg_`.
- AC-112.2 When `createSchema` is called for a schema that does not exist, the adapter shall create it.
- AC-112.3 When `createSchema` is called for a schema that exists, the adapter shall succeed and leave its tables in place.
- AC-112.4 Where a schema name holds a double quote, the adapter shall create the schema of exactly that name.
Errors: -
Edge cases: a double quote in a schema name → AC-112.4 (E-043)
Tests: T-112.1 [warehouse], T-112.2 [warehouse], T-112.3 [warehouse], T-112.4 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-113 Describe one relation
Status: approved
Source: cli/api/dbadapters/postgres.ts:202 @a3f9f10a
  cli/api/dbadapters/postgres.ts:20 @a3f9f10a
  cli/api/utils/postgres.ts:169 @a3f9f10a
Acceptance (EARS):
- AC-113.1 When `table` is called for a relation that exists, the adapter shall return its type: `TABLE` for a table or a partitioned table, `VIEW` for a view, `MATERIALIZED_VIEW` for a materialized view, `EXTERNAL` for a foreign table.
- AC-113.2 When `table` is called for a relation that exists, the adapter shall return one field per column with its name and primitive type, and `UNKNOWN` for a column type it has no mapping for.
- AC-113.3 When the relation or a column has a comment in `pg_description`, the adapter shall return that text as the description of the relation or of the field.
- AC-113.4 If no relation has that schema and name, the adapter shall return null.
- AC-113.5 The adapter shall return the fields of a relation in the order of its columns in the database.
- AC-113.6 The adapter shall map the type name `timestamptz` to `TIMESTAMP`, as it maps `timestamp with time zone`.
Errors: -
Edge cases: a relation the login has no rights on looks as if it does not exist, and the database named in a target is ignored, both accepted (owner, 2026-12-24); the order of the fields → AC-113.5 (E-056); the type name `timestamptz` → AC-113.6 (E-045)
Tests: T-113.1 [warehouse], T-113.2 [warehouse], T-113.3 [warehouse], T-113.4 [warehouse], T-113.5 [warehouse], T-113.6 [integration]  (test-cases/postgres.yaml)
Traces: -

### FR-114 List relations
Status: approved
Source: cli/api/dbadapters/postgres.ts:169 @a3f9f10a
Acceptance (EARS):
- AC-114.1 Where a schema is given, the adapter shall return from `tables` the metadata of each table, view, materialized view and foreign table in that schema, and of no other schema.
- AC-114.2 Where no schema is given, the adapter shall return from `tables` the relations of every schema except `information_schema`, `pg_catalog`, `pg_internal` and `pg_toast`.
- AC-114.3 When more than 10000 relations match, the adapter shall return all of them from `tables`.
Errors: -
Edge cases: relations the login has no rights on are left out, accepted (owner, 2026-12-24); the limit of 10000 → AC-114.3 (E-065)
Tests: T-114.1 [warehouse], T-114.2 [warehouse], T-114.3 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-115 Delete a relation by its own kind
Status: live (since 6.3.1)
Source: cli/api/dbadapters/postgres.ts:287 @1b7835fd
  cli/api/dbadapters/postgres.ts:32 @1b7835fd
Acceptance (EARS):
- AC-115.1 When `deleteTable` is called for a table, a view or a materialized view, the adapter shall drop it and every relation that depends on it.
- AC-115.2 When `deleteTable` is called for a relation that does not exist, the adapter shall succeed without a change.
- AC-115.3 If `deleteTable` is called for a foreign table, the adapter shall keep it and reject with `Not dropping "<schema>"."<name>": SQLAnvil does not drop objects of this type.`
- AC-115.4 Where the name of the relation holds a double quote, the adapter shall drop the relation of exactly that name.
Errors: POSTGRES_DROP_REFUSED (contracts/errors.yaml)
Edge cases: a double quote in a name → AC-115.4 (E-043)
Tests: T-115.1 [warehouse], T-115.2 [warehouse], T-115.3 [warehouse], T-115.4 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-116 Write descriptions as comments
Status: live (since 6.3.1)
Source: cli/api/dbadapters/postgres.ts:321 @1b7835fd
Acceptance (EARS):
- AC-116.1 When an action has a description, the adapter shall set it as the comment of its table, view or materialized view, with single quotes kept in the text.
- AC-116.2 When an action describes a top-level column that the relation has, the adapter shall set that text as the column's comment.
- AC-116.3 If an action describes a nested column path or a column that the relation does not have, the adapter shall skip that column and still write the other comments.
- AC-116.4 If the action's relation does not exist, the adapter shall succeed and write no comment.
- AC-116.5 When an action has no description, the adapter shall keep the comment its relation already has.
- AC-116.6 When an action describes a column with an empty text, the adapter shall clear that column's comment.
- AC-116.7 Where the name of the relation or of a column holds a double quote, the adapter shall write the comment to the relation or column of exactly that name.
Errors: -
Edge cases: a comment that someone wrote by hand is kept, since sqlanvil does not know whose it is (owner, 2026-12-24); a double quote in a name → AC-116.7 (E-043)
Tests: T-116.1 [warehouse], T-116.2 [warehouse], T-116.3 [warehouse], T-116.4 [warehouse], T-116.5 [warehouse], T-116.6 [warehouse], T-116.7 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-117 Build a table
Status: live (since 6.3.1)
Source: cli/api/dbadapters/postgres_execution_sql.ts:289 @4c83c3b8
  cli/api/dbadapters/postgres_execution_sql.ts:342 @4c83c3b8
Acceptance (EARS):
- AC-117.1 When a table is published, the generator shall emit `create table <new> as <query>`, then `drop table if exists <target> cascade`, then `alter table <new> rename to "<name>"`, where `<new>` is the target under its temporary name (AC-117.6).
- AC-117.2 Where the `postgres` block of an unpartitioned table sets `unlogged`, `fillfactor` or `tablespace`, the generator shall emit `create unlogged table`, `with (fillfactor=<n>)` or `tablespace "<name>"` in the create statement.
- AC-117.3 Where a schema, table, column, index, partition, tablespace or owner-role name holds a double quote, the generator shall double it everywhere it writes that name between double quotes.
- AC-117.4 When a run rebuilds a table, a partitioned table, an incremental table, a view or a materialized view, the runner shall run the create, index, insert, drop and rename statements and those of the `supabase` block, except `create extension` (AC-132.1), in 1 transaction, so that when one of them fails, the relation that was there before still holds its rows.
- AC-117.5 When a run rebuilds a relation, the runner shall run the pre-operations and post-operations outside that transaction.
- AC-117.6 When a table, a partitioned table, an incremental table in a full build or a materialized view is built, the generator shall create it, its partitions and its indexes under temporary names, each the final name followed by `__sa_new`, and after the drop of the old relation shall rename the relation, then its partitions, then its indexes to their final names, each group in the order it was created.
- AC-117.7 If a temporary name is longer than 63 bytes, the generator shall shorten it and add a hash of the full name, so that the name stays within 63 bytes, is the same in every run, and differs from the final name and from every other temporary name of the build.
- AC-117.8 While a run is computing the rows of a table, a partitioned table, an incremental table in a full build or a materialized view, a query of the relation that was there before shall return its old rows without waiting for the build.
Errors: -
Edge cases: a rebuild drops with `cascade`, which also drops views outside the project that depend on the relation, and loses grants set by hand; both accepted, and grants belong in post-operations (owner, 2026-12-24); a rebuild needs disk space for the old and the new relation at once, and the copy of an index on each partition keeps the name PostgreSQL gives it; a model that changes type, as from table to view, loses the old relation before the transaction starts (E-071); a double quote in a name → AC-117.3 (E-043); a rebuild that fails part-way → AC-117.4 (E-057)
Tests: T-117.1 [integration], T-117.2 [integration], T-117.3 [integration], T-117.4 [warehouse], T-117.5 [warehouse], T-117.6 [integration], T-117.7 [integration], T-117.8 [warehouse], T-117.9 [integration]  (test-cases/postgres.yaml)
Traces: -

### FR-118 Create the configured indexes
Status: live (since 6.3.1)
Source: cli/api/dbadapters/postgres_execution_sql.ts:373 @02522346
  cli/api/dbadapters/postgres_execution_sql.ts:397 @f6e8a305
  cli/api/dbadapters/postgres_execution_sql.ts:411 @f6e8a305
Acceptance (EARS):
- AC-118.1 When a table, an incremental table or a materialized view with `postgres.indexes` is created, the generator shall emit one `create index` statement per entry, in order, after the create statement and before the statement that drops the old relation.
- AC-118.2 The generator shall write the index method as `btree`, `hash`, `gin`, `gist` or `brin`, and as `btree` where the entry sets none.
- AC-118.3 Where an entry sets `unique`, `opclass`, `include` or `where`, the generator shall emit `create unique index`, the operator class after every indexed column, `include (<columns>)` or `where (<predicate>)`.
- AC-118.4 Where an entry has no name, the generator shall name the index `<table>_<columns joined by _>_idx`, or `_key` in place of `_idx` for a unique index.
- AC-118.5 If a derived index name is longer than 63 bytes, the generator shall shorten its table and column parts, and keep the `_idx` or `_key` at its end.
- AC-118.6 If 2 indexes of one table would get the same derived name, the generator shall add a number to the end of the later one, as in `t_id_idx1`.
- AC-118.7 If a derived index name is shortened, the generator shall add a hash of the full name before the `_idx` or `_key`, so that the name, with the number of AC-118.6 where it has one, stays within 63 bytes, is the same in every run, and differs between 2 tables whose full derived names differ.
Errors: -
Edge cases: long and equal derived names → AC-118.5, AC-118.6, AC-118.7 (E-051); 2 tables whose derived names are equal and fit in 63 bytes, as for `a_b` on `c` and `a` on `b_c` → E-072; a double quote in a name → AC-117.3 (E-043)
Tests: T-118.1 [integration], T-118.2 [integration], T-118.3 [integration], T-118.4 [integration], T-118.5 [integration], T-118.6 [integration], T-118.7 [integration]  (test-cases/postgres.yaml)
Traces: -

### FR-119 Build a partitioned table
Status: live (since 6.3.1)
Source: cli/api/dbadapters/postgres_execution_sql.ts:335 @ed8e796f
  cli/api/dbadapters/postgres_execution_sql.ts:431 @ed8e796f
  cli/api/dbadapters/postgres_execution_sql.ts:474 @ed8e796f
  cli/api/dbadapters/postgres_execution_sql.ts:513 @ed8e796f
Acceptance (EARS):
- AC-119.1 When a table whose `postgres.partition` names at least 1 column is published, the generator shall drop a staging table `<name>__sa_stage` that an earlier version left, create that staging table empty from the query, create the new table like it with `partition by`, create the child partitions, insert the query's rows, drop the staging table, create the indexes, drop the old table and rename (AC-117.6), in that order.
- AC-119.2 When a partition bound is configured, the generator shall create a child `<parent>__<bound name>` with `for values <values>`, and create the children of its `subPartition` the same way under it.
- AC-119.3 Where `includeDefault` is true, the generator shall create a `default` child named `<parent>__default`.
- AC-119.4 The generator shall write the partition kind as `range`, `list` or `hash`, and as `range` where none is set.
- AC-119.5 Where `tablespace` is set, the generator shall put `tablespace "<name>"` on the partitioned parent.
- AC-119.6 When the statements of a partitioned table have run, the table shall hold the query's rows in the matching children, and no staging table and no relation under a temporary name shall remain.
- AC-119.7 Where `unlogged` is true, the generator shall emit `create unlogged table` for every child partition that has no sub-partitions, and a plain `create table` for the partitioned parents.
- AC-119.8 If the name of the staging table or of a partition is longer than 63 bytes, the generator shall shorten it and add a hash of the full name, so that the name stays within 63 bytes, is the same in every run, and differs from the name of the table and of its other partitions.
Errors: -
Edge cases: a long name → AC-119.8 (E-070); `unlogged` → AC-119.7 (E-048); a query that ends in a line comment → AC-124.5 (E-049); a double quote in a name → AC-117.3 (E-043); a rebuild that fails part-way → AC-117.4 (E-057)
Tests: T-119.1 [integration], T-119.2 [integration], T-119.3 [integration], T-119.4 [integration], T-119.5 [integration], T-119.6 [warehouse], T-119.7 [integration], T-119.8 [integration]  (test-cases/postgres.yaml)
Traces: -

### FR-120 Build a view
Status: approved
Source: cli/api/dbadapters/postgres_execution_sql.ts:202 @a3f9f10a
  cli/api/dbadapters/postgres_execution_sql.ts:394 @a3f9f10a
Acceptance (EARS):
- AC-120.1 When a view is published, the generator shall emit `drop view if exists <target> cascade` and, after it, `create view <target> as <query>`.
Errors: -
Edge cases: the `cascade` of FR-117 is accepted here too (owner, 2026-12-24); a rebuild that fails part-way → AC-117.4 (E-057)
Tests: T-120.1 [integration]  (test-cases/postgres.yaml)
Traces: -

### FR-121 Build or refresh a materialized view
Status: live (since 6.3.1)
Source: cli/api/commands/run.ts:630 @0dec5935
  cli/api/dbadapters/postgres_execution_sql.ts:225 @0dec5935
  cli/api/dbadapters/postgres_execution_sql.ts:558 @0dec5935
Acceptance (EARS):
- AC-121.1 When a materialized view is published without an in-place refresh, the generator shall emit `create materialized view <new> as <query>`, then its indexes, then `drop materialized view if exists <target> cascade`, then `alter materialized view <new> rename to "<name>"`, where `<new>` is the target under its temporary name (AC-117.6).
- AC-121.2 Where `postgres.noData` is true, the generator shall end the create statement with `with no data`.
- AC-121.3 Where `postgres.refreshPolicy` is `on_dependency_change`, when a materialized view exists at the target and the run is no full refresh, the generator shall emit only `refresh materialized view <target>` between the pre-operations and the post-operations.
- AC-121.4 If the run is a full refresh, or no materialized view exists at the target, the generator shall build the view as AC-121.1 says even where `postgres.refreshPolicy` is `on_dependency_change`.
- AC-121.5 If `postgres.refreshPolicy` is set to any text but `on_dependency_change`, compilation shall fail with an error that names the value and `on_dependency_change`.
- AC-121.6 When the action of a materialized view that the run plans to refresh in place (AC-121.3) starts, the runner shall run the refresh if a materialized view still exists at the target, and if none does, as after an earlier action of the run dropped it with `cascade`, shall build the view as AC-121.1 and AC-121.2 say in place of the refresh, between the same pre-operations and post-operations.
Errors: COMPILATION_ERRORS (contracts/errors.yaml)
Edge cases: an in-place refresh ignores changed `indexes`, which need a full refresh (owner, 2026-12-24); an unknown `refreshPolicy` → AC-121.5 (E-066); a view that an earlier action of the same run dropped → AC-121.6 (E-074); a run that rebuilds a relation the view reads but leaves out the view's own action drops the view (the `cascade` of FR-117), and the next run that includes the view builds it; a query that ends in a line comment, with `noData` → AC-124.5 (E-049); a rebuild that fails part-way → AC-117.4 (E-057)
Tests: T-121.1 [integration], T-121.2 [integration], T-121.3 [integration], T-121.4 [integration], T-121.5 [integration], T-121.6 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-122 Decide between appending and rebuilding an incremental table
Status: live (since 6.3.1)
Source: cli/api/dbadapters/postgres_execution_sql.ts:127 @3ad95c2f
Acceptance (EARS):
- AC-122.1 When an incremental table is published, a table exists at its target and the run is no full refresh, the generator shall write into the existing table and emit no drop or create statement.
- AC-122.2 If no relation, or a relation other than a table, exists at the target, the generator shall emit the full build.
- AC-122.3 When the run is a full refresh and the incremental table is not protected, the generator shall emit the full build.
- AC-122.4 While an incremental table is protected, when the run is a full refresh without `overrideProtected`, the generator shall write into the existing table.
- AC-122.5 When the run is a full refresh with `overrideProtected`, the generator shall emit the full build of a protected incremental table.
Errors: -
Tests: T-122.1 [integration], T-122.2 [integration], T-122.3 [integration], T-122.4 [integration], T-122.5 [integration]  (test-cases/postgres.yaml)
Traces: FR-078

### FR-123 Build an incremental table in full
Status: live (since 6.3.1)
Source: cli/api/dbadapters/postgres_execution_sql.ts:200 @ed8e796f
  core/actions/incremental_table.ts:625 @ed8e796f
Acceptance (EARS):
- AC-123.1 When an incremental table is built in full, the generator shall emit the statements of AC-117.1 with the full-build query.
- AC-123.2 Where `uniqueKey` names at least 1 column, the generator shall emit, after the create statement and before the configured indexes, `create unique index` on the key columns, with the final name `pk_<schema>_<table>` (AC-117.6).
- AC-123.3 Where `postgres.partition` names at least 1 column, the generator shall build the incremental table in full as FR-119 builds a partitioned table.
- AC-123.4 If an incremental table has both `uniqueKey` and `postgres.partition`, and `uniqueKey` lacks a partition or sub-partition column, compilation shall fail with an error that names that column.
- AC-123.5 If `pk_<schema>_<table>` is longer than 63 bytes, the generator shall shorten it and add a hash of the full name, so that the name stays within 63 bytes, is the same in every run, and differs between 2 tables.
Errors: COMPILATION_ERRORS (contracts/errors.yaml)
Edge cases: `postgres.partition` → AC-123.3, AC-123.4 (E-047); the options that AC-130.1 takes from `supabase.postgres` count as `postgres` options here; a long index name → AC-123.5 (E-050); a double quote in a name → AC-117.3 (E-043); a rebuild that fails part-way → AC-117.4 (E-057)
Tests: T-123.1 [integration], T-123.2 [integration], T-123.3 [integration], T-123.4 [integration], T-123.5 [integration], T-123.6 [integration], T-123.7 [integration]  (test-cases/postgres.yaml)
Traces: -

### FR-124 Append to an incremental table without a unique key
Status: approved
Source: cli/api/dbadapters/postgres_execution_sql.ts:407 @a3f9f10a
  cli/api/dbadapters/postgres_execution_sql.ts:133 @a3f9f10a
Acceptance (EARS):
- AC-124.1 When an incremental table without `uniqueKey` is appended to, the generator shall emit 1 `insert into` that names the existing table's columns, in the order of the given metadata, and selects those columns from the incremental query.
- AC-124.2 Where the table has no incremental query, the generator shall insert from its full-build query.
- AC-124.3 If the metadata lists no columns, the generator shall emit `insert into <target> select * from (<query>) as insertions`.
- AC-124.4 Where `onSchemaChange` is set, the generator shall emit the same statements as without it.
- AC-124.5 When a query ends in a line comment, the generator shall start the SQL it adds after that query on a new line, in every statement that holds the query.
Errors: -
Edge cases: a query that ends in a line comment → AC-124.5 (E-049); a double quote in a name → AC-117.3 (E-043); the order of the metadata → AC-113.5 (E-056)
Tests: T-124.1 [integration], T-124.2 [integration], T-124.3 [integration], T-124.4 [integration], T-124.5 [integration]  (test-cases/postgres.yaml)
Traces: -

### FR-125 Upsert into an incremental table by its unique key
Status: approved
Source: cli/api/dbadapters/postgres_execution_sql.ts:418 @a3f9f10a
Acceptance (EARS):
- AC-125.1 When an incremental table with `uniqueKey` is appended to, the generator shall emit the insert of FR-124 with `on conflict (<key columns>) do update set` for every existing column outside the key.
- AC-125.2 If every existing column is part of the key, the generator shall emit `on conflict (<key columns>) do nothing`.
- AC-125.3 If the metadata lists no columns, the generator shall emit the insert without an `on conflict` clause.
- AC-125.4 When the upsert has run, the table shall hold 1 row per key value, with the new values for the keys that the query returned and the old values for the others.
Errors: -
Edge cases: adding `uniqueKey` to an existing table needs a full refresh, since only a full build creates its unique index (owner, 2026-12-24); that index's name → AC-123.5 (E-050); a query that ends in a line comment → AC-124.5 (E-049); a double quote in a name → AC-117.3 (E-043); the order of the metadata → AC-113.5 (E-056)
Tests: T-125.1 [integration], T-125.2 [integration], T-125.3 [integration], T-125.4 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-126 Place pre-operations and post-operations
Status: approved
Source: cli/api/dbadapters/postgres_execution_sql.ts:101 @a3f9f10a
  cli/api/dbadapters/postgres_execution_sql.ts:117 @a3f9f10a
  cli/api/dbadapters/postgres_execution_sql.ts:145 @a3f9f10a
  cli/api/dbadapters/postgres_execution_sql.ts:229 @a3f9f10a
Acceptance (EARS):
- AC-126.1 When a table, view or incremental table is published, the generator shall emit each pre-operation as its own statement before the build, and each post-operation as its own statement after it.
- AC-126.2 When an incremental table is appended to, the generator shall emit the incremental pre-operations and post-operations in place of the full-build ones.
- AC-126.3 The generator shall choose them the same way for every core version it is given.
Errors: -
Edge cases: full-build operations on an append for version 1.4.8 and lower → AC-126.3 (E-068)
Tests: T-126.1 [integration], T-126.2 [integration], T-126.3 [integration]  (test-cases/postgres.yaml)
Traces: -

### FR-127 Run an assertion
Status: live (since 5.2.0)
Source: cli/api/dbadapters/postgres_execution_sql.ts:234 @a3f9f10a
Acceptance (EARS):
- AC-127.1 When an assertion is published, the generator shall emit the statements `drop view if exists <target> cascade` and `create view <target> as <query>`, then an `assertion` task `select sum(1) as row_count from <target>`.
Errors: -
Tests: T-127.1 [integration]  (test-cases/postgres.yaml)
Traces: -

### FR-128 Hand exports and imports to the runner
Status: live (since 5.2.0)
Source: cli/api/dbadapters/postgres_execution_sql.ts:74 @a3f9f10a
  cli/api/dbadapters/postgres_execution_sql.ts:80 @a3f9f10a
Acceptance (EARS):
- AC-128.1 When an export is planned, the generator shall return 1 task of type `export` whose statement is the export's query.
- AC-128.2 When an import is planned, the generator shall return 1 task of type `import` with no statement.
Errors: -
Tests: T-128.1 [integration], T-128.2 [integration]  (test-cases/postgres.yaml)
Traces: -

### FR-129 Generate the shadow objects of validate
Status: approved
Source: cli/api/dbadapters/postgres_execution_sql.ts:56 @a3f9f10a
  cli/api/dbadapters/postgres_execution_sql.ts:66 @a3f9f10a
  cli/api/dbadapters/postgres_execution_sql.ts:70 @a3f9f10a
Acceptance (EARS):
- AC-129.1 When a stub is asked for a view or a materialized view, the generator shall return `create view <target> as <query>`.
- AC-129.2 When a stub is asked for a table or an incremental table, the generator shall return `create table <target> as <query> with no data`.
- AC-129.3 The generator shall return `create schema if not exists "<schema>"` and `drop schema if exists "<schema>" cascade` for a shadow schema.
Errors: -
Edge cases: a query that ends in a line comment → AC-124.5 (E-049); a double quote in a schema name → AC-117.3 (E-043)
Tests: T-129.1 [integration], T-129.2 [integration], T-129.3 [integration]  (test-cases/postgres.yaml)
Traces: FR-084

### FR-130 Accept Postgres options inside the supabase block
Status: live (since 6.3.1)
Source: cli/api/dbadapters/supabase_execution_sql.ts:19 @a3f9f10a
Acceptance (EARS):
- AC-130.1 Where a table has `supabase.postgres` and no `postgres` block, the Supabase generator shall apply `supabase.postgres` as the table's Postgres options.
- AC-130.2 Where a table has both blocks, the Supabase generator shall apply `postgres` and ignore `supabase.postgres`.
Errors: -
Tests: T-130.1 [integration], T-130.2 [integration]  (test-cases/postgres.yaml)
Traces: -

### FR-131 Apply the supabase block to a created table
Status: live (since 6.3.1)
Source: cli/api/dbadapters/supabase_execution_sql.ts:29 @a3f9f10a
  cli/api/dbadapters/postgres_execution_sql.ts:302 @3ad95c2f
Acceptance (EARS):
- AC-131.1 When a table, or an incremental table in a full build, has a `supabase` block, the Supabase generator shall emit, after the renames of AC-117.6 and before the post-operations and in this order: the owner change for `ownerRole`, `enable row level security` for `enableRls`, and for `publishToRealtime` `replica identity full` and `alter publication supabase_realtime add table <target>`.
- AC-131.2 When an incremental table is appended to, the Supabase generator shall emit none of these statements.
- AC-131.3 Where a setting of the block is unset or false, the Supabase generator shall emit no statement for it.
- AC-131.4 When a run on a Supabase project builds a table in the schema `public` without `enableRls`, the CLI shall print a warning on stderr that names the table and `enableRls` on one line and says that the public API role can read and change the table.
Errors: SUPABASE_PUBLIC_WITHOUT_RLS (contracts/errors.yaml)
Edge cases: `pg_cron` jobs and `auth.users` references have no options of their own, and none are planned: a project writes them as operations (owner, 2026-12-24); no warning for `public` → AC-131.4 (E-063); a double quote in `ownerRole` → AC-117.3 (E-043)
Tests: T-131.1 [integration], T-131.2 [integration], T-131.3 [integration], T-131.4 [warehouse]  (test-cases/postgres.yaml)
Traces: -

### FR-132 Create the pgvector indexes of a table
Status: live (since 6.3.1)
Source: cli/api/dbadapters/supabase_execution_sql.ts:51 @1c49d7d9
Acceptance (EARS):
- AC-132.1 When `supabase.vectors` has at least 1 entry, the Supabase generator shall emit `create extension if not exists vector cascade` once, after the pre-operations and before the transaction of AC-117.4, and 1 `create index` per entry, after the configured indexes and before the statement that drops the old relation, with the final name `<table>_<column>_idx` (AC-117.6).
- AC-132.2 Where an entry sets `indexType` `IVFFLAT`, the Supabase generator shall write `using ivfflat`, and `using hnsw` for `HNSW`.
- AC-132.3 Where `params.opclass` is set, the Supabase generator shall write it as the operator class, and `vector_cosine_ops` where it is not.
- AC-132.4 Where `params` has other keys, the Supabase generator shall write them as `with (<key> = <value>, …)`.
- AC-132.5 The Supabase generator shall name a vector index by AC-118.5, AC-118.6 and AC-118.7 too, counted together with the table's other derived index names.
Errors: -
Edge cases: a `create extension` inside a build's transaction would make every other build that needs the extension wait and then fail, so it runs before the transaction; 2 builds that create it at the same moment can still fail each other; long and equal derived names → AC-132.5 (E-051); a double quote in a column name → AC-117.3 (E-043)
Tests: T-132.1 [integration], T-132.2 [integration], T-132.3 [integration], T-132.4 [integration], T-132.5 [integration], T-132.6 [integration]  (test-cases/postgres.yaml)
Traces: -

### FR-133 Ship no unused Postgres or Supabase functions
Status: approved
Source: cli/api/dbadapters/supabase.ts:48 @a3f9f10a
  cli/api/dbadapters/supabase.ts:58 @a3f9f10a
  cli/api/dbadapters/postgres_execution_sql.ts:22 @a3f9f10a
  cli/api/dbadapters/postgres_execution_sql.ts:34 @a3f9f10a
Acceptance (EARS):
- AC-133.1 The Supabase adapter shall have no method `verifyServiceRolePermissions` (E-046).
- AC-133.2 The Supabase adapter shall have no method `validatePublicationState`, and the Postgres and Supabase generators shall have no methods `baseTableType` and `tableTypeAsSql` (E-067).
Errors: -
Tests: T-133.1 [integration], T-133.2 [integration]  (test-cases/postgres.yaml)
Traces: -
