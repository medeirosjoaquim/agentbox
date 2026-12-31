# Dogfood issues (copies of GitHub issues #327 and #328)

## #327 live checks: each isolated hub must see the keys the operator already stored
Problem seen on vps1: `npm run cli -- login zai` stores the key in msb and records it in the project's hub.db. The live checks (test/pi-live.ts, test/kimi-live.ts) start their own hub with a fresh db per configuration, so the record is absent and every check is BLOCKED with "store reference not provisioned: key zai for ZAI_API_KEY is not stored by this hub". There is no supported way to pass a stored key into an isolated hub.
Wanted: an operator-provisioned path that works from a clean checkout, for example the live checks accept `${optIn}_PROVISION_FROM=<path to a hub.db>` and copy the secret records for the configurations they run; or `login` can target a named db; or the record lives in msb next to the secret. `login status` run by a test hub must say the same as the project hub.
Acceptance: after `login zai` in the checkout, `AGENTBOX_PI_LIVE=1 npm run test:pi-live` reaches the VM and session checks with no BLOCKED at setup. Documented in README under the live checks.
Pointers: hub/login.ts (record, secretNames, providerStates), hub/secrets.ts (missingKeys), test/live-harness.ts (livePlan, oneConfiguration, the setup check), hub/store.ts (storedSecrets).

## #328 docs: a quick start for running a first swarm on one machine
Write docs/quickstart.md: from a clean Ubuntu machine with KVM and Docker to a running hub with two agents doing one task, in under 30 minutes: install (Node 22+, microsandbox, kvm group, MSB_SECRET_STORE=file on headless hosts), build the image, store a key with `npm run cli -- login <provider>`, point hub.config.json at a repo, `up`, `spawn`, `add`, read `status` and `log`. Include the exact error messages a beginner hits (kvm permission denied, catalog ancestor permits path substitution, DBus secret service missing, "not stored by this hub") and their fixes. Link it from README. Under 150 lines.
