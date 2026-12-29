# Letterboxd Ratings for HBO Max and Disney+

A WXT/TypeScript browser extension that looks up titles shown on HBO Max and Disney+ and overlays the matching Letterboxd average rating on poster images.

Lookup results are cached locally in `browser.storage.local` permanently for movies at least 2 year old, and for 30 days otherwise. Matching requests are also de-duplicated while they are in flight.

## Development

```sh
npm install
npm run dev
```

## Production build

```sh
npm run build:edge
```

Load `.output/edge-mv3` as an unpacked extension in Microsoft Edge.

## Release for Microsoft Edge Add-ons

```sh
npm run zip:edge
```

This creates `.output/letterboxd-ratings-overlay-<version>-edge.zip`, ready to upload in Microsoft Partner Center:

1. Upload the generated `.zip` under **Packages**.
2. Upload `store/logo-300x300.png` as the required 300×300 store logo under **Store listings**.
3. Optionally set **Visibility** to **Hidden** if you only want to install it via direct link.
4. Use [PRIVACY.md](./PRIVACY.md) as the privacy policy URL if requested.
