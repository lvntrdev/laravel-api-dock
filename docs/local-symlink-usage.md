# Local development: symlinking this package into another project

Use this when you're changing `api-dock` and want another Laravel app to pick
up the edits live, without publishing a release first.

## Link it

In the consuming app's `composer.json`:

```json
"repositories": [
    {
        "type": "path",
        "url": "../api-dock",
        "options": { "symlink": true }
    }
],
```

Adjust the `url` to wherever this repo actually sits relative to the
consuming app. Then point the requirement at `@dev`:

```json
"require": {
    "lvntr/api-dock": "@dev"
}
```

Run:

```bash
composer update lvntr/api-dock --with-all-dependencies
```

`vendor/lvntr/api-dock` is now a symlink into this repo — edits here show up
in the consuming app immediately, no `composer update` needed per change.

## See panel changes

The panel page reads `resources/dist` from the package, so the Composer symlink
covers it too. Run `npm run build` here and reload the page.

If the consuming app published the view before 1.0, it still loads the files in
`public/vendor/api-dock`. Move it to the new view first, see
[If you published the view before 1.0](../README.md#if-you-published-the-view-before-10).

## Before you link: note the current version

If a real version was already installed, check what it was so you can
restore exactly that, not just "a" version:

```bash
composer show lvntr/api-dock | grep versions
```

## Unlink it (back to the old version)

1. Revert the requirement to the version constraint you noted above (e.g.
   `"^1.0"`).
2. Remove only the `path` entry from `repositories`. Keep the `vcs` entry
   from [Installation](../README.md#installation) — the package is not on
   Packagist, so without it Composer cannot find the package. If you
   replaced it while linking, add it back.
3. `composer update lvntr/api-dock`.

`vendor/lvntr/api-dock` goes back to a real download and `composer.lock`
records that exact version again.
