-- GIU on the Move: the driver's own consent to show the phone number to riders (US12)
-- For a project that is ALREADY set up. Paste this file into the Supabase SQL Editor and click Run once.
--
-- users.share_phone is the administrator's approval (US17); users.phone_consent is the driver's own choice.
-- Riders see a driver's number only when both are true. Drivers whose number was already shared keep it shared.

alter table public.users add column if not exists phone_consent boolean not null default false;

update public.users set phone_consent = share_phone where role = 'driver';

select username, share_phone as approved_by_office, phone_consent as driver_agrees
  from public.users where role = 'driver' order by id;
