/**
 * Registers the app's addresses in Cloudflare's Web assets after a deployment.
 * The README describes it under "Requests per address".
 */
import process from 'node:process';
import { ROUTES } from '../src/routes.ts';
import { registerRoutes } from './web-assets.ts';

const { APP_DOMAIN: domain, CLOUDFLARE_API_TOKEN: token } = process.env;
if (!domain || domain === 'workers.dev') {
  throw new Error('APP_DOMAIN has to be a domain in your Cloudflare account');
}
if (!token) {
  throw new Error('CLOUDFLARE_API_TOKEN is missing');
}
const { added, removed } = await registerRoutes(ROUTES, domain, token);
console.log(`Added: ${added.join(', ') || 'none'}. Removed: ${removed.join(', ') || 'none'}.`);
