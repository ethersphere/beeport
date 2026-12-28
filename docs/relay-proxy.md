# Relay proxy

Beeport uses Relay to swap the token of a user to BZZ, the token that pays for
storage. Before each payment, the app asks Relay for a quote. A quote is a price
and the transaction for the wallet.

Relay needs an API key for each quote. An API key is a secret text that
identifies the Beeport account at Relay. The app is a static site, so each
visitor can read all of its code. The key must not be in the app.

A proxy solves this problem. A proxy is a server that passes a request on. Here,
the proxy is nginx, the web server that already serves the site:

1. The app sends the quote request to `/relay/quote/v3` on the Beeport server.
2. nginx adds the key and sends the request to Relay.
3. nginx returns the answer to the app.

The app asks for the status of a swap directly at Relay. That request needs no
key.

**Install the proxy before you release a version of the app that uses it.**
Without the proxy, the app cannot show a price, and users cannot buy storage.

## Install

Use the two files in [`docs/nginx`](nginx). Do all steps on the server.

1. Make a folder for the key:

   ```bash
   sudo install -d -m 700 /etc/nginx/secrets
   ```

2. Make an empty key file that only root can read:

   ```bash
   sudo install -m 600 /dev/null /etc/nginx/secrets/relay-key.conf
   ```

3. Open the key file:

   ```bash
   sudoedit /etc/nginx/secrets/relay-key.conf
   ```

4. Write this line in the file. Replace `YOUR_KEY` with the key from the Relay
   Dashboard. Keep the semicolon.

   ```nginx
   proxy_set_header x-api-key "YOUR_KEY";
   ```

5. Copy the two files from the repository:

   ```bash
   sudo install -D -m 644 docs/nginx/relay-limits.conf /etc/nginx/conf.d/relay-limits.conf
   ```

   ```bash
   sudo install -D -m 644 docs/nginx/relay-proxy.conf /etc/nginx/snippets/relay-proxy.conf
   ```

6. Add this line to the `server` block that listens on port 443 for the site:

   ```nginx
   include /etc/nginx/snippets/relay-proxy.conf;
   ```

   If the site is behind Cloudflare, also do the steps in
   [Site behind Cloudflare](#site-behind-cloudflare).

7. Test the configuration and load it:

   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```

Do not put the key in git or in a `NEXT_PUBLIC_` variable. The build copies each
`NEXT_PUBLIC_` variable into the app.

The path `/etc/ssl/certs/ca-certificates.crt` in `relay-proxy.conf` is correct
for Debian and Ubuntu. On other systems, use the path of the certificate list of
that system. nginx uses the list to make sure that it talks to the real Relay
server.

## Test

Send a quote request. This request does not pay anything:

```bash
curl -i -X POST 'https://beeport.ethswarm.org/relay/quote/v3' \
  -H 'Origin: https://beeport.ethswarm.org' \
  -H 'Content-Type: application/json' \
  -d '{"user":"0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d","originChainId":100,"destinationChainId":100,"originCurrency":"0x0000000000000000000000000000000000000000","destinationCurrency":"0xdBF3Ea6F5beE45c02255B2c26a16F300502F68da","amount":"100000000000000000","tradeType":"EXACT_OUTPUT"}'
```

| Answer | Meaning |
| --- | --- |
| `200` with `steps` | The proxy works. |
| `401` or `403` | The key is wrong, or the IP restriction blocks the server. |
| `404` or `405` | The `include` line is missing, or it is in the wrong `server` block. |
| `429` | A limit is reached. Wait one minute. |
| `502` | nginx cannot reach Relay. Read the nginx error log. |

The answer must have one `Access-Control-Allow-Origin` header.

For a different site, replace `https://beeport.ethswarm.org` in the two places.

After you release the app, do a test in the browser:

1. Open the site and connect a wallet.
2. Select a storage duration. The form must show a price.
3. Open the network list in the developer tools of the browser. The request to
   `/relay/quote/v3` must go to your proxy and have the status `200`.

## Settings in the Relay Dashboard

- **IP restrictions:** add the public IPv4 address of the server. Then nobody can
  use a stolen key from a different server. The proxy uses IPv4 only. If more
  than one server uses the key, add the address of each server. Do not add the
  address of a CDN: Relay sees the address of your server. Run the test above
  again after this change.
- **Origin allowlist:** leave it empty. An origin is the address of a site, and
  a browser sends it with a request. A script can send a false origin, so the
  list does not protect the key. The proxy also removes the origin.
- **Fee sponsorship:** do not enable it for this key. With sponsorship, your
  account pays the fees of other people. The proxy does not check the request, so
  a visitor can ask for it.
- **Higher limit:** Relay allows 50 quotes each minute for the whole app. Ask
  Relay support for more.

## Limits for each visitor

nginx allows 8 quotes at once and then 12 each minute for one IP address. Change
these values in `relay-limits.conf` (`rate`) and `relay-proxy.conf` (`burst`).

If the server is behind a CDN, nginx sees the address of the CDN and not of the
visitor. A CDN is a network of servers between the visitor and your server. Then
many visitors share one limit, and nginx refuses prices to some of them. In that
case, set `set_real_ip_from` and `real_ip_header` for your CDN.

### Site behind Cloudflare

Cloudflare is a CDN. It sends the address of the visitor in the header
`CF-Connecting-IP`. Do these steps to make nginx use that address:

1. Make sure that nginx has the module `realip`. A module is an optional part of
   nginx. The command must print `with-http_realip_module`:

   ```bash
   nginx -V 2>&1 | grep -o with-http_realip_module
   ```

2. Write the address list of Cloudflare to a file. nginx accepts the header only
   from these addresses, so a visitor cannot send a false one:

   ```bash
   (set -e; v4=$(curl -fsS https://www.cloudflare.com/ips-v4); v6=$(curl -fsS https://www.cloudflare.com/ips-v6); printf '%s\n' "$v4" "$v6" | sed 's/.*/set_real_ip_from &;/'; echo 'real_ip_header CF-Connecting-IP;') | sudo tee /etc/nginx/snippets/cloudflare-realip.conf
   ```

3. Read the output. It must have about 20 lines with `set_real_ip_from` and one
   line with `real_ip_header`.

4. Add this line to the same `server` block, before the line of the Relay proxy:

   ```nginx
   include /etc/nginx/snippets/cloudflare-realip.conf;
   ```

5. Test the configuration and load it:

   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```

The request log of nginx then also shows the address of the visitor. Cloudflare
changes its list at times. Do step 2 and step 5 again after a change.

## Other sites

The file `relay-limits.conf` lists the sites that can use the proxy from a
browser. Add a line for each new site. For local development, add
`"http://localhost:3000" $http_origin;`.

The app uses the proxy at `https://beeport.ethswarm.org/relay/quote/v3` by
default. A copy of the app on a different server uses that proxy too. To use the
proxy on your own server, set its address in `.env.local` before the build:

```bash
NEXT_PUBLIC_RELAY_QUOTE_URL=https://your-server.example/relay/quote/v3
```

The build copies the address into the app. After a change, build the app again.

## Release a new version of the app

A new build gives new names to the script files. If the old page stays in a
cache, it asks for files that are not on the server, and the site does not load.
A cache is a stored copy of a file. Do these steps for each release:

1. Install and test the proxy first.
2. Make sure that nginx has the two `location` blocks for the site from the
   example. A `location` block tells nginx what to do for a path. See the
   [example configuration](self-hosting-bee-gateway.md#minimal-nginx-config).
   With them, nginx sends `404` for a missing script, and browsers ask for the new page
   on each visit.
3. Build the app in a separate folder.
4. Copy the files in `_next` from the old version into the new version. Do not
   replace files that are already there:

   ```bash
   cp -Rn OLD_FOLDER/_next/. NEW_FOLDER/_next/
   ```

5. Put the new folder in the place of the old folder. Keep the old folder, so
   that you can go back to it.

## Replace the key

1. Make a second key in the Relay Dashboard.
2. Write the new key in `/etc/nginx/secrets/relay-key.conf`.
3. Run `sudo nginx -t && sudo systemctl reload nginx`.
4. Run the test.
5. Deactivate the old key in the Relay Dashboard.
