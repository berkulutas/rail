# Rail

Personal mobile journey assistant for a pair of saved locations and transfer stations. One household, one shared active journey. No location history. GPS matching is local; selected preset coordinates are sent to Transitous for planning. Paired browsers can read all presets and change the journey. Notifications may appear on lock screens. Live data, ticket eligibility, platform changes and push delivery are not guaranteed. Check station displays.

## Run

Set `.env` (mode 600): `PAIR_CODE` (generate with `openssl rand -hex 16`), `ORIGIN` (external HTTPS origin without trailing slash), and `PLACES` (single-quoted JSON array of objects with `id`, `name`, numeric `lat` and `lon`; IDs `a,b,ka,da,hd,ma` for endpoints, corresponding hubs and transfer stations). Extra origins can include `defaultTarget` (`a` or `b`); array order controls quick access. `docker compose up -d --build`, default loopback port 8794. Proxy over HTTPS. Keep the data volume private: it holds session tokens, push keys, subscriptions and the current trip. To revoke sessions stop the service, rotate code and clear sessions and subscriptions in state.json before restart. Do not remove the volume on ordinary upgrades.

On iPhone add to Home Screen, launch from the icon, pair, enable alerts and send a test. Mark each boarding explicitly. Use the missed connection action to search from the arrival station. Run tests with `npm ci && npm test` on Node 24+. Personal noncommercial use only for the hosted [Transitous service](https://transitous.org/api/); see [data sources](https://transitous.org/sources/) and [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).
