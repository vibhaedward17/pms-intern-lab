# Implementation Notes

## Completed Work

### D1 - Stay Overlap Logic

File: `packages/domain/src/stay.ts`

Updated the overlap condition to:

`a.from < b.to && b.from < a.to`

This uses half-open stay intervals `[check_in, check_out)`. The checkout date is not occupied, allowing another guest to check in on that date.

Domain tests passed, including overlap and same-day turnaround cases.

### D2 - Booking Date Validation

File: `apps/api/src/bookings/bookings.controller.ts`

Added validation for:
- Checkout must be after check-in.
- Check-in cannot be in the past.
- Stay length cannot exceed `MAX_STAY_NIGHTS`.
- Check-in cannot exceed `MAX_BOOKING_HORIZON_DAYS`.

The limits are imported from `@pms/contracts`.

Invalid dates return HTTP 422 with field-level validation errors. Manual tests for past dates, zero-night stays, long stays, and dates beyond the booking horizon passed.

### D3 - Concurrent Booking Creation

File: `apps/api/src/bookings/booking.service.ts`

Booking creation now runs inside a database transaction.

The service locks candidate room rows using `SELECT ... FOR UPDATE`, checks existing bookings and maintenance blocks, and inserts the booking and its audit event in the same transaction.

PostgreSQL exclusion-constraint violations (`23P01`) are mapped to a `room_unavailable` error with HTTP 409.

The concurrency demo returned:
- 3 successful responses (201).
- 5 conflict responses (409).
- 0 server errors (500).

TypeScript checking and API tests passed.

## Concurrency and Database Guarantees

### 1. Why is SELECT ... FOR UPDATE not enough when choosing a free room?

A row lock protects selected rows, but it does not necessarily protect the absence of a conflicting booking. Two concurrent requests can otherwise make decisions based on outdated availability.

The exclusion constraint provides the final database-level protection against overlapping stays. The transaction and row locks coordinate normal room selection, while the constraint protects against concurrent inserts.

### 2. What happens if the process crashes between inserting a bookings row and a booking_events row?

Both inserts are performed inside the same database transaction. If the transaction fails before commit, PostgreSQL rolls back both inserts. This prevents a booking from being committed without its corresponding audit event.

### 3. How does a stale hold get released if no cron job runs?

A hold can be expired lazily using its `hold_expires_at` timestamp. When a later request checks availability or attempts confirmation, the application must recognise that the hold has expired and treat it as no longer occupying the room.

A background job can clean up expired records, but the expiry rule itself does not require a cron job. This behaviour has not yet been independently verified in the completed work.

### 4. If the service already checks availability, why is the exclusion constraint still necessary?

An availability check can become outdated between checking and inserting a booking. Two concurrent requests may both see the same room as available.

The exclusion constraint checks conflicting date ranges at the database level and prevents overlapping bookings even when application-level checks race.

## Remaining Work

The following requirements are not yet completed or verified:

- Channel webhook signature verification and event processing.
- Channel event deduplication and parked-event replay.
- Remaining booking state transitions and hold-expiry checks.
- Maintenance-block conflict handling and other acceptance requirements.
- Full acceptance-test verification.

This submission documents the completed D1-D3 work and does not claim that the entire assignment is finished.
