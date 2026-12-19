# Supabase setup

1. Create a project at supabase.com.
2. SQL Editor -> paste and run `supabase/schema.sql`.
3. Project Settings -> API: copy the Project URL and the anon/public key into
   `supabase-config.js` (SUPABASE_URL, SUPABASE_ANON_KEY).
4. Authentication -> Providers -> Email: turn OFF "Confirm email" if you want
   tenants to get in straight after signing up (matches the old behaviour).
5. Create your first staff login: Authentication -> Users -> Add user, then run
   `insert into staff (id, name, email) values ('<user-uuid>', 'Name', 'email');`
6. Serve the folder over HTTPS (or localhost) as before.

Notes
- Passwords can't be copied from Firebase; existing users must be re-created
  (or reset their password).
- Duplicate M-Pesa codes are now blocked by a unique index on
  payments."transactionCode" (replaces the paymentCodes collection).
- Row Level Security enforces who sees what; the anon key is safe in the browser.
