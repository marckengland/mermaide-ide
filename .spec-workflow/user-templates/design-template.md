# Design: [feature name]

## Scope and implementation status

[Link requirements.md. State what already exists, what changes, and what remains outside scope. Cite inspected files and symbols; proposed paths must be labeled as proposed.]

## Existing architecture and reuse

[Describe the affected runtime path and components. Reuse existing interfaces where they fit. Do not invent services, classes, or directories merely to fill this template.]

## Proposed behavior

[Trace inputs through validation, state changes, side effects, and observable results. Define interface and data contracts, ownership, persistence, cancellation, and recovery where relevant. Include a diagram only if it clarifies the flow.]

## Requirement mapping

| Criteria | Design responsibility | Verification evidence to collect |
|---|---|---|
| 1.1 | [successful operation and timing bound] | [input, expected result, and measurement] |
| 1.2 | [validation and failure response] | [invalid input and expected error] |
| 1.3 | [state ownership during an operation] | [concurrency or cancellation scenario and expected state] |
| 2.1 | [resource or compatibility boundary] | [boundary case and expected limit] |
| 2.2 | [optional capability and its enablement] | [enabled and disabled scenarios] |

## Failure handling and boundaries

[Describe relevant failure paths, permissions, secrets, retries, idempotency, migration, and rollback. Mark a topic not applicable only with a reason. Avoid promising platform support that has no verification path.]

## Alternatives and tradeoffs

[Record the chosen approach, the evidence for it, and what it makes harder later. Name any unresolved decision that blocks implementation.]

## Verification plan

[Map each criterion to an observable check, using existing repo commands and test locations. Name required platforms, fixtures, and dependencies. Separate local development evidence from release evidence; an unrun check is unverified.]
