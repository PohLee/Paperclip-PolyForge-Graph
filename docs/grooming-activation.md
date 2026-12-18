# Grooming activation on the Graph host

Codebase grooming is registered on this host but **unvalidated** in this release, and it is **off by default**. Nothing starts, offers, reminds, dispatches or merges as grooming until an operator saves an *activation document* in the company's plugin configuration. A document can only select the `experimental` level.

This page covers the Graph side. The shared policy, the document format and the capability list live in Stacks (`docs/grooming-activation.md`, `shared/adlc/runtime/grooming-capabilities.mjs`). For what the host does once grooming runs, see [codebase-grooming-host.md](codebase-grooming-host.md).

## What the host supplies

The ADLC Host API asks the Graph host for two services on every use:

| Service | Content |
| --- | --- |
| `groomingCapabilities()` | What this host can do (the *support* ceiling). Each entry carries a version (`0.1.0`). |
| `groomingActivation()` | `{ host: { id, version, scopeId }, activation }`: the trusted host identity and the operator's document for this company. |

* **Host id:** `paperclip-polyforge-graph`.
* **Host version:** the running plugin release (`CORE_RUNTIME.version`, which equals `package.json` and the manifest).
* **Scope:** the Paperclip company id. A document names one company and activates nothing for another.
* **Pack:** the id and version of the trusted ADLC Pack adapter.
* **Standalone maintenance** requires both `codebaseGrooming.maintenanceAdmission` and `codebaseGrooming.standaloneMaintenance`, a trusted observer and explicit activation of `standalone-maintenance-admission` with all its prerequisites. See [standalone maintenance](grooming-standalone.md).

The shared policy combines support, the document and the host identity. A capability runs only when the host supports it, the document lists it at `experimental` with the current version, every prerequisite is active, and the document is not expired, not for another company, release or pack, and is acknowledged.

## Where the document lives

In the company's plugin instance configuration, at `codebaseGrooming.activation`. It is saved like any other plugin setting and is checked for shape when saved (`onValidateConfig`); the policy checks the rest on every use. An unreadable configuration fails closed (`grooming_activation_invalid`).

```json
{
  "codebaseGrooming": {
    "activation": {
      "kind": "grooming-activation",
      "version": 1,
      "scope": { "id": "<company id>" },
      "host": { "id": "paperclip-polyforge-graph", "version": "<running release>" },
      "pack": { "id": "adlc", "version": "<pack version>" },
      "acknowledgement": { "statement": "<the experiment statement>", "by": "<operator>", "at": "<now>" },
      "expiresAt": "<optional>",
      "capabilities": {
        "grooming-audit": { "level": "experimental", "version": "0.1.0" }
      }
    }
  }
}
```

Do not write this by hand. Ask the host to draft it.

## Getting the document

1. Open the company operations page, **Codebase grooming**, and read the activation panel. It shows the host and pack, the document status or problem, and each capability's state.
2. Enter who accepts the experiment, optionally an end date, and tick the capabilities to activate. The panel calls `grooming-activation-draft` and shows the document. The same command works from `company-command`: `operation: 'grooming-activation-draft'` with `acknowledgedBy`, optional `capabilities` (names) and optional `expiresAt`.
3. Save the document at `codebaseGrooming.activation` in the plugin settings.

`grooming-activation-draft` is restricted to the human owner or an admin. It **writes nothing**; the operator saves the document. It defaults to every supported capability, refuses an unsupported or unknown name, an empty `acknowledgedBy` and an `expiresAt` in the past.

`grooming-capabilities` returns the same report as JSON: host, pack, activation status and problem, `active`, `level`, the resolved `capabilities`, the `support` map, the experiment statement and step-by-step help.

## Capabilities

| Capability | Needs | Gates |
| --- | --- | --- |
| `grooming-audit` | | Starting `codebase-grooming`, ledger records, the scheduler for audit work |
| `grooming-remediation` | audit | Remediation, delivery, finding and prevention status events, maintenance start and admission |
| `downstream-grooming-enforcement` | audit, remediation, an evidence provider | Maintenance change and downstream admission, PE review receipts, the G5 and merge checks |
| `architecture-grooming-offer` | audit | Recording and listing offers, answering them, reconciling completions, offer reminders |
| `grooming-merge-delegation` | the above, migration 041, a project opt-in | Delegated merge grants. A document alone does not enable it. |

Turning a prerequisite off turns its dependants off with `grooming_capability_dependency`.

## Gates

| Where | Without an active capability |
| --- | --- |
| Run start (`assertStart`) | Refused with the activation code. No run, ledger or provider call. |
| Decide, submit, review (ADLC Host API) | Refused. The run and ledger are unchanged. |
| Recovery validation (`validateRun`) | Reports `grooming-capability-inactive` and points to this page. |
| Automatic dispatch, `resume`, `retry-node` | A grooming run is held (`grooming_inactive`) and no agent is woken. If the host cannot decide, it holds (`grooming_activation_unresolved`). |
| Architecture offers | Not recorded, not listed, answer refused. |
| Scheduler reminders | Nothing is claimed or written for an inactive company. |
| G5 and the merge write | Grooming-origin work is blocked (`grooming-merge-blocked` with the activation code). Delegated grants are never available. |
| Direct commands | Mutating `grooming-*` commands need their capability (`grooming-record` needs audit, plus remediation for delivery or status events; `grooming-pe-review` needs downstream enforcement; offer answers need the offer capability). Unknown `grooming-*` commands need audit. |
| Direct host calls (`recordEvents`, `recordSettingsDecision`, `recordPeReview`, `answerOffer`) | Check again, so a caller that skips the command layer is refused too. |

Read-only commands stay available while grooming is off: `grooming-capabilities`, `grooming-activation-draft`, `grooming-offers`, `grooming-ledger`, `grooming-inspect`, `grooming-due`, `grooming-merge-check`.

**Ordinary non-grooming work is not affected.** A run is held only when it is a grooming graph, or carries a grooming handoff or origin. Other graphs in the same company start, dispatch, review and merge as before.

Core's advertised capability list (`codebase-grooming`, `maintenance-admission`) stays support-based on purpose. Withdrawing it when a document lapses would make pack-change preflight report every active run as an issue. The adapter and the Graph gates above are the enforcement.

## Revoke, lapse, upgrade, recovery

* **Revoke:** delete `codebaseGrooming.activation`, or set a capability's `enabled` to `false`. Grooming stops at the next call.
* **Lapse:** an `expiresAt` in the past has the same effect as a revoke (`grooming_activation_expired`).
* **Upgrade:** a new plugin release or Pack version makes the old document stale (`grooming_activation_host` or `grooming_activation_pack`), and a changed capability version gives `grooming_activation_version`. Draft a new document for the new release and save it. Upgrades never activate grooming by themselves.
* **Recovery:** work stopped by a revoke or a lapse is held, not discarded. Runs, the ledger, offers and claimed starts keep their state. Save a valid document and the same runs continue, held dispatch resumes and a due reminder is sent once.

## Error codes

Document level: `grooming_activation_missing`, `_invalid`, `_expired`, `_scope`, `_host`, `_pack`, `_unacknowledged`.
Capability level: `grooming_capability_unsupported`, `_not_activated`, `_unvalidated`, `_dependency`, `grooming_activation_level_required`, `grooming_activation_version`.
Host: `grooming_activation_unresolved` (dispatch could not decide), `grooming-config-invalid` and `grooming-activation-invalid` (configuration validation).

## Tests

`tests/plugin/grooming-activation.test.mjs` covers default-off, every document field, the host identity and company binding, upgrade drafts, revoke and recovery, the dispatch gate, offers and the scheduler, direct commands, G5 and merge, and the configuration and manifest. The shared harness (`tests/helpers/grooming-harness.mjs`) opts fixtures in through the real document builder (`graphExperimentalActivation`), not a test switch.
