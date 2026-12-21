-- Run this ONCE in the SQL Editor (you already ran schema.sql).
-- Adds what the Import tab needs, plus the table grants.

-- 1. Grants (new Supabase projects don't grant table access automatically).
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
alter default privileges in schema public
  grant select, insert, update, delete on tables to authenticated;

-- 2. Tenant details stored on the unit by the Excel import.
alter table units
  add column if not exists "tenantName" text,
  add column if not exists "tenantPhone" text,
  add column if not exists "tenantPhoneAlt" text;

-- 3. An imported, occupied unit can still be claimed by its own tenant when
--    they sign up (otherwise "occupied" would lock them out).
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
