// Single flip-to-live switch for CaneOS self-serve checkout.
// Keep PURCHASE_LIVE = false until Alan approves live payments and GO-LIVE.md steps are complete.
export const PURCHASE_LIVE = false;

// Serverless backend hosted on Netlify Functions (timely-manatee-135d41).
// GitHub Pages serves static HTML for www.os.cane.capital without a reverse proxy,
// so API requests call the Netlify Functions origin directly with CORS + HttpOnly credentials.
export const API_BASE = 'https://timely-manatee-135d41.netlify.app/api';

export const ALLOWED_COUNTRIES = ['US', 'CA', 'GB', 'AU', 'NZ'] as const;
