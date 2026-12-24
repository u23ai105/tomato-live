# A1 deployment and recovery

This is a single-host **evaluation** environment for synthetic orders. Anyone can provision test actors. The mock webhook uses the organizer's shared test signing value. Keep real customers, payment information and production credentials out of it.

## Check before provisioning

- Use the AWS CLI identity intended for this project. Run `bash deploy/preflight.sh` from the repository root. It checks the active free plan, coverage through January 31, 2027, $40 planning reserve, Mumbai t3.small eligibility and EC2 launch permission. The EC2 request uses dry-run. This check cannot guarantee capacity or future credit use.
- Run `npm run test:release` on the developer machine with Docker, Compose, Node 22.12+, OpenSSL 3 and curl. This builds the x86 image, creates a separate Compose project, tests worker downtime and TLS streams, restores a backup and restarts PostgreSQL. Add `-- --load` for 300 orders over 120 seconds with 100 riders and 300 tracking subscriptions. The disposable database and keys are removed on exit.
- The Docker build context includes only source, schema, UI and package inputs. Build off-host to avoid competing with PostgreSQL. Published services use a single application image, one API process, two workers, PostgreSQL/PostGIS and Nginx. Only the proxy publishes ports. The runtime role can read and update application tables. Schema migrations use the database owner.

## First deployment

Run these steps only when authorized to consume AWS credits. Use a private workstation. Keep `~/.config/tomato-live/` outside Git and back it up securely.

1. Supply PAYMENT_WEBHOOK_SECRET via the private environment. External model calls are off by default. Only pass --groq to the configuration command with a provider key after confirming the plan and billing terms. Run `node --env-file-if-exists=.env deploy/configure.cjs` once. It generates fresh database, admin and JWT secrets. Do not replace database passwords by rewriting environment files on an existing volume.
2. `bash deploy/launch.sh --launch` provisions a tagged host, an encrypted 20 GiB gp3 root volume and a static IPv4 in the Mumbai default VPC. SSH ingress is restricted to the operator's current IPv4. The launch script refuses an existing tagged host. On partial failure inspect the saved instance, allocation and group files plus tagged resources before retrying. Unassociated IPs can consume credits too.
3. Match the ED25519 host fingerprint with the AWS EC2 system log before saving the public key in `~/.config/tomato-live/known_hosts`. Wait for cloud-init to finish. The bootstrap installs Docker and verifies the Compose binary checksum. No application credentials are in user data.
4. Run `bash deploy/publish.sh` to transfer the image over pinned SSH, migrate, create the initial operator account, start the stack and request a [short-lived IP certificate](https://letsencrypt.org/2026/03/11/shorter-certs-certbot) from Let's Encrypt. Issuance accepts the CA subscriber agreement. No domain purchase is needed. Keep port 80 available for HTTP-01. HTTPS runs on 443. Close the temporary SSH rule after verification.
5. Check the public root, /docs, /docs-json, /api/health, /api/health/ready and /ops/ in a clean browser. Anonymous /api/admin/ops must return 401. Verify the evaluator hook, signed webhook, status transitions, assignment, live tracking and both support tools. Run a workload only against an isolated instance before handing out the URL. Test riders remain eligible until they are silent for 60 seconds.

## Updating an existing host

Review schema changes for compatibility with the previous application. Run `npm run test:release` locally before `bash deploy/update.sh --compatible` from the same checkout. This uses the image tagged by that test. It expects exclusive use of the operator workstation and installation during the update. Do not run the launch or certificate issuance steps again.

1. Check the Free Plan, reserve, instance address, security group and Standard CPU setting. Authorize the operator IPv4 on SSH temporarily and require the pinned host key. Upload the candidate image and selected runtime files. Keep credentials, data volumes and certificates in place.
2. A transient systemd unit runs [activation](runtime/activate.sh) independently of the SSH session. Save a database dump and the old image and configuration. Pause the check timer. Migrate, start the API and workers, validate and reload Nginx, then probe the local HTTPS service. Expect a short interruption during replacement.
3. Failure during cutover restores the previous application and configuration and attempts to restart the check timer. Additive migrations stay in place. A failed rollback needs operator intervention. Inspect `journalctl -u tomato-update.service`. Avoid this procedure for destructive schema migrations.
4. The workstation checks trusted public HTTPS, timers and worker count, then copies the pre-update dump to the private archives directory and checks the archive catalog. A failed external check after activation does not undo a successful cutover. The exit handler removes only the newly created SSH rule. Verify ports 80 and 443 are the only ingress afterwards, particularly after a workstation or network failure.

The [rollback tests](../test/update.test.cjs) simulate host commands. The [release test](../test/release.sh) separately runs real containers, stops workers and PostgreSQL and restores a dump to another database.

## Operations

For maintenance, temporarily permit TCP 22 only from the operator's current /32. Use the pinned host key and project key. Run the following commands as root from /opt/tomato. Keep credentials out of process arguments and shell history. Avoid dumping resolved Compose configuration or full container inspection output.

| Check | Command |
| --- | --- |
| Running roles | `docker compose ps` |
| Timers and failures | `systemctl list-timers 'tomato-*'` and `systemctl --failed` |
| Service checks | `bash check.sh` and `journalctl -u tomato-check.service --since today` |
| Renewal rehearsal | `bash certificate.sh dry-run` |
| Snapshot before updating | `bash backup.sh` |
| Database age and credits | Inspect the oldest overdue job and free disk, then rerun the workstation preflight periodically |

Systemd checks the local proxy, API, database, worker count, overdue work, certificate expiry and disk every minute. A stopped worker can be started again. The local probe skips certificate identity verification on loopback only. Verify HTTPS externally as well. Renewal runs every six hours. Backups run daily at 02:15 UTC with seven days of retention. Local service logs are the notification channel. An external uptime monitor is a separate dependency.

## Recovery

- **Application update.** Tag the previous application image before replacing it and save a matching backup. Publish the new version. For compatible schemas, set RELEASE to the previous image tag and recreate API and workers. The application can briefly disconnect SSE clients during an update. Reconnecting returns a fresh snapshot.
- **Database restore drill.** Create an empty database on a separate host or in the same PostgreSQL cluster using `docker compose exec -T db createdb -U tomato restore_test`. Run `docker compose exec -T db pg_restore --exit-on-error --no-owner --no-privileges -U tomato -d restore_test < backups/CHOSEN.dump`. Check order counts, pending claims and remaining stops. Reapply runtime grants before cutover. Never restore over the running database.
- **Host loss.** Daily dumps share the encrypted root disk and cannot survive its deletion. Keep a separate protected copy off the host. To recover, bootstrap an authorized replacement, restore the selected dump to a clean database, reapply migrations and grants, reassociate the reserved address and reissue TLS. Keep the previous writer disabled during cutover. Unbacked changes can be lost.
- **End of evaluation.** Confirm the actual end date and archive needed evidence. After authorization, terminate only the tagged host, release its Elastic IP, remove the project key pair and security group, and check for remaining billed resources. Stopping an instance alone leaves the disk and reserved address allocated.

## Measuring a public run

For a read-only preflight, run `node test/public-check.mjs` from the project root. This checks the published evaluation origin without loading credentials or creating orders.

Keep live tests isolated. Set SIMULATOR_URL to the HTTPS origin and inject PAYMENT_WEBHOOK_SECRET privately on the test client. Run `node test/live.mjs` for payment replay, ownership, idempotency, nearest dispatch, streaming and both support tools. On the local-inference evaluation host, use `node test/live.mjs --expiry` for a separate order with a real 30-second offer, stale acceptance, duplicate accepts and unauthorized pickup. Wait for old riders to go offline between tests in the same area. For a full load run use `node scripts/run-simulator.mjs --orders 300 --riders 100 --seconds 120 --streams 300`. Use a quiet database. Remaining riders from other runs can receive offers until their presence expires.

Record the start timestamp on the database before creating load. Feed [report.sql](runtime/report.sql) to `docker compose exec -T db psql -U tomato -d tomato -v since=TIMESTAMP` with that UTC timestamp in ISO format. It returns database timing and end-state counts. The simulator's peak-load check and the rider table constraint cover transient capacity usage. A final count alone cannot show whether capacity was exceeded mid-run.
