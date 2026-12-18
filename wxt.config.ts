import { defineConfig } from 'wxt';

export default defineConfig({
  manifest: {
    name: 'Letterboxd Ratings for HBO Max and Disney+',
    description: 'Shows Letterboxd average ratings on HBO Max and Disney+ posters.',
    permissions: ['storage'],
    host_permissions: [
      'https://letterboxd.com/*',
      'https://www.wikidata.org/*',
    ],
  },
});
