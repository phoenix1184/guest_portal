# SMS providers

SMS verification is optional and provider-neutral. The portal core handles everything that
must be the same for every provider; a small adapter only talks to the provider.

| Option | Code change | Best for |
|---|---|---|
| `seven` | none | seven.io SMS API (built in) |
| `webhook` | none | **any other provider** via your own small bridge, n8n, Node-RED, … |
| own adapter | one file + one line | a provider you want to support directly in the portal |

The core always takes care of: SMS on/off, blocking real sends in test mode, the country list
(`SMS_ALLOWED_COUNTRIES`), sender check, rate limits and daily budget, the one-time code and
its hash, request timeout, **no redirects, no automatic resend**, and logs without tokens,
phone numbers or message texts. Neither the database nor the frontend depends on the provider.

## 1. Choose a provider

Common variables (all providers):

```env
SMS_ENABLED=true
SMS_PROVIDER=seven            # seven | webhook | <your adapter>
SMS_SENDER=GuestWiFi          # sender name or number, as your provider allows
SMS_ALLOWED_COUNTRIES=CH,DE,AT
SMS_OTP_HMAC_SECRET=          # [secret] at least 32 bytes, e.g. openssl rand -hex 32
```

Provider variables always start with `SMS_<PROVIDER>_`. The portal refuses to start if
`SMS_PROVIDER` is unknown or a required provider variable is missing.

### seven (`SMS_PROVIDER=seven`)

```env
SMS_SEVEN_API_KEY=            # [secret] seven.io API key (or SMS_SEVEN_API_KEY_FILE)
```

The endpoint is fixed in the adapter (`https://gateway.seven.io/api/sms`); the key is sent in the `X-Api-Key` header.

### Webhook (`SMS_PROVIDER=webhook`)

```env
SMS_WEBHOOK_URL=https://sms-bridge.example.com/send
SMS_WEBHOOK_TOKEN=            # [secret] at least 16 characters
SMS_WEBHOOK_ALLOW_HTTP=false  # true only for a bridge in the same internal Docker network
```

For every SMS the portal sends:

```http
POST <SMS_WEBHOOK_URL>
Authorization: Bearer <SMS_WEBHOOK_TOKEN>
Content-Type: application/json
Accept: application/json

{
  "to": "+41791234567",
  "text": "Your SMS code for Guest_WiFi:\n\n482739\n\n@guest.example.com #482739",
  "reference": "ec549989-3597-4c3c-a1e0-314454b5d77e",
  "sender": "GuestWiFi"
}
```

- `to` is E.164 (`+` and digits). Convert it if your provider wants `00…` or no prefix.
- Send `text` unchanged. The last line `@<domain> #<code>` lets iOS and Android offer the code
  for AutoFill.
- `reference` is unique per SMS (1–64 characters `A-Za-z0-9_-`). Pass it on as the provider's
  message reference if it has one, to find the SMS later.

Your endpoint answers with the HTTP status only (the body is ignored):

| Status | Meaning for the portal |
|---|---|
| `2xx` | accepted, the guest is asked for the code |
| `4xx` | rejected, nothing was sent (invalid number, no credit, bad token, …) |
| anything else, timeout, network error | uncertain: the guest may still enter the code; no automatic resend |

Check the bearer token, call your provider and only answer `2xx` once the provider has
accepted the message. The portal waits at most `SMS_REQUEST_TIMEOUT_MS` (1–30 s) and never
follows redirects.

Minimal bridge (Node.js, no dependencies), to adapt to your provider:

```js
import { createServer } from "node:http";
const token = process.env.SMS_WEBHOOK_TOKEN;
createServer(async (req, res) => {
  if (req.method !== "POST" || req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
  let raw = ""; for await (const chunk of req) raw += chunk;
  const { to, text, reference, sender } = JSON.parse(raw);
  // Call your SMS provider here and map its answer:
  const ok = await sendWithMyProvider({ to, text, reference, sender });
  res.writeHead(ok ? 202 : 422).end();
}).listen(8080);
```

## 2. Write your own adapter

1. Copy `app/prod/src/lib/prod-src-lib-sms-provider-webhook.ts` to
   `prod-src-lib-sms-provider-<name>.ts` (`<name>`: lowercase letters/digits).
2. Implement the contract from `prod-src-lib-sms-provider.ts`:

   ```ts
   export type MySmsSettings = { readonly name: "myprovider"; readonly apiKey: string };

   export const mySmsProvider: SmsProviderDefinition<MySmsSettings> = {
     name: "myprovider",
     readSettings(env) {                       // runs once at startup
       return { name: "myprovider", apiKey: requiredSetting(env, "SMS_MYPROVIDER_API_KEY") };
     },
     create(settings) {
       return {
         async send(request, http) {           // request: { to, text, reference, sender }
           const response = await http.postJson("https://api.myprovider.example/sms",
             { to: request.to, message: request.text, from: request.sender },
             { authorization: `Bearer ${settings.apiKey}` });
           const log = { httpStatus: response.status };
           if (response.ok) return { outcome: "accepted", log };
           return { outcome: response.status < 500 ? "rejected" : "unknown", log };
         }
       };
     }
   };
   ```

3. Register it in `prod-src-lib-sms-providers.ts`: add `MySmsSettings` to
   `SmsProviderSettings` and `mySmsProvider` to `providers`.
4. Document its `SMS_<NAME>_*` variables in `.env.example` and add tests next to
   `app/inte/src/lib/inte-src-lib-sms-providers.test.ts`.

Rules for adapters:

- Use only `http.postJson` (it sets the timeout, JSON headers and blocks redirects).
- Use a fixed provider URL in code, or validate a configurable one like the webhook adapter.
- Return `rejected` only when the provider definitely did not send; when in doubt return
  `unknown`. Throwing is treated as `unknown`.
- Never retry inside the adapter, never log, and never put tokens, numbers or texts into
  `log` or error messages. `log` accepts only `httpStatus`, `providerErrorCode`,
  `providerMessageErrorCode`, `providerStatus` and `gateway`.
- Error messages in `readSettings` name the variable, never its value.

Run the tests with `sh inte/test.sh` (unit) and `sh inte/test-db.sh` (database); see
[BUILDING.md](BUILDING.md).
