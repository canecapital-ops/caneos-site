# CaneOS Marketing Site (www.os.cane.capital)

Astro 5 static site for **CaneOS — The operating system for your AI team**, operated by Cane Capital LLC.

- **Canonical URL:** https://www.os.cane.capital/
- **Build:** `BASE_PATH=/ SITE_URL=https://www.os.cane.capital npm run build`
- **Deploy:** `dist/` published to `gh-pages` branch of `canecapital-ops/caneos-site` with `CNAME` = `www.os.cane.capital`
- **Email Capture (Waitlist & Newsletter):** Free Netlify Forms receiver on Cane Capital's existing free Netlify account (`ops@hirecostindex.com`, site `timely-manatee-135d41`, site_id `9ce445b2-2a6c-4a4c-bb4c-06618d03d119`, endpoint `https://timely-manatee-135d41.netlify.app/`).
  - Forms: `caneos-waitlist`, `caneos-newsletter`
  - Read submissions via CLI: `npx netlify-cli api listSiteSubmissions --data '{"site_id":"9ce445b2-2a6c-4a4c-bb4c-06618d03d119"}'`
  - Read submissions in browser: https://app.netlify.com/projects/timely-manatee-135d41/forms
