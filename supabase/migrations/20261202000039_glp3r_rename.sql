-- Rename the Retatrutide listing to "GLP-3R" (owner request, 2026-12-02).
-- The handle stays 'retatrutide' so existing links, carts and the home page's
-- featured list keep working. The new photo (label reads GLP-3R) is a separate
-- object, so the old one stays in storage untouched. Safe to re-run.

update products
set    title       = 'GLP-3R',
       subtitle    = 'GLP-3 Receptor Agonist Peptide',
       description = 'GLP-3R is an investigational GLP-3 (GIP/GLP-1/glucagon) triple receptor agonist peptide. For research use only — not for human consumption.',
       thumbnail   = 'https://jcwoamyegoizodxfqhjn.supabase.co/storage/v1/object/public/product-images/glp-3r.jpg',
       updated_at  = now()
where  handle = 'retatrutide';

update product_images
set    url = 'https://jcwoamyegoizodxfqhjn.supabase.co/storage/v1/object/public/product-images/glp-3r.jpg'
where  product_id in (select id from products where handle = 'retatrutide')
  and  url like '%/product-images/retatrutide.jpg';
