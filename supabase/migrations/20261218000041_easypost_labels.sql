-- Postage labels move from Shippo to EasyPost, and print on the Zebra.
--
-- Shippo was wired in (20261215000040) but never switched on, so this renames
-- its columns and settings rather than leaving dead ones behind. If any order
-- did get a Shippo label, this stops rather than relabel a Shippo id as an
-- EasyPost one.

do $$
begin
  if exists (select 1 from orders where shippo_transaction_id is not null) then
    raise exception 'orders already have Shippo labels; sort those out before switching to EasyPost';
  end if;
end $$;

-- EasyPost has one id for the quote and the label: the shipment. The postage
-- label's own id marks that it has been bought.
alter table orders rename column shippo_shipment_id to easypost_shipment_id;
alter table orders rename column shippo_transaction_id to easypost_label_id;
alter index if exists orders_shippo_transaction_id_key rename to orders_easypost_label_id_key;

-- A quote that was never bought is meaningless to EasyPost.
update orders set easypost_shipment_id = null where easypost_shipment_id is not null;

-- ─── Printing ────────────────────────────────────────────────────────────────
-- A postage_label job stores no payload. The label carries the customer's
-- address, so it is fetched from EasyPost and drawn as ZPL when it is sent to
-- the printer, and never kept here — the same rule as receipts.

alter table print_jobs drop constraint if exists print_jobs_kind_check;
alter table print_jobs add constraint print_jobs_kind_check
  check (kind in ('order_label', 'test', 'order_receipt', 'postage_label'));

-- ─── Settings ────────────────────────────────────────────────────────────────
-- The on/off switch keeps whatever the owner set. The label file setting goes:
-- labels are always 4x6, the Zebra's size. Printing on the Zebra is on, but it
-- does nothing until labels are being bought and a printer is set up.

update site_settings set key = 'postage_labels_enabled' where key = 'shippo_labels_enabled';
delete from site_settings where key = 'shippo_label_format';

insert into site_settings (key, value) values
  ('postage_labels_enabled',    'false'::jsonb),
  ('auto_print_postage_labels', 'true'::jsonb)
on conflict (key) do nothing;
