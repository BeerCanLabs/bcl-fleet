Vendored from BeerCanLabs/intent-map at 1dbb0c6 (committed 2026-12-30T19:22:53Z), the whole repository, unchanged except for the local changes below.
Every file here except this SOURCE.md is the file at that commit, byte for byte, with the same executable bit,
except for the changes in factory/intent-map/local-changes.patch, which belong upstream (docs/archie-intent-map.md, section 9).
A sync applies that patch again; delete the patch once upstream has the changes.
Synced by scripts/sync-intent-map.mjs, which updates this copy to the latest main of BeerCanLabs/intent-map.
The Product Portal draws its map pages with this copy (docs/archie-intent-map.md, section 11).
The factory skill package for intent-map is built from this copy by scripts/pack-intent-map.mjs; the factory
manifest, Python entry and test runner it adds live outside this folder, in factory/intent-map (docs/it/install-path.md).
