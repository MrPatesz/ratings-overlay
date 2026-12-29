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
npm run build
```

Load `.output/chrome-mv3` as an unpacked extension in Microsoft Edge.
