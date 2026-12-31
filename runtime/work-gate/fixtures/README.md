# Legacy schema fixture

`schema-7ba397c.sql` is the unmodified `work-db/server/sql/schema.sql` from
commit `7ba397c98937b7fa89d97fa58f161f24a5790869` in changeroa/iyen.

`second-refute.test.mjs` upgrades this deployed legacy schema through 001–005
and checks that deployment targets, settlement order, and immutable events
survive. Keep this snapshot unchanged: the test must exercise the old schema,
not the current one. It is checked in so shallow CI checkouts and source
archives can run the regression without Git history or network access.
