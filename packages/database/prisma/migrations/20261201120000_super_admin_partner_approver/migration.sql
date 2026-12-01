-- D-039: a Super Admin is the deciding authority for partner/user set-up when they are not the maker.
-- A Super Admin still cannot approve their own request; vendor settlement accounts stay maker-checker.
-- Idempotent: on a fresh database the seed grants these from BANK_ROLES after migrations run.
INSERT INTO "role_permissions" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "roles" r
CROSS JOIN "permissions" p
WHERE r."code" = 'SUPER_ADMIN'
  AND p."code" IN ('partner.approve', 'vendor.approve', 'user.approve')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
