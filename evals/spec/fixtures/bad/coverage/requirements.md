# Requirements: Login (bad coverage)
## Requirements
### Requirement 1: Sign in
**User Story:** As a user, I want to sign in, so that I can see my projects.
#### Acceptance Criteria
1. WHEN a user submits a known email and its password, THE Auth Service SHALL start a session.
2. IF the password is wrong, THEN THE Auth Service SHALL refuse the sign-in.
3. THE Auth Service SHALL NOT log passwords.
