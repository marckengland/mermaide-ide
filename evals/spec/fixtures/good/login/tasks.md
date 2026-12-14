# Implementation Plan: Login

- [ ] 1. Sign-in
  - [x] 1.1 Add `AuthService.signIn` in `src/auth.ts` with its tests
    - Sessions are opaque tokens
    - _Requirements: 1.1, 1.2, 1.3_
    - _Role: backend_
- [ ] 2. Lockout
  - [-] 2.1 Count failures per email and lock after five in 10 minutes
    - _Requirements: 2.1, 2.2_
    - _Role: backend_
  - [ ]* 2.2 Write property-based tests for the failure counter
    - Property: for any sequence of attempts, the count per email equals its failures in the window
    - _Requirements: 2.2_
  - [~] 2.3 Record lockouts in the audit log
    - _Requirements: 2.3_
- [ ] 3. Checkpoint: the build and all tests pass
  - _Requirements: 1.1, 1.2, 1.3, 2.1, 2.2, 2.3_
  - Done when: `npm test` passes
