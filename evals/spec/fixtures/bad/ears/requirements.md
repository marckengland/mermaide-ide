# Requirements: Login (bad EARS)
## Requirements
### Requirement 1: Sign in
**User Story:** As a user, I want to sign in, so that I can see my projects.
#### Acceptance Criteria
1. The Auth Service must start a session for a known email.
2. WHEN a user submits a known email THE Auth Service SHALL start a session.
3. IF the password is wrong, THE Auth Service SHALL refuse the sign-in.
4. WHEN a user signs in, WHILE the email is locked, THE Auth Service SHALL refuse the sign-in.
5. THE Auth Service SHALL start a session and SHALL record the sign-in.
6. EACH session SHALL expire after 12 hours.
7. THE Auth Service SHALL NOT log passwords.
