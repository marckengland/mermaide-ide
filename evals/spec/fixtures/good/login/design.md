# Design: Login

## Overview
An `AuthService` in `src/auth.ts` with a failure counter per email.

## Architecture
```mermaid
sequenceDiagram
  User->>AuthService: signIn(email, password)
  AuthService-->>User: session or refusal
```

## Testing Strategy
Unit tests for sign-in, and a property-based test for the counter.
