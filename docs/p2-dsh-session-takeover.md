# P2 DSH Session takeover

Enable `remoteDshSessions` on the requester with an authenticated Gateway
transport. The client requires `dsh_session_v1`. The DSH directory comes from
the executing DSH profile and groups Sessions by its registered workspace paths.
The requester keeps a live presentation of the selected DSH Session in the
native conversation surface. Its subscription advances from the last received
DSH event sequence through bounded reads.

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

The PC adapter targets DSH `0.2.2-rc.3`. The pinned requester host still needs
the existing external presentation-binding compatibility adapter described in
the [native DSH integration](r1-native-dsh-lab.md). Host verification uses an
isolated DSH profile and the physical MuMu client UI; it records the DSH log
identity for both creation and continuation.
