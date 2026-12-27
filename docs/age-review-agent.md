# Age review intake API

An MCP wrapper can call this Worker's internal routes over a private service
binding, as other services call Relay Manager. Give the wrapper one dedicated
bearer token. Never give it moderator login, admin keys or the shared admin
Access service token. For external ingress, a separate path-scoped Access
application and audience would also be needed.

Set the Worker secret `AGE_REVIEW_AGENT_KEYS` to a JSON object mapping stable
service names to distinct random tokens. Use separate secrets for each
environment. The Worker derives the audit actor from the matching token.
Missing configuration, unknown tokens and duplicate matches fail closed.
Removing an entry revokes that agent.

Send JSON by POST to `/api/internal/age-review/<tool>` with
`Authorization: Bearer <token>`. These are the only operations.

| Tool | JSON body | Result |
| --- | --- | --- |
| `list_age_cases` | `{}` or optional `pubkey` (lowercase hex) and `after` (last ID) | Up to 100 active cases ordered by ID. Pass the last ID for another page. |
| `get_age_case` | `{"case_id":"case-1"}` | Case metadata including state, band, response clock and appeal deadline. |
| `mark_appealed` | `{"case_id":"case-1","source_link":"https://support.example/t/1"}` | The case with its response clock paused. Repeating while open keeps the original deadline and audit entry. |
| `add_case_note` | `{"case_id":"case-1","text":"Support received a reply."}` | Saves a plain text note of up to 2,000 characters. A retry adds another note. |

Use a stable HTTPS permalink unique to the source message, without credentials
or signed access parameters. A different link while an appeal is open gets
409 and needs a person to review it. Replaying the original link after a moderator's
undo returns 409. A new message needs its own permalink. The Worker never
fetches it. Keep private message contents and personal details out of notes.
Activity is visible to moderators and follows case redaction and deletion.
Moderators can undo a mark and remove notes unless a retention hold bars removal.

A non-null `appeal_deadline_at` means the appeal is open, even after that
deadline. A 409 means the case changed or closed. Reload and send conflicts
to a person. A closed case cannot be protected retroactively by this API.

## Write controls and queue delivery

Both agent writes require `OPS_AGENT_WRITES_ENABLED=true` on this Worker and
a fresh, authenticated positive check of the central Brain switch. Missing
settings, a disabled switch, timeout or an invalid check return 503. Reads and
human moderation remain available. A 503 does **not** mean an appeal is on file.
Escalate to a moderator promptly. Disabling writes never resumes an open appeal.

Use a separate `OPS_APPEALS_QUEUE_TOKEN` for the producer. Only the agreed Brain
decision endpoint is accepted in `OPS_DECISION_QUEUE_URL`. The Worker checks
enablement by GET and sends observations by POST without following redirects.
The local queue records changes in the same transaction as the appeal. The
five-minute job sends the latest status per appeal, retries unacknowledged
changes and escalates overdue items from today to interrupt_now. An undo
or human decision resolves that item. A new appeal gets a new random key.

Buzz displays these items for awareness only. No approval is possible.
Only fixed text, timing, status, the opaque key and the general moderator
queue link leave Relay Manager. No case IDs, account data, support links or
notes are included. The shared link is for Production. Keep this producer
disabled in other environments. If a different environment is selected,
choose Production in Relay Manager before looking for a Buzz alert.

Before activation, provision dedicated Cloudflare Access service authorization
for this producer for **both GET and POST** at the agreed endpoint. Set
`OPS_APPEALS_CF_CLIENT_ID` and `OPS_APPEALS_CF_CLIENT_SECRET` together.
A partial pair disables writes. Omit both only when trusted egress supplies
the producer's Access headers. Never reuse moderator or shared credentials.
Leave writes disabled until both layers are configured.

Enablement requires HTTP 200 JSON with `enabled: true`. Only HTTP 202 JSON
with a boolean `changed` acknowledges delivery. Both true and false count.
A login page or an empty success response leaves the item pending.
