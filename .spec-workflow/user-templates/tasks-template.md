# Tasks: [feature name]

## Scope and completion rules

These tasks correspond to the example criteria in requirements.md and the mapping in design.md. Replace placeholders and adapt the task boundaries to the actual feature. Use inspected paths, existing commands, and concrete expected results. Do not create a generic model/service/controller hierarchy merely to fill this template.

Keep task IDs stable. Indent children by two spaces per level. Every leaf needs explicit criterion references; do not use All or a requirement number without a criterion. Allowed role tags are default, spec, frontend, backend, review, research, summarize, cheap, and escalation. Do not mark a task complete until its checks pass; record commands, results, and unverified platforms in its Status line.

- [ ] 1. Deliver [primary outcome]
  - [ ] 1.1 Implement [successful operation and invalid-input behavior]
    - Files: [existing or explicitly proposed paths]
    - Dependencies: [existing task IDs, or none]
    - Verification: [command and expected success/failure observations]
    - _Requirements: 1.1, 1.2_
    - _Role: backend_
    - _Prompt: Role: backend implementer. Task: implement the stated operation and validation. Restrictions: preserve existing contracts and stay within the linked design. Leverage: inspected components named in design.md. Success: the checks for criteria 1.1 and 1.2 pass._
    - Status: Not started; no verification evidence.
  - [ ] 1.2 Preserve [state invariant during the operation]
    - Files: [affected paths]
    - Dependencies: 1.1
    - Verification: [scenario, command, and expected state]
    - _Requirements: 1.3_
    - _Role: backend_
    - _Prompt: Role: backend implementer. Task: enforce the state invariant. Restrictions: follow the ownership and recovery design. Leverage: the operation from task 1.1. Success: the criterion 1.3 check passes._
    - Status: Not started; no verification evidence.
- [ ] 2. Enforce [operating constraints]
  - [ ] 2.1 Implement [limit and optional capability]
    - Files: [affected paths]
    - Dependencies: 1.1, 1.2
    - Verification: [boundary cases and enabled/disabled scenarios]
    - _Requirements: 2.1, 2.2_
    - _Role: backend_
    - _Prompt: Role: backend implementer. Task: enforce the operating constraints. Restrictions: use the specified limits and capability gate. Leverage: existing configuration and validation paths named in design.md. Success: checks for criteria 2.1 and 2.2 pass._
    - Status: Not started; no verification evidence.
- [ ] 3. Verify [feature integration]
  - Files: [affected tests and documentation]
  - Dependencies: 1.1, 1.2, 2.1
  - Verification: [focused checks followed by the repo-required full check; list expected outcomes and required platforms]
  - _Requirements: 1.1, 1.2, 1.3, 2.1, 2.2_
  - _Role: review_
  - _Prompt: Role: reviewer. Task: verify the feature against the requirement mapping. Restrictions: do not weaken tests or treat skipped checks as passing. Leverage: the design verification plan and repo verification instructions. Success: required checks pass with recorded evidence and remaining platform or release gaps are explicit._
  - Status: Not started; no verification evidence.
