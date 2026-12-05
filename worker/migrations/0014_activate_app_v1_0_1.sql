-- Seed v1.0.1 desktop release site_controls if not already set by admin.
INSERT OR IGNORE INTO site_controls (control_key, control_value, updated_by, updated_at) VALUES
  ('appLatestVersion', '1.0.1', 'system-migration', 1794435600),
  ('appMinimumVersion', '1.0.0', 'system-migration', 1794435600),
  ('appReleaseUrl', 'https://github.com/squashberry/414unlock-site/releases/latest/download/414Unlock_Setup.exe', 'system-migration', 1794435600),
  ('appReleaseNotes', '414Unlock v1.0.1: Enhanced activation-locked iPhone detection, full device details, order verification, and production website integration.', 'system-migration', 1794435600),
  ('appForceUpdate', 'false', 'system-migration', 1794435600),
  ('appPublishedAt', '1794435600', 'system-migration', 1794435600);
