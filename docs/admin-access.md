# SACCO Admin access and approval

## Current web-app flow

1. In the Admin app, enter the applicant's name, Kenyan phone number, password, SACCO name, and registration.
2. The app requests an SMS code and verifies it before creating the account. The code is valid for 10 minutes and is bound to the phone and submitted SACCO details.
3. The application is created as `PENDING_APPROVAL`. It does not create a SACCO or grant a membership.
4. A platform Creator reviews the request in the Creator app. Approval requires an authenticated Creator account and the configured step-up MFA policy.
5. Approval creates a BASIC SACCO and an ACTIVE membership for the applicant in one transaction. The Admin can then sign in and use that SACCO dashboard. Rejection creates no SACCO membership; the applicant may submit a new request after rejection.

An unapproved Admin may sign in to check their account, but has no SACCO membership and receives `403 SACCO_ACCESS_DENIED` from tenant operations. The Creator's approval is audited. The legacy direct-provision endpoint `POST /api/v1/saccos` is retired and responds with `410 SACCO_REGISTRATION_REQUIRES_APPROVAL`.

## API contract

- `POST /api/v1/auth/admin/register/code` — public, rate-limited SMS challenge request.
- `POST /api/v1/auth/admin/register` — public, rate-limited OTP verification and pending application creation; returns `PENDING_APPROVAL`, not a session.
- `GET /api/v1/saccos/admin-signup-requests` — authenticated Creator-only pending review queue.
- `POST /api/v1/saccos/:userId/admin-signup-approval` — Creator-only approval with `platform.provision` step-up; creates the BASIC SACCO and active membership.
- `POST /api/v1/saccos/:userId/admin-signup-rejection` — Creator-only rejection with `platform.provision` step-up.

## SMS and production setup

- Configure `AT_API_KEY` and `AT_USERNAME` for Africa's Talking on the API service. `AT_SENDER_ID` is optional and depends on the provider account.
- If SMS is not configured, both Admin and Passenger code-request endpoints fail closed with `503 SMS_NOT_CONFIGURED`; the app must not treat a queued message as delivered.
- Keep the API background worker running so queued messages can be sent, and verify delivery to real Kenyan numbers in staging before launch.
- Set `CREATOR_OWNER_PHONE` to the platform owner's Kenyan number. Production startup requires it to restrict Creator sign-in.
- Set `MFA_REQUIRED_ROLES=CREATOR,SACCO_ADMIN` only after the Creator and Admin accounts can enroll and complete step-up. See the [production go-live checklist](production-go-live-checklist.md).

## Legacy Admin access endpoints

The API retains the earlier request-code and activation workflow for compatibility; the current Admin and Creator web apps use the OTP approval flow above.

- `POST /api/v1/admin-access/requests` creates a legacy Admin request and returns a private status code.
- `POST /api/v1/admin-access/status` checks the request without revealing an activation code.
- `GET /api/v1/admin-access/requests` and the approve/reject actions are Creator-only. Approval creates an `INVITED` membership and a one-time activation code; the applicant signs in and activates that code to become an active member.
- Legacy approval, reissue, and revoke actions require Creator step-up for `staff.manage`. Codes are single-use, hashed at rest, and are not sent through SMS.

Do not use a legacy activation code with the generic staff-invite preview or acceptance routes. Those routes reject codes linked to a registered Admin application.

## Verification

The database-backed tests cover OTP signup, duplicate phone normalization, Creator approval and rejection, pending tenant-access denial, legacy activation, expiry, revocation, replay, and the resulting membership state. Run them with `corepack pnpm test:isolated`, which creates and drops a throwaway PostgreSQL database. Never point database integration tests at production data.
