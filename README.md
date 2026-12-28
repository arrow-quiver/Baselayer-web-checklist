# BaseLayer website checklist

One portal for all our clients. Each client logs in, answers a short checklist for their new website and uploads their files. Staff read it all at `/admin`. Vape Oasis is the first client.

**Nothing is ever sent out.** No emails, messages or webhooks. Answers are saved in SQLite databases and files on the server's own disk. Staff look when they want to.

Node 22, no npm packages. Behaviour and API: `MULTI.md` first, then `SPEC.md`.

## Run locally
```
ADMIN_EMAIL=you@example.com npm start
```
Open the link it prints and set a password. Data goes in `./data`. Tests: `npm test` (needs `python3`).

## Deploy on Coolify
1. New resource from this repo, build pack **Dockerfile**, port **3000**, health check path `/healthz`.
2. **Persistent storage: mount a volume at `/data`.** Without it every redeploy wipes all clients.
3. Environment variables:

| Name | Value |
| --- | --- |
| `BASE_URL` | the public address, e.g. `https://checklist.example.com` (required: links, cookies and request checks use it) |
| `TRUST_PROXY` | `1` on Coolify. See the warning below |
| `ADMIN_EMAIL`, `ADMIN_NAME` | first staff account; while no staff member has a password, every start prints a new login link in the logs and the previous one stops working |
| `STAFF` | optional: several staff accounts at once, `Jason <jason@example.com>, Kim <kim@example.com>`. Used only while there are no staff accounts: they are created and one login link each is printed in the logs, **once**. If a link is lost, make a new one with `node cli.js invite <email> <name> --staff` |
| `MAX_FILE_MB`, `MAX_TOTAL_MB` | optional: per file (default 200) and per client (default 2048, 4000 at most) |
| `MIN_FREE_MB` | optional: uploads stop when the disk has less than this free (default 1024) |

   **`TRUST_PROXY=1` is only safe behind exactly one proxy that appends `X-Forwarded-For`** (Coolify's Traefik does). If anyone can reach the container directly, they can fake their address and guess passwords without limit. So never publish the port: in Coolify use "Ports Exposes" (`3000`) and leave "Ports Mappings" empty; in a compose file use `expose`, not `ports`. An extra proxy or CDN in front (such as Cloudflare) makes many visitors look like one address, so they share login limits.
4. Deploy, open the logs, use your staff link to set your password. Send colleagues theirs privately. Anyone who can read the logs can use an unused link.
5. Run one instance only (SQLite and the upload limits live in one process).

Large files need no proxy changes: they go up in 256 KB pieces and pick up where they stopped. A redeploy makes unfinished uploads start over; everything saved stays.

The first start adds Vape Oasis, once. Start with an empty `/data`: a folder from the older version for a single client is refused.

## Add a client
On the staff page: **Add client**, tick what applies, then copy their login link and send it to them yourself. Or in the container terminal:
```
node cli.js add-client "Smith Law" premises
node cli.js invite jane@smith.example "Jane" smith-law
```
Choices: `premises` (places people visit), `shop` (sells online), `till` (uses Till), `age` (age-restricted products). Leave them out if none apply. Locations can only be filled in on the staff page.

- A login link works once, for 7 days. A new one also resets a forgotten password. Send it privately: whoever opens it first sets the password.
- Let them fill in their own email: use `-` instead of an address, `node cli.js invite - "Jane" smith-law` (clients only)
- Another staff account: `node cli.js invite kim@example.com "Kim" --staff`
- The questions are built from `config/template.json` when the client is added, and kept with that client. Editing the template only affects clients added later.

## Style gallery
Clients pick sample websites they like. The built-in ones are listed in `config/samples.json`, with pictures in `public/samples/`. Staff can hide any of them and upload more on the staff page, under Style gallery; those live in `/data/samples` and are part of the backup. Links that clients add are only stored: the server never opens them.

Only upload pictures you may use. Screenshots of other people's templates belong to their makers.

## Remove a client
Archive them on the staff page: their logins stop, nothing is deleted, and you can restore them. To delete everything for good:
```
node cli.js delete-client smith-law --yes
```
This also clears their details from the unused space in `portal.db`. A running portal lets go of the files within 15 seconds. Backups you made earlier still hold their own copies.

## Empty a client's checklist
Answers, history and files go; the questions and logins stay. Make a backup first.
```
node cli.js reset-client smith-law --yes
```

## Change Vape Oasis's questions
Edit `config/clients/vape-oasis.json` and raise its `version`. The next start uses the new questions. Answers are kept, and answers to a removed question stay visible to staff.

## Recover an overwritten answer
Every replaced answer is kept. Ask the API while logged in as staff: `GET /api/admin/history?field=<question id>` with the header `X-Client: <client slug>`.

## Back up
```
node cli.js backup /data/backup-2027-01-31
```
Copies every database and file while the portal runs. Copy that folder off the server, then delete it there. It holds personal details and password hashes, so keep it private.

## Move to another server
1. On the old server, run the backup above, then **stop the app** so nobody saves anything there. If anyone worked after the backup, take a new one.
2. Copy the backup folder to the new server.
3. Set up the app there as under "Deploy", but don't start it yet. Put the *contents* of the backup (`portal.db`, `clients/` and, if there, `samples/`) in the empty `/data` volume.
4. Start it. Log in at `/admin` and check that every client and their file count is there.
5. Point the address at the new server. With the same `BASE_URL`, logins and unused links keep working. If it changes, set the new `BASE_URL`; people log in again with the same password, and unused links need the new address in front.

If the app was already started on the new server, stop it and empty `/data` first. To restore after a problem, do steps 3 and 4 on the same server.

What is where: `portal.db` holds clients, logins and the list of gallery samples. `samples/` holds uploaded gallery pictures. `clients/<id>/checklist.db` holds one client's answers, and `clients/<id>/uploads/` their files.

## Not tested
Real iPhones and Android phones, Safari, and the Docker image itself (there was no Docker here; the same files were run directly). Do one run on your own phone before sending a client their link.
