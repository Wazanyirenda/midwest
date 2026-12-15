-- Postage labels bought through Shippo, from the admin Orders page.
--
-- Pirate Ship has no API, so labels were a CSV round-trip. Shippo quotes and
-- buys a label for one order at a time and hands back the tracking number in
-- the same call. The Pirate Ship export/import stays as it is, as a fallback.
--
-- Only ids are kept. The label file itself lives at Shippo behind a short-lived
-- signed URL that is fetched fresh each time someone opens it, so no copy of
-- the customer's address sits in our storage.

alter table orders
  add column if not exists shippo_shipment_id text,
  add column if not exists shippo_transaction_id text,
  add column if not exists label_service text,
  add column if not exists label_cost_cents integer check (label_cost_cents is null or label_cost_cents >= 0),
  -- Set while a label is being bought, so a double click or a second admin
  -- can't buy a second label for the same box. Stale after two minutes.
  add column if not exists label_purchase_started_at timestamptz;

create unique index if not exists orders_shippo_transaction_id_key
  on orders (shippo_transaction_id) where shippo_transaction_id is not null;

-- The tracking webhook finds its order by tracking number.
create index if not exists orders_tracking_number_idx
  on orders (tracking_number) where tracking_number is not null;

-- ─── Settings ────────────────────────────────────────────────────────────────
-- Off, with no ship-from address: nothing can be bought until the owner turns
-- it on and enters the address Shippo prints as the sender. The parcel is only
-- the starting point for each order's form; staff confirm it before buying.

insert into site_settings (key, value) values
  ('shippo_labels_enabled', 'false'::jsonb),
  ('shippo_label_format',   '"PDF_4x6"'::jsonb),
  ('ship_from_name',        '""'::jsonb),
  ('ship_from_company',     '""'::jsonb),
  ('ship_from_street1',     '""'::jsonb),
  ('ship_from_street2',     '""'::jsonb),
  ('ship_from_city',        '""'::jsonb),
  ('ship_from_state',       '""'::jsonb),
  ('ship_from_zip',         '""'::jsonb),
  ('ship_from_phone',       '""'::jsonb),
  ('parcel_length_in',      '6'::jsonb),
  ('parcel_width_in',       '4'::jsonb),
  ('parcel_height_in',      '2'::jsonb),
  ('parcel_weight_oz',      '4'::jsonb)
on conflict (key) do nothing;
