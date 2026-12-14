# Requirements: [feature name]

## Purpose and scope

[Name the user, the problem, and the observable outcome. Separate this feature from existing behavior. List non-goals and constraints.]

## Status and evidence

[Record the decision date, priority, dependencies, and unresolved decisions. Link the relevant source files or existing specs. Distinguish current behavior from proposed behavior; do not claim implementation or verification without evidence.]

## Authoring rules

Replace the placeholders below with measurable behavior before approving the spec. These paired examples demonstrate the repo's EARS grammar; they are not product requirements. Use one behavior and one SHALL per criterion. Specify concrete thresholds, error results, and state preservation where relevant. Keep criterion IDs stable after tasks reference them. Add requirements and update design mappings and task references together.

### Requirement 1: [primary outcome] (P0)

**User story:** As a [user], I want [capability], so that [outcome].

#### Acceptance Criteria

1. WHEN [valid trigger occurs], THE [system] SHALL [produce an observable result within a specified bound].
2. IF [invalid input is supplied], THEN THE [system] SHALL [return the specified failure result].
3. WHILE [an operation is active], THE [system] SHALL [preserve the specified state invariant].

### Requirement 2: [operating constraints] (P0)

**User story:** As a [user], I want [constraint enforced], so that [outcome].

#### Acceptance Criteria

1. THE [system] SHALL [enforce the specified resource or compatibility limit].
2. WHERE [an optional capability is enabled], THE [system] SHALL [provide the specified observable behavior].

## Open decisions

[For each unresolved question, name the affected criterion and the decision needed. Do not hide unresolved scope in a completed task.]
