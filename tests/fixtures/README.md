# Test fixtures

- `ArtworkDB.golden` — a real iTunes-written nano 7G `ArtworkDB` (716 mhii
  records, next image_id 817), copied from the reference implementation's
  test suite: https://github.com/buldiei/ipodsync (`tests/data/ArtworkDB`),
  MIT licensed, Copyright (c) 2026 Alex Buldiei.

  Used to prove the JS port parses/serializes real device data byte-for-byte
  and appends new covers without disturbing existing records.
