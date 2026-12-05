BEGIN;

-- The route index and the corresponding ordered lists are published together.
ALTER TABLE public_catalog_list_state ADD COLUMN first_page_index jsonb;
UPDATE public_catalog_list_state l SET dirty=true,revision=revision+1
FROM public_catalog_store s WHERE s.organization_id=l.organization_id
  AND l.generation IN (s.active,s.building);

COMMIT;
