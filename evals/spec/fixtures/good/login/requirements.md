# Requirements: Login

## Introduction
Users sign in with an email and a password. Single sign-on is out of scope.

## Requirements

### Requirement 1: Sign in
**User Story:** As a user, I want to sign in, so that I can see my projects.

#### Acceptance Criteria
1. WHEN a user submits a known email and its password, THE Auth Service SHALL start a session.
2. IF the password is wrong, THEN THE Auth Service SHALL refuse the sign-in and say so.
3. THE Auth Service SHALL NOT log passwords.

### Requirement 2: Lockout
**User Story:** As an admin, I want repeated failures locked out, so that passwords can't be guessed.

#### Acceptance Criteria
1. WHILE an email is locked, THE Auth Service SHALL refuse every sign-in for it.
2. WHERE lockout is enabled, WHEN an email fails five sign-ins within 10 minutes, THE Auth Service SHALL lock it for 15 minutes.
3. WHERE audit logging is included, THE Auth Service SHALL record each lockout, with the email and the time.

## Assumptions
- Lockout is on by default.
