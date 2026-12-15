# Backend email OTP setup

LabSync stores OTP records in the `OTP_CODES` tab of the configured Google spreadsheet. The backend creates the tab and header row the first time the OTP endpoints run. Each record stores a keyed SHA-256 hash of the code, purpose, expiry, attempt count, and status; it does not store the code in plaintext.

## Configure Google Sheets

1. Keep `SPREADSHEET_ID` set to `1swE1x8y7xNFaPFZovR9BJ6usq7baM3gGkXqNI8cgWmI` (or set it to another spreadsheet ID).
2. Configure `GOOGLE_CREDENTIALS` with a Google service-account JSON key, or place the key at `backend/config/service-account.json`.
3. Share the spreadsheet with the service account email address and give it Editor access. The backend needs permission to create the `OTP_CODES` tab and append/update rows.

## Configure email delivery

The backend sends messages through the Resend email API using Node 20's built-in `fetch`:

```env
RESEND_API_KEY=re_...
OTP_FROM_EMAIL=LabSync <no-reply@your-verified-domain.example>
OTP_HASH_SECRET=a-long-random-secret-separate-from-JWT_SECRET
```

Verify the sender domain/address with Resend before using it. Add these variables to the backend's deployment environment as well as local `backend/.env`. Use `backend/.env.example` as the variable list. The API never returns the OTP to the client or logs the OTP value.

## OTP behavior

- `POST /api/auth/send-otp` accepts `purpose: "login"` or `purpose: "register"`.
- Codes expire after five minutes, are single-use, and allow at most five incorrect attempts.
- A registration email verification is valid for ten minutes and is consumed when the user row is saved.
- Resending supersedes the previous pending code for that email and purpose.
- If Sheets or email delivery is unavailable, the endpoint returns an error rather than exposing a code as a fallback.
