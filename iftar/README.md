# Iftar Saem 15 — Roued Al Khair

Standalone QR registration and meal distribution dashboard.

## Install
1. Open the Supabase SQL Editor for the association project.
2. Run the complete contents of `schema.sql`.
3. Confirm that your account has `profiles.role = 'admin'`.
4. Open the GitHub Pages route: `/iftar/`.

## Existing QR codes
The scanner stores the exact text decoded from each existing QR in `iftar_people.qr_payload`. It does not generate, replace, or print QR codes. Scan a code once to register its beneficiary; scan the same code later to record a delivery. Partial deliveries are supported.

## Security
The page uses the existing Supabase publishable/anon key and relies on Supabase Auth plus RLS. Only users whose profile role is `admin` can access the data. Never put a service-role key in browser code.
