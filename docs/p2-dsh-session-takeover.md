# P2 DSH Session takeover

Enable `remoteDshSessions` on the requester with an authenticated Gateway
transport. The client requires `host_session_v1` and the
`host_native_session_v1` extension on Gateway revision 1. Deploy the Gateway
before updating requesters. The DSH directory comes from
the executing DSH profile and groups Sessions by its registered workspace paths.
The requester keeps a live presentation of the selected DSH Session in the
native conversation surface. Its subscription advances from the last received
remote presentation sequence through bounded reads.

The Gateway uses `host_catalog`, `host_bind`, and `host_create_session` for
discovery, open, and creation. Native DSH owns the presented history and the
prompt admission receipt. Requesters use `host_read` for ordered, typed
presentation segments and `host_admit` for idempotent native admission.
Unrecognized segment kinds advance the cursor and are skipped by older
requesters. The DSH adapter continues to run the projection policy on the
original host. Multiple paired requesters can continue the same native
session under its existing DSH queue rules.

The PC uses one presentation projection for history pages and live reads.
A user message must have native source kind `user`, and an assistant message
must have native source kind `model`. The event policy excludes internal
injections, including runtime context, skill catalogs, and time context
stored with the user role. Approval details stay in the native log. The
projection copies only display fields and replaces raw tool arguments and
results with safe summaries. Presentation sequence numbers are assigned
after projection, so private events consume no remote cursor. Reopen the
remote conversation after updating this projection to start with a new
presentation cursor.

Install `@rovewire-labs/dsh-rovewire/dsh-host` as a Cordis plugin in the PC's
DSH Web profile. Configure its `port` and `tokenFile`. The adapter binds only
to IPv4 loopback. The local Gateway uses the same token file. The DSH adapter
uses native workspace and session services to list Sessions, create within an
already registered workspace, read and observe the Session log, and admit a
text prompt through the original Session Controller. The remote surface has no
workspace registration, file, tool, or permission-editing operation.

Directory grants apply to new conversations only. Paired devices can open and
continue existing conversations regardless of the original creator or the
workspace's creation grant. DSH continues to apply the original Session's
admission and execution rules. A stopped or replaced Gateway ends its existing
links. To revoke a peer in the P2 CLI, remove its endpoint identity from the
allowlist and restart the Gateway.

Before sending, the requester saves the pending prompt and its request ID in
the local DSH browser origin's persistent storage. It scopes each record to
the authenticated local and remote Iroh endpoint identities and the original
DSH Session. The Gateway attachment must supply both endpoint identities.
Opening a conversation restores its pending records. Retrying a saved message
uses its original request ID. When a single pending message matches the plain
text in the composer, **Retry this draft** clears that draft after acceptance
only if the same editor and draft revision are still active. Edits, attachments,
quotes and references stay in place. Hosts without a compatible editor can
still retry the saved message without changing the composer.

A new composer submission has its own ID, including when its text matches a
pending or completed submission. A timeout or a lost connection leaves the record
available for retry. A native acceptance or refusal resolves it. The pending
prompt is private to the requester profile, so preserve that browser
origin and its site data across restarts.

The PC adapter records the reservation and any definitive admission result
under `<tokenFile>.submissions/`. Preserve this private, writable directory
across restarts. It stores digests and admission status. If the PC reservation
has no confirmed outcome, inspect the original Session before starting
another turn.

The PC adapter targets DSH `0.2.2-rc.3`. The pinned requester host still needs
the existing external presentation-binding compatibility adapter described in
the [native DSH integration](r1-native-dsh-lab.md). Host verification uses an
isolated DSH profile and the physical MuMu client UI; it records the DSH log
identity for both creation and continuation.


## P2 regression gate

Run the following against a real, disposable PC DSH profile and a MuMu
requester. Record the plugin Git SHA, the Gateway and requester binary hashes,
the DSH runtime version and hash, and the MuMu app and compatibility overlay
hashes. Use the same plugin build on both ends throughout the run.

1. Capture an accepted PC submission and discard the success reply at the
   MuMu sender. Recreate the sender, open the original Session, check that
   nothing was resent, then retry the recovered row. Capture both wire IDs,
   the PC admission journal, and the completed native turn count. Require
   one ID, one PC admission, one completed turn, and the reply in MuMu.
   Send the same text twice as fresh submissions and require two different
   IDs and two completed turns.
2. Seed an older Session with enough native events for multiple projected
   pages. Generate real runtime-context, skill-catalog, time-context, and
   approval events in the isolated DSH log. Capture history pages and the
   first live increments as MuMu opens the Session and a new turn completes.
   Require consecutive projected cursors, absence of private event IDs and
   contents on the wire and in MuMu, and parity for ordinary chat messages.
3. In the same run, create in the authorized directory, find the old Session
   by its directory path without a grant to create there, and continue that
   exact Session. Match MuMu's history and live reply to the PC's persisted
   events. Verify that unauthorized creation and revocation are enforced and
   that neither operation changes the PC workspace or Session inventory.

On the audit baseline `71c11d2`, the deliberate receipt-loss test sent two
IDs and executed two native turns. A history read also exposed the three
internal user-role sources. Keep sanitized regression evidence with the
acceptance run. After merge, repeat the device gate using the clean main
branches of the plugin and Gateway with the pinned host artifacts. That
combined run is required before P3 starts.
