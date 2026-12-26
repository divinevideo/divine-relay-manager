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
