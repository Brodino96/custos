export default `
ALTER TABLE switching_roles RENAME TO whitelist_legacy_deadlines;
DROP INDEX switching_roles_due;
`
