# Security

Report a vulnerability privately through **Security → Report a vulnerability** on the GitHub repository. Please don't open a public issue. Leave out real phone numbers, transcripts and keys.

## What AgentPhone protects

- Agents hold scoped tokens, stored as hashes. Carrier and model keys stay on the server.
- Credentials for MCP servers, tenant webhooks and call tokens are encrypted with a key derived from `AGENTPHONE_WORKER_SECRET`.
- Carrier webhook addresses and media streams carry a signature made by AgentPhone. Twilio's own signature is checked as well.
- MCP servers and tenant webhooks must be at public HTTPS addresses. The address is checked when the connection is made, so a host name can't point back into your network.
- Caller ID never grants access by itself. Tools that change something wait for the owner.

## What it doesn't protect

- Callers can try to talk the voice agent into something. The tool rules limit what that can do, but they don't control what the voice agent says.
- Whoever holds a token with `owner:answer` can approve actions.
- Transcripts, summaries and recordings are stored without encryption. Protect the disk and your backups.
