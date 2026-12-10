-- Lets the manager upload the shop's own GCash / Maya QR (Manage → Store).
create or replace function public.pos_save_settings(p_token uuid, p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare k text;
begin
  perform public.pos_auth(p_token, array['manager']);
  foreach k in array array['shop_name', 'shop_address', 'shop_tin', 'receipt_footer', 'ewallet_name', 'ewallet_qr'] loop
    if p ? k then
      insert into public.app_settings (key, value) values (k, left(coalesce(p ->> k, ''), 300))
      on conflict (key) do update set value = excluded.value;
    end if;
  end loop;
  return public.pos_settings_json();
end $$;
insert into public.app_settings (key, value) values ('ewallet_qr', '') on conflict do nothing;
