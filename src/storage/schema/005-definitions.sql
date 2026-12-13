-- Project-only migration; installation-control versions 2 and 4 are separate.
CREATE TABLE definition_revisions (
  entity_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  parent_id TEXT,
  content_digest TEXT NOT NULL,
  artifact TEXT NOT NULL CHECK(json_valid(artifact)),
  body TEXT NOT NULL CHECK(json_valid(body)),
  state_version INTEGER NOT NULL CHECK(state_version > 0),
  PRIMARY KEY(entity_id, revision)
) STRICT;
CREATE TRIGGER definition_revisions_no_update BEFORE UPDATE ON definition_revisions
BEGIN SELECT RAISE(ABORT, 'immutable definition revision'); END;
CREATE TRIGGER definition_revisions_no_delete BEFORE DELETE ON definition_revisions
BEGIN SELECT RAISE(ABORT, 'retained definition revision'); END;

CREATE TABLE design_bundles (
  bundle_id TEXT PRIMARY KEY NOT NULL,
  digest TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES project_meta(project_id),
  artifact TEXT NOT NULL CHECK(json_valid(artifact)),
  body TEXT NOT NULL CHECK(json_valid(body)),
  translations TEXT NOT NULL CHECK(json_valid(translations)),
  state_version INTEGER NOT NULL UNIQUE CHECK(state_version > 0)
) STRICT;
CREATE TRIGGER design_bundles_no_update BEFORE UPDATE ON design_bundles
BEGIN SELECT RAISE(ABORT, 'immutable design bundle'); END;
CREATE TRIGGER design_bundles_no_delete BEFORE DELETE ON design_bundles
BEGIN SELECT RAISE(ABORT, 'retained design bundle'); END;

CREATE TABLE definition_heads (
  entity_id TEXT PRIMARY KEY NOT NULL,
  head_revision INTEGER NOT NULL,
  bundle_id TEXT NOT NULL REFERENCES design_bundles(bundle_id),
  state_version INTEGER NOT NULL CHECK(state_version > 0),
  FOREIGN KEY(entity_id, head_revision) REFERENCES definition_revisions(entity_id, revision)
) STRICT;

CREATE TABLE design_bundle_drafts (
  draft_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES project_meta(project_id),
  draft_version INTEGER NOT NULL CHECK(draft_version BETWEEN 1 AND 9007199254740991),
  predecessor_bundle_id TEXT REFERENCES design_bundles(bundle_id),
  body TEXT NOT NULL CHECK(json_valid(body)),
  base_heads TEXT NOT NULL CHECK(json_valid(base_heads))
) STRICT;
