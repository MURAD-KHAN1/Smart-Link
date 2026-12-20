# A2 source reuse

The previous project was inspected in read-only mode at:

`C:\Users\LENOVO\Desktop\MAD1\restaurant-app-mvp`

The original error middleware was read successfully during this implementation. No original A2 files were modified.

## Actual implementation reuse

| Original file | Reused functionality | Wifi-App destination |
| --- | --- | --- |
| `C:\Users\LENOVO\Desktop\MAD1\restaurant-app-mvp\server\middleware\errors.js` | Duplicate-key error `11000 → 409`; Mongoose `ValidationError/CastError → 400`; malformed JSON `entity.parse.failed → 400`; oversized JSON `entity.too.large → 413`; generic unexpected-error response `500` | `backend/src/middleware/error.ts` |

These condition/status mappings and safe generic messages were adapted into the actual centralized Express error handler. This is source-level reuse; architecture resemblance alone is not counted as reused code.

## Adaptation and security review

The reused handler now uses TypeScript and the project's `{error:string}` response shape instead of A2's `{message:string}`. Typed `ApiError` handles intentional public errors, and Zod errors become safe field-level validation responses. Unexpected errors return a generic response in every environment. A2's ad-hoc console error logging was removed; the application's structured request logger controls redaction.

The old `validId` helper was not copied. Wifi-App validates ObjectId parameters with explicit Zod schemas and scopes resource lookups to the authenticated organization. No authentication, password, refresh-token, database configuration, or mobile login code was reused from A2; these were implemented for the current tenant/session/MFA design.

No A2 database, credentials, environment secrets, tokens, private customer data, production URLs, Git history, or node_modules were copied. No claim is made that the original project's security or test status establishes Wifi-App's security. Current verification results must come from checks actually executed against Wifi-App.