# Security Policy

## Reporting a vulnerability

Please do not open a public issue for security problems. Use GitHub's **Report a vulnerability** button on the repository's Security tab to report it privately. You will get a reply within a few days.

## Design notes

- The hook server binds to `127.0.0.1` only and accepts `POST` requests whose path holds a random 128-bit token, compared in constant time.
- Requests whose `Host` header is not `127.0.0.1` or `localhost` are refused, which blocks DNS rebinding from web pages.
- Requests that carry browser headers (`Origin` or `Sec-Fetch-Site`) are refused even with the right token, so a web page cannot call the hooks.
- Request bodies over 4 MB are refused. Slow clients are dropped (5 s for headers, 15 s per request), and the server accepts at most 64 connections.
- Review blocks are webviews with a strict Content Security Policy, a random per-block script nonce and no access to local files. Changed lines are inserted as escaped text.
- Undo checks that the lines it replaces still match the change before it writes. If they don't, nothing is written and the change stays pending.
- The hooks never block or modify an agent's tool call; a failure in the extension is logged and the agent continues.
- The extension requires a trusted workspace, because it writes hook settings and edits files.
