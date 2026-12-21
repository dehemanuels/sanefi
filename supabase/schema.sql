-- =====================================================================
-- Sanefi Rent App — Supabase schema, security policies and functions
-- Run once in Supabase Dashboard -> SQL Editor.
--
-- Column names keep the camelCase the app already uses (quoted below),
-- so the front-end needs no field renaming.
-- =====================================================================

-- ---------- tables ---------------------------------------------------
create table if not exists staff (
  id    uuid primary key references auth.users(id) on delete cascade,
  name  text,
  email text
);

create table if not exists landlords (
  id text primary key default gen_random_uuid()::text,
  name text not null,
  contact text,
  "paymentMethod" text,
  "paybillNumber" text,
  "accountHint" text,
  "tillNumber" text,
  "businessName" text,
  "phoneNumber" text,
  "registeredName" text,
  "bankName" text,
  "bankAccountName" text,
  "bankAccountNumber" text,
  "garbageFee" numeric default 0
);

create table if not exists units (
  id text primary key default gen_random_uuid()::text,
  "landlordId" text,
  "houseNumber" text,
  "propertyName" text default '',
  "unitType" text default '',
  "rentAmount" numeric default 0,
  "waterMeterNumber" text default '',
  "powerMeterNumber" text default '',
  occupancy text default 'vacant',
  "claimedBy" uuid,
  "tenantName" text,               -- filled by the Excel import
  "tenantPhone" text,
  "tenantPhoneAlt" text
);

create table if not exists tenants (
  id uuid primary key references auth.users(id) on delete cascade,
  name text,
  phone text,
  email text,
  "landlordId" text,
  "unitId" text,
  status text default 'pending',
  "leaseStartDate" date,
  "rentDueDay" int default 5,
  "createdAt" timestamptz default now()
);

create table if not exists payments (
  id text primary key default gen_random_uuid()::text,
  "tenantId" uuid,
  "unitId" text,
  "landlordId" text,
  "rawMessage" text,
  method text,
  "transactionCode" text,
  amount numeric,
  "paidAtRaw" text,
  "paidAt" timestamptz,
  "dateInferred" boolean default false,
  provider text,
  perspective text,
  "payerName" text,
  "accountRef" text,
  "recipientName" text,
  "recipientPhone" text,
  "needsReview" boolean default false,
  warnings jsonb default '[]'::jsonb,
  "recipientMatch" boolean default false,
  "enteredByStaff" boolean default false,
  status text default 'pending',
  "rejectionReason" text,
  "submittedAt" timestamptz default now()
);
-- Replaces the old paymentCodes marker collection: the same M-Pesa code can
-- never be saved twice, whoever submits it.
create unique index if not exists payments_transaction_code_key
  on payments ("transactionCode") where "transactionCode" is not null;
create index if not exists payments_tenant_idx on payments ("tenantId", "submittedAt" desc);
create index if not exists payments_status_idx on payments (status, "submittedAt");

create table if not exists deposits (
  id text primary key default gen_random_uuid()::text,
  "unitId" text,
  "landlordId" text,
  "tenantName" text,
  "amountPaid" numeric default 0,
  "paidAt" text,
  status text default 'held',
  deductions numeric,
  "amountRefundable" numeric,
  "refundedAt" timestamptz,
  "createdAt" timestamptz default now()
);

create table if not exists "maintenanceRequests" (
  id text primary key default gen_random_uuid()::text,
  "tenantId" uuid,
  "unitId" text,
  "landlordId" text,
  category text,
  description text,
  status text default 'open',
  "staffNote" text,
  "submittedAt" timestamptz default now(),
  "resolvedAt" timestamptz,
  "closedAt" timestamptz,
  "reopenedAt" timestamptz
);

-- Was a Firestore sub-collection: maintenanceRequests/{id}/comments
create table if not exists "maintenanceComments" (
  id text primary key default gen_random_uuid()::text,
  "requestId" text not null references "maintenanceRequests"(id) on delete cascade,
  author text,
  "authorName" text,
  message text,
  "createdAt" timestamptz default now()
);
create index if not exists maint_comments_req_idx on "maintenanceComments" ("requestId", "createdAt");

create table if not exists notifications (
  id text primary key default gen_random_uuid()::text,
  audience text not null,          -- 'staff' or a tenant's user id
  type text,
  message text,
  "relatedId" jsonb,
  read boolean default false,
  "createdAt" timestamptz default now()
);
create index if not exists notifications_audience_idx on notifications (audience, "createdAt" desc);

create table if not exists "unparsedMessages" (
  id text primary key default gen_random_uuid()::text,
  "rawMessage" text,
  "tenantId" uuid,
  "unitId" text,
  "landlordId" text,
  source text,
  "createdAt" timestamptz default now()
);

create table if not exists settings (
  id text primary key,             -- 'commission'
  "commissionRate" numeric,
  "cleaningFee" numeric
);

create table if not exists "meterReadings" (
  id text primary key,             -- '<unitId>_<YYYY-MM>'
  "unitId" text,
  "landlordId" text,
  month text,
  reading numeric
);
create index if not exists meter_readings_idx on "meterReadings" ("landlordId", month);

create table if not exists "statementItems" (
  id text primary key,             -- '<landlordId>_<YYYY-MM>'
  "landlordId" text,
  month text,
  "commissionRate" numeric,
  "rentTaxRate" numeric,
  "cleaningFee" numeric,
  "rentTaxOverride" numeric,
  "agentFeeOverride" numeric,
  items jsonb default '[]'::jsonb
);

create table if not exists "statementDefaults" (
  id text primary key,             -- landlordId
  "commissionRate" numeric,
  "rentTaxRate" numeric,
  "cleaningFee" numeric
);

-- ---------- helper functions ----------------------------------------
create or replace function is_staff() returns boolean
language sql security definer stable set search_path = public as $$
  select exists (select 1 from staff where id = auth.uid());
$$;

create or replace function my_unit_id() returns text
language sql security definer stable set search_path = public as $$
  select "unitId" from tenants where id = auth.uid();
$$;

create or replace function my_landlord_id() returns text
language sql security definer stable set search_path = public as $$
  select "landlordId" from tenants where id = auth.uid();
$$;

-- ---------- sign-up functions ---------------------------------------
-- Sign-up runs before the tenant has an account, so it can't read the
-- tables. This exposes only landlord names and unit availability.
create or replace function public_directory() returns json
language sql security definer stable set search_path = public as $$
  select json_build_object(
    'landlords', coalesce((select json_agg(json_build_object('id', id, 'name', name) order by name) from landlords), '[]'::json),
    'units', coalesce((select json_agg(json_build_object(
        'id', id, 'houseNumber', "houseNumber", 'propertyName', "propertyName",
        'landlordId', "landlordId", 'occupancy', occupancy,
        'claimed', "claimedBy" is not null,
        'claimable', "claimedBy" is null
                     and (coalesce(occupancy, 'vacant') <> 'occupied' or "tenantName" is not null)
      )) from units), '[]'::json)
  );
$$;
grant execute on function public_directory() to anon, authenticated;

create or replace function register_tenant(
  p_name text, p_phone text, p_email text, p_landlord_id text, p_unit_id text
) returns void
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if exists (select 1 from tenants where id = uid) then return; end if;

  if p_unit_id is not null then
    update units set "claimedBy" = uid
     where id = p_unit_id
       and "landlordId" = p_landlord_id
       and "claimedBy" is null
       and (coalesce(occupancy, 'vacant') <> 'occupied' or "tenantName" is not null);
    if not found then
      raise exception 'That unit was just taken by another tenant.';
    end if;
  end if;

  insert into tenants (id, name, phone, email, "landlordId", "unitId", status)
  values (uid, p_name, p_phone, p_email, p_landlord_id, p_unit_id, 'pending');
end;
$$;
revoke execute on function register_tenant(text, text, text, text, text) from anon;
grant execute on function register_tenant(text, text, text, text, text) to authenticated;

-- ---------- table access (Row Level Security below decides which rows) ----
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
alter default privileges in schema public
  grant select, insert, update, delete on tables to authenticated;

-- ---------- row level security --------------------------------------
alter table staff                enable row level security;
alter table landlords            enable row level security;
alter table units                enable row level security;
alter table tenants              enable row level security;
alter table payments             enable row level security;
alter table deposits             enable row level security;
alter table "maintenanceRequests" enable row level security;
alter table "maintenanceComments" enable row level security;
alter table notifications        enable row level security;
alter table "unparsedMessages"   enable row level security;
alter table settings             enable row level security;
alter table "meterReadings"      enable row level security;
alter table "statementItems"     enable row level security;
alter table "statementDefaults"  enable row level security;

-- staff
create policy staff_read on staff for select to authenticated
  using (id = auth.uid() or is_staff());

-- landlords: staff everything; a tenant reads only their own landlord
create policy landlords_staff on landlords for all to authenticated
  using (is_staff()) with check (is_staff());
create policy landlords_tenant_read on landlords for select to authenticated
  using (id = my_landlord_id());

-- units: staff everything; a tenant reads only their own unit
create policy units_staff on units for all to authenticated
  using (is_staff()) with check (is_staff());
create policy units_tenant_read on units for select to authenticated
  using (id = my_unit_id());

-- tenants: created only by register_tenant(); staff manage them
create policy tenants_staff on tenants for all to authenticated
  using (is_staff()) with check (is_staff());
create policy tenants_self_read on tenants for select to authenticated
  using (id = auth.uid());

-- payments: tenants read their own and may only insert pending ones
create policy payments_staff on payments for all to authenticated
  using (is_staff()) with check (is_staff());
create policy payments_tenant_read on payments for select to authenticated
  using ("tenantId" = auth.uid());
create policy payments_tenant_insert on payments for insert to authenticated
  with check ("tenantId" = auth.uid() and status = 'pending' and coalesce("enteredByStaff", false) = false);

-- deposits
create policy deposits_staff on deposits for all to authenticated
  using (is_staff()) with check (is_staff());
create policy deposits_tenant_read on deposits for select to authenticated
  using ("unitId" = my_unit_id());

-- maintenance requests
create policy maint_staff on "maintenanceRequests" for all to authenticated
  using (is_staff()) with check (is_staff());
create policy maint_tenant_read on "maintenanceRequests" for select to authenticated
  using ("tenantId" = auth.uid());
create policy maint_tenant_insert on "maintenanceRequests" for insert to authenticated
  with check ("tenantId" = auth.uid() and status = 'open');
create policy maint_tenant_update on "maintenanceRequests" for update to authenticated
  using ("tenantId" = auth.uid())
  with check ("tenantId" = auth.uid() and status in ('open', 'closed'));

-- Tenants may only change status/closedAt/reopenedAt on their own request.
create or replace function maint_tenant_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not is_staff() then
    new."tenantId"    := old."tenantId";
    new."unitId"      := old."unitId";
    new."landlordId"  := old."landlordId";
    new.category      := old.category;
    new.description   := old.description;
    new."staffNote"   := old."staffNote";
    new."submittedAt" := old."submittedAt";
    new."resolvedAt"  := old."resolvedAt";
  end if;
  return new;
end;
$$;
drop trigger if exists maint_tenant_guard_trg on "maintenanceRequests";
create trigger maint_tenant_guard_trg before update on "maintenanceRequests"
  for each row execute function maint_tenant_guard();

-- maintenance comments
create policy comments_staff on "maintenanceComments" for all to authenticated
  using (is_staff()) with check (is_staff());
create policy comments_tenant_read on "maintenanceComments" for select to authenticated
  using (exists (select 1 from "maintenanceRequests" r
                  where r.id = "requestId" and r."tenantId" = auth.uid()));
create policy comments_tenant_insert on "maintenanceComments" for insert to authenticated
  with check (author = 'tenant' and exists (select 1 from "maintenanceRequests" r
                  where r.id = "requestId" and r."tenantId" = auth.uid()));

-- notifications: audience is 'staff' or a tenant's user id
create policy notif_read on notifications for select to authenticated
  using ((audience = 'staff' and is_staff()) or audience = auth.uid()::text);
create policy notif_update on notifications for update to authenticated
  using ((audience = 'staff' and is_staff()) or audience = auth.uid()::text)
  with check ((audience = 'staff' and is_staff()) or audience = auth.uid()::text);
create policy notif_insert on notifications for insert to authenticated
  with check (is_staff() or audience = 'staff');

-- unparsed M-Pesa messages (kept so the parser can learn new formats)
create policy unparsed_staff on "unparsedMessages" for all to authenticated
  using (is_staff()) with check (is_staff());
create policy unparsed_tenant_insert on "unparsedMessages" for insert to authenticated
  with check ("tenantId" = auth.uid());

-- staff-only configuration and reporting data
create policy settings_staff on settings for all to authenticated
  using (is_staff()) with check (is_staff());
create policy readings_staff on "meterReadings" for all to authenticated
  using (is_staff()) with check (is_staff());
create policy stmt_items_staff on "statementItems" for all to authenticated
  using (is_staff()) with check (is_staff());
create policy stmt_defaults_staff on "statementDefaults" for all to authenticated
  using (is_staff()) with check (is_staff());

-- ---------- realtime (live lists in the dashboard / portal) ----------
alter publication supabase_realtime add table
  landlords, units, tenants, payments, deposits, "maintenanceRequests", notifications;

-- ---------- defaults -------------------------------------------------
insert into settings (id, "commissionRate", "cleaningFee")
values ('commission', 0.06, 2000)
on conflict (id) do nothing;

-- =====================================================================
-- AFTER running this: create your first staff login.
--   1. Authentication -> Users -> Add user (email + password)
--   2. Run (using that user's UUID):
--        insert into staff (id, name, email)
--        values ('<user-uuid>', 'Your Name', 'you@example.com');
-- =====================================================================
