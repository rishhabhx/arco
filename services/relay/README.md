# arco relay

Makes an arco host reachable from anywhere without opening a port. The host keeps one connection to the relay;
devices reach the host through it. Everything between a device and the host is end to end encrypted with the host's
key, so the relay passes bytes it can't read or change. The relay can also serve the web app, so a phone that scans a
pairing code opens the app on the relay and pairs there.

The wire format is in `packages/core/src/remote/relay-wire.ts`. What each connection does is in `src/endpoint.ts`,
and a room (one per host) is in `src/room.ts`.

## On your own machine (Bun)

```sh
bun run build:web                                              # the web app, if the relay should serve it
bun services/relay/src/bun.ts --port 8787 --web apps/web/dist/arco-web
arco serve --relay http://<this machine>:8787
```

## On Cloudflare (Workers and Durable Objects)

Each host's room is a Durable Object. Its sockets use the hibernation API: a room whose host is connected and quiet
sleeps, and costs nothing while it sleeps. The host's keep-alive ping is answered without waking the room.

1. Create a free Cloudflare account at dash.cloudflare.com. You don't need a domain or a card for the free plan.
2. Build the web app, then sign in and deploy from this folder:

   ```sh
   bun run build:web
   cd services/relay
   bunx wrangler login      # opens the browser once
   bunx wrangler deploy     # prints the relay's address: https://arco-relay.<you>.workers.dev
   ```

3. On each host, run `arco serve --relay https://arco-relay.<you>.workers.dev`.

The free plan has daily limits that reset at midnight UTC: 100,000 requests to the Worker and 100,000 Durable Object
requests. WebSocket messages into a Durable Object count as one request per 20 messages, and messages it sends count
for nothing. When a limit runs out, new connections fail until the reset. It never bills you. For more, Workers Paid
costs $5 a month. To try the Worker locally without an account, run `bunx wrangler dev` in this folder.
