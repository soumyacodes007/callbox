# LiveKit SIP mode

This mode adds browser listening, human takeover and warm transfers. It works with Vobiz and Gemini. For everything else, use the simpler [stream mode](deploy.md).

## 1. VPS

1. Create an Ubuntu VPS in Mumbai or Bangalore (2 vCPU, 4 GB) with a public IPv4.
2. Install Docker and `gettext-base` (for `envsubst`).
3. Point DNS at the VPS: `PUBLIC_DOMAIN` (for example `phone.example.com`) and `LIVEKIT_DOMAIN` (for example `lk.example.com`).
4. Open the firewall: 80/tcp, 443/tcp, 5060/udp+tcp, 7881/tcp, 10000–20000/udp and 50000–60000/udp. Once Vobiz's signaling addresses are known, limit 5060 to them.

## 2. Vobiz console

1. **Outbound:** go to SIP Trunk > Outbound Trunks and create a credential (a username of letters, digits, `_` and `-`, plus a password). Select it under Credentials List and leave IP Access Control List empty. Copy the trunk's **SIP Domain**, for example `39a32383.sip.vobiz.ai`. That full value is `VOBIZ_SIP_DOMAIN`; don't use the shared `sip.vobiz.ai`.
2. **Inbound:** go to SIP Trunk > Inbound Trunks and create an origination URI of `<PUBLIC_IP>:5060` over UDP, without the `sip:` prefix. Create a trunk with it as the primary URI, then link your +91 number under Linked Numbers. Detach the number from any voice app first.
3. **Codecs:** Vobiz carries G.711 only (PCMU and PCMA), which LiveKit SIP supports.
4. **Signaling addresses:** ask Vobiz support for the IP ranges they send SIP from, and put them in `VOBIZ_SIGNALING_CIDRS` (comma-separated). `bootstrap-trunks.ts` refuses to run without them, because anyone could then send calls to your SIP port.

## 3. Configure and start

```sh
cp .env.example .env
```

Fill in `.env`:

- **Addresses:** set `PUBLIC_IP`, `PUBLIC_DOMAIN` and `LIVEKIT_DOMAIN`. The Compose file selects LiveKit mode.
- **LiveKit:** generate `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` yourself (any random strings).
- **Internal secret:** set `AGENTPHONE_WORKER_SECRET` to at least 32 random characters, for example from `openssl rand -hex 32`.
- **Database:** set `POSTGRES_PASSWORD`, and put the same password in `DATABASE_URL`.
- **Gemini:** set `GOOGLE_API_KEY` from Google AI Studio. `VOICE_LIVE_MODEL` and `VOICE_NAME` choose the realtime model and voice.
- **Call monitor:** set `LIVEKIT_PUBLIC_URL` to `wss://` followed by your `LIVEKIT_DOMAIN`. Browsers also need 7881/tcp and 50000–60000/udp open to reach LiveKit.
- **Recordings:** leave `RECORDING_MODE=carrier`, or set `egress` and add `--profile recording` to `docker compose up`. See [Recording](configuration.md#recording).

Then render the LiveKit configs, start the stack, and create the trunks and a token:

```sh
sh deploy/render.sh
cd deploy && docker compose up -d --build
docker compose exec control-api node src/bootstrap-trunks.ts
docker compose exec control-api node src/create-token.ts --name my-agent
```

To set an owner PIN (6 to 8 digits), pipe it in so it never appears in the process arguments:

```sh
docker compose exec -T control-api node src/configure-number.ts --number +91XXXXXXXXXX --pin-stdin <<< "482159"
```

To allow tools for strangers, set them on the number:

```sh
docker compose exec control-api node src/configure-number.ts --number +91XXXXXXXXXX --stranger-tools order_status
```

## 4. First call

Call your own mobile, with your own number in `to`:

```sh
curl -X POST https://$PUBLIC_DOMAIN/v1/calls \
  -H "authorization: Bearer ap_live_..." -H "content-type: application/json" \
  -d '{"to":"+91YOURMOBILE","goal":"Say hello and confirm the line works, then end the call."}'
```

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| 404 on outbound | The outbound trunk's address isn't the trunk's own SIP Domain |
| 407 then 401 | Wrong SIP credential |
| 403 | The caller ID is not on the Vobiz account, or the destination isn't enabled |
| 484 | The number isn't in E.164 format |
| One-way or no audio | Check `PUBLIC_IP` in `deploy/data/sip.yaml` and the RTP range 10000–20000/udp in the firewall. `nat_1_to_1_ip` is the public-address setting reported for host-network SIP. If audio is still one-way, try `use_external_ip: true` instead |
| Inbound 404 | No dispatch rule matched. Rerun `bootstrap:trunks` and check that the number is linked to the inbound trunk |
