# Grooming installation on the Paperclip Docker E2E host

**Fresh installation is blocked on the Paperclip versions checked below.** The host rejects existing plugin migrations on the image pinned in [compose.e2e.yml](../compose.e2e.yml). This page records the evidence, a check you can repeat without Docker, and the requirements for a compatible installation.

## What fails

The host runs every statement in `migrations/*.sql` through `validatePluginMigrationStatement` before it executes the statement. The validator rejects these constructs unconditionally:

| Rejected pattern | Used by |
| --- | --- |
| `CREATE [OR REPLACE] FUNCTION` | 026, 027, 032, 033, 034, 036, 037, 038 |
| `CREATE [EVENT] TRIGGER` | 040 (and the triggers that follow each function above) |
| `DO $$ … $$` | 035 |

Migration 026 is the first file to fail. Its statement 16 is `CREATE FUNCTION …reject_finding_original_change()`. The same host policy also rejects `CREATE EXTENSION`, `CREATE LANGUAGE`, `GRANT`, `REVOKE`, `SECURITY DEFINER`, `COPY` and `CALL`, any `DROP` or `TRUNCATE`, and `DELETE FROM`. The remaining statements in 026 are accepted, so installation stops at the first rejected statement of the first rejected file, and it rolls back the host's migration transaction.

Ten of the 38 migration files fail: 026, 027, 032, 033, 034, 035, 036, 037, 038 and 040. The other 28 pass. These functions and triggers are the database-enforced guarantees that the existing migrations rely on:

* immutable finding originals, votes, scheduling events, efficiency policy, reports and access logs (026, 032, 033, 034);
* the continuity event log's immutability, its projection and its export archive (027, 037, 038);
* the capacity revision fences and the freeze guard that make admission atomic (036, 038, 040).

Removing, renaming or rewriting them would change their checksums and replace a database guarantee with application code, so none of that is done here.

## Evidence

Source is the official repository `paperclipai/paperclip`, file `server/src/services/plugin-database.ts`. The relevant code is `assertNoBannedSql` (about lines 170–188 at the pinned tag) and `applyMigrations`, which calls the validator for each statement inside one transaction.

| Ref | Date | File SHA-256 |
| --- | --- | --- |
| `v2026.1106.0` | previous Host | `6ab593f7b75e8844d1113504a7db039567a7626bc7a2718314441b3ded7e313b` |
| `v2026.1117.0` (the pinned image's release) | 2026-11-18 | same |
| `v2026.1202.0`, `v2026.1207.0`, `v2026.1214.0` (latest release) | up to 2026-12-14 | same |
| default branch, commit `8cd593e5f8b201c43d379755c32a97a54dde792b` | 2026-12-18 | same |

The file is byte-identical in every ref, so no published Host release and no current branch head accepts these statements. The validator also has no flag, environment variable or trusted-plugin exemption. It reads no `process.env`, and `applyMigrations` has no option that skips validation. The upstream authoring guide states the rule in the same terms: migration SQL "may not … create extensions, triggers, untrusted languages". Its upstream test pins `DO $$ BEGIN END $$;` as `disallowed`.

Limits of this evidence:

* It is source, not a run. The image `2026.1117.0@sha256:bdf38d10…` was not started or inspected, because Docker is out of scope for this task. Verify the digest-to-tag mapping when you run the image (step 4 below).
* The earlier observation that the image rejects `CREATE FUNCTION` ([codebase-grooming-host.md](codebase-grooming-host.md), Known limits) agrees with this source.

## Check it yourself (no Docker, no network deploy)

You need Node.js 24 or newer, `gh` (read-only calls to the public GitHub API) and a POSIX shell. Use two empty directories: one for the downloaded upstream file and one for the checker.

1. **Fetch the pinned validator and verify it.** Run each command from the repository root.

   ```sh
   WORK=$(mktemp -d); mkdir "$WORK/upstream" "$WORK/tool"
   gh api "repos/paperclipai/paperclip/contents/server/src/services/plugin-database.ts?ref=v2026.1117.0" \
     -H "Accept: application/vnd.github.raw" > "$WORK/upstream/plugin-database.ts"
   sha256sum "$WORK/upstream/plugin-database.ts"
   ```

   Expect `6ab593f7b75e8844d1113504a7db039567a7626bc7a2718314441b3ded7e313b`. Stop on any other value and re-read the file before using it. Repeat with `ref=v2026.1214.0`, or with no `ref` for the default branch, to confirm that later code is the same.

2. **Build a standalone copy of the pure validator functions.** This keeps only the string-handling code (upstream lines 17–24 and 31–244). It drops the database imports.

   ```sh
   { printf 'import { createHash } from "node:crypto";\ntype PluginDatabaseCoreReadTable = string;\n'
     sed -n '17,24p;31,244p' "$WORK/upstream/plugin-database.ts" \
       | sed 's/^function splitSqlStatements/export function splitSqlStatements/'
   } > "$WORK/tool/host-validator.mts"
   ```

3. **Replay it over the migrations.** Write this script to `$WORK/tool/check.mjs`, then run it from the repository root. Node strips the TypeScript types itself.

   ```js
   import { readdirSync, readFileSync } from 'node:fs';
   import { join } from 'node:path';
   import { pathToFileURL } from 'node:url';

   const [validatorPath, migrationsDir, namespace] = process.argv.slice(2);
   const coreReadTables = ['companies', 'issues', 'agents', 'heartbeat_runs']; // manifest database.coreReadTables
   const host = await import(pathToFileURL(validatorPath).href);
   let rejected = 0;
   const files = readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort();
   for (const file of files) {
     const statements = host.splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'));
     const failures = [];
     statements.forEach((statement, index) => {
       try { host.validatePluginMigrationStatement(statement, namespace, coreReadTables); }
       catch (error) { failures.push(`statement ${index + 1}: ${error.message}`); }
     });
     if (failures.length) {
       rejected += 1;
       console.log(`REJECT ${file} (${failures.length}/${statements.length}) ${failures[0]}`);
     }
   }
   console.log(`${rejected} of ${files.length} migration files rejected by the host validator`);
   process.exitCode = rejected ? 1 : 0;
   ```

   ```sh
   node "$WORK/tool/check.mjs" "$WORK/tool/host-validator.mts" migrations plugin_polyforge_graph_ff7d84e8bb
   ```

   At this revision the output is `10 of 38 migration files rejected` with exit status 1, and the first line is `REJECT 026_delivery_scheduling.sql (3/22) statement 16: … \bcreate\s+(?:or\s+replace\s+)?function\b`. The installation is unblocked for this check only when it exits 0.

   A rough pre-check without the host code is `grep -nEi 'create[[:space:]]+(or[[:space:]]+replace[[:space:]]+)?(function|trigger)|do[[:space:]]+(\$\$|language)' migrations/*.sql`. The host normalizes SQL before matching, so use the replay above as the decision.

4. **Confirm the image matches the tag, when Docker is permitted.** Do this separately from this page's work. Run `docker buildx imagetools inspect ghcr.io/paperclipai/paperclip:2026.1117.0` and compare the digest with the one in `compose.e2e.yml`. After `docker compose` starts a disposable stack, a plugin install must reproduce the rejection recorded in the Host log for migration 026. Use `docker compose -f compose.e2e.yml down -v` to remove the disposable volumes. Do not run it against a real instance.

## Options considered and why none is taken

| Option | Result |
| --- | --- |
| Move to a newer official Host | No release or branch head differs (see Evidence). `v2026.1214.0` is the latest published release. |
| A Host setting, trusted-plugin flag or environment variable | None exists in the validator or in `applyMigrations`. |
| Edit the migrations to remove functions, triggers and the `DO` block | Changes the checksums the host records, so an installed instance reports `checksum mismatch`. It also removes database-level immutability and atomic fences. Not allowed. |
| Add new migrations that avoid functions and triggers | Cannot replace the guarantees already in 026–040, which would still be rejected on a fresh install. |
| Create the functions and triggers outside the migration path (a Postgres init script, `psql`, a runtime `ctx.db` call) | The migration files still contain the statements, so the host still rejects them. Runtime `ctx.db.execute` forbids DDL. A side channel would bypass the host's SQL policy. Not allowed. |
| Patch or fork the Host image to relax the validator | Weakens the host SQL check and leaves the "official Host" baseline. Not allowed. |
| Skip or reduce the failing migrations in E2E | Tests would pass on a schema without the guarantees. Not allowed. |
| Downgrade the plugin or Host | Not allowed, and the older Host `2026.1106.0` has the same validator. |

`compose.e2e.yml` therefore stays as it is. Changing it cannot make the install pass without one of the rejected options.

## Remaining external conditions

Installation on a real official Host becomes possible only when one of these is true. Both are decisions outside this repository.

1. Upstream Paperclip ships a documented policy that lets a trusted plugin create functions and triggers inside its own namespace, and an official image tag with that policy exists. Then re-run steps 1–4 against that tag, pin its digest in `compose.e2e.yml`, `install.sh` and the other Host pins together, and run the Docker acceptance on a disposable stack.
2. The owner chooses a different schema design for the affected integrity guarantees, such as a reviewed migration lineage that provides the same atomicity and immutability by an approved database means. This needs a new reviewed design and an upgrade path for existing databases whose migrations have already been checksum-recorded. It is not a configuration change.

Until then, treat grooming activation and any Docker E2E that installs the plugin from scratch as blocked. The PostgreSQL migration tests that apply these files directly to a database check the schema's behavior. They do not check the host's installation policy.

## Cleanup note for the shared documents

[codebase-grooming-host.md](codebase-grooming-host.md) says to "verify installation on a compatible host". No such published host exists as of 2026-12-18. That page is outside this task. Point it here when the main documentation is next edited.
