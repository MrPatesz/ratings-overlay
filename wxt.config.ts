import { defineConfig } from 'wxt';

export default defineConfig({
  manifest: {
    name: 'Letterboxd Ratings for HBO Max and Disney+',
    short_name: 'LB Ratings',
    description: 'Shows Letterboxd average ratings on HBO Max and Disney+ posters.',
    homepage_url: 'https://github.com/MrPatesz/ratings-overlay',
    permissions: ['storage'],
    host_permissions: [
      'https://letterboxd.com/*',
      'https://www.wikidata.org/*',
    ],
  },
});
