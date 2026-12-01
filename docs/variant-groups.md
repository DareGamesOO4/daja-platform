# Storefront variant groups

Apply `075_catalog_variant_groups.sql` before using the new admin tab or public resolver. This migration adds organization-scoped group metadata, per-product assignments and an optimistic revision. It grants `catalog.variant_groups.manage` to existing administrator roles and creates an optional `variant_groups_manager` role for employees.

These groups only control storefront navigation. Product variants, SKU, stock and prices are unchanged. Untouched automatic groups preserve the original case-sensitive prefix rule: remove the last hyphen-separated segment, then match names beginning with the remaining text, without brand/department restrictions.

Admin `GET /admin/variant-groups` returns the entire nondeleted catalog, generated and stored groups, effective membership and revision tokens. `POST /admin/variant-groups` saves metadata and optionally membership (`editMembers`). Names alone never create membership overrides. Mutation bodies include `expectedRevision` and `expectedCatalogRevision`; stale changes return conflict. Membership operations run under an organization advisory lock in a transaction. The catalog token covers product IDs and names so catalog additions, deletions or renames cannot silently alter a stale editor's selection.

Explicit assignments win over automatic rules. Edited live automatic rules use the longest matching prefix; frozen groups retain their snapshot. Removing a member persists a standalone policy. Restoring a product removes that policy and resolves the current automatic rules. Unfreezing releases snapshot assignments while preserving explicit additions and removals. Resetting an automatic group preserves its internal name and assignments made to other groups. Deleting a custom group restores only its remaining members; previously detached products remain standalone.

Migration 156 backfills storefront memberships and maintains them in the same transaction as product, policy, automatic rule and taxonomy changes. Soft deletion preserves explicit policies for restoration. The product detail response includes `variantGroup` with public sibling cards and thumbnails. The compatibility endpoint `GET /public/catalog/products/:slug/variants` retains its full public cards. Both use the same indexed memberships and publication rules in a single catalog query. The selector appears when the source and at least one sibling are public. Connected storefronts receive a group refresh after membership or visibility changes commit.

The web administrator can grant employees access through the “Grupe varijanti” checkbox in “Korisnici i dozvole”; existing assignments are preserved. Existing staff sessions may need renewing to receive a newly granted permission.

Delivery verification for this change: source review and `git diff --check` only. Tests, build, runtime and migration execution were intentionally not performed.

The public variants response also includes an opaque groupId for ProductGroup structured data (null for standalone products). It is derived from the resolver's effective group identity, never the internal display name. Existing items and grouping rules are unchanged; no additional migration is required.
