# SACCO Admin access and activation

## Applicant flow

1. In the SACCO Admin app, choose **Request Admin access** and submit your name, phone number, password, and SACCO registration details. Email is optional and is not used to approve or activate the account.
2. The system creates an individual `SACCO_ADMIN` login account and a `PENDING` Admin application in one database transaction. The account has no SACCO membership and cannot access protected SACCO operations while the application is pending or rejected. Keep the request-status code.
3. A platform Creator reviews the application. Approval creates or links the BASIC SACCO, records the Creator and timestamp, and creates an `INVITED` membership. Approval does not grant dashboard access.
4. The Creator's authenticated dashboard displays a random, single-use activation code. Share it privately with the applicant. Codes expire after seven days; reissue revokes the previous code, and the Creator can revoke a code without issuing another.
5. The applicant signs in using the password created during registration, enters the activation code, and submits it while authenticated. The server verifies the account, request, SACCO, status, expiry, and one-use state in a transaction. Only then does it mark the application `ACTIVATED` and the membership `ACTIVE`.
6. After activation, the Admin can use the authorized SACCO dashboard and manage routine operations.

No SMS, email, or other external delivery provider is used or required for application submission, Creator approval, activation-code delivery, or activation. The activation code is generated securely, only its hash is stored, and it is not returned by status or application-list endpoints. The only response that contains it is the authenticated Creator approval or reissue action.

## API contract

- `POST /api/v1/admin-access/requests` — public, rate-limited applicant registration; requires a password.
- `POST /api/v1/admin-access/status` — public request-status lookup; does not reveal the activation code.
- `GET /api/v1/admin-access/requests` — authenticated Creator-only review queue.
- `POST /api/v1/admin-access/requests/:requestId/approve` — authenticated Creator action with `staff.manage` step-up; returns the one-time code.
- `POST /api/v1/admin-access/requests/:requestId/reject` — authenticated Creator action with `staff.manage` step-up.
- `POST /api/v1/admin-access/requests/:requestId/invitation/reissue` and `/invitation/revoke` — authenticated Creator actions with `staff.manage` step-up; a reissue returns a new one-time code and invalidates the previous code.
- `POST /api/v1/admin-access/activate` — authenticated `SACCO_ADMIN` action; atomically consumes the code and activates the matching membership.

Generic public staff-invite preview and acceptance reject activation codes linked to a registered Admin application. This prevents a second, unauthenticated route from activating the account. Other staff invites are separate from this Admin application workflow.

## Security and operations

- Account identity is bound to the application by `userId`; the activation invite is related to the exact application and SACCO. A code submitted by a different signed-in account is rejected without consuming it.
- The database migration is forward-only and adds nullable relations for existing rows. It does not reset or delete application, account, invitation, or operational data. A legacy pending request without a linked account cannot be approved. A Creator must reject that legacy row first; the applicant can then submit a new application without the old pending row blocking registration.
- Pending, rejected, suspended, or removed accounts do not have an `ACTIVE` membership. Protected SACCO APIs continue to enforce role and tenant membership on the server.
- Activation, membership transition, request status, and audit record commit in a single transaction. Duplicate and concurrent use cannot activate more than once.
- Apply checked-in migrations only after confirming the target source/schema compatibility and a protected database backup. This documentation does not claim that a production migration or deployment has been run.
- Password recovery and other staff invitation workflows are separate. Do not reuse this approval activation code for those workflows.

## Verification

The database-backed integration test covers account creation, pending dashboard denial, Creator approval, code hashing, authenticated activation, wrong-account use, expiry, revocation, replay, and the resulting active SACCO membership and dashboard access. Tests that require PostgreSQL must run only against a disposable or explicitly designated test database, never a production database.
