# Host adapter template

Whimwren product semantics live in one generic core (contract §9). A new host
is an adapter plus a capability entry plus generated configuration — never a
second copy of the semantics, however different the host is. This directory
makes the correct path the easy path.

## What an adapter may do

Event translation, host API calls, install and trust flow, path and format
conversion, native UI. The semantic test decides the rest: if, for the same
normalized event, it would change a user-visible result, a state transition,
or a screening/threshold/retention judgement, it is core semantics — whatever
it is called. An adapter only changes how an event gets in and how an action
gets executed.

The core contains no per-host branches and no host-specific configuration
keys, and it must not use capability combinations as a host fingerprint to
change a core decision. Host differences are expressed only through
normalized events/actions and the capability entry.

## The socket

`normalized-events.json` lists the normalized events the core accepts, the
payload field allowlist, and the normalized actions it answers with. Raw host
tool names and paths are mapped to normalized enums on the adapter side;
payloads carry no host fingerprint, and the adapter does not pre-filter by
product semantics. `noop_fail_open` is for non-safety actions only; a safety
action that cannot be translated or executed denies the tool call.

## Registering a host

1. Copy `capability-entry.example.json` into a host entry for
   `config/adapter-registry.json` (schema:
   `config/adapter-registry.schema.json`). The canonical registry is a
   Whimwren record; the repository file is a non-authoritative mirror.
2. Fill `host_capabilities` (what the host can do) and `adapter_implemented`
   (what this adapter does) separately. The level (L3/L2/L1/L0) is derived
   from `adapter_implemented`; a declaration above the derived level is
   lowered and alarmed. A field without evidence counts as unsupported, and
   L3 plus the two safety fields need probe evidence bound to a host version,
   including what the host does when the hook crashes, times out, returns
   malformed output, is disabled, or is unauthorized.
3. Reuse a `core_id` already in the registry. Declaring a new core is an
   architecture change, not an adapter choice. Publish under the registry's
   `canonical_plugin_name` verbatim; the package name may differ.
4. Write the degradation notice in user-visible words. A host without hooks
   is never presented as at parity with a full-hook host; L1/L0 state that
   the safety floor is not achieved.
5. Registry changes are proposed by the implementer and approved by a
   non-implementer; approvals bind the final PR head and the registry
   content hash. A pending-registration entry is approved before the
   onboarding task is claimed and becomes registered when the PR merges.
6. Validate before submitting:

   ```sh
   python3 integrations/_template/validate_registry.py
   ```

Exceptions (a behaviour the core interface cannot yet express) are
registered in the same registry, scoped to one host and one behaviour, with
a deadline of at most 30 days per term; the implementation site comments
back to the exception id. See contract §9.
